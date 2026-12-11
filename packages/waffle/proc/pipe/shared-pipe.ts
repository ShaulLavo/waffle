import { atomicsLoad, atomicsWaitAsyncFor } from "../intrinsics.ts"
import { PipeDirection } from "../../core/slot-kind.js"
import { ENDPOINT_CELL_BYTES } from "./control.js"
import {
  PipeState,
  REOPEN_REFUSED,
  type PipeEndpoint,
  type PipeEndpointHandle,
  type PipeOptions,
  type PipeReservation,
  type PipeSharedHandle,
} from "../pipes.js"

/** Longest wait, in milliseconds, between a refused holder reopen and its next attempt. A relay
 * leaving the ring's section does not always notify, so the wait is bounded. */
const HOLDER_REOPEN_RECHECK = 10

/**
 * One pipe's shared state without an endpoint or a relay: what the process owner and the
 * page's receipt use to reserve, verify, bind and release a child's ends. It never disposes.
 */
export class SharedPipe {
  private readonly state: PipeState
  constructor(handle: PipeSharedHandle, options: Pick<PipeOptions, "allocateShared"> = {}) {
    this.state = new PipeState(handle, options.allocateShared)
  }
  get id(): string {
    return this.state.id
  }
  get closed(): boolean {
    return this.state.closed
  }
  ringCount(mode: PipeDirection): number {
    return mode === PipeDirection.WRITE ? this.state.maxWriters : this.state.maxReaders
  }
  reserve(pid: number, mode: PipeDirection): PipeReservation {
    return this.state.reserve(pid, mode)
  }
  bind(
    reservation: PipeReservation,
    lifetime: SharedArrayBuffer,
    fdflags: SharedArrayBuffer,
  ): PipeEndpoint {
    return this.state.bind(reservation, lifetime, fdflags)
  }
  release(reservation: PipeReservation): void {
    this.state.release(reservation)
  }
  holds(pid: number, mode: PipeDirection, slot: number, incarnation: number): boolean {
    return this.state.holds(pid, mode, slot, incarnation)
  }
  /** Whether `holder` has a reserved or live end in `mode` on its home ring. */
  holderPresent(holder: number, mode: PipeDirection): boolean {
    return this.state.holderPresent(holder, mode)
  }
  /**
   * One more reference for `holder`, the only process that reserves on this pipe, on its home
   * ring for `mode`. When the last release froze that ring, it is reopened in place: the advanced
   * incarnation fences earlier holders, a writer ring keeps its committed records, and a reader
   * ring must be drained first. A temporary refusal waits on the pipe under `signal` and retries.
   * `undefined` means the pipe closed first, so the caller needs a fresh pipe. A home slot past
   * its last incarnation raises ENFILE.
   */
  async reopenHolderSlot(
    holder: number,
    mode: PipeDirection,
    signal: AbortSignal,
  ): Promise<PipeReservation | undefined> {
    for (;;) {
      signal.throwIfAborted()
      const observed = atomicsLoad(this.state.changed, 0)
      const result = this.state.reserveHolder(holder, mode)
      if (result !== REOPEN_REFUSED) return result
      await atomicsWaitAsyncFor(this.state.changed, 0, observed, HOLDER_REOPEN_RECHECK).value
    }
  }
  /**
   * An endpoint over the ring `reservation` names that owns no reference: it moves bytes for the
   * reference's holder, which releases the reference. Its lifetime and flag cells are its own, in
   * ordinary memory; never close it.
   */
  view(reservation: PipeReservation): PipeEndpoint {
    return this.state.bind(
      reservation,
      new ArrayBuffer(ENDPOINT_CELL_BYTES),
      new ArrayBuffer(ENDPOINT_CELL_BYTES),
    )
  }
}

/** The shared part of an endpoint handle: no process, slot, lifetime or bootstrap claim. */
export function pipeSharedHandle(handle: PipeEndpointHandle): PipeSharedHandle {
  return {
    id: handle.id,
    buffer: handle.buffer,
    capacity: handle.capacity,
    maxWriters: handle.maxWriters,
    maxReaders: handle.maxReaders,
    wake: handle.wake,
    ...(handle.registry ? { registry: handle.registry } : {}),
  }
}
