import {
  cryptoRandomUUID,
  objectHasOwn,
  scheduleTimeout,
  arrayFrom,
  isSharedArrayBuffer,
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  Uint8ArrayConstructor,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsOr,
  atomicsStore,
  atomicsWait,
  typedArrayBuffer,
  pipePause,
  typedArrayLength,
  typedArraySet,
  typedArraySubarray,
} from "./intrinsics.ts"
import type { Readiness, Stream } from "../core/descriptors.js"
import type { KernelEndpoint } from "../core/filesystem.js"
import { PipeDirection, SlotKind } from "../core/slot-kind.js"
import { ProcessError } from "./types.js"
import {
  clearPipeReservation,
  enterPipeReservation,
  pipeReservationOwner,
  requireBootstrapClaim,
  type BootstrapClaimed,
} from "../core/control/bootstrap-claim.ts"
import {
  ENDPOINT_CELL_BYTES,
  NO_DEMAND,
  NO_STAGED,
  PIPE_CLOSED_GENERATION,
  PipeControl,
  PipeErrno,
  PipeFlag,
  RING_UNOWNED,
  RingRefs,
  defaultPipeWake,
  waitChanged,
  notify,
  allocatePipeBuffer,
  validLimit,
} from "./pipe/control.js"
import {
  RECORD_MASK,
  high,
  low,
  pack,
  recordCounter,
  stopped,
  ticketOrder,
} from "./pipe/cursor-word.js"
import {
  type PipePublicationRegistry,
  attachPipePublicationRegistry,
  type PipePublicationRegistryHandle,
} from "./pipe/registry.js"
import {
  HEADER,
  INCARNATION_SHIFT,
  LAST_INCARNATION,
  RECLAIMING,
  SECTION_MASK,
  Ring,
  RingBindKind,
  type PipeRecord,
  checkPipeLayout,
  length,
  pipeLayout,
  pipeSpace,
  stampPipeLayout,
} from "./pipe/ring.js"

export { PipeErrno } from "./pipe/control.js"
export {
  PipePublicationRegistry,
  attachPipePublicationRegistry,
  type PipePublicationRegistryHandle,
} from "./pipe/registry.js"
export {
  pipeLayoutOf,
  pipeReservationBytes,
  pipeRingOffset,
  pipeSharedPagesInUse,
  type PipeLayout,
  type PoolLayout,
} from "./pipe/ring.js"

export interface PipeOptions extends BootstrapClaimed {
  /** Each process owns one bounded ring. Capacity must be a power of two. */
  capacity?: number
  maxWriters?: number
  maxReaders?: number
  /** Share this word across a process service so one poll can wait on unrelated descriptors. */
  wake?: Int32Array
  /** Worker-created pipes leave relay ownership to the supervisor. */
  relay?: "auto" | "manual"
  /** Service-wide canonical cursors let an authorized killer revoke unknown descendant pipes. */
  registry?: PipePublicationRegistry
  /** Supervisor lifecycle callback after every reference/reservation is gone. */
  onClosed?(): void
  /** Guest stop/fatal check run before blocking in `PipeEndpoint.read`/`write`. */
  checkActive?(): void
  /** Nonconsuming signal-pending probe; interrupts blocking pipe read/write with `-EINTR`. */
  interrupted?(): boolean
  /** True when `wake` is the process directory wake word notified on job stop. */
  sharedDirectoryWake?: boolean
  /** Realm-local accounting hook. Never placed in cloneable endpoint handles. */
  allocateShared?: (length: number) => SharedArrayBuffer
  /**
   * Only this realm maps the pipe, so no page serves it to the kernel: its ends hand the kernel
   * no ring and release their own references on close.
   */
  realmLocal?: boolean
  /** How an automatic relay yields one task after its own progress. Defaults to
   * setTimeout(0), which browsers clamp to 4 ms when nested; page relays pass a
   * message-channel yield so a pipeline is not paced at 4 ms per write. */
  relayYield?: () => Promise<void>
  /**
   * Writers may return after every writer has closed, as on a FIFO: the relay restarts a held
   * reader's stopped delivery when one does. Without it, a stopped delivery is final.
   */
  reopenable?: boolean
}
/** Structured-cloneable capability. Transfer preserves one reference; forProcess/duplicate
 * reserve new references. Slot incarnations fence supported operations after reuse.
 */
export interface PipeEndpointHandle extends BootstrapClaimed {
  /** SAB wrappers change identity when cloned; this stable id identifies the underlying pipe. */
  id: string
  buffer: SharedArrayBuffer
  capacity: number
  maxWriters: number
  maxReaders: number
  wake: Int32Array
  pid: number
  mode: PipeDirection
  slot: number
  incarnation: number
  lifetime: SharedArrayBuffer
  /** Shared by every inherited/duplicated reference to this open description. */
  fdflags: SharedArrayBuffer
  registry?: PipePublicationRegistryHandle
}

/**
 * One reference a spawn reserved on the child's ring before the child has a lifetime cell.
 * Plain data, so it crosses realms; whoever holds it consumes it once, by bind or release.
 */
export interface PipeReservation {
  readonly pipeId: string
  readonly pid: number
  readonly mode: PipeDirection
  readonly slot: number
  readonly incarnation: number
}
/** What every endpoint of one pipe shares: enough to reserve, bind and release its ends. */
export type PipeSharedHandle = Pick<
  PipeEndpointHandle,
  "id" | "buffer" | "capacity" | "maxWriters" | "maxReaders" | "wake" | "registry"
>

const INFLIGHT = 1 << 30
/** `PipeState.reserveHolder`: the home slot refuses a reopen for now; wait and try again. */
export const REOPEN_REFUSED: unique symbol = Symbol("reopen refused")
const RELAY_SELECTION = 1n << 62n
const RELAY_HIGH = 1 << 30

function ringSome(rings: readonly Ring[], predicate: (ring: Ring) => boolean): boolean {
  for (let index = 0; index < rings.length; index++) if (predicate(rings[index]!)) return true
  return false
}
function openWriter(ring: Ring): boolean {
  return ring.owner !== RING_UNOWNED && !ring.closed
}
function availableBytes(rings: readonly Ring[]): number {
  let total = 0
  for (let index = 0; index < rings.length; index++) {
    const ring = rings[index]!
    if (ring.owner !== RING_UNOWNED) total += ring.available
  }
  return total
}
function ringReduce(
  rings: readonly Ring[],
  initial: number,
  reducer: (total: number, ring: Ring) => number,
): number {
  let total = initial
  for (let index = 0; index < rings.length; index++) total = reducer(total, rings[index]!)
  return total
}
function ringFind(rings: readonly Ring[], predicate: (ring: Ring) => boolean): Ring | undefined {
  for (let index = 0; index < rings.length; index++) {
    const ring = rings[index]!
    if (predicate(ring)) return ring
  }
  return undefined
}
function ringForEach(rings: readonly Ring[], callback: (ring: Ring) => void): void {
  for (let index = 0; index < rings.length; index++) callback(rings[index]!)
}

/** Longest single sleep, in milliseconds, of a reader waiting for a relay handoff to end. The
 * handoff's end notifies the generation word, so this only bounds one wait, not the scan. */
const HANDOFF_WAIT = 1
/** False once `Atomics.wait` has refused to block this thread (a browser page): such a reader
 * spins on the generation word instead. */
let handoffWaits = true
/** Let the relay handoff that left the generation word at `seen` finish. */
function awaitHandoff(generation: Int32Array, seen: number): void {
  if (!handoffWaits) return
  try {
    atomicsWait(generation, 0, seen, HANDOFF_WAIT)
  } catch {
    handoffWaits = false
  }
}

/**
 * One pipe's rings, reservations and relay state over its shared buffer: what its endpoints, its
 * controller and every `SharedPipe` view of it read and change.
 */
export class PipeState {
  readonly control: Int32Array
  readonly handoff: Int32Array
  readonly sequence: BigInt64Array
  readonly selection: BigInt64Array
  readonly changed: Int32Array
  readonly writers: Ring[]
  readonly readers: Ring[]
  readonly capacity: number
  readonly maxWriters: number
  readonly maxReaders: number
  readonly buffer: SharedArrayBuffer
  readonly id: string
  readonly wake: Int32Array
  readonly registry?: PipePublicationRegistry
  private readonly bootstrap?: Int32Array
  private readonly reservationOwner: number
  private lastReader = 0
  private lastWriter?: Ring
  readonly checkActive?: () => void
  readonly interrupted?: () => boolean
  readonly sharedDirectoryWake: boolean
  /** `PipeOptions.realmLocal`. */
  realmLocal = false
  constructor(
    handle: Pick<
      PipeEndpointHandle,
      | "id"
      | "buffer"
      | "capacity"
      | "maxWriters"
      | "maxReaders"
      | "wake"
      | "registry"
      | "bootstrapClaim"
    >,
    private readonly allocateShared: (length: number) => SharedArrayBuffer = allocatePipeBuffer,
    checkActive?: () => void,
    sharedDirectoryWake = false,
    interrupted?: () => boolean,
  ) {
    this.checkActive = checkActive
    this.interrupted = interrupted
    this.sharedDirectoryWake = sharedDirectoryWake
    // A handle a bootstrap carried enters no pipe section once the broker retired its image.
    requireBootstrapClaim(handle)
    if (handle.bootstrapClaim) this.bootstrap = new Int32ArrayConstructor(handle.bootstrapClaim)
    this.reservationOwner = pipeReservationOwner(this.bootstrap)
    checkPipeLayout(handle.buffer, handle.capacity, handle.maxWriters, handle.maxReaders)
    this.buffer = handle.buffer
    this.id = handle.id
    this.registry = handle.registry ? attachPipePublicationRegistry(handle.registry) : undefined
    this.capacity = handle.capacity
    this.maxWriters = handle.maxWriters
    this.maxReaders = handle.maxReaders
    this.wake = handle.wake
    this.control = new Int32ArrayConstructor(this.buffer, 0, 6)
    this.sequence = new BigInt64ArrayConstructor(this.buffer, 24, 1)
    this.selection = new BigInt64ArrayConstructor(this.buffer, 32, 1)
    this.changed = new Int32ArrayConstructor(this.buffer, 4, 1)
    this.handoff = new Int32ArrayConstructor(this.buffer, 40, 1)
    const space = pipeSpace(this.buffer, this.capacity, this.maxWriters, this.maxReaders, () =>
      this.scavenge(),
    )
    const ringBytes = space.layout.ringBytes
    const writerSlots = { __proto__: null, length: this.maxWriters }
    const readerSlots = { __proto__: null, length: this.maxReaders }
    const wake = () => this.signal()
    this.writers = arrayFrom(
      writerSlots,
      (_, slot) => new Ring(space, HEADER + slot * ringBytes, slot, wake, this.registry),
    )
    this.readers = arrayFrom(
      readerSlots,
      (_, slot) =>
        new Ring(space, HEADER + (this.maxWriters + slot) * ringBytes, -1, wake, this.registry),
    )
  }
  /** An exhausted pool takes back pages earlier laps left behind, for example by a reader
   * stopped between its consuming CAS and its release, and wakes anyone waiting for one. */
  private scavenge(): boolean {
    let freed = false
    for (let index = 0; index < this.writers.length + this.readers.length; index++) {
      const ring =
        index < this.writers.length
          ? this.writers[index]!
          : this.readers[index - this.writers.length]!
      pipePause("scavenge.ring")
      if (ring.sweep(false)) freed = true
    }
    if (freed) this.signal()
    return freed
  }
  get relay(): boolean {
    return atomicsLoad(this.control, PipeControl.RELAY) !== PipeFlag.CLEAR
  }
  get disposed(): boolean {
    return atomicsLoad(this.control, PipeControl.DISPOSED) !== PipeFlag.CLEAR
  }
  get closed(): boolean {
    for (;;) {
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      if (generation === PIPE_CLOSED_GENERATION) {
        // The retiring realm may have stopped before releasing every cell: finish for it.
        if (this.registry && !this.readers[this.readers.length - 1]!.retired) this.retireCells()
        return true
      }
      if (!this.disposed) return this.retireIdle(generation)
      // A disposed pipe admits nobody; retire it once, so its registry cells return.
      if (
        atomicsCompareExchange(
          this.control,
          PipeControl.GENERATION,
          generation,
          PIPE_CLOSED_GENERATION,
        ) !== generation
      )
        continue
      this.retireCells()
      return true
    }
  }
  /** Retire the pipe if no slot is alive. The one winning CAS releases its registry cells:
   * every endpoint is then dead, and an operation still running holds the cells it uses. */
  private retireIdle(generation: number): boolean {
    if (generation === 0) return false
    let alive = false
    for (let index = 0; index < this.writers.length + this.readers.length; index++) {
      const ring =
        index < this.writers.length
          ? this.writers[index]!
          : this.readers[index - this.writers.length]!
      const pid = ring.owner
      const reader = index >= this.writers.length
      if (
        reader
          ? this.readerPending(ring)
          : pid &&
            (pid === RECLAIMING || !this.registry?.isRevoked(Math.abs(pid))) &&
            (pid < 0 ? !ring.closed : ring.references > 0)
      ) {
        alive = true
        break
      }
    }
    if (alive) return false
    // A new reservation changes the generation AFTER publishing its negative owner but
    // BEFORE publishing references. A scan that passed that slot cannot retire the pipe.
    if (
      atomicsCompareExchange(
        this.control,
        PipeControl.GENERATION,
        generation,
        PIPE_CLOSED_GENERATION,
      ) !== generation
    )
      return false
    this.retireCells()
    return true
  }
  /** After a close: retire a registry-backed pipe now if that was its last live slot, so its
   * cells return even when no relay or broker is watching it. */
  settle(): boolean {
    return this.registry !== undefined && this.closed
  }
  /** Idempotent, so any realm may finish a retirement another realm began. It goes in ring
   * order, and the last reader's consumed cursor is the last one it retires. */
  private retireCells(): void {
    if (!this.registry) return
    ringForEach(this.writers, (ring) => ring.retire())
    ringForEach(this.readers, (ring) => ring.retire())
  }
  private admit(): void {
    for (;;) {
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      if (generation === PIPE_CLOSED_GENERATION || this.disposed)
        throw new Error("pipe endpoint is closed")
      const next = generation === -2 ? 1 : (generation + 1) | 0
      if (
        atomicsCompareExchange(this.control, PipeControl.GENERATION, generation, next) ===
        generation
      )
        return
    }
  }
  signal(): void {
    notify(this.changed)
    notify(this.wake)
  }
  readerAlive(ring: Ring): boolean {
    const pid = ring.owner
    return pid > 0 && ring.references > 0 && !this.registry?.isRevoked(pid)
  }
  hasReaders(): boolean {
    // Check the reader found alive last time before scanning every slot.
    if (this.readerAlive(this.readers[this.lastReader]!)) return true
    for (let index = 0; index < this.readers.length; index++) {
      if (!this.readerAlive(this.readers[index]!)) continue
      this.lastReader = index
      return true
    }
    return false
  }
  /** A reservation or reclaiming slot may still publish a reader after the last close. */
  readerHangup(): boolean {
    const changed = atomicsLoad(this.changed, 0)
    const generation = atomicsLoad(this.control, PipeControl.GENERATION)
    if (ringSome(this.readers, (ring) => this.readerPending(ring))) return false
    if (
      atomicsLoad(this.control, PipeControl.GENERATION) === generation &&
      atomicsLoad(this.changed, 0) === changed
    )
      return true
    this.signal()
    return false
  }
  private readerPending(ring: Ring): boolean {
    const pid = ring.owner
    if (pid === RECLAIMING) return !ring.abandoned
    if (pid === 0 || this.registry?.isRevoked(Math.abs(pid))) return false
    return pid < 0 || ring.references > 0
  }
  eof(): boolean {
    const generation = atomicsLoad(this.control, PipeControl.GENERATION)
    const writer = ringFind(this.writers, openWriter)
    if (writer) {
      this.lastWriter = writer
      return false
    }
    // A child can reserve or reopen an earlier, already-scanned slot
    // before its parent closes a later slot. Validate the admission epoch so those two
    // observations cannot manufacture EOF while a reserved writer is still alive.
    if (atomicsLoad(this.control, PipeControl.GENERATION) !== generation) {
      // Return AGAIN instead of spinning. Wake the caller even when the overlapping
      // handoff already completed (and sent its last notification) inside this scan.
      this.signal()
      return false
    }
    return true
  }
  queued(): number {
    return availableBytes(this.writers)
  }
  /** Bytes in writer rings, staged by the relay and in delivery rings. Readers must validate
   * the handoff generation because only the supervisor knows when these bytes are moving. */
  relayTotal(): number {
    return (
      this.queued() +
      Math.max(0, atomicsLoad(this.control, PipeControl.STAGED)) +
      availableBytes(this.readers)
    )
  }
  /** A reader can see the last close before the supervisor stops delivery. Check writers first
   * so a final write cannot follow the byte count. A reopen or a move between rings invalidates
   * the observation. A nonblocking read must never wait for the supervisor to finish a move. */
  relayDrained(): boolean {
    // Remember only where to look. A slot may close or change hands between a read and a poll.
    if (this.lastWriter && openWriter(this.lastWriter)) return false
    const handoff = atomicsLoad(this.handoff, 0)
    if (handoff & 1) return false
    const generation = atomicsLoad(this.control, PipeControl.GENERATION)
    return (
      this.eof() &&
      this.relayTotal() === 0 &&
      atomicsLoad(this.handoff, 0) === handoff &&
      atomicsLoad(this.control, PipeControl.GENERATION) === generation
    )
  }
  /** `relayTotal` for `reader`, read as one snapshot. The generation word is odd while the
   * supervisor moves bytes between the places it sums, and changes with every move. A scan that
   * overlaps a move could count the moving bytes twice, or pair a ring's cursors from either
   * side of it, so the reader waits for the move to end and scans again. Moves are short and
   * synchronous, and the supervisor never waits on a reader inside one. A supervisor that dies
   * inside a move leaves the word odd, so the scan returns -1 once `reader` is dead, for
   * example after the host disposes the pipe (disposal notifies the word). */
  relayAvailable(reader: { readonly live: boolean }): number {
    for (;;) {
      const before = atomicsLoad(this.handoff, 0)
      if (before & 1) {
        if (!reader.live) return -1
        awaitHandoff(this.handoff, before)
        continue
      }
      const total = this.relayTotal()
      if (atomicsLoad(this.handoff, 0) === before) return total
      if (!reader.live) return -1
    }
  }
  nextTicket(): bigint {
    return BigInt.asIntN(64, atomicsAdd(this.sequence, 0, 1n) + 1n)
  }
  source(supervisor: boolean): { ring: Ring; record: PipeRecord; pin: bigint } | undefined {
    // Selection: bit 62 relay mode, bits 17 to 45 the pinned record, bits 0 to 16 slot + 1.
    const selection = atomicsLoad(this.selection, 0)
    const selectionLow = low(selection),
      selectionHigh = high(selection)
    const relayHigh = selectionHigh & RELAY_HIGH,
      relay = relayHigh ? RELAY_SELECTION : 0n
    if (!supervisor && relayHigh) return undefined
    const selected = (selectionLow & 0x1ffff) - 1
    if (selected >= 0) {
      const ring = this.writers[selected]!,
        record = ring.head()
      const pinned = ((selectionLow >>> 17) | ((selectionHigh & 0x3fff) << 15)) & RECORD_MASK
      if (record?.index === pinned) return { ring, record, pin: selection }
      // A reader may die after consuming the last byte but before releasing its pin.
      // Canonical consumption makes stale pins helpable without that reader's cleanup.
      if (atomicsCompareExchange(this.selection, 0, selection, relay) === selection)
        return this.source(supervisor)
      return undefined
    }
    // Exclude tickets issued after the scan begins: otherwise an earlier slot scanned empty
    // could commit A before B starts, but the same scan would incorrectly choose later B.
    const ceiling = atomicsLoad(this.sequence, 0)
    let chosen: Ring | undefined,
      chosenRecord: PipeRecord | undefined,
      chosenIndex = 0
    for (let index = 0; index < this.writers.length; index++) {
      const ring = this.writers[index]!
      if (ring.owner === 0) continue
      const record = ring.head()
      if (!record || ticketOrder(record.ticket, ceiling) > 0) continue
      if (chosenRecord && ticketOrder(record.ticket, chosenRecord.ticket) >= 0) continue
      chosen = ring
      chosenRecord = record
      chosenIndex = index
    }
    if (!chosen || !chosenRecord) return undefined
    const pin = pack(
      (chosenIndex + 1) | ((chosenRecord.index & 0x7fff) << 17),
      (chosenRecord.index >>> 15) | relayHigh,
    )
    if (atomicsCompareExchange(this.selection, 0, relay, pin) !== relay) return undefined
    return { ring: chosen, record: chosenRecord, pin }
  }
  consume(
    source: { ring: Ring; record: PipeRecord; pin: bigint },
    chunks: readonly Uint8Array[],
    supervisor: boolean,
  ): number {
    const result = source.ring.read(chunks, supervisor)
    // A successful read that ends the pinned record has moved its ring's head.
    const moved =
      result > 0
        ? result === source.record.remaining
        : source.ring.head()?.index !== source.record.index
    if (moved) atomicsCompareExchange(this.selection, 0, source.pin, source.pin & RELAY_SELECTION)
    return result
  }
  switchToRelay(): void {
    if (this.relay) return
    atomicsOr(this.selection, 0, RELAY_SELECTION)
    // Revoke the old direct consumer's lease BEFORE publishing relay mode. A delayed direct
    // read cannot advance a ring's cursor after the supervisor takes over consumption.
    ringForEach(this.writers, (ring) => ring.freezeReader())
    atomicsStore(this.control, PipeControl.RELAY, PipeFlag.SET)
    this.signal()
  }
  /** A reference for `pid`'s end with its lifetime cell: a reservation bound at once. */
  retain(pid: number, mode: PipeDirection, fdflags?: SharedArrayBuffer): PipeEndpoint {
    this.checkProcess(pid)
    // Allocate before acquiring a ring reference, so failed allocation owns no endpoint.
    const flags = fdflags ?? this.allocateShared(ENDPOINT_CELL_BYTES)
    const lifetime = this.allocateShared(ENDPOINT_CELL_BYTES)
    return this.bind(this.reserve(pid, mode), lifetime, flags)
  }
  private checkProcess(pid: number): void {
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || this.closed)
      throw new Error("invalid pipe process")
    if (
      this.registry?.isRevoked(pid) ||
      ringSome(this.writers, (ring) => ring.owner === pid && ring.references < 0) ||
      ringSome(this.readers, (ring) => ring.owner === pid && ring.references < 0)
    )
      throw new Error("pipe process is revoked")
  }
  /**
   * One more reference on `pid`'s ring for `mode`, with no lifetime cell yet. The token is
   * consumed exactly once, by `bind` or by `release`.
   */
  reserve(pid: number, mode: PipeDirection): PipeReservation {
    this.checkProcess(pid)
    enterPipeReservation(this.bootstrap)
    try {
      return this.reserveSlot(pid, mode)
    } finally {
      clearPipeReservation(this.bootstrap)
    }
  }
  /** The endpoint that owns `reservation`'s reference; its close releases the reference. */
  bind(
    reservation: PipeReservation,
    lifetime: SharedArrayBuffer | ArrayBuffer,
    fdflags: SharedArrayBuffer | ArrayBuffer,
  ): PipeEndpoint {
    const { pid, mode, slot, incarnation } = this.checkedReservation(reservation)
    return new PipeEndpoint(this, pid, mode, slot, incarnation, lifetime, fdflags)
  }
  /** Drop an unbound reservation's reference. */
  release(reservation: PipeReservation): void {
    const { mode, slot, incarnation } = this.checkedReservation(reservation)
    this.releaseSlot(mode, slot, incarnation)
  }
  /**
   * Whether `pid` holds ring `slot` of `mode` at `incarnation`: a process-level hold of that
   * end, not any one open description of it.
   */
  holds(pid: number, mode: PipeDirection, slot: number, incarnation: number): boolean {
    const ring = (mode === PipeDirection.WRITE ? this.writers : this.readers)[slot]
    return (
      ring !== undefined &&
      !this.disposed &&
      ring.owner === pid &&
      ring.incarnation === incarnation &&
      ring.references > 0 &&
      !this.registry?.isRevoked(pid)
    )
  }
  private checkedReservation(reservation: PipeReservation): PipeReservation {
    const rings = reservation.mode === PipeDirection.WRITE ? this.writers : this.readers
    if (
      reservation.pipeId !== this.id ||
      (reservation.mode !== PipeDirection.READ && reservation.mode !== PipeDirection.WRITE) ||
      !Number.isInteger(reservation.slot) ||
      reservation.slot < 0 ||
      reservation.slot >= rings.length
    )
      throw new RangeError("invalid pipe reservation")
    return reservation
  }
  /** Release one reference on a ring, freezing the ring when it was the last. */
  releaseSlot(mode: PipeDirection, slot: number, incarnation: number): void {
    const ring = (mode === PipeDirection.WRITE ? this.writers : this.readers)[slot]!
    if (ring.enter(incarnation)) {
      try {
        this.dropReference(ring, mode)
      } finally {
        ring.leave()
      }
    }
    this.settle()
    this.signal()
  }
  private dropReference(ring: Ring, mode: PipeDirection): void {
    for (;;) {
      const refs = ring.references
      if (refs <= 0) return
      if (atomicsCompareExchange(ring.refs, 0, refs, refs - 1) !== refs) continue
      if (refs === 1) this.freezeRing(ring, mode)
      return
    }
  }
  private freezeRing(ring: Ring, mode: PipeDirection): void {
    ring.freezeWriter()
    if (mode !== PipeDirection.READ) return
    ring.freezeReader()
    if (!this.relay) ringForEach(this.writers, (source) => source.freezeReader())
  }
  private reserveSlot(pid: number, mode: PipeDirection): PipeReservation {
    const rings = mode === PipeDirection.WRITE ? this.writers : this.readers
    // Deterministic probing makes simultaneous reservation of the SAME pid contend on the
    // same slot. Negative owner is an unpublished reservation, never a live writer/reader.
    let selected = -1
    let incarnation = 0
    for (let probe = 0; probe < rings.length; probe++) {
      const slot = (pid + probe) % rings.length
      const ring = rings[slot]!
      const owner = ring.owner
      if (owner === -pid) throw new Error("pipe process reservation is in progress")
      const own = owner === pid ? this.claimOwn(ring, pid) : undefined
      if (own !== undefined) {
        selected = slot
        incarnation = own
        break
      }
      if (owner !== 0 || !this.claimFresh(ring, pid, mode)) continue
      selected = slot
      break
    }
    if (selected < 0) {
      for (let probe = 0; probe < rings.length; probe++) {
        const slot = (pid + probe) % rings.length
        const reclaimed = this.reclaim(rings[slot]!, pid, mode)
        if (reclaimed === undefined) continue
        selected = slot
        incarnation = reclaimed
        break
      }
    }
    if (selected < 0)
      throw new ProcessError(
        PipeErrno.NFILE,
        `pipe ${mode} process limit reached: ${rings.length} slots are ${mode === PipeDirection.READ ? "live, unread, busy" : "live, busy"} or incarnation-exhausted`,
      )
    return this.reserved(pid, mode, selected, incarnation)
  }
  /** The reservation for a slot `pid` now holds one more reference on. */
  private reserved(
    pid: number,
    mode: PipeDirection,
    slot: number,
    incarnation: number,
  ): PipeReservation {
    try {
      // Both sides publish identity before checking the other side. Concurrent first reader
      // and writer reservations cannot both miss registering the direct consumer's lease.
      // No producer can publish bytes until its reservation has returned the endpoint.
      if (mode === PipeDirection.WRITE && !this.relay) {
        const reader = ringFind(this.readers, (candidate) => this.readerAlive(candidate))
        if (reader) this.writers[slot]!.bind(reader.owner, RingBindKind.CONSUMED)
      }
      if (mode === PipeDirection.READ) this.bindReader(pid)
      this.signal()
      return { pipeId: this.id, pid, mode, slot, incarnation }
    } catch (error) {
      this.releaseSlot(mode, slot, incarnation)
      throw error
    }
  }
  /**
   * One more reference on `holder`'s home slot for `mode`: a fresh claim, one more on a live
   * slot, or a reopen in place of a slot its last release froze. `undefined` once the pipe has
   * closed; `REOPEN_REFUSED` while a section or a closed reader's unrecovered bytes hold the
   * slot. Only the holder reserves on its pipe, so its home slot is the only one it uses.
   */
  reserveHolder(
    holder: number,
    mode: PipeDirection,
  ): PipeReservation | typeof REOPEN_REFUSED | undefined {
    if (this.closed) return undefined
    this.checkProcess(holder)
    enterPipeReservation(this.bootstrap)
    try {
      return this.reserveHome(holder, mode)
    } finally {
      clearPipeReservation(this.bootstrap)
    }
  }
  private reserveHome(
    holder: number,
    mode: PipeDirection,
  ): PipeReservation | typeof REOPEN_REFUSED | undefined {
    const rings = mode === PipeDirection.WRITE ? this.writers : this.readers
    const slot = holder % rings.length
    const ring = rings[slot]!
    const owner = ring.owner
    if (owner === RING_UNOWNED || (owner === holder && ring.references > 0))
      return this.reserveSlot(holder, mode)
    // Only the holder reserves on a FIFO's pipe, so another owner here is a kernel bug.
    if (owner !== holder)
      throw new ProcessError(PipeErrno.INVAL, "pipe holder slot belongs to another process")
    const incarnation = this.reopenFrozen(ring, holder, mode)
    if (typeof incarnation !== "number") return incarnation
    return this.reserved(holder, mode, slot, incarnation)
  }
  /** `reclaim` for the holder's own frozen slot: the same fencing, but a failure on a live pipe
   * leaves the slot frozen for the next open instead of revoking the holder. */
  private reopenFrozen(
    ring: Ring,
    holder: number,
    mode: PipeDirection,
  ): number | typeof REOPEN_REFUSED | undefined {
    const epoch = atomicsLoad(ring.epoch, 0)
    const incarnation = epoch >>> INCARNATION_SHIFT
    if (incarnation === LAST_INCARNATION)
      throw new ProcessError(
        PipeErrno.NFILE,
        `pipe ${mode} holder slot reopened ${LAST_INCARNATION} times`,
      )
    if (epoch & SECTION_MASK || !ring.closed) return REOPEN_REFUSED
    if (
      mode === PipeDirection.READ &&
      (ring.available !== 0 || recordCounter(ring.load(1)) !== recordCounter(ring.load(0)))
    )
      return REOPEN_REFUSED
    const reservation = ring.beginReservation(this.reservationOwner, holder)
    if (reservation === undefined) return REOPEN_REFUSED
    try {
      return (
        this.reclaimReserved(ring, holder, incarnation, holder, mode, this.refreezeHolder) ??
        REOPEN_REFUSED
      )
    } catch (error) {
      // Retirement won: admission or the cursor's RETIRED check refused the reopen.
      if (this.closed) return undefined
      throw error
    } finally {
      ring.releaseReservation(reservation)
    }
  }
  /** Whether `holder`'s home ring for `mode` has references: a reserved or live end. */
  holderPresent(holder: number, mode: PipeDirection): boolean {
    const rings = mode === PipeDirection.WRITE ? this.writers : this.readers
    const ring = rings[holder % rings.length]!
    return ring.owner === holder && ring.references > 0 && !this.registry?.isRevoked(holder)
  }
  /** Back to the state the holder's last release left: owner set, cursors stopped, and the
   * reference word untouched, so a revocation that raced the reopen stands. */
  private readonly refreezeHolder = (ring: Ring, holder: number, mode: PipeDirection): void => {
    ring.freezeWriter()
    if (mode === PipeDirection.READ) ring.freezeReader()
    atomicsStore(ring.pid, 0, holder)
    this.signal()
  }
  private bindReader(pid: number): void {
    if (ringSome(this.readers, (ring) => ring.owner > 0 && ring.owner !== pid)) this.switchToRelay()
    if (this.relay) return
    ringForEach(this.writers, (source) => {
      if (source.owner > 0) source.bind(pid, RingBindKind.CONSUMED)
    })
  }
  private claimOwn(ring: Ring, pid: number): number | undefined {
    const incarnation = ring.enterCurrent()
    try {
      if (ring.owner !== pid) return undefined
      this.addReference(ring)
      return incarnation
    } finally {
      ring.leave()
    }
  }
  private addReference(ring: Ring): void {
    for (;;) {
      const refs = ring.references
      if (refs <= 0) throw new Error("pipe endpoint is closed")
      if (atomicsCompareExchange(ring.refs, 0, refs, refs + 1) === refs) return
    }
  }
  private claimFresh(ring: Ring, pid: number, mode: PipeDirection): boolean {
    const reservation = ring.beginReservation(this.reservationOwner, pid)
    if (reservation === undefined) return false
    try {
      if (atomicsCompareExchange(ring.pid, 0, RING_UNOWNED, -pid) !== RING_UNOWNED) return false
      this.occupy(ring, pid, mode)
      return true
    } catch (error) {
      this.abandon(ring, pid, mode)
      throw error
    } finally {
      ring.releaseReservation(reservation)
    }
  }
  private reclaim(ring: Ring, pid: number, mode: PipeDirection): number | undefined {
    const owner = ring.owner
    const epoch = atomicsLoad(ring.epoch, 0)
    const incarnation = epoch >>> INCARNATION_SHIFT
    if (owner <= 0 || epoch & SECTION_MASK || incarnation === LAST_INCARNATION) return undefined
    if (!ring.closed || (ring.references > 0 && !this.registry?.isRevoked(owner))) return undefined
    // Writers append after old committed records. The consumer keeps its cursor and pin;
    // counted sections exclude old producers even when committed bytes remain.
    if (
      mode === PipeDirection.READ &&
      (ring.available !== 0 || recordCounter(ring.load(1)) !== recordCounter(ring.load(0)))
    )
      return undefined
    const reservation = ring.beginReservation(this.reservationOwner, pid)
    if (reservation === undefined) return undefined
    try {
      return this.reclaimReserved(ring, owner, incarnation, pid, mode, this.abandon)
    } finally {
      ring.releaseReservation(reservation)
    }
  }
  private reclaimReserved(
    ring: Ring,
    owner: number,
    incarnation: number,
    pid: number,
    mode: PipeDirection,
    failed: (ring: Ring, pid: number, mode: PipeDirection) => void,
  ): number | undefined {
    if (atomicsCompareExchange(ring.pid, 0, owner, RECLAIMING) !== owner) return undefined
    if (!ring.advance(incarnation)) {
      atomicsStore(ring.pid, 0, owner)
      this.signal()
      return undefined
    }
    try {
      pipePause("reclaim.advanced")
      // The advanced incarnation fences every earlier producer and the new one is not
      // admitted yet, so pages a stopped writer or reader left behind can all go now.
      ring.sweep(true)
      atomicsStore(ring.refs, 0, RingRefs.NONE)
      atomicsStore(ring.demand, 0, NO_DEMAND)
      ring.reopen(pid, RingBindKind.PUBLISHED)
      if (mode === PipeDirection.READ) ring.reopen(pid, RingBindKind.CONSUMED)
      atomicsStore(ring.pid, 0, -pid)
      if (mode === PipeDirection.READ) this.switchToRelay()
      this.occupy(ring, pid, mode)
      return incarnation + 1
    } catch (error) {
      failed(ring, pid, mode)
      throw error
    }
  }
  private occupy(ring: Ring, pid: number, mode: PipeDirection): void {
    this.admit()
    ring.bind(pid, RingBindKind.PUBLISHED)
    if (mode === PipeDirection.READ) ring.bind(pid, RingBindKind.CONSUMED)
    else if (!this.relay) {
      const reader = ringFind(this.readers, (candidate) => this.readerAlive(candidate))
      if (reader) ring.bind(reader.owner, RingBindKind.CONSUMED)
    }
    if (this.registry?.isRevoked(pid)) throw new Error("pipe process is revoked")
    if (atomicsCompareExchange(ring.refs, 0, RingRefs.NONE, RingRefs.FIRST) !== RingRefs.NONE)
      throw new Error("pipe process is revoked")
    atomicsStore(ring.pid, 0, pid)
  }
  private readonly abandon = (ring: Ring, pid: number, mode: PipeDirection): void => {
    ring.freezeWriter()
    if (mode === PipeDirection.READ) ring.freezeReader()
    atomicsStore(ring.refs, 0, RingRefs.FROZEN)
    atomicsStore(ring.pid, 0, pid)
    this.signal()
  }
  private revokeRing(ring: Ring, pid: number, readers: boolean): void {
    ring.enterCurrent()
    try {
      if (Math.abs(ring.owner) !== pid || ring.references < 0) return
      ring.freezeWriter()
      if (readers) {
        ring.freezeReader()
        if (!this.relay) ringForEach(this.writers, (source) => source.freezeReader())
      }
      atomicsExchange(ring.refs, 0, RingRefs.FROZEN)
    } finally {
      ring.leave()
    }
  }
  revoke(pid: number, mode?: PipeDirection): void {
    const revokeRings = (rings: readonly Ring[], readers: boolean): void => {
      ringForEach(rings, (ring) => this.revokeRing(ring, pid, readers))
    }
    if (mode === PipeDirection.READ) revokeRings(this.readers, true)
    else if (mode === PipeDirection.WRITE) revokeRings(this.writers, false)
    else {
      revokeRings(this.writers, false)
      revokeRings(this.readers, true)
    }
    this.signal()
  }
  recoverReservations(owner: number): void {
    const writers = ringReduce(
      this.writers,
      0,
      (count, ring) => count + Number(ring.recoverReservation(owner, false)),
    )
    const readers = ringReduce(
      this.readers,
      0,
      (count, ring) => count + Number(ring.recoverReservation(owner, true)),
    )
    if (writers || readers) this.signal()
  }
}

/** A reference to one reading/writing process's endpoint, usable directly or after cloning its
 * handle into a worker. Duplicated descriptors should share one OpenDescription as usual.
 */
export class PipeEndpoint implements Stream {
  readonly kind = "pipe" as const
  readonly notification: Int32Array
  /** The kernel allocates a pipe end's endpoint id when it installs the slot. */
  readonly kernelEndpoint: KernelEndpoint
  private readonly lifetime: Int32Array
  private readonly flags: Int32Array
  /** The kernel holds this end's ring reference: `close` leaves it to the kernel's verdict. */
  private kernelHeld = false
  constructor(
    private readonly state: PipeState,
    readonly pid: number,
    readonly mode: PipeDirection,
    readonly slot: number,
    readonly incarnation: number,
    lifetime: SharedArrayBuffer | ArrayBuffer,
    fdflags: SharedArrayBuffer | ArrayBuffer,
  ) {
    this.notification = state.wake
    const endpoint = {
      slotKind: SlotKind.PIPE,
      endpointId: 0,
      secondary: mode === PipeDirection.WRITE,
    }
    this.kernelEndpoint = state.realmLocal
      ? endpoint
      : {
          ...endpoint,
          ring: {
            pipeId: state.id,
            pid,
            slot,
            incarnation,
            directoryWake: state.sharedDirectoryWake,
          },
          hold: () => this.holdRing(),
        }
    this.lifetime = new Int32ArrayConstructor(lifetime)
    this.flags = new Int32ArrayConstructor(fdflags, 0, 1)
  }
  private get ring(): Ring {
    return (this.mode === PipeDirection.WRITE ? this.state.writers : this.state.readers)[this.slot]!
  }
  get live(): boolean {
    return (
      !this.state.disposed &&
      atomicsLoad(this.lifetime, 0) === PipeFlag.CLEAR &&
      this.ring.incarnation === this.incarnation &&
      this.ring.references > 0 &&
      !this.state.registry?.isRevoked(this.pid)
    )
  }
  get fdflags(): number {
    return atomicsLoad(this.flags, 0)
  }
  set fdflags(value: number) {
    atomicsStore(this.flags, 0, value)
  }
  handle(): PipeEndpointHandle {
    return {
      id: this.state.id,
      buffer: this.state.buffer,
      capacity: this.state.capacity,
      maxWriters: this.state.maxWriters,
      maxReaders: this.state.maxReaders,
      wake: this.notification,
      pid: this.pid,
      mode: this.mode,
      slot: this.slot,
      incarnation: this.incarnation,
      lifetime: typedArrayBuffer(this.lifetime) as SharedArrayBuffer,
      fdflags: typedArrayBuffer(this.flags) as SharedArrayBuffer,
      registry: this.state.registry?.handle(),
    }
  }
  forProcess(pid: number): PipeEndpoint {
    if (!this.live) throw new Error("pipe endpoint is closed")
    return pid === this.pid
      ? this
      : this.state.retain(pid, this.mode, typedArrayBuffer(this.flags) as SharedArrayBuffer)
  }
  retainSuccessor(): PipeEndpoint {
    if (!this.live) throw new Error("pipe endpoint is closed")
    return this.state.retain(this.pid, this.mode, typedArrayBuffer(this.flags) as SharedArrayBuffer)
  }
  inherit(pid: number): PipeEndpoint {
    return this.forProcess(pid)
  }
  revoke(): void {
    this.state.registry?.revoke(this.pid)
    this.state.revoke(this.pid, this.mode)
  }
  close(): void {
    if (!this.kernelHeld) this.release()
  }
  /**
   * The kernel holds this end's ring for the process: the process's last slot of the end decides
   * when the reference goes, so `close` no longer releases it and the returned function does.
   */
  private holdRing(): () => void {
    this.kernelHeld = true
    return () => this.release()
  }
  private release(): void {
    if (atomicsCompareExchange(this.lifetime, 0, PipeFlag.CLEAR, PipeFlag.SET) !== PipeFlag.CLEAR)
      return
    this.state.releaseSlot(this.mode, this.slot, this.incarnation)
  }
  tryWrite(chunks: readonly Uint8Array[]): number {
    if (this.mode !== PipeDirection.WRITE || !this.live) return -PipeErrno.BADF
    if (!length(chunks)) return 0
    if (!this.state.hasReaders())
      return this.state.readerHangup() ? -PipeErrno.PIPE : -PipeErrno.AGAIN
    const result = this.ring.write(
      chunks,
      () => this.live,
      this.state.nextTicket(),
      this.incarnation,
    )
    if (result > 0) this.state.signal()
    return result
  }
  tryRead(chunks: readonly Uint8Array[]): number {
    if (this.mode !== PipeDirection.READ || !this.live) return -PipeErrno.BADF
    if (!length(chunks)) return 0
    if (this.state.relay) return this.readDelivery(chunks)
    const source = this.state.source(false)
    if (source) {
      const result = this.state.consume(source, chunks, false)
      if (result > 0) {
        this.state.signal()
        return result
      }
    }
    if (this.state.relay) return this.tryRead(chunks)
    return this.state.eof() && this.state.queued() === 0 ? 0 : -PipeErrno.AGAIN
  }

  private readDelivery(chunks: readonly Uint8Array[]): number {
    if (!this.ring.enter(this.incarnation)) return -PipeErrno.BADF
    try {
      if (!this.live) return -PipeErrno.BADF
      const result = this.ring.read(chunks)
      if (result > 0) this.state.signal()
      if (result === -PipeErrno.AGAIN) {
        if (this.state.relayDrained()) return 0
        if (this.ring.request(length(chunks))) this.state.signal()
      }
      return result
    } finally {
      this.ring.leave()
    }
  }

  /** Wake the relay to pump: a reader met a stopped delivery while a writer is open again. */
  requestDelivery(): void {
    if (this.state.relay) this.state.signal()
  }

  read(chunks: readonly Uint8Array[]): number {
    return this.block(() => this.tryRead(chunks))
  }
  write(chunks: readonly Uint8Array[]): number {
    return this.block(() => this.tryWrite(chunks))
  }
  private block(operation: () => number): number {
    for (;;) {
      const observed = atomicsLoad(this.notification, 0)
      this.state.checkActive?.()
      const result = operation()
      if (result !== -PipeErrno.AGAIN) return result
      if (this.state.interrupted?.()) return -PipeErrno.INTR
      if (this.state.sharedDirectoryWake) atomicsWait(this.notification, 0, observed)
      else atomicsWait(this.notification, 0, observed, 10)
    }
  }
  readiness(): Readiness {
    if (!this.live) return this.closedReadiness()
    if (this.mode === PipeDirection.WRITE) {
      // Linux's pipe_poll: a writer has room while the buffer is not full, readers or not, and is
      // hung up once its last reader left.
      const readers = this.state.hasReaders()
      const hangup = !readers && this.state.readerHangup()
      return {
        readable: false,
        writable: (readers || hangup) && this.ring.writable,
        hangup,
        nbytes: 0,
      }
    }
    const nbytes = this.state.relay ? this.state.relayAvailable(this) : this.state.queued()
    if (nbytes < 0) return this.closedReadiness()
    const hangup = this.state.relay
      ? this.ring.closed || (nbytes === 0 && this.state.relayDrained())
      : this.state.eof()
    return { readable: nbytes > 0 || hangup, writable: false, hangup, nbytes }
  }
  private closedReadiness(): Readiness {
    return { readable: this.mode === PipeDirection.READ, writable: false, hangup: true, nbytes: 0 }
  }
  async waitReaderHangup(): Promise<void> {
    for (;;) {
      const observed = atomicsLoad(this.notification, 0)
      if (!this.live || this.state.readerHangup()) return
      await waitChanged(this.notification, observed)
    }
  }
  waitReadable(): Promise<void> {
    return this.wait("readable")
  }
  waitWritable(): Promise<void> {
    return this.wait("writable")
  }
  private async wait(key: "readable" | "writable"): Promise<void> {
    for (;;) {
      const observed = atomicsLoad(this.notification, 0)
      const state = this.readiness()
      if (state[key] || state.hangup) {
        // An earlier EAGAIN may have posted relay demand while bytes are still staged for a
        // different reader. Yield an actual task before retrying; resolved-promise polling
        // must not starve the supervisor's bounded relay task.
        if (
          key === "readable" &&
          this.mode === PipeDirection.READ &&
          this.state.relay &&
          !this.ring.available &&
          atomicsLoad(this.ring.demand, 0) > NO_DEMAND &&
          !state.hangup
        ) {
          await new Promise<void>((resolve) => scheduleTimeout(resolve, 0))
        }
        return
      }
      await waitChanged(this.notification, observed)
    }
  }
}

/** Supervisor control plane. Source and delivery rings are in a bounded shared directory, so
 * synchronous fd_read sees newly inherited writers without needing MessagePort dispatch.
 * Rings page their storage from one pool per pipe, so the defaults reserve about 266 KB per
 * pipe whatever the slot count; see pipeReservationBytes(). Atomic writes are <=4096 bytes (or capacity in tiny configured rings). Reuse advances a
 * finite incarnation only after all synchronous mutations of the old incarnation leave.
 */
export class PipeController {
  private readonly state: PipeState
  private stopped = false
  private ownsRelay = false
  private runningRelay = false
  private readerCursor = 0
  private pending?: Uint8Array
  private pendingAt = 0
  private pendingTicket = 0n
  private delivery?: { ring: Ring; incarnation: number }
  private readonly onClosed?: () => void
  private readonly relayYield?: () => Promise<void>
  private readonly reopenable: boolean
  private reportedClosed = false
  constructor(options: PipeOptions = {}, attached?: PipeEndpointHandle) {
    this.onClosed = options.onClosed
    this.reopenable = options.reopenable === true
    // Guest code creates option objects too; an inherited getter must never see one.
    this.relayYield = objectHasOwn(options, "relayYield") ? options.relayYield : undefined
    if (attached)
      this.state = new PipeState(
        attached,
        options.allocateShared,
        options.checkActive,
        options.sharedDirectoryWake === true,
        options.interrupted,
      )
    else {
      const capacity = options.capacity ?? 65536
      const maxWriters = options.maxWriters ?? 16,
        maxReaders = options.maxReaders ?? 16
      if (
        !Number.isInteger(capacity) ||
        capacity < 8 ||
        capacity > 1 << 24 ||
        (capacity & (capacity - 1)) !== 0
      )
        throw new RangeError("pipe capacity must be a power of two between 8 and 16777216")
      if (!validLimit(maxWriters) || !validLimit(maxReaders))
        throw new RangeError("invalid pipe process limit")
      const wake =
        options.registry?.wake ??
        options.wake ??
        (options.allocateShared
          ? new Int32ArrayConstructor(
              options.allocateShared(Int32ArrayConstructor.BYTES_PER_ELEMENT),
            )
          : defaultPipeWake())
      if (!isSharedArrayBuffer(typedArrayBuffer(wake)) || typedArrayLength(wake) !== 1)
        throw new TypeError("pipe wake must be one shared int32")
      const buffer = (options.allocateShared ?? allocatePipeBuffer)(
        pipeLayout(capacity, maxWriters, maxReaders).bytes,
      )
      stampPipeLayout(buffer)
      this.state = new PipeState(
        {
          id: cryptoRandomUUID(),
          buffer,
          capacity,
          maxWriters,
          maxReaders,
          wake,
          registry: options.registry?.handle(),
          bootstrapClaim: options.bootstrapClaim,
        },
        options.allocateShared,
        options.checkActive,
        options.sharedDirectoryWake === true,
        options.interrupted,
      )
    }
    this.state.realmLocal = options.realmLocal === true
    if (options.relay !== "manual") this.startRelay()
  }
  get closed(): boolean {
    return this.state.closed
  }
  get mode(): "direct" | "relay" {
    return this.state.relay ? "relay" : "direct"
  }
  get notification(): Int32Array {
    return this.state.wake
  }
  /** What every endpoint of this pipe shares, for a holder that serves the pipe's rings. */
  sharedHandle(): PipeSharedHandle {
    const registry = this.state.registry?.handle()
    return {
      id: this.state.id,
      buffer: this.state.buffer,
      capacity: this.state.capacity,
      maxWriters: this.state.maxWriters,
      maxReaders: this.state.maxReaders,
      wake: this.state.wake,
      ...(registry ? { registry } : {}),
    }
  }
  retain(pid: number, mode: PipeDirection): PipeEndpoint {
    return this.state.retain(pid, mode)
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
  duplicate(endpoint: PipeEndpoint): PipeEndpoint {
    if (endpoint.handle().id !== this.state.id) throw new Error("endpoint belongs to another pipe")
    if (!endpoint.live) throw new Error("pipe endpoint is closed")
    return this.state.retain(endpoint.pid, endpoint.mode, endpoint.handle().fdflags)
  }
  revoke(pid: number): void {
    this.state.registry?.revoke(pid)
    this.state.revoke(pid)
  }
  recoverReservations(owner: number): void {
    this.state.recoverReservations(owner)
  }
  /** Bounded supervisor batch. Only an actual empty read posts demand; readiness never
   * reserves bytes. One outstanding delivery keeps a source record's unread tail ahead of
   * later writes. Its canonical consumption cursor decides the guest/reclaimer CAS winner.
   */
  pumpRelay(): void {
    if (this.stopped || !this.state.relay || this.state.disposed) return
    this.claimRelay()
    // A writer returned after `endDelivery`, and may already have written and closed again:
    // restart the held readers before delivering to them.
    if (this.reopenable && !this.deliveryEnded())
      ringForEach(this.state.readers, (ring) => this.restartDelivery(ring))
    for (let step = 0; step < 64; step++) {
      if (this.delivery && !this.recoverDelivery(this.delivery)) break
      const destination = this.selectDelivery()
      if (!destination) break
      try {
        if (!this.deliver(destination)) break
      } finally {
        destination.ring.leave()
      }
    }
    if (this.deliveryEnded()) ringForEach(this.state.readers, (ring) => this.endDelivery(ring))
  }
  /** Every writer has closed and the relay holds nothing more to deliver. */
  private deliveryEnded(): boolean {
    return !this.pending && this.state.eof() && this.state.relayTotal() === 0
  }
  private recoverDelivery(delivery: { ring: Ring; incarnation: number }): boolean {
    const ring = delivery.ring
    if (!ring.enter(delivery.incarnation)) {
      this.delivery = undefined
      return true
    }
    try {
      return this.recoverEntered(ring)
    } finally {
      ring.leave()
    }
  }
  /** A delivery ring is done: the relay, its only producer, returns every page it holds. */
  private retire(ring: Ring): boolean {
    this.delivery = undefined
    if (ring.sweep(true)) this.state.signal()
    return true
  }
  private recoverEntered(ring: Ring): boolean {
    if (!ring.available) return this.retire(ring)
    const alive = this.state.readerAlive(ring)
    const otherDemand = ringSome(
      this.state.readers,
      (candidate) =>
        candidate !== ring &&
        this.state.readerAlive(candidate) &&
        atomicsLoad(candidate.demand, 0) > NO_DEMAND,
    )
    if (alive && !otherDemand) return false
    pipePause("relay.recover")
    if (!alive) {
      ring.freezeWriter()
      ring.freezeReader()
    }
    const head = ring.head()
    if (!head) return this.retire(ring)
    pipePause("relay.head")
    const count = this.handoff(() => this.reclaimHead(ring, head))
    // The owner won the race to this record. Retire a drained ring; otherwise keep it as the
    // outstanding delivery, so no later delivery overtakes the bytes it still holds.
    if (count <= 0) return ring.available ? false : this.retire(ring)
    if (!ring.available) this.retire(ring)
    this.state.signal()
    return true
  }
  /** Take a delivery ring's head record back, ahead of any staged bytes. */
  private reclaimHead(ring: Ring, head: NonNullable<ReturnType<Ring["head"]>>): number {
    const copy = new Uint8ArrayConstructor(Math.min(head.remaining, 65536))
    const count = ring.read([copy], true)
    if (count <= 0) return count
    const tail = this.pending
      ? typedArraySubarray(this.pending, this.pendingAt)
      : new Uint8ArrayConstructor()
    const recovered = new Uint8ArrayConstructor(count + typedArrayLength(tail))
    typedArraySet(recovered, typedArraySubarray(copy, 0, count))
    typedArraySet(recovered, tail, count)
    this.pending = recovered
    this.pendingAt = 0
    this.pendingTicket = head.ticket
    atomicsStore(this.state.control, PipeControl.STAGED, typedArrayLength(recovered))
    return count
  }
  /** Run one move of bytes between the places `relayAvailable` sums as a handoff. Readers whose
   * scans overlap it wait on the generation word until it ends. */
  private handoff(move: () => number): number {
    atomicsAdd(this.state.handoff, 0, 1)
    try {
      return move()
    } finally {
      atomicsAdd(this.state.handoff, 0, 1)
      atomicsNotify(this.state.handoff, 0)
    }
  }
  private selectDelivery(): { ring: Ring; incarnation: number; budget: number } | undefined {
    for (let visited = 0; visited < this.state.readers.length; visited++) {
      const index = (this.readerCursor + visited) % this.state.readers.length
      const ring = this.state.readers[index]!
      const incarnation = ring.incarnation
      if (!ring.enter(incarnation)) continue
      let budget: number
      try {
        budget = this.claimDemand(ring)
      } catch (error) {
        ring.leave()
        throw error
      }
      if (!budget) {
        ring.leave()
        continue
      }
      this.readerCursor = (index + 1) % this.state.readers.length
      return { ring, incarnation, budget }
    }
    return undefined
  }
  private claimDemand(ring: Ring): number {
    const demand = atomicsLoad(ring.demand, 0)
    if (
      !this.state.readerAlive(ring) ||
      ring.closed ||
      ring.available ||
      demand <= 0 ||
      demand & INFLIGHT
    )
      return 0
    return atomicsCompareExchange(ring.demand, 0, demand, demand | INFLIGHT) === demand ? demand : 0
  }
  private stageDelivery(budget: number): boolean {
    if (this.pending) return true
    const source = this.state.source(true)
    if (!source) return false
    const count = this.handoff(() => this.stage(source, budget))
    if (count <= 0) return false
    this.state.signal()
    return true
  }
  private stage(source: NonNullable<ReturnType<PipeState["source"]>>, budget: number): number {
    const chunk = new Uint8ArrayConstructor(Math.min(source.record.remaining, budget, 65536))
    const count = this.state.consume(source, [chunk], true)
    if (count <= 0) return count
    pipePause("relay.staged")
    this.pending = typedArraySubarray(chunk, 0, count)
    this.pendingAt = 0
    this.pendingTicket = source.record.ticket
    atomicsStore(this.state.control, PipeControl.STAGED, count)
    return count
  }
  private deliver(destination: { ring: Ring; incarnation: number; budget: number }): boolean {
    const ring = destination.ring
    if (!this.stageDelivery(destination.budget)) {
      atomicsStore(ring.demand, 0, destination.budget)
      return false
    }
    const pending = this.pending!
    const piece = typedArraySubarray(
      pending,
      this.pendingAt,
      this.pendingAt + Math.min(destination.budget, 65536),
    )
    pipePause("relay.deliver")
    const delivered = this.handoff(() => this.publish(destination, pending, piece))
    if (delivered <= 0) return delivered !== -PipeErrno.AGAIN
    if (this.pendingAt === typedArrayLength(pending)) this.pending = undefined
    this.delivery = { ring, incarnation: destination.incarnation }
    this.state.signal()
    return true
  }
  /** Publish a staged piece to a delivery ring, then uncount what it accepted. */
  private publish(
    destination: { ring: Ring; incarnation: number; budget: number },
    pending: Uint8Array,
    piece: Uint8Array,
  ): number {
    const ring = destination.ring
    const delivered = ring.write(
      [piece],
      () => this.state.readerAlive(ring),
      this.pendingTicket,
      destination.incarnation,
      false,
    )
    // The outer section also fences demand and delivery bookkeeping after Ring.write leaves.
    // AGAIN means no shared page was free: keep the reader's demand and wait for a release.
    atomicsStore(ring.demand, 0, delivered === -PipeErrno.AGAIN ? destination.budget : NO_DEMAND)
    if (delivered <= 0) return delivered
    this.pendingAt += delivered
    atomicsStore(this.state.control, PipeControl.STAGED, typedArrayLength(pending) - this.pendingAt)
    return delivered
  }
  private endDelivery(ring: Ring): void {
    ring.enterCurrent()
    try {
      if (ring.owner <= 0 || ring.closed) return
      ring.freezeWriter()
      this.state.signal()
    } finally {
      ring.leave()
    }
  }
  /**
   * Undo `endDelivery` on a reopenable pipe's held reader once a writer is back. It clears STOP
   * only by one CAS from the exact stopped-and-empty state: no unread delivery, no claimed
   * demand, and the reader still holding references. Anything else is refused, and the next
   * pump tries again. A reader sees the earlier EOF or the new bytes, never EOF after them.
   */
  private restartDelivery(ring: Ring): void {
    if (!ring.enter(ring.incarnation)) return
    try {
      const published = ring.load(0)
      const consumed = ring.load(1)
      if (
        !stopped(published) ||
        stopped(consumed) ||
        low(published) !== low(consumed) ||
        recordCounter(published) !== recordCounter(consumed) ||
        atomicsLoad(ring.demand, 0) & INFLIGHT ||
        !this.state.readerAlive(ring)
      )
        return
      if (!ring.restartWriter(published)) return
      // A last close racing the restart freezes again here, so its STOP stands.
      if (!this.state.readerAlive(ring)) ring.freezeWriter()
      this.state.signal()
    } finally {
      ring.leave()
    }
  }

  private claimRelay(): void {
    if (this.ownsRelay) return
    if (
      atomicsCompareExchange(
        this.state.control,
        PipeControl.SUPERVISOR,
        PipeFlag.CLEAR,
        PipeFlag.SET,
      ) !== PipeFlag.CLEAR
    )
      throw new Error("pipe already has a relay supervisor")
    this.ownsRelay = true
  }
  startRelay(): void {
    if (this.runningRelay || this.stopped) return
    this.claimRelay()
    this.runningRelay = true
    void this.serviceRelay()
  }
  private async serviceRelay(): Promise<void> {
    const signal = this.state.registry ? this.state.wake : this.state.changed
    while (!this.stopped && !this.closed) {
      const observed = atomicsLoad(signal, 0)
      this.pumpRelay()
      if (this.stopped || this.closed) break
      // Our own progress causes one extra pass, then the fixed-point pump emits no changes.
      // Registry revocation has no pipe address, so registry-backed relays use the service word.
      if (atomicsLoad(signal, 0) !== observed) {
        // A microtask-only loop starves kill/exit MessagePort tasks under continuous traffic.
        await (this.relayYield?.() ?? new Promise<void>((resolve) => scheduleTimeout(resolve, 0)))
        continue
      }
      await waitChanged(signal, observed)
    }
    this.reportClosed()
  }
  private reportClosed(): void {
    if (!this.closed || this.reportedClosed) return
    this.reportedClosed = true
    this.onClosed?.()
  }
  dispose(): void {
    if (this.stopped) return
    this.stopped = true
    this.pending = undefined
    this.delivery = undefined
    atomicsStore(this.state.control, PipeControl.STAGED, NO_STAGED)
    atomicsStore(this.state.control, PipeControl.DISPOSED, PipeFlag.SET)
    // A reader may be waiting out a handoff this pipe's supervisor never finishes.
    atomicsNotify(this.state.handoff, 0)
    const rings = this.state.writers.length + this.state.readers.length
    for (let index = 0; index < rings; index++) {
      const ring =
        index < this.state.writers.length
          ? this.state.writers[index]!
          : this.state.readers[index - this.state.writers.length]!
      const pid = ring.owner
      if (pid > 0) this.state.revoke(pid)
    }
    this.state.signal()
    this.reportClosed()
  }
}

export function attachPipeEndpoint(
  handle: PipeEndpointHandle,
  options: Pick<
    PipeOptions,
    "allocateShared" | "checkActive" | "interrupted" | "sharedDirectoryWake"
  > = {},
): PipeEndpoint {
  const state = new PipeState(
    handle,
    options.allocateShared,
    options.checkActive,
    options.sharedDirectoryWake === true,
    options.interrupted,
  )
  const limit = handle.mode === PipeDirection.WRITE ? state.maxWriters : state.maxReaders
  if (!Number.isInteger(handle.slot) || handle.slot < 0 || handle.slot >= limit)
    throw new RangeError("invalid pipe slot")
  if (
    !Number.isInteger(handle.incarnation) ||
    handle.incarnation < 0 ||
    handle.incarnation > LAST_INCARNATION
  )
    throw new RangeError("invalid pipe incarnation")
  return new PipeEndpoint(
    state,
    handle.pid,
    handle.mode,
    handle.slot,
    handle.incarnation,
    handle.lifetime,
    handle.fdflags,
  )
}
export function attachPipeController(
  handle: PipeEndpointHandle,
  options: Pick<PipeOptions, "relay" | "onClosed" | "allocateShared" | "relayYield"> = {},
): PipeController {
  return new PipeController(options, handle)
}
