import {
  requireBootstrapClaim,
  type BootstrapClaimed,
} from "../../core/control/bootstrap-claim.ts";
import { TtyDeviceKind, type TtyDeviceIdentity } from "../../core/filesystem.js";
import { EINTR } from "../../core/control/errno.ts";
import { ProcessErrno, ProcessError } from "../../core/control/errors.ts";
import { type ControlCells, controlLoad, isOwnerFaulted } from "../control.js";
import {
  atomicsLoad,
  atomicsWait,
  isSharedArrayBuffer,
  sharedArrayBufferByteLength,
  typedArrayBuffer,
  typedArrayByteOffset,
} from "../intrinsics.ts";
import {
  isJobStopped,
  processKillPending,
  publishSignal,
  SIGNAL_BLOCKED,
  SignalDisposition,
  signalPending,
  type SignalTransport,
} from "../signals.js";
import { Signal } from "../types.js";
import type { WorkerProcessOwner, WorkerProcessTransport } from "../worker-client.js";
import {
  createOwnerTtyTransport,
  type ChildTtySignalSnapshot,
  type OwnerTtyRequestReply,
} from "./endpoint.js";
import {
  TTY_FORK_CHILD_SIGTTIN,
  TTY_FORK_CHILD_SIGTTOU,
  TTY_JOB_CONTROL_RETRY,
  TTY_TABLE_BYTES,
  TtyTableView,
} from "./table.js";

/** Minimal structural surface of `OwnerRequestLane` used by guest TTY requests. */
interface TtyRequestLane {
  checkIdle(): void;
  publish(body: Uint8Array): number;
  result(id: number): number | undefined;
  reply(id: number): Uint8Array;
  cancel(id: number): boolean;
  cancelParked(id: number): boolean;
}

/** Read the admitted root's shared `TtyTable` buffer from a claimed bootstrap transport. */
export function workerProcessTtyTable(transport: WorkerProcessTransport): SharedArrayBuffer {
  requireBootstrapClaim(transport);
  const data = transport.data;
  if (!data || typeof data !== "object" || !("ttyTable" in data))
    throw new TypeError("Worker bootstrap requires the admitted root TTY table");
  const handle = data.ttyTable;
  if (!handle || typeof handle !== "object" || !("buffer" in handle))
    throw new TypeError("Invalid admitted TTY table");
  requireBootstrapClaim(handle as BootstrapClaimed);
  const buffer = handle.buffer;
  if (!isSharedArrayBuffer(buffer) || sharedArrayBufferByteLength(buffer) < TTY_TABLE_BYTES)
    throw new TypeError("Invalid admitted TTY table");
  return buffer;
}

/**
 * Which signals end a blocked terminal wait on a lane, fixed when the lane's transport is built.
 */
export const TtySignalClaim = {
  /** The process's main thread: a pending catchable signal interrupts the wait with `EINTR`. */
  MAIN: "main",
  /**
   * Another thread of the process, which takes no catchable signal: only process-wide work (a
   * kill, a stop and its continue, an exec's quiesce) ends or parks the wait, and a pending
   * catchable signal stays for the main thread.
   */
  PROCESS_WIDE: "process-wide",
} as const;
export type TtySignalClaim = (typeof TtySignalClaim)[keyof typeof TtySignalClaim];

export interface OwnerTtyLaneContext {
  readonly owner: WorkerProcessOwner;
  readonly signalClaim: TtySignalClaim;
  readonly lane: TtyRequestLane;
  readonly admission: ControlCells;
  readonly generation: number;
  readonly wake: Int32Array;
  readonly signals: SignalTransport | (() => SignalTransport);
  /** Physical image's SignalTransport carrying the real `jobStop` cell (distinct from child view during Phase 1 fork). */
  readonly physicalSignals?: SignalTransport;
  /** Checks terminal outcome / revocation / abort ONLY; never parks while lane is active. */
  checkAlive(): void;
  /** Parks on job-stop ONLY when the lane is idle (before publish, after cancel, or after reply). */
  parkIfStopped?(): void;
}

function tryCancelRequest(
  lane: TtyRequestLane,
  id: number,
  parkedOnly: boolean,
): OwnerTtyRequestReply | "cancelled" | undefined {
  const won = parkedOnly ? lane.cancelParked(id) : lane.cancel(id);
  if (won) return "cancelled";
  const completed = lane.result(id);
  return completed !== undefined ? { result: completed, payload: lane.reply(id) } : undefined;
}

function checkOwnerLaneBounds(ctx: OwnerTtyLaneContext): void {
  if (isOwnerFaulted(ctx.owner.fault)) throw new ProcessError(29, "process owner has faulted");
  if (controlLoad(ctx.admission) !== ctx.generation)
    throw new ProcessError(ProcessErrno.SRCH, "image is no longer current");
}

function checkOwnerLaneReady(ctx: OwnerTtyLaneContext): void {
  checkOwnerLaneBounds(ctx);
  ctx.checkAlive();
}

function resolveSignals(signals: OwnerTtyLaneContext["signals"]): SignalTransport {
  return typeof signals === "function" ? signals() : signals;
}

/** Whether a signal this lane observes interrupts its wait (`OwnerTtyLaneContext.signalClaim`). */
function interruptPending(ctx: OwnerTtyLaneContext, signals: SignalTransport): boolean {
  if (ctx.signalClaim === TtySignalClaim.MAIN) return signalPending(signals);
  return processKillPending(signals);
}

function parkAndCheckInterrupt(ctx: OwnerTtyLaneContext): void {
  ctx.checkAlive();
  ctx.parkIfStopped?.();
  ctx.checkAlive();
  if (interruptPending(ctx, resolveSignals(ctx.signals)))
    throw new ProcessError(EINTR, "TTY operation interrupted");
}

function pollInterruptibleCancel(
  ctx: OwnerTtyLaneContext,
  id: number,
): OwnerTtyRequestReply | "retry" | "eintr" | undefined {
  const activeSignals = resolveSignals(ctx.signals);
  if (isJobStopped(ctx.physicalSignals ?? activeSignals)) {
    const stopOutcome = tryCancelRequest(ctx.lane, id, true);
    if (stopOutcome === "cancelled") return "retry";
    return stopOutcome;
  }
  if (!interruptPending(ctx, activeSignals)) return undefined;
  const sigOutcome = tryCancelRequest(ctx.lane, id, false);
  if (sigOutcome === "cancelled") return "eintr";
  return sigOutcome;
}

function pollTtyLaneLoop(
  ctx: OwnerTtyLaneContext,
  id: number,
  interruptible: boolean,
  onCancelled: () => void,
): OwnerTtyRequestReply | "retry" {
  for (;;) {
    const sequence = atomicsLoad(ctx.wake, 0);
    const result = ctx.lane.result(id);
    if (result !== undefined) return { result, payload: ctx.lane.reply(id) };
    checkOwnerLaneReady(ctx);
    const cancelOutcome = interruptible ? pollInterruptibleCancel(ctx, id) : undefined;
    if (cancelOutcome === "retry") {
      onCancelled();
      return "retry";
    }
    if (cancelOutcome === "eintr") {
      onCancelled();
      throw new ProcessError(EINTR, "TTY operation interrupted");
    }
    if (cancelOutcome) return cancelOutcome;
    atomicsWait(ctx.wake, 0, sequence);
  }
}

function awaitOneTtyLaneTurn(
  ctx: OwnerTtyLaneContext,
  id: number,
  interruptible: boolean,
): OwnerTtyRequestReply | "retry" {
  let cancelled = false;
  try {
    return pollTtyLaneLoop(ctx, id, interruptible, () => {
      cancelled = true;
    });
  } catch (error) {
    if (!cancelled && ctx.lane.result(id) === undefined) ctx.lane.cancel(id);
    throw error;
  }
}

/**
 * Execute one synchronous TTY request over the image's `OwnerRequestLane`.
 * - Separates fatal checks (`checkAlive`) from job-stop parking (`parkIfStopped`), never parking
 *   while an uncancelled request occupies the lane.
 * - On job stop while `PARKED`, cancels only `PARKED -> CANCELLED` (leaving unclaimed `PENDING`
 *   requests for the owner to claim and answer `TTY_JOB_CONTROL_RETRY` so caller identity is
 *   tracked in `stoppedTtyWaiters`), parks until `SIGCONT`, and retries unless a caught signal
 *   is deliverable (in which case throws `EINTR`).
 */
export function runOwnerTtyLaneBlocking(
  ctx: OwnerTtyLaneContext,
  body: Uint8Array,
  interruptible: boolean,
): OwnerTtyRequestReply {
  for (;;) {
    if (interruptible) {
      checkOwnerLaneReady(ctx);
      ctx.parkIfStopped?.();
      checkOwnerLaneReady(ctx);
    } else {
      checkOwnerLaneBounds(ctx);
    }
    ctx.lane.checkIdle();
    const id = ctx.lane.publish(body);
    const turn = awaitOneTtyLaneTurn(ctx, id, interruptible);
    if (turn === "retry") {
      parkAndCheckInterrupt(ctx);
      continue;
    }
    if (turn.result === TTY_JOB_CONTROL_RETRY) {
      parkAndCheckInterrupt(ctx);
      continue;
    }
    if (turn.result === TTY_FORK_CHILD_SIGTTIN || turn.result === TTY_FORK_CHILD_SIGTTOU) {
      const sig = turn.result === TTY_FORK_CHILD_SIGTTIN ? Signal.SIGTTIN : Signal.SIGTTOU;
      publishSignal(resolveSignals(ctx.signals).signalState, sig);
      throw new ProcessError(EINTR, "TTY operation interrupted");
    }
    return turn;
  }
}

export type OwnerTtyClientTransport = ReturnType<typeof createOwnerTtyTransport>;

function snapshotChildTtySignals(signals: SignalTransport): ChildTtySignalSnapshot {
  const inCell = controlLoad(signals.signalState, Signal.SIGTTIN);
  const outCell = controlLoad(signals.signalState, Signal.SIGTTOU);
  const inBlocked = (inCell & SIGNAL_BLOCKED) !== 0;
  const outBlocked = (outCell & SIGNAL_BLOCKED) !== 0;
  const inDisp = inCell & 3;
  const outDisp = outCell & 3;
  return {
    sigttinSuppressed: inDisp === SignalDisposition.IGNORE || inBlocked,
    sigttinHandled: inDisp === SignalDisposition.HANDLE && !inBlocked,
    sigttouSuppressed: outDisp === SignalDisposition.IGNORE || outBlocked,
    sigttouHandled: outDisp === SignalDisposition.HANDLE && !outBlocked,
  };
}

function sameWake(left: Int32Array | undefined, right: Int32Array | undefined): boolean {
  if (!left || !right) return false;
  return (
    typedArrayBuffer(left) === typedArrayBuffer(right) &&
    typedArrayByteOffset(left) === typedArrayByteOffset(right)
  );
}

function createWorkerTtyClientTransport(
  tableBuffer: SharedArrayBuffer,
  context: () => OwnerTtyLaneContext,
  allocateShared?: (bytes: number) => SharedArrayBuffer,
  childSignalState?: () => ChildTtySignalSnapshot,
  isCoveredWake?: (wake: Int32Array) => boolean,
): OwnerTtyClientTransport {
  const table = new TtyTableView(tableBuffer);
  return createOwnerTtyTransport(
    table,
    (body, interruptible) => runOwnerTtyLaneBlocking(context(), body, interruptible),
    allocateShared,
    childSignalState,
    isCoveredWake,
  );
}

export function bindWorkerTtyTransport(
  transport: WorkerProcessTransport,
  owner: WorkerProcessOwner | undefined,
  getLane: () => TtyRequestLane | undefined,
  admission: ControlCells,
  wake: Int32Array,
  getSignals: () => SignalTransport,
  checkAlive: () => void,
  signalClaim: TtySignalClaim,
  allocateShared?: (bytes: number) => SharedArrayBuffer,
  parkIfStopped?: () => void,
  physicalSignals?: SignalTransport,
  park?: Int32Array,
): OwnerTtyClientTransport {
  const laneWake = park ?? wake;
  return createWorkerTtyClientTransport(
    workerProcessTtyTable(transport),
    () => {
      const lane = getLane();
      if (!owner || !lane)
        throw new ProcessError(ProcessErrno.NOTSUP, "process has no process owner");
      return {
        owner,
        signalClaim,
        lane,
        admission,
        generation: transport.generation,
        wake: laneWake,
        signals: getSignals,
        ...(physicalSignals ? { physicalSignals } : {}),
        checkAlive,
        ...(parkIfStopped ? { parkIfStopped } : {}),
      };
    },
    allocateShared,
    () => snapshotChildTtySignals(getSignals()),
    (candidate) => sameWake(candidate, wake) || sameWake(candidate, park),
  );
}

export function openWorkerTtyDevice(
  tty: OwnerTtyClientTransport,
  device: TtyDeviceIdentity,
  flags: number,
) {
  if (device.kind === TtyDeviceKind.PTMX) return tty.openpt(flags);
  if (device.kind === TtyDeviceKind.TTY) return tty.openCtty(flags);
  return tty.openSlave(device.slot, device.generation, flags);
}
