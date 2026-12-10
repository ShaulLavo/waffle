import { FilesystemError } from "../../core/filesystem.js";
import type { RuntimeReservations } from "../../memory/reservations.js";
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js";
import { VfsOwnerLostError } from "../transport/lane-layout.js";
import { isAmbiguousWorkerSend, LaneAdmission, type VfsWorkerHostClient } from "./host-client.js";
import { ReplySendError } from "./protocol.js";
import {
  initializeLane,
  wakeVfsLaneLost,
  type LaneAllocator,
  type VfsIdentity,
} from "../runtime-bridge.js";
import { runStopListenerSafe } from "./host-write-queue.js";

/** True when an attach rejection proves the kernel never mapped the refused park hold. */
export function isCleanAttachRefusal(error: unknown, unavailable: boolean): boolean {
  if (unavailable) return false;
  if (error instanceof VfsOwnerLostError || error instanceof ReplySendError) return false;
  return !isAmbiguousWorkerSend(error);
}

export interface ParkHoldHandle {
  readonly sab: SharedArrayBuffer;
  release(): void;
  unproven(): void;
  expose(): void;
}

export interface AuthoritySpawnLane {
  readonly laneId: number;
  readonly sab: SharedArrayBuffer;
  readonly ownerEpoch: number;
  readonly port: MessagePort;
}

interface LaneParkEntry {
  readonly laneId: number;
  readonly context: number;
  readonly view: Int32Array;
  readonly hold: ParkHoldHandle;
}

/** Tracks per-lane 4-byte park word holds and owner-loss listeners for `SharedFilesystem`. */
export class SharedFsParkRegistry {
  private readonly laneParks = new Map<number, LaneParkEntry>();
  private readonly retainedParks = new Set<LaneParkEntry>();
  private readonly ownerLostListeners = new Set<() => void>();
  private readonly stopListeners = new Set<() => void>();

  viewFor(laneId: number): Int32Array | undefined {
    return this.laneParks.get(laneId)?.view;
  }

  holdFor(laneId: number): ParkHoldHandle | undefined {
    return this.laneParks.get(laneId)?.hold;
  }

  contextFor(laneId: number): number | undefined {
    return this.laneParks.get(laneId)?.context;
  }

  private allEntries(): LaneParkEntry[] {
    return Array.from(this.laneParks.values()).concat(Array.from(this.retainedParks));
  }

  exposeAll(): void {
    for (const park of this.allEntries()) park.hold.expose();
  }

  exposeProcess(context: number): void {
    for (const park of this.allEntries()) {
      if (park.context === context) park.hold.expose();
    }
  }

  postingPark(
    context: number,
    laneId: number,
    park: ParkHoldHandle | undefined,
    accepting: boolean,
    exposed: boolean,
  ): { readonly sab: SharedArrayBuffer | undefined; readonly replaced: LaneParkEntry | undefined } {
    const previous = this.laneParks.get(laneId);
    if (!park) {
      if (previous) {
        this.laneParks.delete(laneId);
        this.retainedParks.add(previous);
      }
      return { sab: undefined, replaced: previous };
    }
    if (!accepting) {
      park.release();
      return { sab: undefined, replaced: undefined };
    }
    if (exposed) park.expose();
    if (previous) this.retainedParks.add(previous);
    this.laneParks.set(laneId, { laneId, context, view: new Int32Array(park.sab), hold: park });
    return { sab: park.sab, replaced: previous };
  }

  releaseReplaced(entry: LaneParkEntry | undefined): void {
    if (!entry || !this.retainedParks.delete(entry)) return;
    entry.hold.release();
  }

  releaseForLane(laneId: number, hold?: ParkHoldHandle): void {
    const entry = this.laneParks.get(laneId);
    if (entry && (hold === undefined || entry.hold === hold)) {
      this.laneParks.delete(laneId);
      entry.hold.release();
      if (hold !== undefined) return;
    }
    for (const retained of Array.from(this.retainedParks)) {
      if (hold !== undefined ? retained.hold !== hold : retained.laneId !== laneId) continue;
      this.retainedParks.delete(retained);
      retained.hold.release();
      if (hold !== undefined) return;
    }
  }

  /** Settle replaced/new park holds for an async guest-lane attach or refusal. */
  bindGuestAttach(
    attach: Promise<unknown>,
    laneId: number,
    park: ParkHoldHandle | undefined,
    replaced: LaneParkEntry | undefined,
    onRefused: (error: unknown) => boolean,
  ): void {
    void attach.then(
      () => this.releaseReplaced(replaced),
      (error: unknown) => {
        if (onRefused(error) && park) this.releaseForLane(laneId, park);
      },
    );
  }

  /** Settle a sibling lane's park hold if its async attach is cleanly refused. */
  bindSiblingAttach(
    attach: Promise<unknown>,
    laneId: number,
    park: ParkHoldHandle | undefined,
    onRefused: (error: unknown) => boolean,
  ): void {
    void attach.catch((error: unknown) => {
      if (onRefused(error) && park) this.releaseForLane(laneId, park);
    });
  }

  releaseForContext(context: number): void {
    for (const [laneId, entry] of Array.from(this.laneParks.entries())) {
      if (entry.context !== context) continue;
      this.laneParks.delete(laneId);
      entry.hold.release();
    }
    for (const entry of Array.from(this.retainedParks)) {
      if (entry.context !== context) continue;
      this.retainedParks.delete(entry);
      entry.hold.release();
    }
  }

  releaseAll(): void {
    const entries = this.allEntries();
    this.laneParks.clear();
    this.retainedParks.clear();
    for (const entry of entries) entry.hold.release();
  }

  markAllUnproven(): void {
    const entries = this.allEntries();
    this.laneParks.clear();
    this.retainedParks.clear();
    for (const entry of entries) entry.hold.unproven();
  }

  /** Attach kernel exit proof settlement to `proof`: releases parks on proof, marks permanent debt on failure. */
  bindKernelExit(proof: Promise<void>, onProven: () => void): Promise<void> {
    return proof.then(onProven, (error: unknown) => {
      this.markAllUnproven();
      throw error;
    });
  }

  wakeLane(laneId: number): void {
    const entry = this.laneParks.get(laneId);
    if (entry) {
      Atomics.add(entry.view, 0, 1);
      Atomics.notify(entry.view, 0);
    }
    for (const retained of this.retainedParks) {
      if (retained.laneId !== laneId) continue;
      Atomics.add(retained.view, 0, 1);
      Atomics.notify(retained.view, 0);
    }
  }

  wakeAllAndNotifyLost(): void {
    for (const park of this.allEntries()) {
      Atomics.add(park.view, 0, 1);
      Atomics.notify(park.view, 0);
    }
    for (const listener of Array.from(this.ownerLostListeners)) runStopListenerSafe(listener);
  }

  onOwnerLost(ownershipLost: boolean, listener: () => void): () => void {
    if (ownershipLost) {
      runStopListenerSafe(listener);
      return () => {};
    }
    this.ownerLostListeners.add(listener);
    return () => {
      this.ownerLostListeners.delete(listener);
    };
  }

  onKernelStopped(kernelStopped: boolean, listener: () => void): () => boolean {
    if (kernelStopped) {
      runStopListenerSafe(listener);
      return () => false;
    }
    this.stopListeners.add(listener);
    return () => this.stopListeners.delete(listener);
  }

  notifyKernelExited(): void {
    const listeners = Array.from(this.stopListeners);
    this.stopListeners.clear();
    for (const listener of listeners) runStopListenerSafe(listener);
  }
}

interface AuthorityLane {
  readonly laneId: number;
  readonly sab: SharedArrayBuffer;
  admission?: Promise<LaneAdmission>;
  fence?: Promise<boolean>;
  ownerDone: boolean;
  kernelDone: boolean;
}

export interface AuthorityLaneHost {
  readonly allocator: SharedArrayBuffer;
  readonly ownerEpoch: number;
  readonly host: VfsWorkerHostClient;
  readonly embedderKernel: boolean;
  readonly reservations: RuntimeReservations | undefined;
  readonly allocateAuthorityLane: LaneAllocator | undefined;
  readonly releaseAuthorityLane: ((sab: SharedArrayBuffer) => void) | undefined;
  isSealed(): boolean;
  isOwnershipLost(): boolean;
  isLanesHandedOut(): boolean;
  isKernelStopped(): boolean;
  track<T>(pending: Promise<T>): Promise<T>;
  onKernelStopped(listener: () => void): () => boolean;
}

/** Manages ProcessOwner authority lanes attached to the VFS kernel Worker. */
export class AuthorityLanePool {
  private readonly lanes = new Map<number, AuthorityLane>();

  constructor(private readonly deps: AuthorityLaneHost) {}

  get size(): number {
    return this.lanes.size;
  }

  has(laneId: number): boolean {
    return this.lanes.has(laneId);
  }

  get(laneId: number): AuthorityLane | undefined {
    return this.lanes.get(laneId);
  }

  keys(): IterableIterator<number> {
    return this.lanes.keys();
  }

  values(): IterableIterator<AuthorityLane> {
    return this.lanes.values();
  }

  exposeAll(): void {
    for (const lane of this.lanes.values()) this.deps.reservations?.expose(lane.sab);
  }

  wakeAllLost(): void {
    for (const lane of this.lanes.values()) wakeVfsLaneLost(lane);
  }

  onKernelExited(): void {
    for (const lane of Array.from(this.lanes.values())) {
      lane.kernelDone = true;
      this.retire(lane);
    }
  }

  open(stopped: () => void): AuthoritySpawnLane {
    if (this.deps.isSealed()) throw new FilesystemError(11, "Filesystem is disposed");
    const laneId = Atomics.add(new Int32Array(this.deps.allocator), 0, 1);
    const sab = initializeLane(this.deps.allocateAuthorityLane, this.deps.ownerEpoch);
    const channel = new MessageChannelConstructor();
    const unlisten = this.deps.onKernelStopped(stopped);
    const lane: AuthorityLane = { laneId, sab, ownerDone: false, kernelDone: false };
    const postedToEmbedder = this.deps.embedderKernel && this.deps.host.accepting;
    lane.admission = this.deps
      .track(this.deps.host.attachAuthorityLane(laneId, sab, channel.port1))
      .then((admission) => {
        if (admission === LaneAdmission.admitted) return admission;
        wakeVfsLaneLost({ sab });
        if (admission === LaneAdmission.lost) return admission;
        if (unlisten()) runStopListenerSafe(stopped);
        lane.kernelDone = true;
        this.retire(lane);
        return admission;
      });
    this.lanes.set(laneId, lane);
    if (this.deps.isLanesHandedOut() || postedToEmbedder) this.deps.reservations?.expose(sab);
    if (this.deps.isOwnershipLost()) wakeVfsLaneLost({ sab });
    return { laneId, sab, ownerEpoch: this.deps.ownerEpoch, port: channel.port2 };
  }

  async fence(laneId: number): Promise<boolean> {
    const lane = this.lanes.get(laneId);
    if (!lane) return this.deps.isKernelStopped();
    if (lane.kernelDone || this.deps.isKernelStopped()) return true;
    return (lane.fence ??= this.runFence(lane));
  }

  private async runFence(lane: AuthorityLane): Promise<boolean> {
    const admission = await lane.admission;
    if (lane.kernelDone || this.deps.isKernelStopped()) return true;
    if (admission !== LaneAdmission.admitted) return false;
    try {
      await this.deps.track(this.deps.host.fenceSpawnLane(lane.laneId));
    } catch {
      return lane.kernelDone || this.deps.isKernelStopped();
    }
    lane.kernelDone = true;
    this.retire(lane);
    return true;
  }

  release(laneId: number): void {
    const lane = this.lanes.get(laneId);
    if (!lane) return;
    lane.ownerDone = true;
    this.retire(lane);
  }

  private retire(lane: AuthorityLane): void {
    if (!lane.ownerDone || !lane.kernelDone) return;
    this.lanes.delete(lane.laneId);
    this.deps.releaseAuthorityLane?.(lane.sab);
  }
}

/** Tracks sibling (thread) VFS lanes per process id for `SharedFilesystem`. */
export class SiblingLaneMap {
  private readonly byContext = new Map<number, Map<number, VfsIdentity>>();

  get size(): number {
    return this.byContext.size;
  }

  add(context: number, sibling: VfsIdentity): void {
    let lanes = this.byContext.get(context);
    if (!lanes) {
      lanes = new Map();
      this.byContext.set(context, lanes);
    }
    lanes.set(sibling.laneId, sibling);
  }

  forget(sibling: Pick<VfsIdentity, "contextKey" | "laneId">): VfsIdentity | undefined {
    const lanes = this.byContext.get(sibling.contextKey);
    const retained = lanes?.get(sibling.laneId);
    lanes?.delete(sibling.laneId);
    if (lanes?.size === 0) this.byContext.delete(sibling.contextKey);
    return retained;
  }

  takeAll(context: number, parks: SharedFsParkRegistry): VfsIdentity[] {
    const lanes = this.byContext.get(context);
    this.byContext.delete(context);
    const taken = Array.from(lanes?.values() ?? []);
    for (const sibling of taken) wakeVfsLaneLost(sibling, parks.viewFor(sibling.laneId));
    return taken;
  }

  wakeContext(context: number, parks: SharedFsParkRegistry): void {
    for (const sibling of this.byContext.get(context)?.values() ?? []) {
      wakeVfsLaneLost(sibling, parks.viewFor(sibling.laneId));
    }
  }

  wakeAllLost(): void {
    for (const lanes of this.byContext.values()) {
      for (const sibling of lanes.values()) wakeVfsLaneLost(sibling);
    }
  }

  contextFor(laneId: number): number | undefined {
    for (const lanes of this.byContext.values()) {
      const sibling = lanes.get(laneId);
      if (sibling) return sibling.contextKey;
    }
    return undefined;
  }

  clear(): void {
    this.byContext.clear();
  }
}

/** Bounds how long the kernel may go silent while disposal waits on it. */
export class ShutdownDeadlineTracker {
  private timer: ReturnType<typeof setTimeout> | undefined;
  loss: VfsOwnerLostError | undefined;

  constructor(private readonly timeoutMs: number) {}

  arm(canArm: boolean, onTimeout: (loss: VfsOwnerLostError) => void): void {
    if (this.timer !== undefined || !canArm) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.loss = new VfsOwnerLostError(
        `VFS kernel answered nothing for ${this.timeoutMs} ms while disposal waited on it, ` +
          "so the page stops it; writes it had not synced may be lost",
      );
      onTimeout(this.loss);
    }, this.timeoutMs);
  }

  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  unstoppedAfterLoss(stop: unknown): unknown {
    if (!this.loss) return stop;
    return new AggregateError(
      [this.loss, stop],
      "VFS kernel was failed as lost during disposal and could not be stopped; the page stays reserved",
    );
  }
}
