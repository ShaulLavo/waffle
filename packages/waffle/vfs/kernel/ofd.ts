import { OpenAccess } from "../../core/open-access.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { LockIdentity, VfsLockManager } from "../locks.js"
import { allocateFdSlotId, type VfsOpenFile } from "../ofd.js"
import {
  GrantTarget,
  UNRESTRICTED_GRANT,
  grantWithinKernelRights,
  type GrantTargetValue,
  narrowGrant,
  wasiRightsToKernelMask,
  type SlotGrant,
} from "./grant.js"
import { PollEvent } from "../../core/wasi/poll-event.js"
import {
  FD_RIGHT_IOCTL,
  FD_RIGHT_LOCK,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_SOCK,
  FD_RIGHT_SOCK_SHUTDOWN,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
  MAX_OPEN_FDS_PER_PROCESS,
  STATUS_FLAG_APPEND,
  STATUS_FLAG_NONBLOCK,
  STATUS_FLAG_SYNC,
  rightsToSlotAccess,
  sameSlotTableBacking,
  type PinWordRegistry,
  type SharedSlotTableWriter,
  type SlotKindValue,
} from "./slot-table.js"
import { PipeDirection } from "../../core/slot-kind.js"
import {
  allocatePipeId,
  endpointResource,
  pipeEndResource,
  type EndpointSlotRequest,
  type PipeSlotsRequest,
  type SharedCursorBinding,
} from "./endpoint-resource.js"
import { boundEndpointGrant } from "./endpoint-grant.js"
import { OfdResourceKind } from "./ofd-resource-kind.js"
import { FD_FLAG_CLOEXEC } from "../fcntl-fd-flags.js"
import { RUNTIME_FD_BASE, RUNTIME_FD_COUNT, isRuntimeFd } from "../../core/fd-numbering.js"
import {
  EndpointHolds,
  HeldEndpointKind,
  type EndpointHoldHooks,
  type EndpointRelease,
  type HeldPipeRing,
  type PipeRingBinding,
} from "./endpoint-holds.js"
import type { FifoEnd } from "./fifo.js"
import { slotMetaForResource } from "./ofd-slot-meta.js"
export {
  FD_RIGHT_IOCTL,
  FD_RIGHT_LOCK,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_SOCK,
  FD_RIGHT_SOCK_SHUTDOWN,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
  MAX_OPEN_FDS_PER_PROCESS,
  STATUS_FLAG_APPEND,
  STATUS_FLAG_NONBLOCK,
  STATUS_FLAG_SYNC,
}

/** Default full monotonic descriptor rights bitmask (Fuchsia/WASI-style attenuation). */
const FD_RIGHTS_ALL =
  FD_RIGHT_READ |
  FD_RIGHT_WRITE |
  FD_RIGHT_SEEK |
  FD_RIGHT_STAT |
  FD_RIGHT_SYNC |
  FD_RIGHT_LOCK |
  FD_RIGHT_IOCTL |
  FD_RIGHT_POLL |
  FD_RIGHT_SOCK |
  FD_RIGHT_SOCK_SHUTDOWN |
  FD_RIGHT_SET_FLAGS

/** Default kernel descriptor rights for an open of a regular file or directory. */
export function openRightsForAccess(
  access: "read" | "write" | "readwrite" | "search",
  includeIoctl = false,
): bigint {
  let rights =
    FD_RIGHT_SEEK |
    FD_RIGHT_STAT |
    FD_RIGHT_SET_FLAGS |
    FD_RIGHT_LOCK |
    FD_RIGHT_SYNC |
    FD_RIGHT_POLL
  if (includeIoctl && access !== OpenAccess.SEARCH) rights |= FD_RIGHT_IOCTL
  if (access === OpenAccess.READ || access === OpenAccess.READWRITE) rights |= FD_RIGHT_READ
  if (access === OpenAccess.WRITE || access === OpenAccess.READWRITE) rights |= FD_RIGHT_WRITE
  return rights
}

const STATUS_FLAG_RDONLY = 0x0
const STATUS_FLAG_WRONLY = 0x1
const STATUS_FLAG_RDWR = 0x2

export { OfdResourceKind }

export type CanonicalOfdResource =
  | { readonly kind: "vfs"; readonly file: VfsOpenFile }
  | {
      readonly kind: "pipe-end"
      readonly endpointId: number
      readonly direction: PipeDirection
      /**
       * A FIFO end the kernel holds: every lane reaches it through the relay, and `direction` names
       * its endpoint id (read for any end that can read), not everything it can do.
       */
      readonly fifo?: FifoEnd
    }
  | { readonly kind: "socket-end"; readonly endpointId: number; readonly datagram: boolean }
  | {
      readonly kind: "tty"
      readonly endpointId: number
      readonly role: "master" | "slave"
      /** Opened through `/dev/tty`. */
      readonly viaCtty?: boolean
    }
  | {
      readonly kind: "device"
      readonly deviceKind: number
      /** Which file or stream of the kind (`deviceUnitOf`); `0` names the kind itself. */
      readonly unit: number
      /**
       * A synthetic file's shared cursor, by the id its installing lane published it under: the
       * kernel relays the file's cursor operations to it for a lane that cannot map it.
       */
      readonly cursor?: SharedCursorBinding
    }

type DirectPlaneResourceKind = "pipe-end" | "socket-end" | "tty" | "device"

export interface LastRefDrop {
  readonly kind: DirectPlaneResourceKind
  readonly endpointId: number
  readonly descriptionId: bigint
  readonly slotDescId: number
  /** A synthetic file's shared cursor, which nothing relays to once its description is gone. */
  readonly cursor?: string
}

export interface CanonicalOfdOptions {
  readonly label?: string
  readonly nonBlock?: boolean
  readonly pinRegistry?: PinWordRegistry
  readonly onLastFdClosed?: (drop: LastRefDrop) => void
  readonly onLastRef?: (drop: LastRefDrop) => void
}

const MAX_SLOT_DESC_ID = 0x7fffffff
let nextCanonicalOfdId = 1n

/**
 * A new id from the description id space, for a kernel user of a pipe mapping that is not a
 * description, such as a FIFO's node: no description ever has it.
 */
export function allocateDescriptionId(): bigint {
  return nextCanonicalOfdId++
}
let nextSlotDescId = 1

function allocateSlotDescId(): number {
  const id = nextSlotDescId
  nextSlotDescId = id >= MAX_SLOT_DESC_ID ? 1 : id + 1
  return id
}

function isDirectPlaneResource(
  resource: CanonicalOfdResource,
): resource is Extract<CanonicalOfdResource, { readonly kind: DirectPlaneResourceKind }> {
  return (
    resource.kind === OfdResourceKind.PIPE_END ||
    resource.kind === OfdResourceKind.SOCKET_END ||
    resource.kind === OfdResourceKind.TTY ||
    resource.kind === OfdResourceKind.DEVICE
  )
}

function buildLastRefDrop(ofd: CanonicalOfd): LastRefDrop | undefined {
  const res = ofd.resource
  if (!isDirectPlaneResource(res)) return undefined
  if (res.kind !== OfdResourceKind.DEVICE) {
    return {
      kind: res.kind,
      endpointId: res.endpointId,
      descriptionId: ofd.id,
      slotDescId: ofd.slotDescId,
    }
  }
  return {
    kind: res.kind,
    endpointId: res.deviceKind,
    descriptionId: ofd.id,
    slotDescId: ofd.slotDescId,
    ...(res.cursor === undefined ? {} : { cursor: res.cursor.id }),
  }
}

/**
 * Refcounted kernel Open File Description (OFD) shared across `dup` and `fork` (Spec §14 K7).
 * Dropping the final reference tears down the underlying resource.
 */
export class CanonicalOfd {
  readonly id: bigint = nextCanonicalOfdId++
  readonly slotDescId: number = allocateSlotDescId()
  readonly resource: CanonicalOfdResource
  readonly label: string
  nonBlock: boolean

  private refs = 1
  private ioPins = 0
  private dropped = false
  private resourceClosed = false
  private pinRegistry: PinWordRegistry | undefined
  private onLastFdClosed: ((drop: LastRefDrop) => void) | undefined
  private onLastRef: ((drop: LastRefDrop) => void) | undefined
  private ioPinsZeroResolvers: (() => void)[] = []
  private directPlaneClosePromise: Promise<void> | undefined
  private readonly boundTables = new Map<ProcessFdTable, number>()

  constructor(resource: CanonicalOfdResource, options?: CanonicalOfdOptions) {
    this.resource = resource
    this.label = options?.label ?? `${resource.kind}:${this.id.toString(16)}`
    this.nonBlock = Boolean(options?.nonBlock)
    this.pinRegistry = options?.pinRegistry
    this.onLastFdClosed = options?.onLastFdClosed
    this.onLastRef = options?.onLastRef
  }

  /** Attach default pin registry and close/drop callbacks when installed into a context table. */
  attachDropHooks(
    pinRegistry: PinWordRegistry | undefined,
    onLastRef: ((drop: LastRefDrop) => void) | undefined,
    onLastFdClosed?: (drop: LastRefDrop) => void,
  ): void {
    if (!this.pinRegistry && pinRegistry) this.pinRegistry = pinRegistry
    if (!this.onLastRef && onLastRef) this.onLastRef = onLastRef
    if (!this.onLastFdClosed && onLastFdClosed) this.onLastFdClosed = onLastFdClosed
  }

  /** Track a slot-table-backed descriptor entry referencing this OFD for shared flag updates. */
  bindSlotTable(table: ProcessFdTable): void {
    if (!table.slotTable) return
    this.boundTables.set(table, (this.boundTables.get(table) ?? 0) + 1)
  }

  /** Untrack a slot-table-backed descriptor entry when closed, replaced, or detached. */
  unbindSlotTable(table: ProcessFdTable): void {
    const count = this.boundTables.get(table)
    if (count === undefined) return
    if (count <= 1) {
      this.boundTables.delete(table)
      return
    }
    this.boundTables.set(table, count - 1)
  }

  /** An operation in flight pins this OFD: a kernel I/O pin or a lane's slot pin. */
  get pinned(): boolean {
    return this.ioPins > 0 || Boolean(this.pinRegistry?.isPinned(this.slotDescId))
  }

  /** Settles once neither a kernel I/O pin nor a lane's slot pin holds this OFD. */
  async whenUnpinned(): Promise<void> {
    await this.waitForIoPinsZero()
    await this.pinRegistry?.waitUntilUnpinned(this.slotDescId)
  }

  /** Republish every shared slot referencing this OFD across all bound context tables. */
  syncBoundSlotTables(): void {
    for (const table of this.boundTables.keys()) {
      table.syncAllSlotsForOfd(this)
    }
  }

  get refCount(): number {
    return this.refs
  }

  get isClosed(): boolean {
    return this.dropped
  }

  /** Retain an ownership reference (FD slot or fork/spawn clone). */
  retain(): void {
    if (this.dropped) throw new VfsErrnoError(Errno.EBADF, "Cannot retain dropped OFD")
    this.refs++
  }

  /** Pin an in-flight syscall without blocking stream/listener close wakeups on last FD drop. */
  pinIo(): void {
    if (this.dropped) throw new VfsErrnoError(Errno.EBADF, "Cannot pin dropped OFD")
    this.ioPins++
  }

  async unpinIo(): Promise<void> {
    if (this.ioPins > 0) this.ioPins--
    if (this.ioPins === 0 && this.ioPinsZeroResolvers.length > 0) {
      const resolvers = this.ioPinsZeroResolvers
      this.ioPinsZeroResolvers = []
      for (const resolve of resolvers) resolve()
    }
    if (!this.dropped || this.ioPins !== 0 || this.resourceClosed) return
    if (isDirectPlaneResource(this.resource)) {
      await this.finishDirectPlaneClose()
      return
    }
    await this.closeResource()
  }

  async drop(): Promise<void> {
    if (this.dropped) return
    this.refs--
    if (this.refs > 0) return
    this.dropped = true
    if (this.resource.kind === OfdResourceKind.VFS) {
      if (this.ioPins === 0) {
        await this.closeResource()
      }
      return
    }
    const closing = buildLastRefDrop(this)
    if (closing) this.onLastFdClosed?.(closing)
    await this.finishDirectPlaneClose()
  }

  private waitForIoPinsZero(): Promise<void> {
    if (this.ioPins === 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.ioPinsZeroResolvers.push(resolve)
    })
  }

  private finishDirectPlaneClose(): Promise<void> {
    if (this.directPlaneClosePromise) return this.directPlaneClosePromise
    this.directPlaneClosePromise = this.awaitAndEmitLastRef()
    return this.directPlaneClosePromise
  }

  private async awaitAndEmitLastRef(): Promise<void> {
    if (this.ioPins > 0) {
      await this.waitForIoPinsZero()
    }
    if (this.pinRegistry) {
      await this.pinRegistry.waitUntilUnpinned(this.slotDescId)
    }
    if (this.resourceClosed) return
    this.resourceClosed = true
    const drop = buildLastRefDrop(this)
    if (drop) this.onLastRef?.(drop)
  }

  private async closeResource(): Promise<void> {
    if (this.resourceClosed) return
    this.resourceClosed = true
    if (this.resource.kind === OfdResourceKind.VFS) {
      await this.resource.file.close({ skipPosixRelease: true }).catch(() => {})
    }
  }

  readiness(): number {
    if (this.dropped) return PollEvent.POLLNVAL
    if (this.resource.kind === OfdResourceKind.VFS) return PollEvent.POLLIN | PollEvent.POLLOUT
    return PollEvent.POLLIN
  }
}

export interface ProcessFdEntry {
  readonly fd: number
  readonly slotId: bigint
  /** Non-zero 32-bit grant incarnation published in `SLOT_INCARNATION`. Preserved across `fork()`
   * so Phase 1 fork child rebinding atomically verifies the exact parent grant snapshotted by
   * `cloneForFork`; every open, dup, dup2, exec, and spawn allocates a fresh incarnation. */
  readonly slotIncarnation: number
  readonly ofd: CanonicalOfd
  cloexec: boolean
  /** Kernel `FD_RIGHT_*` mask that fs-lane operations check; the projection of `grant`. */
  rights: bigint
  /** The slot's exact WASI grant (see `SlotGrant`). */
  grant: SlotGrant
}

/** Options for an operation that installs a slot. */
export interface SlotInstallOptions {
  readonly cloexec?: boolean
  readonly rights?: bigint
  readonly retain?: boolean
  /** The WASI grant the creating operation sets (unrestricted when absent), bounded by `rights`. */
  readonly grant?: SlotGrant
}

/** Everything a lane needs to materialize slot `fd` (one describe lane operation). */
export interface SlotDescription {
  readonly fd: number
  /** The slot generation this description is exact for (`0` without a shared slot table). */
  readonly generation: number
  /** The open description the slot names, as the slot table publishes it. */
  readonly descId: number
  readonly slotIncarnation: number
  readonly kind: SlotKindValue
  readonly endpointId: number
  /** The slot's socket endpoint is a datagram socket; false for every other kind. */
  readonly datagram: boolean
  readonly cloexec: boolean
  /** The slot's published direct-plane access bits (`SlotAccess`) at `generation`. */
  readonly access: number
  readonly grant: SlotGrant
  /**
   * The endpoint's state lives in the realm that made it and no other lane can map it: a lane
   * that misses it reaches it through a relay instead of adopting it.
   */
  readonly relay: boolean
  /**
   * A relayed pipe end's ring notifies the process directory's wake word (`PipeRing`), so a lane
   * that relays it can wait on that word.
   */
  readonly directoryWake: boolean
  /** A terminal description opened through `/dev/tty`. */
  readonly viaCtty: boolean
  /**
   * Only the kernel serves the endpoint, to every lane (a FIFO end): its status flags
   * (`O_NONBLOCK`) are the kernel description's, which every lane reads and sets.
   */
  readonly kernelStatus: boolean
  /** A filesystem slot naming a directory. */
  readonly directory: boolean
  /** A filesystem slot whose description appends. */
  readonly append: boolean
}

/**
 * The slot generations just before and just after one flag change (`F_SETFD`/`F_SETFL`), read in
 * the same kernel turn: a lane whose cached grant is exact for `before` stays exact for `after`,
 * because the change touched no grant.
 */
export interface GenerationStep {
  readonly before: number
  readonly after: number
}

function isSocketResource(ofd: CanonicalOfd): boolean {
  return ofd.resource.kind === OfdResourceKind.SOCKET_END
}

/** Whether `ofd` is a FIFO end, whose status flags and ring reservation are the description's. */
function isFifoDescription(ofd: CanonicalOfd): boolean {
  return ofd.resource.kind === OfdResourceKind.PIPE_END && ofd.resource.fifo !== undefined
}

/** The grant a new slot holds: the requested one (or unrestricted), within its kernel rights. */
function installGrant(ofd: CanonicalOfd, rights: bigint, requested?: SlotGrant): SlotGrant {
  return grantWithinKernelRights(requested ?? UNRESTRICTED_GRANT, rights, grantTargetOf(ofd))
}

function grantTargetOf(ofd: CanonicalOfd): GrantTargetValue {
  const res = ofd.resource
  if (res.kind === OfdResourceKind.SOCKET_END) return GrantTarget.SOCKET
  if (res.kind === OfdResourceKind.VFS && res.file.directory) return GrantTarget.DIRECTORY
  return GrantTarget.FILE
}

/** The install options of endpoint `resource`: its grant bounded by its kind, and their rights. */
export function endpointInstallOptions(
  resource: CanonicalOfdResource,
  requested: SlotGrant,
  cloexec: boolean,
): SlotInstallOptions {
  if (resource.kind === OfdResourceKind.VFS || resource.kind === OfdResourceKind.SOCKET_END) {
    throw new VfsErrnoError(Errno.EINVAL, `${resource.kind} is not an endpoint`)
  }
  const grant = boundEndpointGrant(requested, resource)
  return { cloexec, rights: wasiRightsToKernelMask(grant.base, false), grant }
}

/** Pre-reserved FD slot that commits atomically without stranding accepted resources on EMFILE. */
export interface FdSlotReservation {
  readonly fd: number
  commit(ofd: CanonicalOfd, options?: SlotInstallOptions): number
  release(): void
}

function accessStatusBits(ofd: CanonicalOfd): number {
  const res = ofd.resource
  if (res.kind === OfdResourceKind.PIPE_END && res.fifo?.access === OpenAccess.READWRITE) {
    return STATUS_FLAG_RDWR
  }
  if (res.kind === OfdResourceKind.PIPE_END) {
    return res.direction === PipeDirection.READ ? STATUS_FLAG_RDONLY : STATUS_FLAG_WRONLY
  }
  if (res.kind !== OfdResourceKind.VFS) return STATUS_FLAG_RDWR
  if (res.file.access === OpenAccess.READ) return STATUS_FLAG_RDONLY
  if (res.file.access === OpenAccess.WRITE) return STATUS_FLAG_WRONLY
  return STATUS_FLAG_RDWR
}

/** A duplicate is never itself a preopen: preopen discovery belongs to the announced slot. */
function withoutPreopen(grant: SlotGrant): SlotGrant {
  if (grant.preopen === undefined) return grant
  return { base: grant.base, inheriting: grant.inheriting }
}

/** Non-zero 32-bit slot incarnation derived from a monotonic 64-bit `ProcessFdEntry.slotId`. */
export function slotIncarnationOf(slotId: bigint): number {
  return Number(((slotId - 1n) % 0xffff_ffffn) + 1n)
}

export interface ProcessFdTableOptions {
  /** Who owns the table's POSIX record locks; the process table derives it (`lockOwnerOf`). */
  readonly lockOwnerPid: number
  readonly slotTable?: SharedSlotTableWriter
  readonly pinRegistry?: PinWordRegistry
  readonly onLastFdClosed?: (drop: LastRefDrop) => void
  readonly onLastRef?: (drop: LastRefDrop) => void
  /** Hold the endpoints lanes hand over, and release or retire them (`EndpointHolds`). */
  readonly endpointHolds?: EndpointHoldHooks
}

/**
 * Per-process canonical descriptor table shared across all threads of one process (Spec §14 K5/K7).
 * Separates per-FD `cloexec`, monotonic `rights`, and unique `slotId` lock-wait identity from
 * refcounted OFDs, enforces POSIX close-any record-lock release, and supports atomic `fork`.
 */
const EMPTY_DIRTY_SLOTS: ReadonlySet<number> = new Set()

/** Refuse spawn targets that are not one distinct non-negative fd per cloned entry. */
function requireDistinctTargets(targets: readonly number[], count: number): void {
  if (targets.length !== count) {
    throw new VfsErrnoError(Errno.EINVAL, "Spawn targets do not match the cloned descriptors")
  }
  const seen = new Set<number>()
  for (let index = 0; index < targets.length; index++) {
    const target = targets[index]!
    if (!Number.isInteger(target) || target < 0 || seen.has(target)) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid spawn target descriptor ${target}`)
    }
    seen.add(target)
  }
}

export class ProcessFdTable {
  readonly lockOwnerPid: number

  private readonly entries = new Map<number, ProcessFdEntry>()
  private readonly reserved = new Set<number>()
  /** Fds reserved for the process's lifetime (its host-call descriptor); never allocated. */
  private readonly lifetimeReserved = new Set<number>()
  private readonly locks: VfsLockManager | undefined
  private readonly pinRegistry: PinWordRegistry | undefined
  private readonly onLastFdClosed: ((drop: LastRefDrop) => void) | undefined
  private readonly onLastRef: ((drop: LastRefDrop) => void) | undefined
  private _slotTable: SharedSlotTableWriter | undefined
  private dirtySlots: Set<number> | undefined
  private maxFds: number
  private staged = false
  /** Deferred POSIX lock release targets recorded while `staged === true` and flushed on commit. */
  private readonly deferredLockReleases = new Map<string, LockIdentity>()
  private exited = false
  private readonly reclaiming = new Set<Promise<void>>()
  private reclaimFailures: unknown[] = []
  private readonly holdHooks: EndpointHoldHooks | undefined
  private readonly holds: EndpointHolds<CanonicalOfd> | undefined
  /**
   * The table whose ring references a Phase 1 fork child borrows, as it borrows that table's slot
   * table: the parent's, which the kernel exits the child with. Once the parent's exit detaches its
   * table, the child resolves no borrowed ring.
   */
  private lender: ProcessFdTable | undefined

  constructor(locks: VfsLockManager | undefined, options: ProcessFdTableOptions) {
    this.lockOwnerPid = options.lockOwnerPid
    this.locks = locks
    this._slotTable = options.slotTable
    this.pinRegistry = options.pinRegistry
    this.onLastFdClosed = options.onLastFdClosed
    this.onLastRef = options.onLastRef
    this.holdHooks = options.endpointHolds
    this.holds = options.endpointHolds
      ? new EndpointHolds((ofd) => this.slotsOf(ofd), options.endpointHolds)
      : undefined
    this.maxFds = this._slotTable
      ? Math.min(MAX_OPEN_FDS_PER_PROCESS, this._slotTable.capacity)
      : MAX_OPEN_FDS_PER_PROCESS
  }

  get slotTable(): SharedSlotTableWriter | undefined {
    return this._slotTable
  }

  /**
   * Mark this table as belonging to a staged (unpublished) context so staging file actions and
   * staged rollback never release live `taskPid` POSIX record locks owned by the active context.
   */
  setStaged(staged: boolean): void {
    this.staged = staged
    if (!staged) this.deferredLockReleases.clear()
  }

  /** Commit a staged descriptor table: clear staged mode and flush deferred POSIX lock releases. */
  commitStaged(): void {
    this.staged = false
    if (this.deferredLockReleases.size === 0) return
    const targets = Array.from(this.deferredLockReleases.values())
    this.deferredLockReleases.clear()
    if (!this.locks) return
    for (let i = 0; i < targets.length; i++) {
      this.locks.releaseProcessLocksOnInode(targets[i]!, this.lockOwnerPid)
    }
  }

  private assertSlotTableFits(writer: SharedSlotTableWriter): void {
    if (this.exited) {
      throw new VfsErrnoError(Errno.ESRCH, "Process has exited")
    }
    for (const entry of this.entries.values()) {
      if (entry.fd >= writer.capacity && !isRuntimeFd(entry.fd)) {
        throw new VfsErrnoError(Errno.EMFILE, "Slot table capacity smaller than open descriptors")
      }
    }
    for (const fd of this.reserved) {
      if (fd >= writer.capacity) {
        throw new VfsErrnoError(
          Errno.EMFILE,
          "Slot table capacity smaller than reserved descriptors",
        )
      }
    }
  }

  /**
   * Attach a shared slot table to a process table created before its lane arrived (e.g. staged
   * spawn/exec) and hydrate every existing descriptor into it before acknowledging attach.
   */
  attachSlotTable(writer: SharedSlotTableWriter): void {
    if (this._slotTable !== undefined) {
      if (sameSlotTableBacking(this._slotTable, writer)) return
      throw new VfsErrnoError(
        Errno.EEXIST,
        "Process FD table already has a different slot table attached",
      )
    }
    this.assertSlotTableFits(writer)
    this._slotTable = writer
    this.maxFds = Math.min(MAX_OPEN_FDS_PER_PROCESS, writer.capacity)
    writer.clearAll()
    for (const entry of this.entries.values()) {
      entry.ofd.bindSlotTable(this)
      this.syncSlot(entry)
    }
  }

  /**
   * Detach the shared slot table without clearing its SAB cells (used when transferring an
   * already-mapped parent slot table into Phase 1 fork child mode and back).
   */
  detachSlotTable(): {
    readonly writer: SharedSlotTableWriter | undefined
    readonly dirtySlots: ReadonlySet<number>
  } {
    const writer = this._slotTable
    const dirty = this.dirtySlots ?? EMPTY_DIRTY_SLOTS
    for (const entry of this.entries.values()) {
      entry.ofd.unbindSlotTable(this)
    }
    this._slotTable = undefined
    this.dirtySlots = undefined
    return { writer, dirtySlots: dirty }
  }

  /**
   * Attach the parent's already-mapped slot table in place for Phase 1 fork child mode (I7/I13),
   * syncing open child slots with odd/even `SLOT_GEN` updates and tracking dirty slots.
   */
  attachSlotTableInPlace(writer: SharedSlotTableWriter): void {
    if (this._slotTable !== undefined) {
      throw new VfsErrnoError(Errno.EEXIST, "Process FD table already has a slot table attached")
    }
    this.assertSlotTableFits(writer)
    this._slotTable = writer
    this.maxFds = Math.min(MAX_OPEN_FDS_PER_PROCESS, writer.capacity)
    this.dirtySlots = new Set<number>()
    for (const entry of this.entries.values()) {
      entry.ofd.bindSlotTable(this)
      this.syncSlot(entry)
    }
  }

  /**
   * Reattach a borrowed slot table back to the parent context on Phase 1 fork child exit:
   * clears child-only dirty slots and re-hydrates every open parent slot (bumping `SLOT_GEN`
   * and picking up any shared-OFD status-flag changes made while detached).
   */
  reattachSlotTable(writer: SharedSlotTableWriter, dirtySlots: ReadonlySet<number>): void {
    if (this._slotTable !== undefined) {
      if (sameSlotTableBacking(this._slotTable, writer)) return
      throw new VfsErrnoError(
        Errno.EEXIST,
        "Process FD table already has a different slot table attached",
      )
    }
    this.assertSlotTableFits(writer)
    this._slotTable = writer
    this.maxFds = Math.min(MAX_OPEN_FDS_PER_PROCESS, writer.capacity)
    for (const fd of dirtySlots) {
      if (!this.entries.has(fd) && fd >= 0 && fd < writer.capacity) {
        writer.clearSlot(fd)
      }
    }
    for (const entry of this.entries.values()) {
      entry.ofd.bindSlotTable(this)
      this.syncSlot(entry)
    }
  }

  get size(): number {
    return this.entries.size
  }

  get(fd: number): ProcessFdEntry | undefined {
    return this.entries.get(fd)
  }

  require(fd: number, requiredRight?: bigint): ProcessFdEntry {
    const entry = this.entries.get(fd)
    if (!entry || entry.ofd.isClosed) {
      throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${fd}`)
    }
    if (requiredRight !== undefined && (entry.rights & requiredRight) !== requiredRight) {
      throw new VfsErrnoError(Errno.EACCES, `Descriptor ${fd} lacks required right`)
    }
    return entry
  }

  /**
   * Refuse a request that runs under WASI `right` unless slot `fd` (still at `incarnation`, `0`:
   * any) holds it in its exact grant (every bit, or with `anyOf` at least one): the request is
   * authorized when it starts, not by the coarse `FD_RIGHT_*` bits its operation checks.
   */
  requireWasiRight(fd: number, incarnation: number, right: bigint, anyOf = false): void {
    const entry = this.require(fd)
    if (incarnation !== 0 && entry.slotIncarnation !== incarnation) {
      throw new VfsErrnoError(Errno.EBADF, `Descriptor ${fd} was replaced`)
    }
    const held = entry.grant.base & right
    if (anyOf ? held === 0n : held !== right) {
      throw new VfsErrnoError(Errno.ENOTCAPABLE, `Descriptor ${fd} grant lacks the right`)
    }
  }

  private requireGrant(
    fd: number,
    requiredRight?: bigint,
    expectedIncarnation?: number,
  ): ProcessFdEntry {
    const entry = this.require(fd)
    if (
      expectedIncarnation !== undefined &&
      expectedIncarnation !== 0 &&
      entry.slotIncarnation !== expectedIncarnation
    ) {
      throw new VfsErrnoError(Errno.ESTALE, `Descriptor ${fd} slot incarnation mismatch`)
    }
    if (requiredRight !== undefined && (entry.rights & requiredRight) !== requiredRight) {
      throw new VfsErrnoError(Errno.EACCES, `Descriptor ${fd} lacks required right`)
    }
    return entry
  }

  /** Every slot the process holds, its runtime band included, in no particular order. */
  heldEntries(): IterableIterator<ProcessFdEntry> {
    return this.entries.values()
  }

  /** Guest-visible entries in fd order; runtime-band slots stay out of every listing. */
  listEntries(): readonly ProcessFdEntry[] {
    const entries = Array.from(this.entries.values()).filter((entry) => !isRuntimeFd(entry.fd))
    entries.sort((a, b) => a.fd - b.fd)
    return entries
  }

  /** Reserve one free descriptor slot >= `minFd` synchronously before dequeueing/creating resources. */
  reserveSlot(minFd = 0): FdSlotReservation {
    if (this.exited) {
      throw new VfsErrnoError(Errno.ESRCH, "Process has exited")
    }
    return this.reserveFree(this.findFreeFd(minFd))
  }

  /** Reserve the lowest free runtime-band slot (`RUNTIME_FD_BASE`), committed close-on-exec. */
  reserveRuntimeSlot(): FdSlotReservation {
    if (this.exited) {
      throw new VfsErrnoError(Errno.ESRCH, "Process has exited")
    }
    let fd = RUNTIME_FD_BASE
    while (fd < RUNTIME_FD_BASE + RUNTIME_FD_COUNT && this.isTaken(fd)) fd++
    if (fd >= RUNTIME_FD_BASE + RUNTIME_FD_COUNT) {
      throw new VfsErrnoError(Errno.EMFILE, "Runtime descriptor band is full")
    }
    return this.reserveFree(fd)
  }

  private reserveFree(fd: number): FdSlotReservation {
    this.reserved.add(fd)
    let active = true
    return {
      fd,
      commit: (ofd, options) => {
        if (!active) throw new VfsErrnoError(Errno.EINVAL, "FD reservation already finalized")
        active = false
        if (this.exited || !this.reserved.has(fd)) {
          this.reserved.delete(fd)
          throw new VfsErrnoError(Errno.ESRCH, "Process exited before descriptor commit")
        }
        this.reserved.delete(fd)
        if (options?.retain) ofd.retain()
        ofd.attachDropHooks(this.pinRegistry, this.onLastRef, this.onLastFdClosed)
        const slotId = allocateFdSlotId()
        const rights = options?.rights ?? FD_RIGHTS_ALL
        const entry: ProcessFdEntry = {
          fd,
          slotId,
          slotIncarnation: slotIncarnationOf(slotId),
          ofd,
          cloexec: Boolean(options?.cloexec) || isRuntimeFd(fd),
          rights,
          grant: installGrant(ofd, rights, options?.grant),
        }
        this.entries.set(fd, entry)
        ofd.bindSlotTable(this)
        this.syncSlot(entry)
        return fd
      },
      release: () => {
        if (!active) return
        active = false
        this.reserved.delete(fd)
      },
    }
  }

  /**
   * Reserve `fd` for the process's lifetime so no allocation ever lands on it (the guest's
   * host-call descriptor). A fork child keeps the reservation; spawn and exec successors make
   * their own. Refused with `EBUSY` while a slot holds `fd`.
   */
  reserveFd(fd: number): void {
    if (!Number.isInteger(fd) || fd < 0) {
      throw new VfsErrnoError(Errno.EBADF, `Invalid descriptor ${fd}`)
    }
    // An fd past the table's capacity can never be allocated, so it needs no reservation.
    if (fd >= this.maxFds) return
    if (this.entries.has(fd) || this.reserved.has(fd)) {
      throw new VfsErrnoError(Errno.EBUSY, `Descriptor ${fd} is in use`)
    }
    this.lifetimeReserved.add(fd)
  }

  /** Install a newly created (already refcount=1) or retained OFD at the lowest free fd >= minFd. */
  install(ofd: CanonicalOfd, options?: SlotInstallOptions & { readonly minFd?: number }): number {
    const slot = this.reserveSlot(options?.minFd ?? 0)
    try {
      return slot.commit(ofd, options)
    } catch (err) {
      slot.release()
      throw err
    }
  }

  /**
   * Install a new pipe-end, terminal or device slot at the lowest free fd. Its exact grant is the
   * requested one within what its kind can serve, and its kernel rights are that grant's projection.
   */
  installEndpoint(request: EndpointSlotRequest, targetFd?: number): number {
    if (targetFd !== undefined) return this.installEndpointAt(request, targetFd)
    // Reserved before the resource is built, so a pipe end refused for EMFILE spends no id.
    const slot = this.reserveSlot()
    try {
      const resource = endpointResource(request)
      const options = endpointInstallOptions(resource, request.grant, request.cloexec)
      const ofd = new CanonicalOfd(resource)
      const fd = slot.commit(ofd, options)
      this.holdEndpoint(ofd, request)
      return fd
    } catch (error) {
      slot.release()
      throw error
    }
  }

  /** Install an endpoint slot at exactly `targetFd`, replacing whatever slot is there. */
  private installEndpointAt(request: EndpointSlotRequest, targetFd: number): number {
    this.requireTarget(targetFd)
    const resource = endpointResource(request)
    const options = endpointInstallOptions(resource, request.grant, request.cloexec)
    const ofd = new CanonicalOfd(resource)
    const fd = this.installAt(targetFd, ofd, options)
    this.holdEndpoint(ofd, request)
    return fd
  }

  /** Hold what an installed endpoint's lane handed over: a pipe end's ring or a terminal. */
  private holdEndpoint(ofd: CanonicalOfd, request: EndpointSlotRequest): void {
    if (request.terminal === undefined) {
      this.holdRing(ofd, request.ring)
      return
    }
    if (ofd.resource.kind !== OfdResourceKind.TTY || !this.holds || !this.acceptingHolds()) return
    this.holds.hold(ofd, {
      kind: HeldEndpointKind.TERMINAL,
      ...request.terminal,
      holdId: allocateDescriptionId(),
    })
  }

  /**
   * Hold `ring` for the lane that installed pipe end `ofd`, when this table holds endpoints: the
   * process's last slot of the end then decides when the ring reference goes.
   */
  private holdRing(ofd: CanonicalOfd, binding: PipeRingBinding | undefined): void {
    const resource = ofd.resource
    if (binding === undefined || resource.kind !== OfdResourceKind.PIPE_END) return
    if (!this.holds || !this.acceptingHolds()) return
    this.holds.hold(ofd, {
      kind: HeldEndpointKind.PIPE_RING,
      ...binding,
      direction: resource.direction,
      holdId: allocateDescriptionId(),
    })
  }

  /** Whether a new endpoint may be held: something serves held endpoints, and slots publish. */
  private acceptingHolds(): boolean {
    return this.holds?.accepting === true && this._slotTable !== undefined
  }

  /**
   * Run `run`, a request's closes and replacements, for a lane that holds (`held`) the endpoint of
   * any slot it closes; the endpoint the lane releases now (`ReplyFlagBit.RELEASE_HERE`), if any.
   */
  releasing(held: boolean, run: () => void): EndpointRelease | undefined {
    if (!this.holds) {
      run()
      return undefined
    }
    return this.holds.releasing(held, run)
  }

  /**
   * This table's hold of the ring of the pipe end slot `fd` binds at `incarnation`, and its OFD,
   * once the slot's exact grant holds WASI `right`: `EBADF` when the slot is gone or replaced,
   * `ENOTCAPABLE` when its grant lacks the right, `undefined` when this table does not hold the
   * end's ring.
   */
  heldRing(
    fd: number,
    incarnation: number,
    right: bigint,
  ): ({ readonly ofd: CanonicalOfd } & HeldPipeRing) | undefined {
    this.requireWasiRight(fd, incarnation, right)
    const ofd = this.require(fd).ofd
    const binding = this.ringOf(ofd)
    return binding === undefined ? undefined : { ofd, ...binding }
  }

  /** The ring reference this table holds or borrows for pipe end `ofd`. */
  private ringOf(ofd: CanonicalOfd): HeldPipeRing | undefined {
    return this.holds?.ring(ofd) ?? this.lender?.ringOf(ofd)
  }

  /**
   * The FIFO end the caller's slot `fd` binds at `incarnation`, and its OFD, once the slot's exact
   * grant holds WASI `right`; `undefined` for any other endpoint.
   */
  heldFifo(
    fd: number,
    incarnation: number,
    right: bigint,
  ): { readonly ofd: CanonicalOfd; readonly fifo: FifoEnd } | undefined {
    this.requireWasiRight(fd, incarnation, right)
    const ofd = this.require(fd).ofd
    const resource = ofd.resource
    if (resource.kind !== OfdResourceKind.PIPE_END || resource.fifo === undefined) return undefined
    return { ofd, fifo: resource.fifo }
  }

  /**
   * The synthetic file whose shared cursor the caller's slot `fd` binds at `incarnation`, once its
   * exact grant holds `right` (any bit of it with `anyOf`); `undefined` for any other endpoint.
   */
  heldCursor(
    fd: number,
    incarnation: number,
    right: bigint,
    anyOf: boolean,
  ):
    | { readonly ofd: CanonicalOfd; readonly cursor: SharedCursorBinding; readonly unit: number }
    | undefined {
    this.requireWasiRight(fd, incarnation, right, anyOf)
    const ofd = this.require(fd).ofd
    const resource = ofd.resource
    if (resource.kind !== OfdResourceKind.DEVICE || resource.cursor === undefined) return undefined
    return { ofd, cursor: resource.cursor, unit: resource.unit }
  }

  /** Refuse a target fd outside the table, or one held reserved, before anything is built. */
  private requireTarget(targetFd: number): void {
    if (!Number.isInteger(targetFd) || targetFd < 0 || targetFd >= this.maxFds) {
      throw new VfsErrnoError(Errno.EBADF, `Invalid target descriptor ${targetFd}`)
    }
    if (this.reserved.has(targetFd) || this.lifetimeReserved.has(targetFd)) {
      throw new VfsErrnoError(Errno.EBUSY, `Descriptor ${targetFd} is currently reserved`)
    }
  }

  /**
   * Install both ends of a new pipe at the two lowest free fds, read end first, or neither: both
   * slots are reserved before either commits.
   */
  installPipe(request: PipeSlotsRequest): readonly [number, number] {
    const read = this.reserveSlot()
    let write: FdSlotReservation
    let pipeId: number
    try {
      write = this.reserveSlot()
    } catch (error) {
      read.release()
      throw error
    }
    try {
      // Taken once both slots are reserved, so a pipe() refused for EMFILE spends no id.
      pipeId = allocatePipeId()
    } catch (error) {
      read.release()
      write.release()
      throw error
    }
    const readEnd = pipeEndResource(pipeId, PipeDirection.READ)
    const writeEnd = pipeEndResource(pipeId, PipeDirection.WRITE)
    const grant = (base: bigint) => ({ base, inheriting: 0n })
    let readFd: number
    const readOfd = new CanonicalOfd(readEnd)
    try {
      readFd = read.commit(
        readOfd,
        endpointInstallOptions(readEnd, grant(request.readBase), request.cloexec),
      )
    } catch (error) {
      read.release()
      write.release()
      throw error
    }
    try {
      const writeOfd = new CanonicalOfd(writeEnd)
      const writeFd = write.commit(
        writeOfd,
        endpointInstallOptions(writeEnd, grant(request.writeBase), request.cloexec),
      )
      this.holdRing(readOfd, request.rings?.[0])
      this.holdRing(writeOfd, request.rings?.[1])
      return [readFd, writeFd]
    } catch (error) {
      write.release()
      this.close(readFd)
      throw error
    }
  }

  /**
   * Install at an exact fd number (used for stdio 0/1/2 or dup2/dup3). The replacement commits
   * synchronously; the replaced entry's last-reference reclamation runs afterwards (`reclaimed`).
   */
  installAt(targetFd: number, ofd: CanonicalOfd, options?: SlotInstallOptions): number {
    if (!Number.isInteger(targetFd) || targetFd < 0 || targetFd >= this.maxFds) {
      throw new VfsErrnoError(Errno.EBADF, `Invalid target descriptor ${targetFd}`)
    }
    if (this.reserved.has(targetFd) || this.lifetimeReserved.has(targetFd)) {
      throw new VfsErrnoError(Errno.EBUSY, `Descriptor ${targetFd} is currently reserved`)
    }
    if (options?.retain) ofd.retain()
    ofd.attachDropHooks(this.pinRegistry, this.onLastRef, this.onLastFdClosed)
    const prev = this.entries.get(targetFd)
    const slotId = allocateFdSlotId()
    const rights = options?.rights ?? FD_RIGHTS_ALL
    const next: ProcessFdEntry = {
      fd: targetFd,
      slotId,
      slotIncarnation: slotIncarnationOf(slotId),
      ofd,
      cloexec: Boolean(options?.cloexec),
      rights,
      grant: installGrant(ofd, rights, options?.grant),
    }
    this.entries.set(targetFd, next)
    if (prev) prev.ofd.unbindSlotTable(this)
    ofd.bindSlotTable(this)
    this.syncSlot(next)
    if (prev) this.holds?.unbound(prev.ofd)
    if (prev) this.reclaimEntry(prev)
    return targetFd
  }

  /**
   * `dup` / `F_DUPFD` / `F_DUPFD_CLOEXEC`: share the OFD and copy the grant, with an optional
   * source-incarnation check and an atomic narrowing of the new slot's WASI rights base.
   */
  dup(
    oldFd: number,
    options?: {
      readonly minFd?: number
      readonly cloexec?: boolean
      readonly expectedSrcIncarnation?: number
      readonly attenuateWasiBase?: bigint
    },
  ): number {
    const src = this.requireGrant(oldFd, undefined, options?.expectedSrcIncarnation)
    const attenuate = options?.attenuateWasiBase
    const rights =
      attenuate === undefined
        ? src.rights
        : src.rights & wasiRightsToKernelMask(attenuate, isSocketResource(src.ofd))
    const grant =
      attenuate === undefined ? src.grant : narrowGrant(src.grant, attenuate, src.grant.inheriting)
    return this.install(src.ofd, {
      minFd: options?.minFd ?? 0,
      cloexec: options?.cloexec ?? false,
      rights,
      grant: withoutPreopen(grant),
      retain: true,
    })
  }

  /** `dup2` / `dup3`: atomically replace `newFd` sharing `oldFd`'s OFD, verifying source and optional dest incarnations. */
  dup2(
    oldFd: number,
    newFd: number,
    options?: {
      readonly cloexec?: boolean
      readonly isDup3?: boolean
      readonly expectedSrcIncarnation?: number
      readonly expectedDestIncarnation?: number
      /** Close `oldFd` in the same turn: `fd_renumber` and exact placement. */
      readonly move?: boolean
    },
  ): number {
    const src = this.require(oldFd)
    const expectedSrc = options?.expectedSrcIncarnation
    if (expectedSrc !== undefined && expectedSrc !== 0 && src.slotIncarnation !== expectedSrc) {
      throw new VfsErrnoError(Errno.EBADF, `Source descriptor ${oldFd} slot incarnation mismatch`)
    }
    if (oldFd === newFd) {
      if (options?.isDup3) {
        throw new VfsErrnoError(Errno.EINVAL, "dup3 forbids oldFd === newFd")
      }
      return newFd
    }
    const expectedDest = options?.expectedDestIncarnation
    if (expectedDest !== undefined && expectedDest !== 0) {
      const prev = this.entries.get(newFd)
      if (!prev || prev.slotIncarnation !== expectedDest) {
        throw new VfsErrnoError(
          Errno.ESTALE,
          `Target descriptor ${newFd} slot incarnation mismatch`,
        )
      }
    }
    if (options?.move) return this.move(src, newFd)
    return this.installAt(newFd, src.ofd, {
      cloexec: options?.cloexec ?? false,
      rights: src.rights,
      grant: withoutPreopen(src.grant),
      retain: true,
    })
  }

  /**
   * Renumber `src` to `newFd` in one turn: the same descriptor (flags, rights, grant and preopen
   * name) under a new number. Unlike `dup2` then `close`, it releases no POSIX record lock.
   */
  private move(src: ProcessFdEntry, newFd: number): number {
    const installed = this.installAt(newFd, src.ofd, {
      cloexec: src.cloexec,
      rights: src.rights,
      grant: src.grant,
      retain: true,
    })
    this.dropMoved(src)
    return installed
  }

  /**
   * Move slot `fd` to the lowest free runtime-band slot (`RUNTIME_FD_BASE`): its number is free
   * at once, as `close` frees it, while whatever still holds the slot keeps the open file.
   */
  park(fd: number, expectedSrcIncarnation?: number): number {
    const src = this.require(fd)
    if (
      expectedSrcIncarnation !== undefined &&
      expectedSrcIncarnation !== 0 &&
      src.slotIncarnation !== expectedSrcIncarnation
    ) {
      throw new VfsErrnoError(Errno.EBADF, `Descriptor ${fd} slot incarnation mismatch`)
    }
    if (isRuntimeFd(fd)) return fd
    const parked = this.reserveRuntimeSlot().commit(src.ofd, {
      cloexec: true,
      rights: src.rights,
      grant: src.grant,
      retain: true,
    })
    this.dropMoved(src)
    return parked
  }

  /** Remove the source of a move: its slot is gone, and its OFD reference went to the new slot. */
  private dropMoved(src: ProcessFdEntry): void {
    this.entries.delete(src.fd)
    src.ofd.unbindSlotTable(this)
    this.holds?.unbound(src.ofd)
    this.dirtySlots?.add(src.fd)
    this.clearSlotCell(src.fd)
    this.trackReclaim(src.ofd.drop())
  }

  /** POSIX `posix_spawn_file_actions_adddup2`: clears `FD_CLOEXEC` even when `oldFd === newFd`. */
  dup2ForSpawn(oldFd: number, newFd: number): ProcessFdEntry {
    const src = this.require(oldFd)
    if (oldFd === newFd) {
      src.cloexec = false
      this.syncSlot(src)
      return src
    }
    this.dup2(oldFd, newFd, { cloexec: false })
    return this.require(newFd)
  }

  /**
   * Narrow slot `fd`'s WASI grant to `base`/`inheriting` (never widens), and with `kernelRights`
   * its kernel rights to the projection of the new base; name the slot's preopen once when
   * `preopen` is given. Every
   * call republishes the slot, bumping its generation, so a lane caching the grant refetches it.
   */
  narrowGrant(
    fd: number,
    base: bigint,
    inheriting: bigint,
    options?: {
      readonly preopen?: string
      readonly expectedIncarnation?: number
      /** Narrow the kernel rights to the new base's projection as well. */
      readonly kernelRights?: boolean
    },
  ): SlotDescription {
    const entry = this.requireGrant(fd, undefined, options?.expectedIncarnation)
    const preopen = options?.preopen
    if (
      preopen !== undefined &&
      entry.grant.preopen !== undefined &&
      entry.grant.preopen !== preopen
    ) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `Descriptor ${fd} is already preopen ${entry.grant.preopen}`,
      )
    }
    const narrowed = narrowGrant(entry.grant, base, inheriting)
    entry.grant = preopen === undefined ? narrowed : { ...narrowed, preopen }
    if (options?.kernelRights) {
      entry.rights &= wasiRightsToKernelMask(entry.grant.base, isSocketResource(entry.ofd))
    }
    this.syncSlot(entry)
    return this.describe(fd)
  }

  /** The current grant and identity of slot `fd`, as one lane reply describes it. */
  describe(fd: number, expectedIncarnation?: number): SlotDescription {
    const entry = this.requireGrant(fd, undefined, expectedIncarnation)
    const meta = slotMetaForResource(entry.ofd.resource)
    const ring = this.ringOf(entry.ofd)?.ring
    const held = this.holds?.holds(entry.ofd) === true || ring !== undefined
    return {
      fd,
      generation: this.slotGeneration(fd),
      descId: entry.ofd.slotDescId,
      slotIncarnation: entry.slotIncarnation,
      kind: meta.kind,
      endpointId: meta.endpointId,
      datagram: meta.datagram,
      cloexec: entry.cloexec,
      access: rightsToSlotAccess(entry.rights) & meta.accessMask,
      grant: entry.grant,
      relay: meta.relay || held,
      directoryWake: ring?.directoryWake === true,
      viaCtty:
        entry.ofd.resource.kind === OfdResourceKind.TTY && entry.ofd.resource.viaCtty === true,
      kernelStatus: isFifoDescription(entry.ofd),
      directory:
        entry.ofd.resource.kind === OfdResourceKind.VFS && entry.ofd.resource.file.directory,
      append: meta.append,
    }
  }

  getFdFlags(fd: number): number {
    return this.require(fd).cloexec ? FD_FLAG_CLOEXEC : 0
  }

  /** Set slot `fd`'s close-on-exec flag; returns the generation step the change made. */
  setFdFlags(fd: number, flags: number, expectedIncarnation?: number): GenerationStep {
    const entry = this.requireGrant(fd, undefined, expectedIncarnation)
    const before = this.slotGeneration(fd)
    entry.cloexec = (flags & FD_FLAG_CLOEXEC) !== 0
    this.syncSlot(entry)
    return { before, after: this.slotGeneration(fd) }
  }

  getStatusFlags(fd: number): number {
    const ofd = this.require(fd).ofd
    let flags = accessStatusBits(ofd)
    if (ofd.nonBlock) flags |= STATUS_FLAG_NONBLOCK
    if (ofd.resource.kind === OfdResourceKind.VFS) {
      if (ofd.resource.file.append) flags |= STATUS_FLAG_APPEND
      if (ofd.resource.file.syncOnWrite) flags |= STATUS_FLAG_SYNC
    }
    return flags
  }

  /**
   * Set slot `fd`'s open file description status flags; returns the generation step the change
   * made to slot `fd` (every slot bound to the description republishes).
   */
  setStatusFlags(fd: number, flags: number, expectedIncarnation?: number): GenerationStep {
    const ofd = this.requireGrant(fd, FD_RIGHT_SET_FLAGS, expectedIncarnation).ofd
    const before = this.slotGeneration(fd)
    ofd.nonBlock = (flags & STATUS_FLAG_NONBLOCK) !== 0
    if (ofd.resource.kind === OfdResourceKind.VFS) {
      ofd.resource.file.setAppend((flags & STATUS_FLAG_APPEND) !== 0)
    }
    ofd.syncBoundSlotTables()
    return { before, after: this.slotGeneration(fd) }
  }

  /** Slot `fd`'s seqlock generation (`0` without a shared slot table). */
  private slotGeneration(fd: number): number {
    if (!this.hasSlotCell(fd)) return 0
    return this._slotTable?.generation(fd) ?? 0
  }

  /**
   * Synchronously snapshot & clone table for `fork()` (retains shared OFDs, cloexec, and rights;
   * POSIX record locks are NOT inherited, while OFD/flock locks and status flags stay shared).
   */
  cloneForFork(
    options: ProcessFdTableOptions & {
      /** A fork child runs the same image, so it keeps the host-call reservation. */
      readonly keepReservations?: boolean
      /**
       * A Phase 1 fork child runs in the parent's realm, whose runtime keeps using the band slots
       * it opened, so the child keeps them at the same numbers and incarnations.
       */
      readonly keepRuntimeBand?: boolean
      /**
       * A Phase 1 fork child exits with its parent, so it borrows the parent's ring references
       * rather than reserving its own (`lender`).
       */
      readonly borrowHolds?: boolean
    },
  ): ProcessFdTable {
    const child = this.retainInto(
      options.keepRuntimeBand ? Array.from(this.heldEntries()) : this.listEntries(),
      undefined,
      {
        lockOwnerPid: options.lockOwnerPid,
        slotTable: options.slotTable,
        pinRegistry: options.pinRegistry ?? this.pinRegistry,
        onLastFdClosed: options.onLastFdClosed ?? this.onLastFdClosed,
        onLastRef: options.onLastRef ?? this.onLastRef,
        endpointHolds: this.holdHooks,
      },
      true,
    )
    if (options.keepReservations) {
      for (const fd of this.lifetimeReserved) child.lifetimeReserved.add(fd)
    }
    if (options.borrowHolds) child.lender = this
    return child
  }

  /**
   * Spawn: a fresh table holding the listed file, directory, canonical socket, held pipe end and
   * FIFO end descriptors (`exportsBySlot`) at the child fds `targets` names (fds 0..n-1 without
   * it), keeping each entry's own rights. Every entry is checked before any OFD is retained; the
   * pipe ends' references come after (`inheritHolds`).
   */
  cloneSelected(
    fds: readonly number[],
    options: ProcessFdTableOptions & {
      readonly expectedIncarnations?: readonly number[]
      readonly targets?: readonly number[]
    },
  ): ProcessFdTable {
    const limit = options.slotTable
      ? Math.min(MAX_OPEN_FDS_PER_PROCESS, options.slotTable.capacity)
      : MAX_OPEN_FDS_PER_PROCESS
    const { entries, targets } = this.selectForClone(fds, options, limit)
    return this.retainInto(entries, targets, {
      lockOwnerPid: options.lockOwnerPid,
      slotTable: options.slotTable,
      pinRegistry: options.pinRegistry ?? this.pinRegistry,
      onLastFdClosed: options.onLastFdClosed ?? this.onLastFdClosed,
      onLastRef: options.onLastRef ?? this.onLastRef,
      endpointHolds: this.holdHooks,
    })
  }

  /** Validate a requested placement without taking references or allocating slots. */
  selectForClone(
    fds: readonly number[],
    options: {
      readonly expectedIncarnations?: readonly number[]
      readonly targets?: readonly number[]
    },
    limit = MAX_OPEN_FDS_PER_PROCESS,
  ): { entries: ProcessFdEntry[]; targets: readonly number[] } {
    if (fds.length > limit) {
      throw new VfsErrnoError(Errno.EMFILE, "Process file descriptor limit reached")
    }
    const expectedIncarnations = options.expectedIncarnations
    const entries = fds.map((fd, index) => {
      const entry = this.require(fd)
      const expectedInc = expectedIncarnations?.[index]
      if (expectedInc !== undefined && expectedInc !== 0 && entry.slotIncarnation !== expectedInc) {
        throw new VfsErrnoError(Errno.EBADF, `Descriptor ${fd} slot incarnation mismatch`)
      }
      if (!this.exportsBySlot(entry)) {
        throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${fd}`)
      }
      return entry
    })
    const targets = options.targets ?? Array.from(fds, (_fd, index) => index)
    requireDistinctTargets(targets, fds.length)
    return { entries, targets }
  }

  /**
   * Clone each of `fds` the parent holds, at its own number and of any kind, keeping close-on-exec
   * (a spawn's file actions apply next); an fd the parent does not hold is skipped.
   */
  cloneHeld(fds: readonly number[], options: ProcessFdTableOptions): ProcessFdTable {
    const held = new Set<number>()
    for (const fd of fds) if (this.entries.has(fd) && !isRuntimeFd(fd)) held.add(fd)
    const entries = this.listEntries().filter((entry) => held.has(entry.fd))
    return this.retainInto(entries, undefined, {
      lockOwnerPid: options.lockOwnerPid,
      slotTable: options.slotTable,
      pinRegistry: options.pinRegistry ?? this.pinRegistry,
      onLastFdClosed: options.onLastFdClosed ?? this.onLastFdClosed,
      onLastRef: options.onLastRef ?? this.onLastRef,
      endpointHolds: this.holdHooks,
    })
  }

  /**
   * Exact staging: a fresh table holding ONLY the listed VFS, canonical socket, held pipe end and
   * FIFO end descriptors (`exportsBySlot`) at their original kernel fd numbers, keeping each
   * entry's own cloexec flag and rights. Every entry is checked before any OFD is retained; the
   * pipe ends' references come after (`inheritHolds`).
   */
  cloneSelectedExact(fds: readonly number[], options: ProcessFdTableOptions): ProcessFdTable {
    const seen = new Set<number>()
    const entries: ProcessFdEntry[] = []
    for (let index = 0; index < fds.length; index++) {
      const fd = fds[index]!
      if (seen.has(fd)) continue
      seen.add(fd)
      const entry = this.require(fd)
      if (!this.exportsBySlot(entry)) {
        throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${fd}`)
      }
      entries.push(entry)
    }
    return this.retainInto(entries, undefined, {
      lockOwnerPid: options.lockOwnerPid,
      slotTable: options.slotTable,
      pinRegistry: options.pinRegistry ?? this.pinRegistry,
      onLastFdClosed: options.onLastFdClosed ?? this.onLastFdClosed,
      onLastRef: options.onLastRef ?? this.onLastRef,
      endpointHolds: this.holdHooks,
    })
  }

  /**
   * Whether a spawn or exec may clone `entry` by its slot: a VFS, socket, ring-held, or FIFO
   * description. Any other endpoint reaches a child only through the lane that bound it.
   */
  private exportsBySlot(entry: ProcessFdEntry): boolean {
    const kind = entry.ofd.resource.kind
    if (kind === OfdResourceKind.VFS || kind === OfdResourceKind.SOCKET_END) return true
    return this.relaysBySlot(entry.ofd)
  }

  /**
   * The slots of `ofd` in this table, staged or attached. Only a held endpoint's close asks, so the
   * walk costs nothing on any other close.
   */
  private slotsOf(ofd: CanonicalOfd): number {
    let slots = 0
    for (const entry of this.entries.values()) if (entry.ofd === ofd) slots++
    return slots
  }

  /**
   * Whether `ofd` is an endpoint this table's lanes reach through the kernel's relay, which a clone
   * carries by its slot: a pipe end whose ring this table holds or borrows, whose clone then holds
   * a reference of its own (`inheritHolds`), or a FIFO end, whose reservation is the description's
   * and which the clone shares.
   */
  relaysBySlot(ofd: CanonicalOfd): boolean {
    return this.ringOf(ofd) !== undefined || isFifoDescription(ofd)
  }

  /**
   * The step after a spawn, exec or K7 fork clone: `child`, the clone, holds a ring reference of
   * its own, for process `pid`, on every pipe end it shares with this table whose ring this table
   * holds or borrows, or only on those at the fds `keep` names. Its lanes then reach the end
   * through the relay, and its own last close of the end releases that reference whoever else
   * still holds the description, as each process's close does in Linux. The sources are taken
   * before the first reservation, and each description stays pinned until its reservation is held,
   * so a close of this table's last slot meanwhile retires this table's reference only after the
   * child holds its own. One reservation per description, in clone order and one at a time, so two
   * reservations for `pid` on one pipe never race in the kernel; none once `child` exited. A FIFO
   * end keeps its ring reservation on the description, not here, so the child shares it and takes
   * none. An exec can reserve from `reserved` before the child has slots. Its final snapshot
   * retires unused reservations and inherits only newly needed references. Rejects with
   * `ENOTSUP` for a context that runs for no task, which has no pid to reserve
   * for; the caller retires `child`, which releases what was inherited.
   */
  async inheritHolds(
    child: ProcessFdTable,
    pid: number,
    keep?: readonly number[],
    reserved?: readonly ProcessFdEntry[],
  ): Promise<void> {
    const hooks = this.holdHooks
    if (!hooks) return
    const sources = this.inheritedSources(child, keep, reserved)
    if (sources.length === 0) return
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new VfsErrnoError(Errno.ENOTSUP, "A context with no task cannot hold a pipe end")
    }
    for (const { ofd } of sources) ofd.pinIo()
    let next = 0
    try {
      while (next < sources.length && !child.exited) {
        const { ofd, source } = sources[next]!
        const holdId = allocateDescriptionId()
        const ring = await hooks.inherit(source, pid, holdId)
        child.holdInherited(
          ofd,
          {
            ...source,
            ring: { ...ring, directoryWake: source.ring.directoryWake },
            holdId,
          },
          reserved !== undefined,
        )
        // Past this one before its unpin settles, so a rejected unpin never runs twice.
        next++
        await ofd.unpinIo()
      }
    } finally {
      for (let index = next; index < sources.length; index++) await sources[index]!.ofd.unpinIo()
    }
  }

  /**
   * Each description `child` shares with this table, at an fd `keep` names when given, whose ring
   * this table holds or borrows, once each.
   */
  private inheritedSources(
    child: ProcessFdTable,
    keep: readonly number[] | undefined,
    reserved: readonly ProcessFdEntry[] | undefined,
  ): { readonly ofd: CanonicalOfd; readonly source: HeldPipeRing }[] {
    const sources: { readonly ofd: CanonicalOfd; readonly source: HeldPipeRing }[] = []
    const kept = keep === undefined ? undefined : new Set(keep)
    const seen = new Set<CanonicalOfd>()
    for (const entry of reserved ?? child.entries.values()) {
      if (kept !== undefined && !kept.has(entry.fd)) continue
      const ofd = entry.ofd
      const source = seen.has(ofd) || child.holds?.holds(ofd) ? undefined : this.ringOf(ofd)
      if (!source) continue
      seen.add(ofd)
      sources.push({ ofd, source })
    }
    return sources
  }

  /**
   * Release every ring reference this table holds, once unpinned: a record whose inheritance
   * failed gives back what it took, whether or not its pid lives on.
   */
  retireHolds(): void {
    this.holds?.retireAll()
  }

  /**
   * Hold an inherited ring reference for `ofd`. A table that exited or dropped every slot of `ofd`
   * while the reference was being reserved retires it at once, so it never leaks.
   */
  private holdInherited(ofd: CanonicalOfd, held: HeldPipeRing, reserved: boolean): void {
    if (!this.exited && this.holds && (reserved || this.slotsOf(ofd) > 0)) {
      this.holds.hold(ofd, held)
      return
    }
    this.holdHooks?.retire({ ...held, unpinned: ofd.whenUnpinned() })
  }

  /** A sibling may have closed or replaced a pipe end after exec reserved its ring. */
  finishExecHolds(): void {
    this.holds?.releaseUnused()
  }

  /**
   * Retain each entry's OFD into a new table: fork and exec keep fd numbers; spawn places entry
   * `i` at `targets[i]`, with close-on-exec clear.
   */
  private retainInto(
    entries: readonly ProcessFdEntry[],
    targets: readonly number[] | undefined,
    options: ProcessFdTableOptions,
    preserveIncarnation = false,
  ): ProcessFdTable {
    const child = new ProcessFdTable(this.locks, options)
    for (let index = 0; index < entries.length; index++) {
      const fd = targets ? targets[index]! : entries[index]!.fd
      if (fd >= child.maxFds && !isRuntimeFd(fd)) {
        throw new VfsErrnoError(Errno.EMFILE, "Process file descriptor limit reached")
      }
    }
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!
      entry.ofd.retain()
      entry.ofd.attachDropHooks(child.pinRegistry, child.onLastRef, child.onLastFdClosed)
      const fd = targets ? targets[index]! : entry.fd
      const slotId = allocateFdSlotId()
      const cloned: ProcessFdEntry = {
        fd,
        slotId,
        slotIncarnation: preserveIncarnation ? entry.slotIncarnation : slotIncarnationOf(slotId),
        ofd: entry.ofd,
        cloexec: targets === undefined && entry.cloexec,
        rights: entry.rights,
        grant: entry.grant,
      }
      child.entries.set(fd, cloned)
      entry.ofd.bindSlotTable(child)
      child.syncSlot(cloned)
    }
    return child
  }

  /** Synchronously detach every `FD_CLOEXEC` entry for `exec()`; release them with `releaseDetachedEntries`. */
  detachCloexec(): ProcessFdEntry[] {
    const detached = Array.from(this.entries.values()).filter((entry) => entry.cloexec)
    for (const entry of detached) {
      this.entries.delete(entry.fd)
      entry.ofd.unbindSlotTable(this)
      this.dirtySlots?.add(entry.fd)
      this.clearSlotCell(entry.fd)
    }
    for (const entry of detached) this.holds?.unbound(entry.ofd)
    return detached
  }

  /** Close every open descriptor >= `lowFd` (`posix_spawn_file_actions_addclosefrom_np`). */
  closeFrom(lowFd: number): void {
    if (!Number.isInteger(lowFd) || lowFd < 0) {
      throw new VfsErrnoError(Errno.EBADF, `Invalid closefrom descriptor ${lowFd}`)
    }
    const detached = this.listEntries().filter((entry) => entry.fd >= lowFd)
    if (detached.length === 0) return
    for (const entry of detached) {
      this.entries.delete(entry.fd)
      entry.ofd.unbindSlotTable(this)
      this.dirtySlots?.add(entry.fd)
      this.clearSlotCell(entry.fd)
    }
    for (const entry of detached) this.holds?.unbound(entry.ofd)
    for (const entry of detached) this.cancelWaitersForEntry(entry)
    for (const entry of detached) this.reclaimEntry(entry)
  }

  /** Release entries detached by `detachCloexec()` (cancels ALL detached waiters BEFORE releasing locks or awaiting drops). */
  async releaseDetachedEntries(entries: readonly ProcessFdEntry[]): Promise<void> {
    // Pass 1: cancel waiters for the entire detached batch BEFORE any POSIX lock release can wake them!
    for (const entry of entries) {
      this.cancelWaitersForEntry(entry)
    }
    // Pass 2: synchronously release POSIX locks for every detached entry BEFORE the first await!
    for (const entry of entries) {
      this.releasePosixLocksForEntry(entry)
    }
    for (const entry of entries) {
      await entry.ofd.drop()
    }
  }

  /**
   * Close a single descriptor, enforcing POSIX close-any record lock release for this task. The
   * slot is removed synchronously (the commit point a request replies at); last-reference
   * reclamation (I1 pin wait, EOF, holder release) runs afterwards and is observed by `reclaimed`.
   */
  close(fd: number, expectedIncarnation?: number): void {
    const entry = this.entries.get(fd)
    if (!entry) throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${fd}`)
    if (
      expectedIncarnation !== undefined &&
      expectedIncarnation !== 0 &&
      entry.slotIncarnation !== expectedIncarnation
    ) {
      throw new VfsErrnoError(Errno.EBADF, `Descriptor ${fd} slot incarnation mismatch`)
    }
    this.closeEntry(entry)
  }

  /** `close`, unless slot `fd` is empty or holds another incarnation; whether it closed. */
  closeIfCurrent(fd: number, expectedIncarnation?: number): boolean {
    const entry = this.entries.get(fd)
    if (!entry) return false
    if (expectedIncarnation !== undefined && entry.slotIncarnation !== expectedIncarnation) {
      return false
    }
    this.closeEntry(entry)
    return true
  }

  private closeEntry(entry: ProcessFdEntry): void {
    const fd = entry.fd
    this.entries.delete(fd)
    entry.ofd.unbindSlotTable(this)
    this.dirtySlots?.add(fd)
    this.clearSlotCell(fd)
    this.holds?.unbound(entry.ofd)
    this.reclaimEntry(entry)
  }

  /**
   * Resolves once every last-reference reclamation started by `close`, `closeFrom` or a replacing
   * install so far has finished; rejects with the reclamation failures, each reported once.
   */
  async reclaimed(): Promise<void> {
    while (this.reclaiming.size > 0) {
      await Promise.all(Array.from(this.reclaiming))
    }
    const failures = this.reclaimFailures
    if (failures.length === 0) return
    this.reclaimFailures = []
    if (failures.length === 1) throw failures[0]
    throw new AggregateError(failures, "descriptor reclamation failed")
  }

  /**
   * Synchronously detach all descriptors and release task-scoped POSIX locks when exiting the last
   * live context. With `retireHolds`, a staged context that never ran (a rolled-back exec
   * successor, whose pid lives on in its source) releases the ring references it inherited;
   * otherwise the process's endpoints are revoked as it stops, and none is released here.
   */
  detachAllForExit(options?: {
    readonly releaseTaskLocks?: boolean
    readonly retireHolds?: boolean
  }): ProcessFdEntry[] {
    this.exited = true
    this.deferredLockReleases.clear()
    if (options?.retireHolds) this.holds?.retireAll()
    else this.holds?.forget()
    const all = Array.from(this.entries.values())
    this.entries.clear()
    this.reserved.clear()
    this._slotTable?.clearAll()
    for (const entry of all) {
      entry.ofd.unbindSlotTable(this)
      this.cancelWaitersForEntry(entry)
    }
    this._slotTable = undefined
    this.dirtySlots = undefined
    const releaseTaskLocks = options?.releaseTaskLocks ?? !this.staged
    if (releaseTaskLocks) this.locks?.releaseAllForProcess(this.lockOwnerPid)
    return all
  }

  /**
   * Synchronously detach all descriptors when retiring a superseded context (e.g. exec predecessor).
   * Cancels pending lock waiters for all detached slots; when `releaseCloexecLocks` is set (exec
   * commit), releases POSIX record locks for `FD_CLOEXEC` descriptors while preserving locks held
   * through inherited descriptors (I5).
   */
  detachAllForContextRetire(options?: {
    readonly releaseCloexecLocks?: boolean
  }): ProcessFdEntry[] {
    this.exited = true
    this.deferredLockReleases.clear()
    // The process lives on in its successor, which holds its own references.
    this.holds?.retireAll()
    const all = Array.from(this.entries.values())
    this.entries.clear()
    this.reserved.clear()
    this._slotTable?.clearAll()
    for (const entry of all) {
      entry.ofd.unbindSlotTable(this)
      this.cancelWaitersForEntry(entry)
    }
    this._slotTable = undefined
    this.dirtySlots = undefined
    if (options?.releaseCloexecLocks && !this.staged) {
      for (const entry of all) {
        if (entry.cloexec) this.releasePosixLocksForEntry(entry)
      }
    }
    return all
  }

  /** Retire this context without releasing task-owned POSIX record locks on inherited descriptors (I5). */
  async retireContext(options?: { readonly releaseCloexecLocks?: boolean }): Promise<void> {
    const all = this.detachAllForContextRetire(options)
    for (const entry of all) {
      await entry.ofd.drop()
    }
    await this.reclaimed()
  }

  /** Close all descriptors on process exit and release all POSIX record locks held by this task. */
  async closeAll(): Promise<void> {
    const all = this.detachAllForExit()
    for (const entry of all) {
      await entry.ofd.drop()
    }
    await this.reclaimed()
  }

  /** Republish every slot in this table that references `ofd` after shared status flags change. */
  syncAllSlotsForOfd(ofd: CanonicalOfd): void {
    if (!this.slotTable) return
    for (const entry of this.entries.values()) {
      if (entry.ofd === ofd) this.syncSlot(entry)
    }
  }

  /** Whether `fd` has a cell in the shared slot table (runtime-band slots never do). */
  private hasSlotCell(fd: number): boolean {
    return this._slotTable !== undefined && fd < this._slotTable.capacity
  }

  private clearSlotCell(fd: number): void {
    const table = this._slotTable
    if (table !== undefined && fd < table.capacity) table.clearSlot(fd)
  }

  private syncSlot(entry: ProcessFdEntry): void {
    if (!this.slotTable || !this.hasSlotCell(entry.fd)) return
    this.dirtySlots?.add(entry.fd)
    const meta = slotMetaForResource(entry.ofd.resource)
    this.slotTable.writeSlot(entry.fd, {
      descId: entry.ofd.slotDescId,
      kind: meta.kind,
      cloexec: entry.cloexec,
      nonBlock: entry.ofd.nonBlock,
      append: meta.append,
      datagram: meta.datagram,
      access: rightsToSlotAccess(entry.rights) & meta.accessMask,
      endpointId: meta.endpointId,
      slotIncarnation: entry.slotIncarnation,
    })
  }

  private isTaken(fd: number): boolean {
    return this.entries.has(fd) || this.reserved.has(fd) || this.lifetimeReserved.has(fd)
  }

  private findFreeFd(minFd: number): number {
    if (!Number.isInteger(minFd) || minFd < 0 || minFd >= this.maxFds) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid minimum descriptor ${minFd}`)
    }
    let fd = minFd
    while (fd < this.maxFds && this.isTaken(fd)) {
      fd++
    }
    if (fd >= this.maxFds) {
      throw new VfsErrnoError(Errno.EMFILE, "No available descriptor >= minFd")
    }
    return fd
  }

  private cancelWaitersForEntry(entry: ProcessFdEntry): void {
    if (this.locks && entry.ofd.resource.kind === OfdResourceKind.VFS) {
      const f = entry.ofd.resource.file
      this.locks.cancelWaitersForFdSlot(
        { fsId: f.fsId, ino: f.inode },
        { pid: this.lockOwnerPid, ofdId: f.ofdId, fdId: entry.slotId },
      )
    }
  }

  private releasePosixLocksForEntry(entry: ProcessFdEntry): void {
    if (!this.locks || entry.ofd.resource.kind !== OfdResourceKind.VFS) return
    const f = entry.ofd.resource.file
    if (this.staged) {
      this.deferredLockReleases.set(`${f.fsId}:${f.inode}`, { fsId: f.fsId, ino: f.inode })
      return
    }
    // POSIX rule: closing ANY fd referencing an inode releases ALL POSIX record locks of this task on that inode,
    // and cancels any blocked waiter registered by this exact FD slot!
    this.locks.releaseOnFdClose(
      { fsId: f.fsId, ino: f.inode },
      { pid: this.lockOwnerPid, ofdId: f.ofdId, fdId: entry.slotId },
    )
  }

  /** Release task POSIX locks now and drop the slot's description reference outside the request. */
  private reclaimEntry(entry: ProcessFdEntry): void {
    this.releasePosixLocksForEntry(entry)
    this.trackReclaim(entry.ofd.drop())
  }

  private trackReclaim(drop: Promise<void>): void {
    const reclaim = drop.then(
      () => {
        this.reclaiming.delete(reclaim)
      },
      (error: unknown) => {
        this.reclaiming.delete(reclaim)
        this.reclaimFailures.push(error)
      },
    )
    this.reclaiming.add(reclaim)
  }
}
