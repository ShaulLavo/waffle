import { Errno, VfsErrnoError } from "../errno.js";
import {
  DoorbellState,
  ERRNO_OWNER_LOST,
  LANE_TOTAL_BYTES,
  LaneState,
  MAX_ADMITTED_LANES,
  NAMESPACE_EPOCH_DISABLED,
  NAMESPACE_EPOCH_WRAP_LIMIT,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_NAMESPACE_EPOCH,
  WORD_OWNER_EPOCH,
  WORD_PIN_DESC_ID,
  WORD_STATE,
  createLaneView,
  wakeLaneWaiters,
  wakeWatchWaiters,
  type LaneView,
  PIN_DESC_NONE,
  OWNER_EPOCH_NONE,
} from "./lane-layout.js";

export interface SupervisorOptions {
  readonly maxLanes?: number;
  readonly ownerEpoch?: number;
  /** Initial 31-bit namespace epoch (positive int32; test hook for wrap testing). */
  readonly initialNamespaceEpoch?: number;
}

export interface AdmittedLane {
  readonly view: LaneView;
  readonly ownerEpoch: number;
}

/**
 * Main-thread/kernel supervisor owning the fixed 68 KiB SAB lane registry, terminal
 * owner-epoch broadcast, and single-mutator 32-bit atomic namespaceEpoch invalidation
 * (Spec Sections 9.4 & 10.1 + frozen Phase 0 transport decision).
 */
export class LaneSupervisor {
  readonly maxLanes: number;
  readonly ownerEpoch: number;

  private readonly lanes = new Map<number, LaneView>();
  private readonly authorityLanes = new Set<number>();
  private nextLaneId = 1;
  private namespaceEpoch: number;
  private terminated = false;
  private readonly terminationListeners = new Set<(reason: string) => void>();
  private readonly releaseListeners = new Set<(laneId: number, clearPin: boolean) => void>();

  constructor(options: SupervisorOptions = {}) {
    const limit = options.maxLanes ?? MAX_ADMITTED_LANES;
    if (!Number.isInteger(limit) || limit <= 0 || limit > MAX_ADMITTED_LANES) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `maxLanes must be in 1..${MAX_ADMITTED_LANES} (2 MiB RPC lane cap)`,
      );
    }
    this.maxLanes = limit;
    this.ownerEpoch = options.ownerEpoch ?? 1;
    const initEpoch = options.initialNamespaceEpoch ?? 1;
    this.namespaceEpoch =
      initEpoch > 0 && initEpoch < NAMESPACE_EPOCH_WRAP_LIMIT
        ? initEpoch
        : NAMESPACE_EPOCH_DISABLED;
  }

  get currentNamespaceEpoch(): number {
    return this.namespaceEpoch;
  }

  get isTerminated(): boolean {
    return this.terminated;
  }

  private guestLaneCount(): number {
    return this.lanes.size - this.authorityLanes.size;
  }

  /** Lazily allocate and register one fixed 68 KiB SAB lane for an admitted guest thread. */
  admitLane(): AdmittedLane {
    if (this.terminated) {
      throw new VfsErrnoError(Errno.EIO, "Owner epoch has terminated");
    }
    if (this.guestLaneCount() >= this.maxLanes) {
      throw new VfsErrnoError(Errno.ENOMEM, `RPC lane budget exhausted (${this.maxLanes} lanes)`);
    }
    const laneId = this.nextLaneId++;
    const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES);
    const view = createLaneView(laneId, sab);
    Atomics.store(view.ctrl, WORD_STATE, LaneState.IDLE);
    Atomics.store(view.ctrl, WORD_DOORBELL_STATE, DoorbellState.IDLE);
    Atomics.store(view.ctrl, WORD_OWNER_EPOCH, this.ownerEpoch);
    Atomics.store(view.ctrl, WORD_NAMESPACE_EPOCH, this.namespaceEpoch);
    Atomics.store(view.ctrl, WORD_PIN_DESC_ID, PIN_DESC_NONE);
    this.lanes.set(laneId, view);
    return { view, ownerEpoch: this.ownerEpoch };
  }

  /** Register a page-allocated 68 KiB SAB lane without clobbering any queued initial request. */
  registerExternalLane(laneId: number, sab: SharedArrayBuffer): AdmittedLane {
    if (this.terminated) {
      throw new VfsErrnoError(Errno.EIO, "Owner epoch has terminated");
    }
    if (this.authorityLanes.has(laneId)) {
      throw new VfsErrnoError(Errno.EEXIST, "Lane already attached");
    }
    // A registered lane id registers again only to re-attach its own lane (page lane ids come
    // from one allocator), so it takes no new budget slot. Each attach message carries a newly
    // cloned SharedArrayBuffer object, so object identity cannot tell the lanes apart.
    if (!this.lanes.has(laneId) && this.guestLaneCount() >= this.maxLanes) {
      throw new VfsErrnoError(Errno.ENOMEM, `RPC lane budget exhausted (${this.maxLanes} lanes)`);
    }
    if (laneId >= this.nextLaneId) this.nextLaneId = laneId + 1;
    const view = createLaneView(laneId, sab);
    Atomics.store(view.ctrl, WORD_NAMESPACE_EPOCH, this.namespaceEpoch);
    this.lanes.set(laneId, view);
    return { view, ownerEpoch: this.ownerEpoch };
  }

  /** Register a page-allocated authority lane outside the guest-only lane cap. */
  registerAuthorityLane(laneId: number, sab: SharedArrayBuffer): AdmittedLane {
    if (this.terminated) {
      throw new VfsErrnoError(Errno.EIO, "Owner epoch has terminated");
    }
    if (this.lanes.has(laneId)) {
      throw new VfsErrnoError(Errno.EEXIST, "Lane already attached");
    }
    if (laneId >= this.nextLaneId) this.nextLaneId = laneId + 1;
    const view = createLaneView(laneId, sab);
    Atomics.store(view.ctrl, WORD_NAMESPACE_EPOCH, this.namespaceEpoch);
    this.lanes.set(laneId, view);
    this.authorityLanes.add(laneId);
    return { view, ownerEpoch: this.ownerEpoch };
  }

  hasLane(laneId: number): boolean {
    return this.lanes.has(laneId);
  }

  /** Release a lane, fencing its SAB epoch and waking any blocked guest waiter. */
  releaseLane(laneId: number, options?: { readonly clearPin?: boolean }): void {
    const view = this.lanes.get(laneId);
    if (!view) return;
    const clearPin = options?.clearPin ?? true;
    this.lanes.delete(laneId);
    this.authorityLanes.delete(laneId);
    Atomics.store(view.ctrl, WORD_NAMESPACE_EPOCH, NAMESPACE_EPOCH_DISABLED);
    Atomics.store(view.ctrl, WORD_OWNER_EPOCH, OWNER_EPOCH_NONE);
    if (clearPin) Atomics.store(view.ctrl, WORD_PIN_DESC_ID, PIN_DESC_NONE);
    Atomics.store(view.ctrl, WORD_ERRNO, ERRNO_OWNER_LOST);
    Atomics.store(view.ctrl, WORD_STATE, LaneState.OWNER_LOST);
    wakeLaneWaiters(view.ctrl);
    for (const listener of this.releaseListeners) {
      listener(laneId, clearPin);
    }
  }

  onLaneReleased(listener: (laneId: number, clearPin: boolean) => void): () => void {
    this.releaseListeners.add(listener);
    return () => {
      this.releaseListeners.delete(listener);
    };
  }

  /**
   * Single-mutator invalidation: atomically advances namespaceEpoch and publishes it to
   * every active lane's control header. If the 31-bit epoch reaches NAMESPACE_EPOCH_WRAP_LIMIT,
   * transitions permanently to sentinel 0 (always-miss) for this owner epoch so wrap can never alias.
   */
  bumpNamespaceEpoch(): number {
    if (this.namespaceEpoch !== NAMESPACE_EPOCH_DISABLED) {
      const next = this.namespaceEpoch + 1;
      this.namespaceEpoch = next >= NAMESPACE_EPOCH_WRAP_LIMIT ? NAMESPACE_EPOCH_DISABLED : next;
    }
    for (const lane of this.lanes.values()) {
      Atomics.store(lane.ctrl, WORD_NAMESPACE_EPOCH, this.namespaceEpoch);
    }
    return this.namespaceEpoch;
  }

  onTerminate(listener: (reason: string) => void): () => void {
    this.terminationListeners.add(listener);
    return () => {
      this.terminationListeners.delete(listener);
    };
  }

  /**
   * Terminal owner failure / shutdown (Spec Section 9.4):
   * Atomically closes WORD_OWNER_EPOCH = 0, sets WORD_STATE = OWNER_LOST, and notifies
   * every registered lane's wait-sequence word so blocked guests wake immediately.
   */
  terminateOwner(reason = "Owner terminated"): void {
    if (this.terminated) return;
    this.terminated = true;
    this.namespaceEpoch = NAMESPACE_EPOCH_DISABLED;
    for (const lane of this.lanes.values()) {
      Atomics.store(lane.ctrl, WORD_NAMESPACE_EPOCH, NAMESPACE_EPOCH_DISABLED);
      Atomics.store(lane.ctrl, WORD_OWNER_EPOCH, OWNER_EPOCH_NONE);
      Atomics.store(lane.ctrl, WORD_PIN_DESC_ID, PIN_DESC_NONE);
      Atomics.store(lane.ctrl, WORD_ERRNO, ERRNO_OWNER_LOST);
      Atomics.store(lane.ctrl, WORD_STATE, LaneState.OWNER_LOST);
      wakeLaneWaiters(lane.ctrl);
      wakeWatchWaiters(lane.ctrl);
    }
    for (const listener of this.terminationListeners) {
      listener(reason);
    }
  }
}
