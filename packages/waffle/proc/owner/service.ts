import type { CallerContext } from "../../vfs/types.js";
import { posixToWasiErrno } from "../../vfs/wasi/errno-map.js";
import { wakeDirectory } from "../directory.js";
import { ProcessIdentityAllocator } from "../identity.js";
import { attachPipePublicationRegistry, type PipePublicationRegistryHandle } from "../pipes.js";
import { ProcessErrno, ProcessError } from "../types.js";
import { OwnerLaneView } from "./lane.js";
import {
  serveSpawn,
  type OwnerImage,
  type OwnerKernel,
  type OwnerLaunchPayload,
  type OwnerRoot,
  type OwnerSpawnStep,
} from "./spawn.js";

/** Page to owner, on the owner Worker's own channel. */
export type OwnerControlMessage =
  | { readonly type: "kernel"; readonly port: MessagePort }
  | {
      readonly type: "root";
      readonly key: number;
      readonly directory: SharedArrayBuffer;
      readonly identity: SharedArrayBuffer;
      readonly pipeRegistry: PipePublicationRegistryHandle;
      readonly vfsAllocator: SharedArrayBuffer;
    }
  | { readonly type: "release-root"; readonly key: number }
  | {
      readonly type: "image";
      readonly key: number;
      readonly root: number;
      readonly directory: SharedArrayBuffer;
      readonly slot: number;
      readonly pid: number;
      readonly generation: number;
      readonly vfsPid: number;
      readonly caller: CallerContext;
      readonly cgroup?: string;
      readonly commandTransfer?: SharedArrayBuffer;
      /** A guest image's lane and port; a page-hosted image sends `spawn` instead. */
      readonly lane?: SharedArrayBuffer;
      readonly port?: MessagePort;
    }
  | { readonly type: "retire-image"; readonly key: number }
  | {
      readonly type: "spawn";
      readonly id: number;
      readonly image: number;
      readonly request: unknown;
    };

/** Owner to page. */
export type OwnerPageMessage =
  | { readonly type: "launch"; readonly payload: OwnerLaunchPayload }
  | { readonly type: "spawn-reply"; readonly id: number; readonly result: number }
  | { readonly type: "fault"; readonly message: string };

/** A guest's request on its own image port; the lane holds the same id. */
export interface OwnerImageMessage {
  readonly id: number;
  readonly request: unknown;
}

export interface OwnerPage {
  postMessage(message: OwnerPageMessage): void;
}

/**
 * The process owner's realm-independent state: adopted roots, registered images and the
 * kernel spawn port. Each message is one turn; a spawn yields only around its kernel call.
 * A launch that cannot be posted to the page is a fault: the owner reports it and serves
 * nothing more, and the page terminates it.
 */
export class ProcessOwnerService {
  private readonly roots = new Map<number, OwnerRoot>();
  private readonly images = new Map<number, OwnerImage & { readonly port?: MessagePort }>();
  private kernel?: OwnerKernel;
  private faulted = false;

  constructor(
    private readonly page: OwnerPage,
    private readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void,
  ) {}

  handle(message: OwnerControlMessage): void {
    if (this.faulted) return;
    switch (message.type) {
      case "kernel":
        this.kernel = new PortKernel(message.port);
        return;
      case "root":
        this.roots.set(message.key, {
          key: message.key,
          directory: message.directory,
          identity: message.identity,
          identities: new ProcessIdentityAllocator(message.identity),
          pipes: attachPipePublicationRegistry(message.pipeRegistry),
          pipeRegistry: message.pipeRegistry,
          vfsAllocator: message.vfsAllocator,
        });
        return;
      case "release-root":
        this.roots.delete(message.key);
        return;
      case "image":
        this.register(message);
        return;
      case "retire-image":
        this.retire(message.key);
        return;
      case "spawn":
        void this.hostSpawn(message);
    }
  }

  private register(message: Extract<OwnerControlMessage, { type: "image" }>): void {
    const root = this.roots.get(message.root);
    if (!root) {
      message.port?.close();
      return;
    }
    const image = {
      key: message.key,
      root,
      handle: { directory: message.directory, slot: message.slot, pid: message.pid },
      generation: message.generation,
      vfsPid: message.vfsPid,
      caller: message.caller,
      ...(message.cgroup === undefined ? {} : { cgroup: message.cgroup }),
      ...(message.commandTransfer ? { commandTransfer: message.commandTransfer } : {}),
      ...(message.lane ? { lane: new OwnerLaneView(message.lane) } : {}),
      ...(message.port ? { port: message.port } : {}),
      retired: false,
    };
    this.images.set(message.key, image);
    if (message.port)
      message.port.onmessage = (event: MessageEvent) =>
        void this.imageRequest(image, event.data as OwnerImageMessage);
  }

  /** Closed to new claims at once; a turn already accepted finishes and its reply goes nowhere. */
  private retire(key: number): void {
    const image = this.images.get(key);
    if (!image) return;
    image.retired = true;
    image.port?.close();
    this.images.delete(key);
  }

  private async imageRequest(image: OwnerImage, message: OwnerImageMessage): Promise<void> {
    if (this.faulted || image.retired || !image.lane) return;
    // Bind the body to the exact pending request; a cancelled or stale id claims nothing.
    if (!message || typeof message !== "object" || !image.lane.claim(message.id)) return;
    const result = await this.spawn(image, message.request);
    image.lane.complete(message.id, result);
    wakeDirectory(image.handle.directory);
  }

  private async hostSpawn(message: Extract<OwnerControlMessage, { type: "spawn" }>): Promise<void> {
    const image = this.images.get(message.image);
    const result = image ? await this.spawn(image, message.request) : -ProcessErrno.SRCH;
    if (!this.faulted) this.page.postMessage({ type: "spawn-reply", id: message.id, result });
  }

  private spawn(image: OwnerImage, request: unknown): Promise<number> {
    const kernel = this.kernel;
    if (!kernel) return Promise.resolve(-ProcessErrno.NOTSUP);
    return serveSpawn(image, request, {
      kernel,
      launch: (payload) => this.launch(payload),
      report: (error) => reportError(error),
      ...(this.barrier ? { barrier: this.barrier } : {}),
    });
  }

  /** A failed post faults the owner and unwinds the turn: nothing after it may run. */
  private launch(payload: OwnerLaunchPayload): void {
    try {
      this.page.postMessage({ type: "launch", payload });
    } catch (error) {
      this.faulted = true;
      this.reportFault(error);
      throw error;
    }
  }

  private reportFault(error: unknown): void {
    try {
      this.page.postMessage({ type: "fault", message: String(error) });
    } catch {
      // The page also sees the Worker's error event from the rethrown failure.
    }
  }
}

function reportError(error: unknown): void {
  queueMicrotask(() => {
    throw error;
  });
}

type KernelReply =
  | { readonly id: number; readonly ok: true; readonly result?: unknown }
  | { readonly id: number; readonly ok: false; readonly errno?: number; readonly message: string };

/** The owner's own kernel host port: it may send only `spawnFds` and `exitProcess`. */
class PortKernel implements OwnerKernel {
  private next = 1;
  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >();
  constructor(private readonly port: MessagePort) {
    port.onmessage = (event: MessageEvent) => this.reply(event.data as KernelReply);
  }
  spawnFds(parentPid: number, childPid: number, fds: readonly number[]): Promise<number[]> {
    return this.call({ type: "spawnFds", parentPid, childPid, fds }) as Promise<number[]>;
  }
  exitProcess(pid: number): Promise<void> {
    return this.call({ type: "exitProcess", pid }) as Promise<void>;
  }
  private call(body: Record<string, unknown>): Promise<unknown> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.port.postMessage({ ...body, id });
    });
  }
  private reply(message: KernelReply): void {
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.ok) {
      waiter.resolve(message.result);
      return;
    }
    waiter.reject(new ProcessError(kernelErrno(message.errno), message.message));
  }
}

/** A source record that is gone means the spawning process is gone. */
function kernelErrno(errno: number | undefined): number {
  if (errno === undefined) return 29;
  if (errno === 3) return ProcessErrno.SRCH;
  return posixToWasiErrno(errno);
}
