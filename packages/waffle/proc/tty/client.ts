import {
  requireBootstrapClaim,
  type BootstrapClaimed,
} from "../../core/control/bootstrap-claim.ts";
import type { TtyDeviceIdentity } from "../../core/filesystem.js";
import { EINTR } from "../../core/control/errno.ts";
import { ProcessErrno, ProcessError } from "../../core/control/errors.ts";
import { type ControlCells, controlLoad } from "../control.js";
import {
  atomicsLoad,
  atomicsWait,
  Int32ArrayConstructor,
  isSharedArrayBuffer,
  sharedArrayBufferByteLength,
} from "../intrinsics.ts";
import {
  SIGNAL_BLOCKED,
  SignalDisposition,
  signalPending,
  type SignalTransport,
} from "../signals.js";
import { Signal } from "../types.js";
import type { WorkerProcessOwner, WorkerProcessTransport } from "../worker-client.js";
import { createOwnerTtyTransport, type OwnerTtyRequestReply } from "./endpoint.js";
import { TTY_TABLE_BYTES, TtyTableView } from "./table.js";

/** Minimal structural surface of `OwnerRequestLane` used by guest TTY requests. */
interface TtyRequestLane {
  checkIdle(): void;
  publish(body: Uint8Array): number;
  result(id: number): number | undefined;
  reply(id: number): Uint8Array;
  cancel(id: number): boolean;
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

export interface OwnerTtyLaneContext {
  readonly owner: WorkerProcessOwner;
  readonly lane: TtyRequestLane;
  readonly admission: ControlCells;
  readonly generation: number;
  readonly wake: Int32Array;
  readonly signals: SignalTransport | (() => SignalTransport);
  checkAlive(): void;
}

function ownerFaulted(fault: SharedArrayBuffer): boolean {
  return atomicsLoad(new Int32ArrayConstructor(fault), 0) !== 0;
}

function tryCancelPendingOrParked(
  lane: TtyRequestLane,
  id: number,
): OwnerTtyRequestReply | "cancelled" | undefined {
  if (lane.cancel(id)) return "cancelled";
  const completed = lane.result(id);
  return completed !== undefined ? { result: completed, payload: lane.reply(id) } : undefined;
}

/**
 * Execute one synchronous TTY request over the image's `OwnerRequestLane`.
 * When `interruptible` is true and a signal arrives while `PENDING` or `PARKED`:
 * - If `lane.cancel(id)` wins the CAS, throws `EINTR` without any owner queue mutation.
 * - If `lane.cancel(id)` observes `CLAIMED`, waits for the owner's `park()` or `complete()`
 *   wake: if the owner parked, retries cancellation on the next pass; if it completed, returns
 *   the committed reply so no read is ever lost.
 */
export function runOwnerTtyLaneBlocking(
  ctx: OwnerTtyLaneContext,
  body: Uint8Array,
  interruptible: boolean,
): OwnerTtyRequestReply {
  if (ownerFaulted(ctx.owner.fault)) throw new ProcessError(29, "process owner has faulted");
  if (controlLoad(ctx.admission) !== ctx.generation)
    throw new ProcessError(ProcessErrno.SRCH, "image is no longer current");
  ctx.lane.checkIdle();
  const id = ctx.lane.publish(body);
  let cancelled = false;
  try {
    for (;;) {
      const sequence = atomicsLoad(ctx.wake, 0);
      const result = ctx.lane.result(id);
      if (result !== undefined) return { result, payload: ctx.lane.reply(id) };
      if (ownerFaulted(ctx.owner.fault)) throw new ProcessError(29, "process owner has faulted");
      if (controlLoad(ctx.admission) !== ctx.generation)
        throw new ProcessError(ProcessErrno.SRCH, "image is no longer current");
      ctx.checkAlive();
      const activeSignals = typeof ctx.signals === "function" ? ctx.signals() : ctx.signals;
      const outcome =
        interruptible && signalPending(activeSignals)
          ? tryCancelPendingOrParked(ctx.lane, id)
          : undefined;
      if (outcome === "cancelled") {
        cancelled = true;
        throw new ProcessError(EINTR, "TTY operation interrupted");
      }
      if (outcome) return outcome;
      atomicsWait(ctx.wake, 0, sequence);
    }
  } catch (error) {
    if (!cancelled && ctx.lane.result(id) === undefined) ctx.lane.cancel(id);
    throw error;
  }
}

export type OwnerTtyClientTransport = ReturnType<typeof createOwnerTtyTransport>;

function isSigttouIgnoredOrBlocked(signals: SignalTransport): boolean {
  const cell = controlLoad(signals.signalState, Signal.SIGTTOU);
  return (cell & 3) === SignalDisposition.IGNORE || (cell & SIGNAL_BLOCKED) !== 0;
}

function createWorkerTtyClientTransport(
  tableBuffer: SharedArrayBuffer,
  context: () => OwnerTtyLaneContext,
  allocateShared?: (bytes: number) => SharedArrayBuffer,
  isSigttouSuppressed?: () => boolean,
): OwnerTtyClientTransport {
  const table = new TtyTableView(tableBuffer);
  return createOwnerTtyTransport(
    table,
    (body, interruptible) => runOwnerTtyLaneBlocking(context(), body, interruptible),
    allocateShared,
    isSigttouSuppressed,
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
  allocateShared?: (bytes: number) => SharedArrayBuffer,
): OwnerTtyClientTransport {
  return createWorkerTtyClientTransport(
    workerProcessTtyTable(transport),
    () => {
      const lane = getLane();
      if (!owner || !lane)
        throw new ProcessError(ProcessErrno.NOTSUP, "process has no process owner");
      return {
        owner,
        lane,
        admission,
        generation: transport.generation,
        wake,
        signals: getSignals,
        checkAlive,
      };
    },
    allocateShared,
    () => isSigttouIgnoredOrBlocked(getSignals()),
  );
}

export function openWorkerTtyDevice(
  tty: OwnerTtyClientTransport,
  device: TtyDeviceIdentity,
  flags: number,
) {
  if (device.kind === "ptmx") return tty.openpt(flags);
  if (device.kind === "tty") return tty.openCtty(flags);
  return tty.openSlave(device.slot, device.generation, flags);
}
