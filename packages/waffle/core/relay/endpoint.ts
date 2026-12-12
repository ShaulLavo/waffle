import type { Readiness } from "../descriptors.js"
import type { FileHandle } from "../filesystem.js"

/** A relay refused the materialized endpoint before moving bytes or claiming a cursor. */
export class RelaySlotChanged extends Error {}

/** The kernel slot a relayed transfer names: the kernel checks that slot's exact grant. */
export interface RelaySlot {
  readonly fd: number
  readonly incarnation: number
}

/**
 * Nonblocking operations on an endpoint this realm cannot map, which the kernel serves from what
 * its installing lane handed over (`ENDPOINT_IO`): a pipe end's ring, or a synthetic file's offset.
 * Results are byte counts or offsets, or negative WASI errnos.
 */
export interface EndpointRelay {
  /** The slot a binding's handle holds now, or `undefined` once it holds none. */
  slotOf(handle: FileHandle): RelaySlot | undefined
  tryRead(slot: RelaySlot, chunks: readonly Uint8Array[]): number
  tryWrite(slot: RelaySlot, chunks: readonly Uint8Array[]): number
  readiness(slot: RelaySlot): Readiness
  /** Whether the slot's kernel description is nonblocking (`O_NONBLOCK`). */
  nonBlocking(slot: RelaySlot): boolean
  /** Advance a synthetic file's offset past up to `requested` bytes: the claimed span's start. */
  claim(slot: RelaySlot, requested: number): number
  seek(slot: RelaySlot, delta: bigint, whence: number): bigint | number
  tell(slot: RelaySlot): bigint | number
}
