import {
  reportWorkerLifetime,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js";
import type { CallerContext } from "../../vfs/types.js";
import { wakeDirectory } from "../directory.js";
import { ProcessIdentityAllocator } from "../identity.js";
import {
  attachPipePublicationRegistry,
  type PipePublicationRegistryHandle,
  type PipeSharedHandle,
} from "../pipes.js";
import { spawnError } from "../start-failure.js";
import { ProcessErrno, ProcessError } from "../types.js";
import { requestNeedsAttachment } from "./attachment.js";
import { LaneKernel, type KernelLaneStep } from "./kernel-lane.js";
import { OwnerLaneView } from "./lane.js";
import { OwnerPipeDirectory } from "./pipe-directory.js";
import { NamedPipeFence, OwnerFaulted, namedPipeIds } from "./pipe-fence.js";
import {
  serveSpawn,
  type OwnerImage,
  type OwnerLaunchPayload,
  type OwnerRequestSource,
  type OwnerRoot,
  type OwnerSpawnStep,
} from "./spawn.js";

/** Page to owner, on the owner Worker's own channel. */
export type OwnerControlMessage =
  | HoldWorkerLifetime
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
  /** The page's canonical attach point created a controller for this pipe under `root`. */
  | { readonly type: "pipe-register"; readonly root: number; readonly pipe: PipeSharedHandle }
  /** The page's canonical attach point retired this pipe. */
  | { readonly type: "pipe-retire"; readonly root: number; readonly id: string }
  /**
   * The page dispatched the image's `seq`th pipe notice and gave it a terminal disposition.
   * Any register or retire it caused precedes it on this channel.
   */
  | {
      readonly type: "pipe-notice";
      readonly image: number;
      readonly seq: number;
      readonly disposition: PipeNoticeDisposition;
    }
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

/** accepted: registered, or already registered; closed: registered and retired at once. */
export type PipeNoticeDisposition = "accepted" | "closed" | "rejected";

/** Owner to page. */
export type OwnerPageMessage =
  | WorkerLifetimeReply
  | { readonly type: "launch"; readonly payload: OwnerLaunchPayload }
  | { readonly type: "spawn-reply"; readonly id: number; readonly result: number }
  /** The image's request `id` was claimed and refused: it commits no launch payload. */
  | { readonly type: "refused"; readonly key: number; readonly id: number }
  /** The owner finished request `id`, whose page-held backing it no longer maps. */
  | { readonly type: "image-spawn-complete"; readonly key: number; readonly id: number }
  /**
   * The owner dropped a retired image and finished every accepted turn using it. Every
   * disposition (launch payload or refusal) for that image precedes it.
   */
  | { readonly type: "image-settled"; readonly key: number }
  /**
   * The owner dropped a released root, and no work it accepted for any of that root's images
   * can still touch the root's buffers.
   */
  | { readonly type: "root-retired"; readonly key: number }
  /** The owner dropped its view of a retired pipe; the page's hold on its buffers may end. */
  | { readonly type: "pipe-retired"; readonly root: number; readonly id: string }
  | { readonly type: "fault"; readonly message: string }
  /** After `kernel-stopped`: the owner holds no view of its lane, so the page may free it. */
  | { readonly type: "kernel-released" };

/** A guest's request on its own image port; the lane holds the same id. */
export interface OwnerImageMessage {
  readonly id: number;
  readonly request: unknown;
  /** Shared memory a page-held sender forwarded with the request, charged on the page. */
  readonly backing?: readonly SharedArrayBuffer[];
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
  /** Accepted guest and host spawn turns by image key. */
  private readonly inflight = new Map<number, Set<Promise<unknown>>>();
  /** Released roots whose receipt waits until the final image finishes retirement. */
  private readonly releasedRoots = new Set<number>();
  /** Pipe notices the page dispatched, per registered image; deleted with its retirement. */
  private readonly received = new Map<number, number>();
  private readonly fence: NamedPipeFence;
  private kernel?: LaneKernel;
  /** The stop can arrive before the lane when the kernel was already stopped at its opening. */
  private kernelStopped = false;
  private faulted = false;

  constructor(
    private readonly page: OwnerPage,
    private readonly barrier?: (step: OwnerSpawnStep) => Promise<void> | void,
    private readonly kernelBarrier?: (step: KernelLaneStep) => Promise<void> | void,
    fenceRecheckMs?: number,
  ) {
    this.fence = new NamedPipeFence({
      received: (key) => this.received.get(key),
      faulted: () => this.faulted,
      ...(fenceRecheckMs === undefined ? {} : { recheckMs: fenceRecheckMs }),
    });
  }

  handle(message: OwnerControlMessage): void {
    if (this.faulted) return;
    switch (message.type) {
      case "holdLifetime":
        reportWorkerLifetime(message, (reply) => this.page.postMessage(reply));
        return;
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
          pipeDirectory: new OwnerPipeDirectory(),
          vfsAllocator: message.vfsAllocator,
        });
        return;
      case "release-root":
        this.releaseRoot(message.key);
        return;
      case "image":
        this.register(message);
        return;
      case "retire-image":
        this.retire(message.key);
        return;
      case "pipe-register":
        this.roots.get(message.root)?.pipeDirectory.register(message.pipe);
        this.fence.changed();
        return;
      case "pipe-retire": {
        const directory = this.roots.get(message.root)?.pipeDirectory;
        directory?.retire(message.id);
        if (directory) this.fence.retired(directory, message.id);
        else this.fence.changed();
        if (!this.faulted)
          this.page.postMessage({ type: "pipe-retired", root: message.root, id: message.id });
        return;
      }
      case "pipe-notice":
        this.noticeReceived(message.image, message.seq);
        return;
      case "spawn":
        void this.hostSpawn(message);
    }
  }

  /** Sequence state exists only while the image is registered; a late forward never recreates it. */
  private noticeReceived(key: number, seq: number): void {
    const received = this.received.get(key);
    if (received === undefined || !(seq > received)) return;
    this.received.set(key, seq);
    this.fence.changed();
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
    this.received.set(message.key, 0);
    if (message.port)
      message.port.onmessage = (event: MessageEvent) =>
        this.serve(image, event.data as OwnerImageMessage);
  }

  private serve(image: OwnerImage, message: OwnerImageMessage): void {
    if (image.retired) return;
    const request = this.imageRequest(image, message);
    this.track(image.key, request);
    if (!Array.isArray(message?.backing)) return;
    void request.then(() => {
      this.page.postMessage({ type: "image-spawn-complete", key: image.key, id: message.id });
    }, reportError);
  }

  private track(key: number, request: Promise<unknown>): void {
    const requests = this.inflight.get(key) ?? new Set<Promise<unknown>>();
    this.inflight.set(key, requests);
    requests.add(request);
    const settled = () => void requests.delete(request);
    void request.then(settled, settled);
  }

  /**
   * Closed to new work at once. The page hears of it once every image of the root is retired,
   * so nothing here still holds the root's buffers, and the work they accepted has finished.
   */
  private releaseRoot(key: number): void {
    this.roots.get(key)?.pipeDirectory.clear();
    this.roots.delete(key);
    this.releasedRoots.add(key);
    this.rootUnreferenced(key);
  }

  private rootUnreferenced(key: number): void {
    if (!this.releasedRoots.has(key)) return;
    for (const image of this.images.values()) if (image.root.key === key) return;
    this.releasedRoots.delete(key);
    if (!this.faulted) this.page.postMessage({ type: "root-retired", key });
  }

  /** False once the page released `root`: its buffers take no new work. */
  private live(root: OwnerRoot): boolean {
    return this.roots.get(root.key) === root;
  }

  /** Closed to new claims at once; a turn already accepted finishes and its reply goes nowhere. */
  private retire(key: number): void {
    const image = this.images.get(key);
    if (image?.retired) return;
    if (image) {
      image.retired = true;
      image.port?.close();
    }
    // Ends the image's claimed fences: their sequence state goes with the image.
    this.received.delete(key);
    this.fence.changed();
    const requests = Array.from(this.inflight.get(key) ?? []);
    void Promise.allSettled(requests).then(() => {
      this.images.delete(key);
      this.inflight.delete(key);
      if (!this.faulted) this.page.postMessage({ type: "image-settled", key });
      if (image) this.rootUnreferenced(image.root.key);
    });
  }

  private async imageRequest(image: OwnerImage, message: OwnerImageMessage): Promise<void> {
    if (this.faulted || image.retired || !image.lane || !this.live(image.root)) return;
    // Bind the body to the exact pending request; a cancelled or stale id claims nothing.
    if (!message || typeof message !== "object" || !image.lane.claim(message.id)) return;
    const id = message.id;
    let result: number;
    try {
      result = await this.claimedSpawn(image, image.lane, id, message.request);
    } catch (error) {
      // A fault ends the turn with no disposition: the page drops the dead owner's messages.
      if (error instanceof OwnerFaulted) return;
      result = -spawnError(error).errno;
    }
    if (this.faulted) return;
    // Every claimed request gets one disposition before DONE: a payload, or this refusal.
    if (result < 0) this.page.postMessage({ type: "refused", key: image.key, id });
    image.lane.complete(id, result);
    wakeDirectory(image.handle.directory);
  }

  /**
   * Before turn P: a request whose launch attachment was not posted first is refused, then
   * the fence waits for the registration of any pipe it names that the owner lacks.
   */
  private async claimedSpawn(
    image: OwnerImage,
    lane: OwnerLaneView,
    id: number,
    request: unknown,
  ): Promise<number> {
    if (needsAttachment(request) && lane.attached() !== id)
      throw new ProcessError(ProcessErrno.INVAL, "spawn attachment was not posted");
    const named = namedPipeIds(request);
    if (named.length) await this.fence.wait(image, lane, named);
    return this.spawn(image, request, { id });
  }

  private async hostSpawn(message: Extract<OwnerControlMessage, { type: "spawn" }>): Promise<void> {
    const image = this.images.get(message.image);
    if (!image || image.retired || !this.live(image.root)) {
      this.page.postMessage({ type: "spawn-reply", id: message.id, result: -ProcessErrno.SRCH });
      return;
    }
    const pending = this.spawn(image, message.request, { hostRequest: message.id });
    this.track(image.key, pending);
    const result = await pending;
    if (!this.faulted) this.page.postMessage({ type: "spawn-reply", id: message.id, result });
  }

  private spawn(image: OwnerImage, request: unknown, source: OwnerRequestSource): Promise<number> {
    return serveSpawn(
      image,
      request,
      {
        ...(this.kernel ? { kernel: this.kernel } : {}),
        launch: (payload) => this.launch(payload),
        report: (error) => reportError(error),
        ...(this.barrier ? { barrier: this.barrier } : {}),
      },
      source,
    );
  }

  /** A failed post faults the owner and unwinds the turn: nothing after it may run. */
  private launch(payload: OwnerLaunchPayload): void {
    try {
      this.page.postMessage({ type: "launch", payload });
    } catch (error) {
      this.faulted = true;
      this.fence.changed();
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
/** Whether a request as sent needs an attachment. A malformed body is refused later, by P. */
function needsAttachment(request: unknown): boolean {
  const body = request as { resources?: unknown; launchData?: unknown } | null;
  if (!body || typeof body !== "object" || !Array.isArray(body.resources)) return false;
  return requestNeedsAttachment({
    resources: body.resources,
    launchData: body.launchData === true,
  });
}
