import {
  reportWorkerLifetime,
  type HoldWorkerLifetime,
  type WorkerLifetimeReply,
} from "../../core/worker-exit-lock.js";
import type { CallerContext } from "../../vfs/types.js";
import { controlLoad } from "../control.js";
import { directoryState, wakeDirectory } from "../directory.js";
import { ProcessIdentityAllocator } from "../identity.js";
import { claimOutcome, readOutcome } from "../outcome.js";
import { failures } from "../start-errno.js";
import {
  attachPipePublicationRegistry,
  type PipePublicationRegistryHandle,
  type PipeSharedHandle,
} from "../pipes.js";
import { SIGNAL_BLOCKED, SignalDisposition, wakeParkWord } from "../signals.js";
import { spawnError } from "../start-failure.js";
import {
  TtyController,
  type TtyCaller,
  type TtyEndpointDescriptor,
  type TtyParkContext,
  type TtyTransferRecord,
} from "../tty/controller.js";
import { allocateTtyTable } from "../tty/table.js";
import { ProcessErrno, ProcessError, Signal } from "../types.js";
import { requestNeedsAttachment } from "./attachment.js";
import {
  deliverTtyGroupSignal,
  deliverTtySessionLeaderSignal,
  hasLiveSessionGroup,
  readOwnerCallerMembership,
  serveGuestKillGroup,
  serveGuestSetpgid,
  serveGuestSetsid,
  type GroupChangeOutcome,
} from "./groups.js";
import { LaneKernel, type KernelLaneStep } from "./kernel-lane.js";
import { OwnerDoorbell } from "./doorbell.js";
import { WakeTick } from "./wake.js";
import { OwnerLaneView, type OwnerRequestCopy } from "./lane.js";
import { decodeOwnerRequestFrame, OwnerRequestKind } from "./request-codec.js";
import { OwnerPipeDirectory } from "./pipe-directory.js";
import { NamedPipeFence, OwnerFaulted, namedPipeIds } from "./pipe-fence.js";
import {
  serveExecCommit,
  serveGuestKillJob,
  serveGuestKillPid,
  servePageSignalJob,
  servePageSignalPid,
  servePageSignalTargets,
  type GuestSignalOutcome,
  type OwnerSignalTarget,
} from "./signals.js";
import {
  serveSpawn,
  type OwnerImage,
  type OwnerLaunchPayload,
  type OwnerRequestSource,
  type OwnerRoot,
  type OwnerSpawnStep,
} from "./spawn.js";

/** Backstop for a lost WebKit wake on the owner's doorbell and kernel reply waits. */
const OWNER_RECHECK_MS = 250;
const WASI_EIO = 29;
const EMPTY_TTY_REPLY = new Uint8Array(0);

/** Target context for resuming a Page socket lane after a Phase 1 fork rewrite. */
export type ForkResumeTarget =
  | { readonly kind: "child"; readonly vfsPid: number; readonly contextKey: bigint }
  | { readonly kind: "parent" };

/** Page to owner, on the owner Worker's own channel. */
export type OwnerControlMessage =
  | HoldWorkerLifetime
  /** The owner's doorbell: every image bumps it after publishing on its lane. Sent first. */
  | { readonly type: "doorbell"; readonly doorbell: SharedArrayBuffer }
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
      /** Shared TTY readiness/generation table for this root (allocated if omitted). */
      readonly ttyTable?: SharedArrayBuffer;
      /** Whether fatal guest signals await a page `signal-ack` before completing the lane. */
      readonly acknowledgeSignals?: boolean;
      /** Whether Phase 1 fork transitions fence the page socket lane before rewriting the slot table. */
      readonly fenceForkContexts?: boolean;
    }
  | { readonly type: "release-root"; readonly key: number }
  /** Irrevocable exec-commit for a fenced generation: runs the mask-aware signal reset. */
  | {
      readonly type: "exec-commit";
      readonly id: number;
      readonly root: number;
      readonly slot: number;
      readonly pid: number;
      readonly generation: number;
    }
  /** Page PID signal delivery serialized on the owner. */
  | {
      readonly type: "signal-pid";
      readonly id: number;
      readonly root: number;
      readonly pid: number;
      readonly signal: number;
    }
  /** Page job-wide signal delivery (including SIGKILL) serialized on the owner. */
  | {
      readonly type: "signal-job";
      readonly id: number;
      readonly root: number;
      readonly job: number;
      readonly signal: number;
    }
  /** Page captured-target signal fanout (e.g. terminal SIGWINCH) serialized on the owner. */
  | {
      readonly type: "signal-targets";
      readonly id: number;
      readonly root: number;
      readonly targets: readonly OwnerSignalTarget[];
      readonly signal: number;
    }
  /** Page finished host reconciliation for a guest `signal-notice` carrying `ack`. */
  | {
      readonly type: "signal-ack";
      readonly id: number;
      readonly ok: boolean;
      readonly errno?: number;
    }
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
      /** The image's request lane and body region, charged when the page admitted it. */
      readonly lane: SharedArrayBuffer;
      readonly body: SharedArrayBuffer;
      /** TTY transfer holds inherited by this image; adopted atomically at registration. */
      readonly ttyTransfers?: readonly number[];
      /** Optional socket lane SAB whose word 0 (`NET_WORD_PARK`) wakes on owner signals/retirement. */
      readonly parkLane?: SharedArrayBuffer;
    }
  | { readonly type: "retire-image"; readonly key: number }
  /** Page retains a TTY transfer hold for an exec successor from `imageKey`. */
  | {
      readonly type: "tty-retain-transfer";
      readonly id: number;
      readonly root: number;
      readonly imageKey: number;
      readonly endpointId: number;
    }
  /** Page releases an unadopted TTY transfer hold after failed spawn/exec/admission. */
  | { readonly type: "tty-release-transfer"; readonly root: number; readonly transferId: number }
  /** Page reports a session leader exit so the owner detaches any controlling terminal. */
  | { readonly type: "tty-session-leader-exit"; readonly root: number; readonly sessionId: number }
  /** Page reports a logical process exit to clear its per-process controlling terminal entry. */
  | { readonly type: "tty-process-exit"; readonly root: number; readonly logicalPid: number }
  /** Page acknowledged pre-rewrite fork fence for an image's socket lane. */
  | {
      readonly type: "fork-context-fenced";
      readonly id: number;
      readonly ok: boolean;
      readonly errno?: number;
    }
  /** Page acknowledged post-rewrite fork resume for an image's socket lane. */
  | {
      readonly type: "fork-context-resumed";
      readonly id: number;
      readonly ok: boolean;
      readonly errno?: number;
    };

/** accepted: registered, or already registered; closed: registered and retired at once. */
export type PipeNoticeDisposition = "accepted" | "closed" | "rejected";

/** Owner to page. */
export type OwnerPageMessage =
  | WorkerLifetimeReply
  | { readonly type: "launch"; readonly payload: OwnerLaunchPayload }
  /** The image's request `id` was claimed and refused: it commits no launch payload. */
  | { readonly type: "refused"; readonly key: number; readonly id: number }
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
  | { readonly type: "kernel-released" }
  /** Reply to `exec-commit`. */
  | {
      readonly type: "exec-committed";
      readonly id: number;
      readonly ok: boolean;
      readonly fatal: number;
      readonly errno?: number;
    }
  /** Reply to `signal-pid`, `signal-job`, or `signal-targets`. */
  | {
      readonly type: "signal-result";
      readonly id: number;
      readonly ok: boolean;
      readonly found: boolean;
      readonly delivered: boolean;
      readonly pids: readonly number[];
      readonly fatalPids: readonly number[];
      readonly errno?: number;
    }
  /** Observation and host-revocation notice for a guest lane signal request. */
  | {
      readonly type: "signal-notice";
      readonly root: number;
      readonly pids: readonly number[];
      readonly fatalPids: readonly number[];
      readonly signal: number;
      readonly ack?: number;
    }
  /** Reply to `tty-retain-transfer`. */
  | {
      readonly type: "tty-transfer-retained";
      readonly id: number;
      readonly ok: boolean;
      readonly transfer?: TtyTransferRecord;
      readonly errno?: number;
    }
  /** Pre-rewrite fork fence: Page freezes socket lane claims and awaits active op settlement. */
  | { readonly type: "fence-fork-context"; readonly id: number; readonly imageKey: number }
  /** Post-rewrite fork resume: Page switches socket lane context and un-fences. */
  | {
      readonly type: "resume-fork-context";
      readonly id: number;
      readonly imageKey: number;
      readonly target: ForkResumeTarget;
    };

export interface OwnerPage {
  postMessage(message: OwnerPageMessage): void;
  /** Optional host error sink when a fault notice cannot be posted; defaults to uncaught microtask throw. */
  reportError?(error: unknown): void;
}

/**
 * The process owner's realm-independent state: adopted roots, registered images and the
 * kernel's authority lane. Each message is one turn; a spawn yields only around its kernel call.
 * A launch that cannot be posted to the page is a fault: the owner reports it and serves
 * nothing more, and the page terminates it.
 */
export class ProcessOwnerService {
  private readonly roots = new Map<number, OwnerRoot>();
  private readonly images = new Map<number, OwnerImage>();
  /** Accepted spawn turns by image key. */
  private readonly inflight = new Map<number, Set<Promise<unknown>>>();
  /** Released roots whose receipt waits until the final image finishes retirement. */
  private readonly releasedRoots = new Set<number>();
  /** Pipe notices the page dispatched, per registered image; deleted with its retirement. */
  private readonly received = new Map<number, number>();
  /** Pending page host-revocation acknowledgements for fatal guest signal notices. */
  private readonly signalAcks = new Map<
    number,
    { readonly root: number; resolve(result: number): void }
  >();
  /** Pending page acknowledgements for pre-rewrite fork fence / post-rewrite fork resume. */
  private readonly forkAcks = new Map<
    number,
    { readonly root: number; resolve(): void; reject(error: unknown): void }
  >();
  private nextSignalAck = 1;
  private nextForkAck = 1;
  private nextTtyTransferId = 1;
  private readonly fence: NamedPipeFence;
  private kernel?: LaneKernel;
  private doorbell?: OwnerDoorbell;
  /** One backstop tick for the owner's doorbell and kernel reply waits. */
  private readonly tick = new WakeTick(OWNER_RECHECK_MS);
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

  /** The realm is ending (a test's in-process owner): stop scanning lanes. */
  stop(): void {
    this.doorbell?.stop();
    this.tick.stop();
    this.releaseAllSignalAcks();
    this.releaseAllForkAcks();
  }

  handle(message: OwnerControlMessage): void {
    if (this.faulted) return;
    switch (message.type) {
      case "holdLifetime":
        reportWorkerLifetime(message, (reply) => this.page.postMessage(reply));
        return;
      case "doorbell":
        this.doorbell ??= new OwnerDoorbell(
          message.doorbell,
          (key, request) => this.serve(key, request),
          this.tick,
          undefined,
          () => this.pruneCancelledTtyWaiters(),
        );
        return;
      case "kernel":
        this.kernel = new LaneKernel(message.lane, message.epoch, this.kernelBarrier, this.tick);
        if (this.kernelStopped) this.releaseKernel(this.kernel);
        return;
      case "kernel-stopped":
        this.kernelStopped = true;
        if (this.kernel) this.releaseKernel(this.kernel);
        return;
      case "root": {
        const ttyTable = message.ttyTable ?? allocateTtyTable();
        const ttys = new TtyController(ttyTable, {
          signalGroup: (sessionId, pgid, signal) => {
            const root = this.roots.get(message.key);
            if (!root) return;
            const outcome = deliverTtyGroupSignal(root, sessionId, pgid, signal);
            if (outcome.pids.length > 0) this.postSignalNotice(root.key, outcome);
          },
          signalSessionLeader: (sessionId, signal) => {
            const root = this.roots.get(message.key);
            if (!root) return;
            const outcome = deliverTtySessionLeaderSignal(root, sessionId, signal);
            if (outcome.pids.length > 0) this.postSignalNotice(root.key, outcome);
          },
          hasLiveGroupInSession: (sessionId, pgid) =>
            hasLiveSessionGroup(message.directory, sessionId, pgid),
          isSigttouIgnoredOrBlocked: (caller) => {
            const image = this.images.get(caller.imageKey);
            if (!image) return false;
            try {
              const cell = controlLoad(directoryState(image.handle).signals.signalState, 22);
              return (cell & 3) === SignalDisposition.IGNORE || (cell & SIGNAL_BLOCKED) !== 0;
            } catch {
              return false;
            }
          },
          allocateTransferId: () => this.nextTtyTransferId++,
          resolveCaller: (imageKey) => this.resolveLiveTtyCaller(imageKey),
        });
        const root: OwnerRoot = {
          key: message.key,
          directory: message.directory,
          identity: message.identity,
          identities: new ProcessIdentityAllocator(message.identity),
          pipes: attachPipePublicationRegistry(message.pipeRegistry),
          pipeRegistry: message.pipeRegistry,
          pipeDirectory: new OwnerPipeDirectory(),
          ttyTable,
          ttys,
          vfsAllocator: message.vfsAllocator,
          imageParks: new Map(),
          ...(message.acknowledgeSignals ? { acknowledgeSignals: true } : {}),
          ...(message.fenceForkContexts ? { fenceForkContexts: true } : {}),
        };
        this.roots.set(message.key, root);
        return;
      }
      case "release-root":
        this.releaseRoot(message.key);
        return;
      case "exec-commit":
        this.handleExecCommit(message);
        return;
      case "signal-pid":
        this.handlePageSignal(message.id, message.root, (root) =>
          servePageSignalPid(root, message.pid, message.signal),
        );
        return;
      case "signal-job":
        this.handlePageSignal(message.id, message.root, (root) =>
          servePageSignalJob(root, message.job, message.signal),
        );
        return;
      case "signal-targets":
        this.handlePageSignal(message.id, message.root, (root) =>
          servePageSignalTargets(root, message.targets, message.signal),
        );
        return;
      case "signal-ack":
        this.acknowledgeSignal(message.id, message.ok, message.errno);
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
        this.postPageMessage({ type: "pipe-retired", root: message.root, id: message.id });
        return;
      }
      case "pipe-notice":
        this.noticeReceived(message.image, message.seq);
        return;
      case "tty-retain-transfer":
        this.handleTtyRetainTransfer(message);
        return;
      case "tty-release-transfer":
        this.roots.get(message.root)?.ttys.releaseTransfer(message.transferId);
        return;
      case "tty-session-leader-exit":
        this.roots.get(message.root)?.ttys.onSessionLeaderExit(message.sessionId);
        return;
      case "tty-process-exit":
        this.roots.get(message.root)?.ttys.onProcessExit(message.logicalPid);
        return;
      case "fork-context-fenced":
      case "fork-context-resumed":
        this.acknowledgeFork(message.id, message.ok, message.errno);
        return;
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
    if (!root || !this.doorbell) return;
    const lane = new OwnerLaneView({ lane: message.lane, body: message.body });
    const park =
      message.parkLane && message.parkLane.byteLength >= 4
        ? new Int32Array(message.parkLane, 0, 1)
        : undefined;
    const image: OwnerImage = {
      key: message.key,
      root,
      handle: { directory: message.directory, slot: message.slot, pid: message.pid },
      generation: message.generation,
      vfsPid: message.vfsPid,
      caller: message.caller,
      ...(message.cgroup === undefined ? {} : { cgroup: message.cgroup }),
      ...(message.commandTransfer ? { commandTransfer: message.commandTransfer } : {}),
      lane,
      ...(park ? { park } : {}),
      retired: false,
    };
    if (park) this.addImagePark(root, message.pid, park);
    if (message.ttyTransfers && !this.adoptImageTtyTransfers(root, image, message.ttyTransfers)) {
      return;
    }
    this.images.set(message.key, image);
    this.received.set(message.key, 0);
    // The image may have published before its registration arrived: adding it scans it.
    this.doorbell.add(message.key, lane);
  }

  private addImagePark(root: OwnerRoot, pid: number, park: Int32Array): void {
    const map = root.imageParks;
    if (!map) return;
    let set = map.get(pid);
    if (!set) {
      set = new Set();
      map.set(pid, set);
    }
    set.add(park);
  }

  private clearImagePark(image: OwnerImage, wake: boolean): void {
    const park = image.park;
    if (!park) return;
    image.park = undefined;
    const set = image.root.imageParks?.get(image.handle.pid);
    set?.delete(park);
    if (set && set.size === 0) image.root.imageParks?.delete(image.handle.pid);
    if (wake) wakeParkWord(park);
  }

  private adoptImageTtyTransfers(
    root: OwnerRoot,
    image: OwnerImage,
    transferIds: readonly number[],
  ): boolean {
    try {
      for (const transferId of transferIds) root.ttys.adoptTransfer(image.key, transferId);
      return true;
    } catch {
      root.ttys.retireImage(image.key);
      for (const transferId of transferIds) root.ttys.releaseTransfer(transferId);
      this.failRejectedImage(image);
      return false;
    }
  }

  private failRejectedImage(image: OwnerImage): void {
    image.retired = true;
    this.clearImagePark(image, true);
    try {
      const outcome = directoryState(image.handle).signals.outcome;
      try {
        claimOutcome(
          outcome,
          { kind: "start-failed", code: failures.EIO.code },
          undefined,
          "TTY transfer adoption failed",
        );
      } catch {
        claimOutcome(outcome, { kind: "signaled", code: Signal.SIGKILL });
      }
      wakeDirectory(image.handle.directory);
    } catch {
      /* Process row already collected or invalid. */
    }
  }

  private pruneCancelledTtyWaiters(): void {
    for (const root of this.roots.values()) {
      if (root.ttys.parkedWaiterCount > 0) root.ttys.pruneCancelledWaiters();
    }
  }

  private handleTtyRetainTransfer(
    message: Extract<OwnerControlMessage, { type: "tty-retain-transfer" }>,
  ): void {
    const root = this.roots.get(message.root);
    if (!root) {
      this.postPageMessage({
        type: "tty-transfer-retained",
        id: message.id,
        ok: false,
        errno: ProcessErrno.SRCH,
      });
      return;
    }
    try {
      const transfer = root.ttys.retainTransfer(message.imageKey, message.endpointId);
      this.postPageMessage({
        type: "tty-transfer-retained",
        id: message.id,
        ok: true,
        transfer,
      });
    } catch (error) {
      this.postPageMessage({
        type: "tty-transfer-retained",
        id: message.id,
        ok: false,
        errno: spawnError(error).errno,
      });
    }
  }

  /** One claimed request from the doorbell's scan, served as its own task. */
  private serve(key: number, request: OwnerRequestCopy): void {
    const image = this.images.get(key);
    if (!image || image.retired) return;
    this.track(key, this.imageRequest(image, request));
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
    const root = this.roots.get(key);
    root?.pipeDirectory.clear();
    root?.ttys.dispose();
    this.roots.delete(key);
    this.releasedRoots.add(key);
    this.releaseRootSignalAcks(key);
    this.releaseRootForkAcks(key);
    this.rootUnreferenced(key);
  }

  private acknowledgeFork(id: number, ok: boolean, errno?: number): void {
    const pending = this.forkAcks.get(id);
    if (!pending) return;
    this.forkAcks.delete(id);
    if (ok) pending.resolve();
    else pending.reject(new ProcessError(errno ?? WASI_EIO, "page fork fence failed"));
  }

  private releaseRootForkAcks(root: number): void {
    for (const [id, pending] of Array.from(this.forkAcks)) {
      if (pending.root !== root) continue;
      this.forkAcks.delete(id);
      pending.reject(new ProcessError(ProcessErrno.SRCH, "process owner root is retired"));
    }
  }

  private releaseAllForkAcks(): void {
    const error = new ProcessError(WASI_EIO, "process owner stopped");
    for (const pending of Array.from(this.forkAcks.values())) pending.reject(error);
    this.forkAcks.clear();
  }

  private requestPageForkAck(root: number, build: (id: number) => OwnerPageMessage): Promise<void> {
    if (this.faulted) return Promise.reject(new OwnerFaulted());
    const id = this.nextForkAck++;
    const deferred = Promise.withResolvers<void>();
    this.forkAcks.set(id, { root, resolve: deferred.resolve, reject: deferred.reject });
    if (!this.postPageMessage(build(id))) {
      this.forkAcks.delete(id);
      return Promise.reject(new OwnerFaulted());
    }
    return deferred.promise;
  }

  private requestPageForkFence(root: number, imageKey: number): Promise<void> {
    return this.requestPageForkAck(root, (id) => ({
      type: "fence-fork-context",
      id,
      imageKey,
    }));
  }

  private requestPageForkResume(
    root: number,
    imageKey: number,
    target: ForkResumeTarget,
  ): Promise<void> {
    return this.requestPageForkAck(root, (id) => ({
      type: "resume-fork-context",
      id,
      imageKey,
      target,
    }));
  }

  private acknowledgeSignal(id: number, ok: boolean, errno?: number): void {
    const pending = this.signalAcks.get(id);
    if (!pending) return;
    this.signalAcks.delete(id);
    pending.resolve(ok ? 0 : -(errno ?? WASI_EIO));
  }

  private releaseRootSignalAcks(root: number): void {
    for (const [id, pending] of Array.from(this.signalAcks)) {
      if (pending.root !== root) continue;
      this.signalAcks.delete(id);
      pending.resolve(-ProcessErrno.SRCH);
    }
  }

  private releaseAllSignalAcks(): void {
    for (const pending of Array.from(this.signalAcks.values())) pending.resolve(-WASI_EIO);
    this.signalAcks.clear();
  }

  private handleExecCommit(message: Extract<OwnerControlMessage, { type: "exec-commit" }>): void {
    const root = this.roots.get(message.root);
    if (!root) {
      this.postPageMessage({
        type: "exec-committed",
        id: message.id,
        ok: false,
        fatal: 0,
        errno: ProcessErrno.SRCH,
      });
      return;
    }
    let reply: Extract<OwnerPageMessage, { type: "exec-committed" }>;
    try {
      const outcome = serveExecCommit(root, message.slot, message.pid, message.generation);
      reply = {
        type: "exec-committed",
        id: message.id,
        ok: outcome.ok,
        fatal: outcome.fatal,
        ...(outcome.errno === undefined ? {} : { errno: outcome.errno }),
      };
    } catch (error) {
      reply = {
        type: "exec-committed",
        id: message.id,
        ok: false,
        fatal: 0,
        errno: spawnError(error).errno,
      };
    }
    this.postPageMessage(reply);
  }

  private handlePageSignal(
    id: number,
    rootKey: number,
    run: (root: OwnerRoot) => {
      readonly found: boolean;
      readonly delivered: boolean;
      readonly pids: readonly number[];
      readonly fatalPids: readonly number[];
    },
  ): void {
    const root = this.roots.get(rootKey);
    if (!root) {
      this.postPageMessage({
        type: "signal-result",
        id,
        ok: false,
        found: false,
        delivered: false,
        pids: [],
        fatalPids: [],
        errno: ProcessErrno.SRCH,
      });
      return;
    }
    let reply: Extract<OwnerPageMessage, { type: "signal-result" }>;
    try {
      const outcome = run(root);
      reply = {
        type: "signal-result",
        id,
        ok: true,
        found: outcome.found,
        delivered: outcome.delivered,
        pids: outcome.pids,
        fatalPids: outcome.fatalPids,
      };
    } catch (error) {
      reply = {
        type: "signal-result",
        id,
        ok: false,
        found: false,
        delivered: false,
        pids: [],
        fatalPids: [],
        errno: spawnError(error).errno,
      };
    }
    this.postPageMessage(reply);
  }

  private rootUnreferenced(key: number): void {
    if (!this.releasedRoots.has(key)) return;
    for (const image of this.images.values()) if (image.root.key === key) return;
    this.releasedRoots.delete(key);
    this.postPageMessage({ type: "root-retired", key });
  }

  /** False once the page released `root`: its buffers take no new work. */
  private live(root: OwnerRoot): boolean {
    return this.roots.get(root.key) === root;
  }

  /** Enter Phase 1 fork child mode on `imageKey`'s guest lane via the filesystem authority lane (I7). */
  enterForkChild(
    imageKey: number,
    parentLaneId: number,
    childVfsPid: number,
    childTaskPid: number,
  ): Promise<bigint> {
    const op = this.runEnterForkChild(imageKey, parentLaneId, childVfsPid, childTaskPid);
    this.track(imageKey, op);
    return op;
  }

  private async runEnterForkChild(
    imageKey: number,
    parentLaneId: number,
    childVfsPid: number,
    childTaskPid: number,
  ): Promise<bigint> {
    const image = this.images.get(imageKey);
    if (!image || image.retired || this.faulted || !this.live(image.root)) {
      throw new ProcessError(ProcessErrno.SRCH, "process owner no longer serves this image");
    }
    if (!this.kernel) throw new ProcessError(ProcessErrno.BADF, "runtime has no filesystem kernel");
    if (image.activeForkChild || image.forkTransitioning) {
      throw new ProcessError(ProcessErrno.AGAIN, "image is already in fork child mode");
    }
    image.forkTransitioning = true;
    let fenced = false;
    let enteredChildKey: bigint | undefined;
    try {
      if (image.root.fenceForkContexts) {
        await this.requestPageForkFence(image.root.key, imageKey);
        fenced = true;
      }
      if (image.retired || this.faulted || !this.live(image.root)) {
        throw new ProcessError(ProcessErrno.SRCH, "process owner no longer serves this image");
      }
      const childContextKey = await this.kernel.forkEnterChild(
        parentLaneId,
        childVfsPid,
        childTaskPid,
      );
      enteredChildKey = childContextKey;
      if (image.retired || this.faulted || !this.live(image.root)) {
        await this.kernel.forkExitChild(parentLaneId, childContextKey, "exit").catch(() => {});
        enteredChildKey = undefined;
        throw new ProcessError(ProcessErrno.SRCH, "process owner no longer serves this image");
      }
      if (image.root.fenceForkContexts) {
        await this.requestPageForkResume(image.root.key, imageKey, {
          kind: "child",
          vfsPid: childVfsPid,
          contextKey: childContextKey,
        });
        fenced = false;
      }
      image.activeForkChild = { parentLaneId, childContextKey, childVfsPid, childTaskPid };
      return childContextKey;
    } catch (error) {
      if (enteredChildKey !== undefined) {
        await this.kernel.forkExitChild(parentLaneId, enteredChildKey, "exit").catch(() => {});
      }
      if (fenced && !image.retired && !this.faulted && this.live(image.root)) {
        await this.requestPageForkResume(image.root.key, imageKey, { kind: "parent" }).catch(
          () => {},
        );
      }
      throw error;
    } finally {
      image.forkTransitioning = false;
    }
  }

  /** Idempotently exit Phase 1 fork child mode for `imageKey` (I7). */
  exitForkChild(imageKey: number, mode: "exit" | "exec-commit"): Promise<void> {
    const op = this.runExitForkChild(imageKey, mode);
    this.track(imageKey, op);
    return op;
  }

  private async runExitForkChild(imageKey: number, mode: "exit" | "exec-commit"): Promise<void> {
    const image = this.images.get(imageKey);
    const active = image?.activeForkChild;
    if (!image || !active) return;
    image.activeForkChild = undefined;
    if (image.root.fenceForkContexts && !this.faulted) {
      await this.requestPageForkFence(image.root.key, imageKey);
    }
    await this.kernel?.forkExitChild(active.parentLaneId, active.childContextKey, mode);
    if (!image.retired && !this.faulted && this.live(image.root) && image.root.fenceForkContexts) {
      await this.requestPageForkResume(image.root.key, imageKey, { kind: "parent" });
    }
  }

  /** Closed to new claims at once; a turn already accepted finishes and its reply goes nowhere. */
  private retire(key: number): void {
    const image = this.images.get(key);
    if (image?.retired) return;
    if (image) {
      image.retired = true;
      this.clearImagePark(image, true);
    }
    this.doorbell?.delete(key);
    // Ends the image's claimed fences: their sequence state goes with the image.
    this.received.delete(key);
    this.fence.changed();
    if (image) {
      image.root.ttys.retireImage(key);
      this.notifyTtyExitIfTerminal(image);
    }
    const requests = Array.from(this.inflight.get(key) ?? []);
    const activeFork = image?.activeForkChild;
    if (image && activeFork) {
      image.activeForkChild = undefined;
      if (this.kernel) requests.push(this.retireActiveFork(image, key, activeFork));
    }
    void Promise.allSettled(requests).then(() => {
      this.images.delete(key);
      this.inflight.delete(key);
      this.postPageMessage({ type: "image-settled", key });
      if (image) this.rootUnreferenced(image.root.key);
    });
  }

  private async retireActiveFork(
    image: OwnerImage,
    key: number,
    activeFork: NonNullable<OwnerImage["activeForkChild"]>,
  ): Promise<void> {
    if (image.root.fenceForkContexts && !this.faulted) {
      await this.requestPageForkFence(image.root.key, key).catch(() => {});
    }
    await this.kernel
      ?.forkExitChild(activeFork.parentLaneId, activeFork.childContextKey, "exit")
      .catch(() => {});
  }

  private notifyTtyExitIfTerminal(image: OwnerImage): void {
    try {
      const state = directoryState(image.handle);
      if (!readOutcome(state.signals.outcome)) return;
      if (state.processKind === "thread") return;
      const logicalPid = state.processIdentity.pid;
      const sid = controlLoad(state.membership, 1);
      if (sid === logicalPid) image.root.ttys.onSessionLeaderExit(logicalPid);
      image.root.ttys.onProcessExit(logicalPid);
    } catch {
      /* Process already collected; exit cleanup already ran or root is retiring. */
    }
  }

  private async imageRequest(image: OwnerImage, copy: OwnerRequestCopy): Promise<void> {
    const lane = image.lane;
    const id = copy.id;
    let result: number;
    let replyPayload: Uint8Array | undefined;
    let isTtyOp = false;
    let emitRefused = true;
    try {
      if (this.faulted || !this.live(image.root))
        throw new ProcessError(ProcessErrno.SRCH, "process owner no longer serves this image");
      if ("errno" in copy) throw new ProcessError(copy.errno, "request body is invalid");
      const frame = decodeOwnerRequestFrame(copy.body);
      switch (frame.kind) {
        case OwnerRequestKind.SPAWN:
          result = await this.claimedSpawn(image, lane, id, frame.body);
          break;
        case OwnerRequestKind.KILL_PID:
          emitRefused = false;
          result = await this.claimedSignal(image, () =>
            serveGuestKillPid(image, frame.pid, frame.signal),
          );
          break;
        case OwnerRequestKind.KILL_JOB:
          emitRefused = false;
          result = await this.claimedSignal(image, () =>
            serveGuestKillJob(image, frame.job, frame.signal),
          );
          break;
        case OwnerRequestKind.SETPGID:
          emitRefused = false;
          result = await this.claimedGroupChange(image, () =>
            serveGuestSetpgid(image, frame.pid, frame.pgid),
          );
          break;
        case OwnerRequestKind.SETSID:
          emitRefused = false;
          result = await this.claimedGroupChange(image, () => serveGuestSetsid(image));
          break;
        case OwnerRequestKind.KILL_GROUP:
          emitRefused = false;
          result = await this.claimedSignal(image, () =>
            serveGuestKillGroup(image, frame.pgid, frame.signal),
          );
          break;
        case OwnerRequestKind.TTY_OPENPT: {
          emitRefused = false;
          isTtyOp = true;
          const desc = image.root.ttys.openPtmx(this.ttyCallerOf(image), frame.flags);
          result = 0;
          replyPayload = encodeTtyDescriptorReply(desc);
          break;
        }
        case OwnerRequestKind.TTY_OPEN_PEER: {
          emitRefused = false;
          isTtyOp = true;
          const desc = image.root.ttys.openPeerByMaster(
            this.ttyCallerOf(image),
            frame.masterEndpointId,
            frame.flags,
          );
          result = 0;
          replyPayload = encodeTtyDescriptorReply(desc);
          break;
        }
        case OwnerRequestKind.TTY_READ: {
          emitRefused = false;
          isTtyOp = true;
          const op = image.root.ttys.read(
            this.ttyCallerOf(image),
            frame.endpointId,
            frame.maxBytes,
            frame.nonBlock,
            this.ttyParkContext(image, lane, id),
          );
          if (op.kind === "parked") return;
          result = op.result;
          replyPayload = op.payload;
          break;
        }
        case OwnerRequestKind.TTY_WRITE: {
          emitRefused = false;
          isTtyOp = true;
          const op = image.root.ttys.write(
            this.ttyCallerOf(image),
            frame.endpointId,
            frame.bytes,
            frame.nonBlock,
            this.ttyParkContext(image, lane, id),
          );
          if (op.kind === "parked") return;
          result = op.result;
          break;
        }
        case OwnerRequestKind.TTY_IOCTL: {
          emitRefused = false;
          isTtyOp = true;
          const op = image.root.ttys.ioctl(
            this.ttyCallerOf(image),
            frame.endpointId,
            frame.request,
            frame.argInt,
            frame.payload,
            this.ttyParkContext(image, lane, id),
          );
          if (op.kind === "parked") return;
          result = op.result;
          replyPayload = op.payload;
          break;
        }
        case OwnerRequestKind.TTY_CLOSE:
          emitRefused = false;
          isTtyOp = true;
          this.ttyCallerOf(image);
          image.root.ttys.closeHold(image.key, frame.endpointId);
          result = 0;
          break;
        default:
          throw new ProcessError(ProcessErrno.INVAL, "unknown owner request kind");
      }
    } catch (error) {
      // A fault ends the turn with no disposition: the page drops the dead owner's messages.
      if (error instanceof OwnerFaulted) return;
      result = -spawnError(error).errno;
    }
    if (this.faulted) return;
    // Every claimed spawn (or undecodable frame that may have posted an attachment) gets one
    // disposition before DONE: a payload, or this refusal. Non-attachment ops emit neither.
    if (emitRefused && result < 0 && !this.postPageMessage({ type: "refused", key: image.key, id }))
      return;
    lane.complete(id, result, isTtyOp ? (replyPayload ?? EMPTY_TTY_REPLY) : replyPayload);
    wakeDirectory(image.handle.directory);
  }

  private isImageCurrent(image: OwnerImage): boolean {
    if (image.retired || this.faulted || !this.live(image.root)) return false;
    try {
      const state = directoryState(image.handle);
      return (
        controlLoad(state.imageAdmission) === image.generation &&
        readOutcome(state.signals.outcome) === null
      );
    } catch {
      return false;
    }
  }

  private resolveLiveTtyCaller(imageKey: number): TtyCaller | undefined {
    const image = this.images.get(imageKey);
    if (!image || !this.isImageCurrent(image)) return undefined;
    try {
      return this.ttyCallerOf(image);
    } catch {
      return undefined;
    }
  }

  private ttyCallerOf(image: OwnerImage): TtyCaller {
    if (!this.isImageCurrent(image))
      throw new ProcessError(ProcessErrno.SRCH, "image is no longer current");
    const member = readOwnerCallerMembership(image.handle);
    if (readOutcome(member.row.signals.outcome))
      throw new ProcessError(ProcessErrno.SRCH, "process has exited");
    return {
      imageKey: image.key,
      pid: image.handle.pid,
      logicalPid: member.logicalPid,
      pgid: member.pgid,
      sid: member.sid,
      uid: image.caller.uid,
      gid: image.caller.gid,
    };
  }

  private ttyParkContext(image: OwnerImage, lane: OwnerLaneView, id: number): TtyParkContext {
    return {
      onPark: () => {
        lane.park(id);
        // Wake the waiting guest so a signal that raced CLAIMED retries cancellation on PARKED.
        wakeDirectory(image.handle.directory);
      },
      isCancelled: () => this.faulted || !this.isImageCurrent(image) || !lane.isParked(id),
      tryClaim: () => !this.faulted && this.isImageCurrent(image) && lane.claimParked(id),
      complete: (result, payload) => {
        if (this.faulted) return;
        lane.complete(id, result, payload ?? EMPTY_TTY_REPLY);
        wakeDirectory(image.handle.directory);
      },
    };
  }

  private async claimedGroupChange(
    image: OwnerImage,
    run: () => GroupChangeOutcome,
  ): Promise<number> {
    const outcome = run();
    if (outcome.swept.length > 0) {
      // Wait for host reconciliation of unrelated swept jobs, without overwriting an
      // already-committed membership mutation or POSIX error with an unrelated ack failure.
      await this.claimedSignal(image, () => ({
        pids: outcome.swept,
        fatalPids: outcome.swept,
        signal: Signal.SIGKILL,
      }));
    }
    return outcome.result;
  }

  private async claimedSignal(image: OwnerImage, run: () => GuestSignalOutcome): Promise<number> {
    const outcome = run();
    if (outcome.pids.length === 0) return 0;
    const waitAck = image.root.acknowledgeSignals === true && outcome.fatalPids.length > 0;
    if (!waitAck) {
      this.postSignalNotice(image.root.key, outcome);
      return 0;
    }
    const ack = this.nextSignalAck++;
    const acknowledged = Promise.withResolvers<number>();
    this.signalAcks.set(ack, { root: image.root.key, resolve: acknowledged.resolve });
    try {
      this.postSignalNotice(image.root.key, outcome, ack);
    } catch (error) {
      this.signalAcks.delete(ack);
      throw error;
    }
    return acknowledged.promise;
  }

  private postSignalNotice(root: number, outcome: GuestSignalOutcome, ack?: number): void {
    const posted = this.postPageMessage({
      type: "signal-notice",
      root,
      pids: outcome.pids,
      fatalPids: outcome.fatalPids,
      signal: outcome.signal,
      ...(ack === undefined ? {} : { ack }),
    });
    if (!posted) throw new OwnerFaulted();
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

  private spawn(image: OwnerImage, request: unknown, source: OwnerRequestSource): Promise<number> {
    return serveSpawn(
      image,
      request,
      {
        ...(this.kernel ? { kernel: this.kernel } : {}),
        launch: (payload) => this.launch(payload),
        report: (error) => reportError(error),
        exitForkChild: (key, mode) => this.exitForkChild(key, mode),
        ...(this.barrier ? { barrier: this.barrier } : {}),
      },
      source,
    );
  }

  /** A failed post faults the owner and unwinds the turn: nothing after it may run. */
  private launch(payload: OwnerLaunchPayload): void {
    if (!this.postPageMessage({ type: "launch", payload })) throw new OwnerFaulted();
  }

  private postPageMessage(message: OwnerPageMessage): boolean {
    if (this.faulted) return false;
    try {
      this.page.postMessage(message);
      return true;
    } catch (error) {
      this.faultOwner(error);
      return false;
    }
  }

  private faultOwner(error: unknown): void {
    if (this.faulted) return;
    this.faulted = true;
    this.doorbell?.stop();
    this.tick.stop();
    this.fence.changed();
    this.releaseAllSignalAcks();
    this.releaseAllForkAcks();
    for (const image of this.images.values()) this.clearImagePark(image, true);
    for (const root of this.roots.values()) root.ttys.dispose();
    this.reportFault(error);
  }

  /** Drop the lane, then tell the page once no call holds it: the page then frees its charge. */
  private releaseKernel(kernel: LaneKernel): void {
    void kernel.stopped().then(() => {
      this.postPageMessage({ type: "kernel-released" });
    });
  }

  private reportFault(error: unknown): void {
    try {
      this.page.postMessage({ type: "fault", message: String(error) });
    } catch {
      this.reportFatalError(error);
    }
  }

  private reportFatalError(error: unknown): void {
    if (this.page.reportError) {
      this.page.reportError(error);
      return;
    }
    reportError(error);
  }
}

function encodeTtyDescriptorReply(info: TtyEndpointDescriptor): Uint8Array {
  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  view.setUint32(0, info.slot >>> 0, true);
  view.setUint32(4, info.generation >>> 0, true);
  view.setUint32(8, info.endpointId >>> 0, true);
  view.setUint32(12, info.role === "master" ? 0 : 1, true);
  return out;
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
