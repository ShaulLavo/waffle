import type { CallerContext } from "../../vfs/types.js";
import { wakeDirectory } from "../directory.js";
import { ProcessIdentityAllocator } from "../identity.js";
import { attachPipePublicationRegistry, type PipePublicationRegistryHandle } from "../pipes.js";
import { ProcessErrno } from "../types.js";
import { LaneKernel, type KernelLaneStep } from "./kernel-lane.js";
import { OwnerLaneView } from "./lane.js";
import {
  serveSpawn,
  type OwnerImage,
  type OwnerLaunchPayload,
  type OwnerRoot,
  type OwnerSpawnStep,
} from "./spawn.js";

/** Page to owner, on the owner Worker's own channel. */
export type OwnerControlMessage =
  /** The owner's authority lane on the VFS kernel, and the kernel epoch it serves. */
  | { readonly type: "kernel"; readonly lane: SharedArrayBuffer; readonly epoch: number }
  /** The kernel Worker is stopped: no record the lane cloned is live any more. */
  | { readonly type: "kernel-stopped" }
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
  /** The owner dropped a retired image, and no request it accepted can still write its lane. */
  | { readonly type: "image-retired"; readonly key: number }
  | { readonly type: "fault"; readonly message: string }
  /** After `kernel-stopped`: the owner holds no view of its lane, so the page may free it. */
  | { readonly type: "kernel-released" };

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
 * kernel's authority lane. Each message is one turn; a spawn yields only around its kernel call.
 * A launch that cannot be posted to the page is a fault: the owner reports it and serves
 * nothing more, and the page terminates it.
 */
export class ProcessOwnerService {
  private readonly roots = new Map<number, OwnerRoot>();
  private readonly images = new Map<number, OwnerImage & { readonly port?: MessagePort }>();
  /** Accepted image requests by image key, each of which may still complete on its lane. */
  private readonly inflight = new Map<number, Set<Promise<void>>>();
  private kernel?: LaneKernel;
  /** The stop can arrive before the lane when the kernel was already stopped at its opening. */
  private kernelStopped = false;
  private faulted = false;

  constructor(
    private readonly page: OwnerPage,
    private readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void,
    private readonly kernelBarrier?: (step: KernelLaneStep) => Promise<void> | void,
  ) {}

  handle(message: OwnerControlMessage): void {
    if (this.faulted) return;
    switch (message.type) {
      case "kernel":
        this.kernel = new LaneKernel(message.lane, message.epoch, this.kernelBarrier);
        if (this.kernelStopped) this.releaseKernel(this.kernel);
        return;
      case "kernel-stopped":
        this.kernelStopped = true;
        if (this.kernel) this.releaseKernel(this.kernel);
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
        this.serve(image, event.data as OwnerImageMessage);
  }

  private serve(image: OwnerImage, message: OwnerImageMessage): void {
    const requests = this.inflight.get(image.key) ?? new Set<Promise<void>>();
    this.inflight.set(image.key, requests);
    const request = this.imageRequest(image, message);
    requests.add(request);
    const settled = () => void requests.delete(request);
    void request.then(settled, settled);
  }

  /** Closed to new claims at once; a turn already accepted finishes and its reply goes nowhere. */
  private retire(key: number): void {
    const image = this.images.get(key);
    if (image) {
      image.retired = true;
      image.port?.close();
      this.images.delete(key);
    }
    // A request accepted before retirement may still complete on the lane: the page may treat
    // the lane as dropped here only once none can.
    const requests = Array.from(this.inflight.get(key) ?? []);
    this.inflight.delete(key);
    void Promise.allSettled(requests).then(() => {
      if (!this.faulted) this.page.postMessage({ type: "image-retired", key });
    });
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
    return serveSpawn(image, request, {
      ...(this.kernel ? { kernel: this.kernel } : {}),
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

  /** Drop the lane, then tell the page once no call holds it: the page then frees its charge. */
  private releaseKernel(kernel: LaneKernel): void {
    void kernel.stopped().then(() => {
      if (this.faulted) return;
      try {
        this.page.postMessage({ type: "kernel-released" });
      } catch (error) {
        // The page would keep the lane until it stops this owner: report that as the fault it is.
        this.faulted = true;
        this.reportFault(error);
      }
    });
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
