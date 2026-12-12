import {
  EACCES,
  EAGAIN,
  EBADF,
  EBUSY,
  EINTR,
  EINVAL,
  EIO,
  ENOENT,
  ENOSPC,
  ENOTTY,
  ENXIO,
  EPERM,
} from "../../core/control/errno.ts"
import {
  TtyWaiterKind,
  type DrainWaiter,
  type ReadWaiter,
  type TtyWaiter,
  type WriteWaiter,
} from "./waiters.js"
import { ProcessError, Signal } from "../types.js"
import { TtyDiscipline, type TtyReadOutcome } from "./discipline.js"
import {
  decodeTermios,
  decodeWinsize,
  encodeTermios,
  encodeWinsize,
  MAX_PTYS,
  MAX_TTY_GENERATION,
  TERMIOS_BYTES,
  TTY_FORK_CHILD_SIGTTIN_ERRNO,
  TTY_FORK_CHILD_SIGTTOU_ERRNO,
  TTY_JOB_CONTROL_RETRY,
  TTY_JOB_CONTROL_RETRY_ERRNO,
  TTY_OPEN_FLAGS_MASK,
  TtyFlowAction,
  TtyFlushSelector,
  TtyIoctl,
  TtyOpenFlag,
  TtyTableWriter,
  WINSIZE_BYTES,
  type Termios,
  TtyRole,
} from "./table.js"
import { SignalClaim } from "../signals.js"
import { callerSignalClaim, HOST_TTY_CALLER, HOST_TTY_IMAGE_KEY, type TtyCaller } from "./caller.js"
import { TtyRoleWord } from "./endpoint.js"

export interface TtyEndpointDescriptor {
  readonly slot: number
  readonly generation: number
  readonly endpointId: number
  readonly role: TtyRole
  readonly viaCtty?: boolean
}

export interface TtyTransferRecord extends TtyEndpointDescriptor {
  readonly transferId: number
}

interface TtyGroupSignalOutcome {
  readonly callerStopped: boolean
  readonly callerHandled: boolean
}

export interface TtyControllerHost {
  signalGroup(
    sessionId: number,
    pgid: number,
    signal: number,
    caller?: TtyCaller,
  ): TtyGroupSignalOutcome | void
  signalSessionLeader(sessionId: number, signal: number): void
  hasLiveGroupInSession(sessionId: number, pgid: number): boolean
  isSigttinIgnoredOrBlocked?(caller: TtyCaller): boolean
  isSigttouIgnoredOrBlocked(caller: TtyCaller): boolean
  isOrphanedProcessGroup?(sessionId: number, pgid: number): boolean
  isCallerStopped?(caller: TtyCaller): boolean
  isCallerInterrupted?(caller: TtyCaller): boolean
  /** Optional timer override for deterministic VTIME testing. */
  setTimeout?(callback: () => void, ms: number): ReturnType<typeof setTimeout>
  clearTimeout?(handle: ReturnType<typeof setTimeout>): void
  /** Optional globally unique transfer ID allocator across roots in one owner Worker. */
  allocateTransferId?(): number
  /** Live caller lookup for rechecking session/pgid/liveness when a parked waiter resumes. */
  resolveCaller?(imageKey: number): TtyCaller | undefined
  /** Called whenever any TTY slot publishes a readiness change, waking root directory/park words. */
  onSlotNotify?(): void
  onControllingTty?(logicalPid: number, slot: number | undefined): void
  /** Optional initial endpoint ID / slot generation seed for deterministic boundary tests. */
  readonly initialEndpointId?: number
  readonly initialGeneration?: number
}

/**
 * Callback interface supplied when a blocking TTY request can park on the owner.
 * `tryClaim()` MUST atomically claim the parked lane (`PARKED -> CLAIMED`) before any queue
 * mutation and return `false` if the guest already cancelled the request.
 */
export interface TtyParkContext {
  onPark(): void
  tryClaim(): boolean
  complete(result: number, payload?: Uint8Array): void
  /** Non-mutating check for whether the parked request was cancelled or its image retired. */
  isCancelled?(): boolean
}

export type TtyOpResult =
  | { readonly kind: "done"; readonly result: number; readonly payload?: Uint8Array }
  | { readonly kind: "parked" }

const MAX_TTY_ENDPOINT_ID = 0xffff_ffff

/** Byte offsets of the little-endian u32 fields of an endpoint descriptor reply. */
const TTY_DESCRIPTOR_SLOT_OFFSET = 0
const TTY_DESCRIPTOR_GENERATION_OFFSET = 4
export const TTY_DESCRIPTOR_ENDPOINT_ID_OFFSET = 8
const TTY_DESCRIPTOR_ROLE_OFFSET = 12
const TTY_DESCRIPTOR_BYTES = 16

interface TtyPair {
  readonly slot: number
  readonly generation: number
  readonly masterEndpointId: number
  readonly slaveEndpointId: number
  readonly uid: number
  readonly gid: number
  readonly mode: number
  readonly discipline: TtyDiscipline
  locked: boolean
  openable: boolean
  pendingHostAttach: boolean
  sid: number
  foregroundPgid: number
  masterHolds: number
  slaveHolds: number
  transferHolds: number
  wakingWaiters: boolean
  readonly waiters: TtyWaiter[]
}

interface EndpointLookup {
  readonly pair: TtyPair
  readonly role: TtyRole
}

const DEFAULT_HOST: TtyControllerHost = {
  signalGroup() {},
  signalSessionLeader() {},
  hasLiveGroupInSession: () => true,
  isSigttouIgnoredOrBlocked: () => false,
}

function fail(errno: number, message: string): ProcessError {
  return new ProcessError(errno, message)
}

function encodeU32(value: number): Uint8Array {
  const out = new Uint8Array(Uint32Array.BYTES_PER_ELEMENT)
  new DataView(out.buffer).setUint32(0, value >>> 0, true)
  return out
}

function endpointRoleWord(info: TtyEndpointDescriptor): number {
  if (info.role === TtyRole.MASTER) return TtyRoleWord.MASTER
  return info.viaCtty ? TtyRoleWord.CONTROLLING : TtyRoleWord.SLAVE
}

/** Encode a TTY endpoint descriptor reply payload. */
export function encodeTtyDescriptorReply(info: TtyEndpointDescriptor): Uint8Array {
  const out = new Uint8Array(TTY_DESCRIPTOR_BYTES)
  const view = new DataView(out.buffer)
  view.setUint32(TTY_DESCRIPTOR_SLOT_OFFSET, info.slot >>> 0, true)
  view.setUint32(TTY_DESCRIPTOR_GENERATION_OFFSET, info.generation >>> 0, true)
  view.setUint32(TTY_DESCRIPTOR_ENDPOINT_ID_OFFSET, info.endpointId >>> 0, true)
  view.setUint32(TTY_DESCRIPTOR_ROLE_OFFSET, endpointRoleWord(info), true)
  return out
}

function checkSlaveAccess(
  caller: TtyCaller,
  pair: { readonly uid: number; readonly gid: number; readonly mode: number },
  flags: number,
): void {
  if (caller.uid === 0) return
  const rdonly = (flags & TtyOpenFlag.RDONLY) !== 0
  const wronly = (flags & TtyOpenFlag.WRONLY) !== 0
  const wantRead = !wronly || rdonly
  const wantWrite = !rdonly || wronly
  let shift = 0
  if (caller.uid === pair.uid) shift = 6
  else if (caller.gid === pair.gid || caller.groups?.includes(pair.gid)) shift = 3
  const granted = (pair.mode >>> shift) & 0o7
  const requested = (wantRead ? 4 : 0) | (wantWrite ? 2 : 0)
  if ((granted & requested) !== requested) throw fail(EACCES, "permission denied")
}

/**
 * A handled SIGCONT interrupts a parked terminal wait with EINTR only for the image that runs the
 * handler: a main image outside a fork child. A thread image's waiter is woken and waits again.
 */
function interruptsOnHandledContinue(
  caller: TtyCaller,
  interruptedImageKeys: ReadonlySet<number>,
): boolean {
  if (caller.forkChild || callerSignalClaim(caller) !== SignalClaim.MAIN) return false
  return interruptedImageKeys.has(caller.imageKey)
}

/**
 * Single owner of all PTY state, queues, controlling-terminal associations, image holds,
 * transfer holds, and parked waiters for one runtime root.
 */
export class TtyController {
  private readonly writer: TtyTableWriter
  /** Logical pid -> imageKeys that parked/retried on job stop and await SIGCONT routing. */
  private readonly stoppedTtyWaiters = new Map<number, Set<number>>()
  private readonly host: TtyControllerHost
  private readonly slots: (TtyPair | undefined)[] = Array.from(
    { length: MAX_PTYS },
    () => undefined,
  )
  private readonly generations: number[] = Array.from({ length: MAX_PTYS }, () => 0)
  private readonly endpoints = new Map<number, EndpointLookup>()
  /**
   * Live holds per process epoch: holder (the epoch's main image key) -> (endpointId ->
   * refCount). Every image of the epoch reaches them; the holder's retirement drops them.
   */
  private readonly holds = new Map<number, Map<number, number>>()
  /** In-flight spawn/exec transfer holds: transferId -> record. */
  private readonly transfers = new Map<number, TtyTransferRecord>()
  /** Per-logical-process controlling terminal slot (inherited on spawn; cleared by TIOCNOTTY). */
  private readonly processCtty = new Map<number, number>()
  private nextEndpointId = 1
  private nextTransferId = 1

  constructor(tableBuffer: SharedArrayBuffer, host: TtyControllerHost = DEFAULT_HOST) {
    this.writer = new TtyTableWriter(tableBuffer, host.onSlotNotify)
    this.host = host
    if (host.initialEndpointId !== undefined) this.nextEndpointId = host.initialEndpointId
    if (host.initialGeneration !== undefined) {
      for (let i = 0; i < MAX_PTYS; i++) this.generations[i] = host.initialGeneration
    }
  }

  get liveCount(): number {
    let count = 0
    for (let i = 0; i < MAX_PTYS; i++) if (this.slots[i]) count++
    return count
  }

  get activeTransferCount(): number {
    return this.transfers.size
  }

  /** Total parked waiters across all live PTY slots (for diagnostics & tests). */
  get parkedWaiterCount(): number {
    let count = 0
    for (let i = 0; i < MAX_PTYS; i++) count += this.slots[i]?.waiters.length ?? 0
    return count
  }

  /** Prune cancelled or stale parked waiters immediately without waiting for I/O readiness. */
  pruneCancelledWaiters(imageKey?: number): void {
    for (let i = 0; i < MAX_PTYS; i++) {
      const pair = this.slots[i]
      if (!pair || pair.waiters.length === 0) continue
      this.pruneCancelledOnPair(pair, imageKey)
    }
  }

  private pruneCancelledOnPair(pair: TtyPair, imageKey?: number): void {
    for (let j = pair.waiters.length - 1; j >= 0; j--) {
      const waiter = pair.waiters[j]!
      if (imageKey !== undefined && waiter.imageKey !== imageKey) continue
      if (!waiter.settled && waiter.park.isCancelled?.() !== true) continue
      this.clearWaiterTimer(waiter)
      waiter.settled = true
      pair.waiters.splice(j, 1)
    }
  }

  /** Allocate a new PTY master/slave slot and grant one master hold to `caller.holder`. */
  openPtmx(caller: TtyCaller, flags: number): TtyEndpointDescriptor {
    if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) throw fail(EINVAL, "invalid tty_openpt flags")
    if (this.nextEndpointId > MAX_TTY_ENDPOINT_ID - 1) {
      throw fail(ENOSPC, "TTY endpoint IDs exhausted")
    }
    const slot = this.findFreeSlot()
    if (slot < 0) throw fail(ENOSPC, "no free PTY slots available")
    const generation = ++this.generations[slot]!
    const masterEndpointId = this.nextEndpointId++
    const slaveEndpointId = this.nextEndpointId++
    const pair: TtyPair = {
      slot,
      generation,
      masterEndpointId,
      slaveEndpointId,
      uid: caller.uid,
      gid: caller.gid,
      mode: 0o620,
      discipline: new TtyDiscipline(),
      locked: true,
      openable: true,
      pendingHostAttach: false,
      sid: 0,
      foregroundPgid: 0,
      masterHolds: 0,
      slaveHolds: 0,
      transferHolds: 0,
      wakingWaiters: false,
      waiters: [],
    }
    this.slots[slot] = pair
    this.endpoints.set(masterEndpointId, { pair, role: TtyRole.MASTER })
    this.endpoints.set(slaveEndpointId, { pair, role: TtyRole.SLAVE })
    this.addHold(caller.holder, pair, TtyRole.MASTER, masterEndpointId)
    this.publish(pair)
    return { slot, generation, endpointId: masterEndpointId, role: TtyRole.MASTER }
  }

  /** Open an unlocked host-held PTY master with initial geometry (`runtime.openTerminal`). */
  openHostMaster(cols: number, rows: number): TtyEndpointDescriptor {
    const desc = this.openPtmx(HOST_TTY_CALLER, TtyOpenFlag.NOCTTY)
    const entry = this.requireHeldEndpoint(HOST_TTY_IMAGE_KEY, desc.endpointId)
    entry.pair.locked = false
    entry.pair.discipline.setWinsize({ rows, cols, xpixel: 0, ypixel: 0 })
    this.publish(entry.pair)
    return desc
  }

  /** Resize a host-held PTY master and send `SIGWINCH` to its foreground process group if changed. */
  resizeHostMaster(masterEndpointId: number, cols: number, rows: number): void {
    const entry = this.requireHeldEndpoint(HOST_TTY_IMAGE_KEY, masterEndpointId)
    if (entry.role !== TtyRole.MASTER || !entry.pair.discipline.masterOpen) {
      throw fail(EIO, "host terminal is closed")
    }
    const pair = entry.pair
    const changed = pair.discipline.setWinsize({ rows, cols, xpixel: 0, ypixel: 0 })
    if (changed && pair.sid > 0 && pair.foregroundPgid > 0) {
      this.host.signalGroup(pair.sid, pair.foregroundPgid, Signal.SIGWINCH)
    }
    this.writer.notifySlot(pair.slot)
  }

  /** Retain a slave transfer hold from a live host-held master for `runtime.spawn(..., { terminal })`. */
  retainHostSlaveTransfer(masterEndpointId: number): TtyTransferRecord {
    const entry = this.requireHeldEndpoint(HOST_TTY_IMAGE_KEY, masterEndpointId)
    if (
      entry.role !== TtyRole.MASTER ||
      !entry.pair.openable ||
      !entry.pair.discipline.masterOpen
    ) {
      throw fail(EIO, "host terminal is closed")
    }
    const transferId = this.host.allocateTransferId
      ? this.host.allocateTransferId()
      : this.nextTransferId++
    entry.pair.transferHolds++
    this.retainEndpointRef(entry.pair, TtyRole.SLAVE)
    const record: TtyTransferRecord = {
      transferId,
      slot: entry.pair.slot,
      generation: entry.pair.generation,
      endpointId: entry.pair.slaveEndpointId,
      role: TtyRole.SLAVE,
    }
    this.transfers.set(transferId, record)
    this.publish(entry.pair)
    return record
  }

  /** Reserve exclusive controlling-TTY attachment for a host command spawn (throws EBUSY if live). */
  reserveHostSessionAttach(masterEndpointId: number): {
    readonly slot: number
    readonly generation: number
  } {
    const entry = this.requireHeldEndpoint(HOST_TTY_IMAGE_KEY, masterEndpointId)
    const pair = entry.pair
    if (entry.role !== TtyRole.MASTER || !pair.openable || !pair.discipline.masterOpen) {
      throw fail(EIO, "host terminal is closed")
    }
    if (pair.sid !== 0) {
      const stillLive =
        this.host.hasLiveGroupInSession(pair.sid, pair.sid) ||
        (pair.foregroundPgid > 0 && this.host.hasLiveGroupInSession(pair.sid, pair.foregroundPgid))
      if (stillLive) throw fail(EBUSY, "terminal already has an active controlling session")
      this.detachSessionFromPair(pair)
    }
    if (pair.pendingHostAttach) {
      throw fail(EBUSY, "terminal already has an active controlling session")
    }
    pair.pendingHostAttach = true
    return { slot: pair.slot, generation: pair.generation }
  }

  /** Release an uncommitted host controlling-TTY reservation on spawn rollback. */
  releaseHostSessionAttach(slot: number, generation: number): void {
    const pair = slot >= 0 && slot < MAX_PTYS ? this.slots[slot] : undefined
    if (pair && pair.generation === generation) pair.pendingHostAttach = false
  }

  /** Check whether a reserved host controlling-TTY attachment is still live before commit. */
  isHostSessionAttachReady(slot: number, generation: number): boolean {
    const pair = slot >= 0 && slot < MAX_PTYS ? this.slots[slot] : undefined
    return Boolean(
      pair &&
      pair.generation === generation &&
      pair.openable &&
      pair.discipline.masterOpen &&
      pair.pendingHostAttach &&
      pair.sid === 0,
    )
  }

  /** Attach a freshly spawned session leader to a live PTY slot as its controlling terminal. */
  attachSessionControllingTty(slot: number, generation: number, sessionId: number): boolean {
    const pair = slot >= 0 && slot < MAX_PTYS ? this.slots[slot] : undefined
    if (!pair || pair.generation !== generation || !pair.openable || !pair.discipline.masterOpen) {
      return false
    }
    pair.pendingHostAttach = false
    if (pair.sid !== 0) {
      const stillLive =
        this.host.hasLiveGroupInSession(pair.sid, pair.sid) ||
        (pair.foregroundPgid > 0 && this.host.hasLiveGroupInSession(pair.sid, pair.foregroundPgid))
      if (stillLive) return false
      this.detachSessionFromPair(pair)
    }
    this.attachSessionToPair(pair, sessionId, sessionId)
    this.publish(pair)
    return true
  }

  /** Open the slave peer of an already-held master endpoint (`tty_open_peer` / `TIOCGPTPEER`). */
  openPeerByMaster(
    caller: TtyCaller,
    masterEndpointId: number,
    flags: number,
  ): TtyEndpointDescriptor {
    if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) throw fail(EINVAL, "invalid tty_open_peer flags")
    const entry = this.requireHeldEndpoint(caller.holder, masterEndpointId)
    if (entry.role !== TtyRole.MASTER) throw fail(ENOTTY, "descriptor is not a PTY master")
    return this.openSlavePair(caller, entry.pair, flags)
  }

  /** Open a slave by `(slot, expectedGeneration)` (backing `/dev/pts/N`). */
  openSlaveBySlot(
    caller: TtyCaller,
    slot: number,
    expectedGeneration: number,
    flags: number,
  ): TtyEndpointDescriptor {
    if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) throw fail(EINVAL, "invalid tty open flags")
    const pair = slot >= 0 && slot < MAX_PTYS ? this.slots[slot] : undefined
    if (!pair || pair.generation !== expectedGeneration || !pair.openable) {
      throw fail(ENOENT, "PTY slave generation is not openable")
    }
    checkSlaveAccess(caller, pair, flags)
    return this.openSlavePair(caller, pair, flags)
  }

  /** Open the caller's controlling terminal (`/dev/tty`). */
  openControllingTty(caller: TtyCaller, flags: number): TtyEndpointDescriptor {
    if ((flags & ~TTY_OPEN_FLAGS_MASK) !== 0) throw fail(EINVAL, "invalid /dev/tty open flags")
    const pair = this.controllingPairFor(caller)
    if (!pair || !pair.openable) throw fail(ENXIO, "process has no controlling terminal")
    return { ...this.openSlavePair(caller, pair, flags | TtyOpenFlag.NOCTTY), viaCtty: true }
  }

  /** Check whether `caller` currently holds a controlling terminal (for tests & `/dev/tty`). */
  controllingSlotOf(logicalPid: number): number | undefined {
    return this.processCtty.get(logicalPid)
  }

  /**
   * Describe `endpointId` for a lane of the caller's process that adopted its descriptor from
   * another lane: `EBADF` unless the process epoch holds it. It adds no hold; the adopting lane
   * uses the epoch's.
   */
  describeHeld(caller: TtyCaller, endpointId: number): TtyEndpointDescriptor {
    const entry = this.requireHeldEndpoint(caller.holder, endpointId)
    return {
      slot: entry.pair.slot,
      generation: entry.pair.generation,
      endpointId,
      role: entry.role,
    }
  }

  /** Verify holder `source` holds a live endpoint for a deferred exact-spawn transfer. */
  checkTransfer(source: number, endpointId: number): void {
    this.requireHeldEndpoint(source, endpointId)
  }

  /** Create a transfer hold for spawn/exec inheritance, checked against holder `source`. */
  retainTransfer(source: number, endpointId: number): TtyTransferRecord {
    const entry = this.requireHeldEndpoint(source, endpointId)
    const transferId = this.host.allocateTransferId
      ? this.host.allocateTransferId()
      : this.nextTransferId++
    entry.pair.transferHolds++
    this.retainEndpointRef(entry.pair, entry.role)
    const record: TtyTransferRecord = {
      transferId,
      slot: entry.pair.slot,
      generation: entry.pair.generation,
      endpointId,
      role: entry.role,
    }
    this.transfers.set(transferId, record)
    return record
  }

  /** Adopt a transfer hold exactly once into holder `target` on admission. */
  adoptTransfer(target: number, transferId: number): TtyEndpointDescriptor {
    const record = this.transfers.get(transferId)
    if (!record) throw fail(EBADF, "unknown or already-adopted TTY transfer")
    this.transfers.delete(transferId)
    const entry = this.endpoints.get(record.endpointId)
    if (!entry || entry.pair.generation !== record.generation) {
      throw fail(EBADF, "TTY transfer target is no longer live")
    }
    entry.pair.transferHolds--
    this.addHoldRecord(target, record.endpointId)
    this.publish(entry.pair)
    return {
      slot: record.slot,
      generation: record.generation,
      endpointId: record.endpointId,
      role: record.role,
    }
  }

  /** Idempotently release an unadopted transfer hold (failed spawn/exec/admission rollback). */
  releaseTransfer(transferId: number): void {
    const record = this.transfers.get(transferId)
    if (!record) return
    this.transfers.delete(transferId)
    const entry = this.endpoints.get(record.endpointId)
    if (!entry || entry.pair.generation !== record.generation) return
    entry.pair.transferHolds--
    this.releaseEndpointRef(entry.pair, entry.role)
  }

  /** Release one hold of holder `holder` for `endpointId` (called on `close`). */
  closeHold(holder: number, endpointId: number): void {
    const holds = this.holds.get(holder)
    const count = holds?.get(endpointId)
    if (!holds || !count) return
    if (count > 1) {
      holds.set(endpointId, count - 1)
    } else {
      holds.delete(endpointId)
      if (holds.size === 0) this.holds.delete(holder)
    }
    const entry = this.endpoints.get(endpointId)
    if (!entry) return
    this.releaseEndpointRef(entry.pair, entry.role)
  }

  /**
   * Cancel the parked waiters of `imageKey` on image retirement, and release the holds it keeps
   * when it is a holder: an epoch's main image, whose retirement ends the epoch. A thread image
   * holds nothing under its own key.
   */
  retireImage(imageKey: number): void {
    this.clearStoppedTtyWaiter(imageKey)
    for (let i = 0; i < MAX_PTYS; i++) {
      const pair = this.slots[i]
      if (!pair) continue
      this.cancelWaitersForImage(pair, imageKey)
    }
    const holds = this.holds.get(imageKey)
    if (!holds) return
    this.holds.delete(imageKey)
    for (const [endpointId, count] of Array.from(holds.entries())) {
      const entry = this.endpoints.get(endpointId)
      if (!entry) continue
      for (let n = 0; n < count; n++) this.releaseEndpointRef(entry.pair, entry.role)
    }
  }

  /** Propagate controlling terminal inheritance across spawn when staying in the same session. */
  onSpawnProcess(parentLogicalPid: number, childLogicalPid: number, newSession: boolean): void {
    this.setControllingTty(
      childLogicalPid,
      newSession ? undefined : this.processCtty.get(parentLogicalPid),
    )
  }

  /** `setsid()` detaches the caller from any prior controlling terminal. */
  onSetsid(logicalPid: number): void {
    this.setControllingTty(logicalPid, undefined)
  }

  /** Linux `disassociate_ctty`: session leader exit detaches ctty and signals foreground group. */
  onSessionLeaderExit(
    sessionId: number,
  ): { readonly sid: number; readonly pgid: number } | undefined {
    this.setControllingTty(sessionId, undefined)
    let signalled: { readonly sid: number; readonly pgid: number } | undefined
    for (let i = 0; i < MAX_PTYS; i++) {
      const pair = this.slots[i]
      if (!pair || pair.sid !== sessionId) continue
      const fg = pair.foregroundPgid
      this.detachSessionFromPair(pair)
      if (fg > 0) {
        this.host.signalGroup(sessionId, fg, Signal.SIGHUP)
        this.host.signalGroup(sessionId, fg, Signal.SIGCONT)
        signalled = { sid: sessionId, pgid: fg }
      }
      this.publish(pair)
    }
    return signalled
  }

  /** Session IDs currently attached to any live PTY controlling terminal. */
  attachedSessionIds(): number[] {
    const sids: number[] = []
    for (let i = 0; i < MAX_PTYS; i++) {
      const pair = this.slots[i]
      if (pair && pair.sid > 0) sids.push(pair.sid)
    }
    return sids
  }

  /** Logical PIDs currently tracked by controlling-terminal attachment or stopped-waiter state. */
  trackedLogicalPids(): number[] {
    const pids = new Set<number>(this.processCtty.keys())
    for (const pid of this.stoppedTtyWaiters.keys()) pids.add(pid)
    return Array.from(pids)
  }

  /** Image keys currently parked on any PTY waiter for `logicalPid`. */
  parkedImageKeysForLogical(logicalPid: number): number[] {
    const keys: number[] = []
    for (let i = 0; i < MAX_PTYS; i++) {
      const pair = this.slots[i]
      if (!pair) continue
      for (let w = 0; w < pair.waiters.length; w++) {
        const waiter = pair.waiters[w]!
        if (!waiter.settled && waiter.caller.logicalPid === logicalPid) keys.push(waiter.imageKey)
      }
    }
    return keys
  }

  /** Consume and return image keys recorded for `logicalPid` during job-stop retry or cancellation. */
  takeStoppedTtyWaiters(logicalPid: number): number[] {
    const set = this.stoppedTtyWaiters.get(logicalPid)
    if (!set) return []
    this.stoppedTtyWaiters.delete(logicalPid)
    return Array.from(set)
  }

  /** Called by owner right after SIGCONT clears `jobStop`: latch interrupted waiters and re-drive pairs. */
  onProcessContinued(logicalPid: number, interruptedImageKeys: ReadonlySet<number>): void {
    for (let i = 0; i < MAX_PTYS; i++) {
      const pair = this.slots[i]
      if (!pair || pair.waiters.length === 0) continue
      if (this.latchContinuedWaiters(pair, logicalPid, interruptedImageKeys)) {
        this.wakeWaiters(pair)
      }
    }
  }

  private latchContinuedWaiters(
    pair: TtyPair,
    logicalPid: number,
    interruptedImageKeys: ReadonlySet<number>,
  ): boolean {
    let matched = false
    for (let w = 0; w < pair.waiters.length; w++) {
      const waiter = pair.waiters[w]!
      if (waiter.settled || waiter.caller.logicalPid !== logicalPid) continue
      matched = true
      if (!interruptsOnHandledContinue(waiter.caller, interruptedImageKeys)) continue
      waiter.interrupted = true
    }
    return matched
  }

  /** A zombie keeps just the slot number so session detach or hangup can clear its row. */
  onProcessExit(logicalPid: number, zombie: boolean): void {
    if (!zombie) this.setControllingTty(logicalPid, undefined)
    this.stoppedTtyWaiters.delete(logicalPid)
  }

  private recordStoppedTtyWaiter(logicalPid: number, imageKey: number): void {
    if (imageKey === HOST_TTY_IMAGE_KEY || logicalPid <= 0) return
    let set = this.stoppedTtyWaiters.get(logicalPid)
    if (!set) {
      set = new Set()
      this.stoppedTtyWaiters.set(logicalPid, set)
    }
    set.add(imageKey)
  }

  private clearStoppedTtyWaiter(imageKey: number): void {
    if (imageKey === HOST_TTY_IMAGE_KEY) return
    for (const [logicalPid, set] of Array.from(this.stoppedTtyWaiters.entries())) {
      if (!set.delete(imageKey)) continue
      if (set.size === 0) this.stoppedTtyWaiters.delete(logicalPid)
    }
  }

  private checkFirstPassStopped(caller: TtyCaller): TtyOpResult | undefined {
    if (caller.imageKey === HOST_TTY_IMAGE_KEY) return undefined
    if (this.host.isCallerStopped?.(caller)) {
      this.recordStoppedTtyWaiter(caller.logicalPid, caller.imageKey)
      return { kind: "done", result: TTY_JOB_CONTROL_RETRY }
    }
    this.clearStoppedTtyWaiter(caller.imageKey)
    return undefined
  }

  /** Read from a held master or slave endpoint (supports blocking park + VMIN/VTIME timers). */
  read(
    caller: TtyCaller,
    endpointId: number,
    maxBytes: number,
    nonBlock: boolean,
    park?: TtyParkContext,
    keepOpenOnSlaveHup = false,
  ): TtyOpResult {
    const entry = this.requireHeldEndpoint(caller.holder, endpointId)
    if (maxBytes < 0 || maxBytes > 65_536) throw fail(EINVAL, "invalid TTY read length")
    const stopped = this.checkFirstPassStopped(caller)
    if (stopped) return stopped
    if (entry.role === TtyRole.SLAVE) this.checkBackgroundRead(caller, entry.pair)

    const immediate =
      entry.role === TtyRole.MASTER
        ? entry.pair.discipline.readMaster(maxBytes)
        : entry.pair.discipline.readSlave(maxBytes, false, nonBlock)

    // Only a master read ends in EIO; a hung-up slave reads end-of-file.
    if (immediate.kind === "eio") {
      if (!keepOpenOnSlaveHup) return { kind: "done", result: -EIO }
      if (!entry.pair.discipline.masterOpen) return { kind: "done", result: 0 }
    }
    if (immediate.kind === "data") {
      this.afterIoProgress(entry.pair, immediate.signals)
      return { kind: "done", result: immediate.bytes.byteLength, payload: immediate.bytes }
    }
    if (nonBlock || !park) return { kind: "done", result: -EAGAIN }

    park.onPark()
    const waiter: ReadWaiter = {
      kind: TtyWaiterKind.READ,
      imageKey: caller.imageKey,
      caller,
      role: entry.role,
      maxBytes,
      keepOpenOnSlaveHup: keepOpenOnSlaveHup && entry.role === TtyRole.MASTER,
      park,
      timerStarted: false,
      timerExpired: false,
      lastInputEpoch: entry.pair.discipline.inputEpoch,
      lastInputResetEpoch: entry.pair.discipline.inputResetEpoch,
      lastTermiosEpoch: entry.pair.discipline.termiosEpoch,
      interrupted: false,
      settled: false,
    }
    entry.pair.waiters.push(waiter)
    this.armReadTimerIfNeeded(entry.pair, waiter)
    return { kind: "parked" }
  }

  /** Write to a held master or slave endpoint (supports blocking park + TOSTOP check). */
  write(
    caller: TtyCaller,
    endpointId: number,
    bytes: Uint8Array,
    nonBlock: boolean,
    park?: TtyParkContext,
  ): TtyOpResult {
    const entry = this.requireHeldEndpoint(caller.holder, endpointId)
    const stopped = this.checkFirstPassStopped(caller)
    if (stopped) return stopped
    if (entry.role === TtyRole.SLAVE) this.checkBackgroundWrite(caller, entry.pair)
    if (!entry.pair.discipline.masterOpen) return { kind: "done", result: -EIO }
    if (bytes.byteLength === 0) return { kind: "done", result: 0 }

    const result = this.tryWrite(entry.pair, entry.role, bytes)
    if (result.eio) return { kind: "done", result: -EIO }
    if (result.consumed > 0) {
      this.afterIoProgress(entry.pair, result.signals)
      return { kind: "done", result: result.consumed }
    }
    if (nonBlock || !park) return { kind: "done", result: -EAGAIN }

    park.onPark()
    entry.pair.waiters.push({
      kind: TtyWaiterKind.WRITE,
      imageKey: caller.imageKey,
      caller,
      role: entry.role,
      bytes: bytes.slice(),
      park,
      interrupted: false,
      settled: false,
    })
    return { kind: "parked" }
  }

  /** Dispatch all 18 Linux generic TTY ioctl requests. */
  ioctl(
    caller: TtyCaller,
    endpointId: number,
    request: number,
    argInt: number,
    payload: Uint8Array,
    park?: TtyParkContext,
  ): TtyOpResult {
    const entry = this.requireHeldEndpoint(caller.holder, endpointId)
    const req = request >>> 0
    // Linux's hung_up_tty_ioctl: a slave whose master closed refuses every request.
    if (entry.role === TtyRole.SLAVE && !entry.pair.discipline.masterOpen)
      throw fail(req === TtyIoctl.TIOCSPGRP ? ENOTTY : EIO, "TTY slave is hung up")
    const stopped = this.checkFirstPassStopped(caller)
    if (stopped) return stopped
    const termiosResult = this.tryIoctlTermios(caller, entry, req, argInt, payload, park)
    if (termiosResult) return termiosResult
    const sessionResult = this.tryIoctlSession(caller, entry, req, argInt)
    if (sessionResult) return sessionResult
    return this.ioctlPtyDevice(caller, entry, endpointId, req, argInt, payload)
  }

  private tryIoctlTermios(
    caller: TtyCaller,
    entry: EndpointLookup,
    req: number,
    argInt: number,
    payload: Uint8Array,
    park?: TtyParkContext,
  ): TtyOpResult | undefined {
    const pair = entry.pair
    switch (req) {
      case TtyIoctl.TCGETS: {
        const out = new Uint8Array(TERMIOS_BYTES)
        encodeTermios(pair.discipline.getTermios(), out)
        return { kind: "done", result: 0, payload: out }
      }
      case TtyIoctl.TCSETS:
        return this.handleTcsets(caller, entry, payload, false, false)
      case TtyIoctl.TCSETSW:
        return this.handleTcsets(caller, entry, payload, true, false, park)
      case TtyIoctl.TCSETSF:
        return this.handleTcsets(caller, entry, payload, true, true, park)
      case TtyIoctl.TCFLSH:
        return this.handleTcflsh(caller, entry, argInt)
      case TtyIoctl.TCSBRK:
        return this.handleTcsbrk(caller, entry, argInt, park)
      case TtyIoctl.TCXONC:
        return this.handleTcxonc(caller, entry, argInt)
      default:
        return undefined
    }
  }

  private tryIoctlSession(
    caller: TtyCaller,
    entry: EndpointLookup,
    req: number,
    argInt: number,
  ): TtyOpResult | undefined {
    const pair = entry.pair
    switch (req) {
      case TtyIoctl.TIOCGPGRP: {
        if (entry.role === TtyRole.SLAVE && this.controllingPairFor(caller) !== pair) {
          throw fail(ENOTTY, "descriptor is not the caller's controlling terminal")
        }
        return { kind: "done", result: 0, payload: encodeU32(pair.foregroundPgid) }
      }
      case TtyIoctl.TIOCSPGRP:
        return this.handleTiocspgrp(caller, entry, argInt)
      case TtyIoctl.TIOCGSID: {
        if (entry.role === TtyRole.SLAVE && this.controllingPairFor(caller) !== pair) {
          throw fail(ENOTTY, "descriptor is not the caller's controlling terminal")
        }
        if (pair.sid === 0) throw fail(ENOTTY, "terminal has no controlling session")
        return { kind: "done", result: 0, payload: encodeU32(pair.sid) }
      }
      case TtyIoctl.TIOCSCTTY:
        return this.handleTiocsctty(caller, entry)
      case TtyIoctl.TIOCNOTTY:
        return this.handleTiocnotty(caller, entry)
      default:
        return undefined
    }
  }

  private ioctlPtyDevice(
    caller: TtyCaller,
    entry: EndpointLookup,
    endpointId: number,
    req: number,
    argInt: number,
    payload: Uint8Array,
  ): TtyOpResult {
    const pair = entry.pair
    switch (req) {
      case TtyIoctl.TIOCGWINSZ: {
        const out = new Uint8Array(WINSIZE_BYTES)
        encodeWinsize(pair.discipline.getWinsize(), out)
        return { kind: "done", result: 0, payload: out }
      }
      case TtyIoctl.TIOCSWINSZ:
        return this.handleTiocswinsz(caller, entry, payload)
      case TtyIoctl.TIOCGPTN:
        if (entry.role !== TtyRole.MASTER) throw fail(ENOTTY, "TIOCGPTN requires a PTY master")
        return { kind: "done", result: 0, payload: encodeU32(pair.slot) }
      case TtyIoctl.TIOCSPTLCK:
        if (entry.role !== TtyRole.MASTER) throw fail(ENOTTY, "TIOCSPTLCK requires a PTY master")
        pair.locked = argInt !== 0
        this.publish(pair)
        return { kind: "done", result: 0 }
      case TtyIoctl.TIOCGPTPEER: {
        if (entry.role !== TtyRole.MASTER) throw fail(ENOTTY, "TIOCGPTPEER requires a PTY master")
        const peer = this.openPeerByMaster(caller, endpointId, argInt)
        return { kind: "done", result: 0, payload: encodeTtyDescriptorReply(peer) }
      }
      case TtyIoctl.FIONREAD: {
        const count =
          entry.role === TtyRole.MASTER
            ? pair.discipline.pendingOutputBytes
            : pair.discipline.fionreadBytes
        return { kind: "done", result: 0, payload: encodeU32(count) }
      }
      default:
        throw fail(ENOTTY, `unsupported TTY ioctl 0x${req.toString(16)}`)
    }
  }

  private handleTiocswinsz(
    caller: TtyCaller,
    entry: EndpointLookup,
    payload: Uint8Array,
  ): TtyOpResult {
    const pair = entry.pair
    this.checkMutateAuthorization(caller, entry)
    if (payload.byteLength < WINSIZE_BYTES) throw fail(EINVAL, "truncated winsize payload")
    const changed = pair.discipline.setWinsize(decodeWinsize(payload))
    if (changed && pair.sid > 0 && pair.foregroundPgid > 0) {
      this.host.signalGroup(pair.sid, pair.foregroundPgid, Signal.SIGWINCH)
    }
    this.writer.notifySlot(pair.slot)
    return { kind: "done", result: 0 }
  }

  private handleTcflsh(caller: TtyCaller, entry: EndpointLookup, argInt: number): TtyOpResult {
    const pair = entry.pair
    this.checkMutateAuthorization(caller, entry)
    if (
      argInt !== TtyFlushSelector.TCIFLUSH &&
      argInt !== TtyFlushSelector.TCOFLUSH &&
      argInt !== TtyFlushSelector.TCIOFLUSH
    ) {
      throw fail(EINVAL, "invalid TCFLSH selector")
    }
    const signals = pair.discipline.flush(argInt)
    this.afterIoProgress(pair, signals)
    return { kind: "done", result: 0 }
  }

  private handleTcsbrk(
    caller: TtyCaller,
    entry: EndpointLookup,
    argInt: number,
    park?: TtyParkContext,
  ): TtyOpResult {
    const pair = entry.pair
    this.checkMutateAuthorization(caller, entry)
    if (argInt !== 0 && pair.discipline.pendingOutputBytes > 0 && pair.discipline.masterOpen) {
      if (!park) return { kind: "done", result: -EAGAIN }
      park.onPark()
      pair.waiters.push({
        kind: TtyWaiterKind.DRAIN,
        imageKey: caller.imageKey,
        caller,
        role: entry.role,
        flushInput: false,
        park,
        interrupted: false,
        settled: false,
      })
      return { kind: "parked" }
    }
    return { kind: "done", result: 0 }
  }

  private handleTcxonc(caller: TtyCaller, entry: EndpointLookup, argInt: number): TtyOpResult {
    this.checkMutateAuthorization(caller, entry)
    if (
      argInt !== TtyFlowAction.TCOOFF &&
      argInt !== TtyFlowAction.TCOON &&
      argInt !== TtyFlowAction.TCIOFF &&
      argInt !== TtyFlowAction.TCION
    ) {
      throw fail(EINVAL, "invalid TCXONC action")
    }
    return { kind: "done", result: 0 }
  }

  /** Clean up every timer, wake all parked waiters with EIO, and clear all slots. */
  dispose(): void {
    for (let i = 0; i < MAX_PTYS; i++) {
      const pair = this.slots[i]
      if (!pair) continue
      for (const waiter of pair.waiters) {
        this.clearWaiterTimer(waiter)
        if (!waiter.settled && waiter.park.tryClaim()) {
          waiter.settled = true
          waiter.park.complete(-EIO)
        }
      }
      pair.waiters.length = 0
      this.detachSessionFromPair(pair)
      pair.discipline.clearAll()
      this.slots[i] = undefined
      this.publishCleared(i, pair.generation)
    }
    this.endpoints.clear()
    this.holds.clear()
    this.transfers.clear()
    this.processCtty.clear()
  }

  private handleTcsets(
    caller: TtyCaller,
    entry: EndpointLookup,
    payload: Uint8Array,
    drain: boolean,
    flushInput: boolean,
    park?: TtyParkContext,
  ): TtyOpResult {
    const pair = entry.pair
    this.checkMutateAuthorization(caller, entry)
    if (payload.byteLength < TERMIOS_BYTES) throw fail(EINVAL, "truncated termios payload")
    const next = decodeTermios(payload)
    if (drain && pair.discipline.pendingOutputBytes > 0 && pair.discipline.masterOpen) {
      if (!park) return { kind: "done", result: -EAGAIN }
      park.onPark()
      pair.waiters.push({
        kind: TtyWaiterKind.DRAIN,
        imageKey: caller.imageKey,
        caller,
        role: entry.role,
        termios: next,
        flushInput,
        park,
        interrupted: false,
        settled: false,
      })
      return { kind: "parked" }
    }
    const signals = this.applyTermiosDirect(pair, next, flushInput)
    this.afterIoProgress(pair, signals)
    return { kind: "done", result: 0 }
  }

  private applyTermiosDirect(pair: TtyPair, next: Termios, flushInput: boolean): readonly number[] {
    const signals: number[] = []
    if (flushInput) {
      for (const s of pair.discipline.flush(TtyFlushSelector.TCIFLUSH)) signals.push(s)
    }
    for (const s of pair.discipline.setTermiosNow(next)) signals.push(s)
    return signals
  }

  private handleTiocspgrp(caller: TtyCaller, entry: EndpointLookup, pgid: number): TtyOpResult {
    if (caller.forkChild) {
      throw fail(EPERM, "terminal session control is unsupported in fork child mode")
    }
    const pair = entry.pair
    if (entry.role !== TtyRole.SLAVE)
      throw fail(ENOTTY, "TIOCSPGRP requires a controlling terminal slave")
    if (this.controllingPairFor(caller) !== pair) {
      throw fail(ENOTTY, "descriptor is not the caller's controlling terminal")
    }
    if (!Number.isInteger(pgid) || pgid <= 0) throw fail(EINVAL, "invalid process group id")
    this.checkSlaveMutate(caller, pair)
    if (pair.sid !== caller.sid) throw fail(EPERM, "terminal belongs to a different session")
    if (!this.host.hasLiveGroupInSession(caller.sid, pgid)) {
      throw fail(EPERM, "target process group is not in the caller's session")
    }
    this.setForeground(pair, pgid)
    this.wakeWaiters(pair)
    this.publish(pair)
    return { kind: "done", result: 0 }
  }

  private handleTiocsctty(caller: TtyCaller, entry: EndpointLookup): TtyOpResult {
    if (caller.forkChild) {
      throw fail(EPERM, "terminal session control is unsupported in fork child mode")
    }
    const pair = entry.pair
    if (entry.role !== TtyRole.SLAVE)
      throw fail(EINVAL, "TIOCSCTTY requires a PTY slave descriptor")
    if (!pair.openable || !pair.discipline.masterOpen) {
      throw fail(EIO, "cannot attach hung-up terminal as controlling terminal")
    }
    if (caller.logicalPid !== caller.sid) {
      throw fail(EPERM, "only a session leader can acquire a controlling terminal")
    }
    if (pair.sid === caller.sid) {
      this.setControllingTty(caller.logicalPid, pair.slot)
      return { kind: "done", result: 0 }
    }
    if (pair.sid !== 0 || pair.pendingHostAttach) {
      throw fail(EPERM, "terminal is already controlled by another session")
    }
    const existing = this.controllingPairFor(caller)
    if (existing && existing !== pair) {
      throw fail(EPERM, "session already has a controlling terminal")
    }
    this.attachSessionToPair(pair, caller.sid, caller.pgid)
    return { kind: "done", result: 0 }
  }

  private handleTiocnotty(caller: TtyCaller, entry: EndpointLookup): TtyOpResult {
    if (caller.forkChild) {
      throw fail(EPERM, "terminal session control is unsupported in fork child mode")
    }
    const pair = entry.pair
    if (entry.role !== TtyRole.SLAVE || this.controllingPairFor(caller) !== pair) {
      throw fail(ENOTTY, "descriptor is not the caller's controlling terminal")
    }
    if (caller.logicalPid !== caller.sid) {
      // Non-leader detaches only its own /dev/tty association; session leader retains ctty.
      this.setControllingTty(caller.logicalPid, undefined)
      return { kind: "done", result: 0 }
    }
    const sid = pair.sid
    const fg = pair.foregroundPgid
    this.detachSessionFromPair(pair)
    if (sid > 0 && fg > 0) {
      this.host.signalGroup(sid, fg, Signal.SIGHUP)
      this.host.signalGroup(sid, fg, Signal.SIGCONT)
    }
    this.publish(pair)
    return { kind: "done", result: 0 }
  }

  private openSlavePair(caller: TtyCaller, pair: TtyPair, flags: number): TtyEndpointDescriptor {
    if (!pair.openable || !pair.discipline.masterOpen)
      throw fail(ENOENT, "PTY is no longer openable")
    if (pair.locked) throw fail(EACCES, "PTY slave is locked")
    this.addHold(caller.holder, pair, TtyRole.SLAVE, pair.slaveEndpointId)
    if (
      !caller.forkChild &&
      (flags & TtyOpenFlag.NOCTTY) === 0 &&
      caller.logicalPid === caller.sid &&
      pair.sid === 0 &&
      !pair.pendingHostAttach &&
      this.controllingPairFor(caller) === undefined
    ) {
      this.attachSessionToPair(pair, caller.sid, caller.pgid)
    }
    this.publish(pair)
    return {
      slot: pair.slot,
      generation: pair.generation,
      endpointId: pair.slaveEndpointId,
      role: TtyRole.SLAVE,
    }
  }

  private setControllingTty(pid: number, slot: number | undefined): void {
    if (this.processCtty.get(pid) === slot) return
    if (slot === undefined) this.processCtty.delete(pid)
    else this.processCtty.set(pid, slot)
    this.host.onControllingTty?.(pid, slot)
  }

  private setForeground(pair: TtyPair, pgid: number): void {
    pair.foregroundPgid = pgid
    this.writer.publishForeground(pair.slot, pair.sid, pgid)
  }

  private attachSessionToPair(pair: TtyPair, sid: number, pgid: number): void {
    pair.sid = sid
    this.setForeground(pair, pgid)
    this.setControllingTty(sid, pair.slot)
  }

  private detachSessionFromPair(pair: TtyPair): void {
    pair.sid = 0
    this.setForeground(pair, 0)
    for (const [logicalPid, slot] of Array.from(this.processCtty.entries())) {
      if (slot === pair.slot) this.setControllingTty(logicalPid, undefined)
    }
  }

  private controllingPairFor(caller: TtyCaller): TtyPair | undefined {
    const slot = this.processCtty.get(caller.logicalPid)
    if (slot === undefined) return undefined
    const pair = this.slots[slot]
    if (!pair || pair.sid !== caller.sid) return undefined
    return pair
  }

  private isBackgroundOnCtty(caller: TtyCaller, pair: TtyPair): boolean {
    if (this.controllingPairFor(caller) !== pair) return false
    return pair.foregroundPgid > 0 && caller.pgid !== pair.foregroundPgid
  }

  private checkBackgroundRead(caller: TtyCaller, pair: TtyPair): void {
    if (!this.isBackgroundOnCtty(caller, pair)) return
    if (
      this.host.isSigttinIgnoredOrBlocked?.(caller) ||
      this.host.isOrphanedProcessGroup?.(caller.sid, caller.pgid)
    ) {
      throw fail(EIO, "background process group read from controlling terminal")
    }
    if (caller.forkChild) {
      if (caller.forkChildSigttinHandled) {
        throw fail(TTY_FORK_CHILD_SIGTTIN_ERRNO, "fork child caught SIGTTIN")
      }
      throw fail(EIO, "fork child cannot stop on background SIGTTIN")
    }
    const outcome = this.host.signalGroup(caller.sid, caller.pgid, Signal.SIGTTIN, caller)
    if (outcome?.callerHandled) {
      throw fail(EINTR, "background process group caught SIGTTIN")
    }
    this.recordStoppedTtyWaiter(caller.logicalPid, caller.imageKey)
    throw fail(TTY_JOB_CONTROL_RETRY_ERRNO, "background process group stopped on SIGTTIN")
  }

  private checkBackgroundWrite(caller: TtyCaller, pair: TtyPair): void {
    if (!pair.discipline.tostop) return
    this.checkBackgroundMutate(caller, pair, "write to controlling terminal with TOSTOP")
  }

  private checkSessionForMutate(caller: TtyCaller, pair: TtyPair): void {
    if (pair.sid > 0 && caller.sid !== pair.sid) {
      throw fail(EPERM, "terminal belongs to a different session")
    }
  }

  private checkBackgroundMutate(
    caller: TtyCaller,
    pair: TtyPair,
    context = "terminal mutation",
  ): void {
    if (!this.isBackgroundOnCtty(caller, pair)) return
    if (this.host.isSigttouIgnoredOrBlocked(caller)) return
    if (this.host.isOrphanedProcessGroup?.(caller.sid, caller.pgid)) {
      throw fail(EIO, `orphaned background process group ${context}`)
    }
    if (caller.forkChild) {
      if (caller.forkChildSigttouHandled) {
        throw fail(TTY_FORK_CHILD_SIGTTOU_ERRNO, "fork child caught SIGTTOU")
      }
      throw fail(EIO, `fork child cannot stop on background ${context}`)
    }
    const outcome = this.host.signalGroup(caller.sid, caller.pgid, Signal.SIGTTOU, caller)
    if (outcome?.callerHandled) {
      throw fail(EINTR, "background process group caught SIGTTOU")
    }
    this.recordStoppedTtyWaiter(caller.logicalPid, caller.imageKey)
    throw fail(TTY_JOB_CONTROL_RETRY_ERRNO, "background process group stopped on SIGTTOU")
  }

  private checkSlaveMutate(caller: TtyCaller, pair: TtyPair): void {
    this.checkSessionForMutate(caller, pair)
    this.checkBackgroundMutate(caller, pair)
  }

  private checkMutateAuthorization(caller: TtyCaller, entry: EndpointLookup): void {
    this.checkSessionForMutate(caller, entry.pair)
    if (entry.role === TtyRole.SLAVE) this.checkBackgroundMutate(caller, entry.pair)
  }

  private tryWrite(
    pair: TtyPair,
    role: TtyRole,
    bytes: Uint8Array,
  ): { readonly consumed: number; readonly signals: readonly number[]; readonly eio: boolean } {
    if (role === TtyRole.MASTER) {
      if (!pair.discipline.masterOpen) return { consumed: 0, signals: [], eio: true }
      const outcome = pair.discipline.writeMaster(bytes)
      return { consumed: outcome.consumed, signals: outcome.signals, eio: false }
    }
    const consumed = pair.discipline.writeSlave(bytes)
    if (consumed < 0) return { consumed: 0, signals: [], eio: true }
    return { consumed, signals: [], eio: false }
  }

  private afterIoProgress(pair: TtyPair, signals: readonly number[]): void {
    this.deliverDisciplineSignals(pair, signals)
    this.wakeWaiters(pair)
    this.publish(pair)
  }

  private deliverDisciplineSignals(pair: TtyPair, signals: readonly number[]): void {
    if (signals.length === 0 || pair.sid <= 0 || pair.foregroundPgid <= 0) return
    for (let i = 0; i < signals.length; i++) {
      this.host.signalGroup(pair.sid, pair.foregroundPgid, signals[i]!)
    }
  }

  private wakeWaiters(pair: TtyPair): void {
    if (pair.wakingWaiters) return
    pair.wakingWaiters = true
    try {
      let progressed = true
      while (progressed && pair.waiters.length > 0) {
        progressed = this.runWaiterPass(pair)
      }
    } finally {
      pair.wakingWaiters = false
    }
  }

  private runWaiterPass(pair: TtyPair): boolean {
    let progressed = false
    for (let i = 0; i < pair.waiters.length;) {
      const waiter = pair.waiters[i]!
      const step = this.stepWaiter(pair, waiter)
      if (step === "removed") {
        pair.waiters.splice(i, 1)
        progressed = true
        continue
      }
      i++
    }
    return progressed
  }

  private recordStoppedIfCancelled(waiter: TtyWaiter): void {
    if (waiter.settled || waiter.imageKey === HOST_TTY_IMAGE_KEY) return
    const current = this.resolveWaiterCaller(waiter)
    if (current && this.host.isCallerStopped?.(current)) {
      this.recordStoppedTtyWaiter(current.logicalPid, current.imageKey)
    }
  }

  private stepWaiter(pair: TtyPair, waiter: TtyWaiter): "removed" | "waiting" {
    if (waiter.settled || waiter.park.isCancelled?.() === true) {
      this.recordStoppedIfCancelled(waiter)
      this.clearWaiterTimer(waiter)
      waiter.settled = true
      return "removed"
    }
    if (waiter.kind === TtyWaiterKind.DRAIN) return this.tryAdvanceDrain(pair, waiter)
    if (waiter.kind === TtyWaiterKind.WRITE) return this.tryAdvanceWrite(pair, waiter)
    return this.tryAdvanceRead(pair, waiter)
  }

  private resolveWaiterCaller(waiter: TtyWaiter): TtyCaller | undefined {
    if (waiter.imageKey === HOST_TTY_IMAGE_KEY) return HOST_TTY_CALLER
    if (!this.host.resolveCaller) return waiter.caller
    const current = this.host.resolveCaller(waiter.imageKey)
    if (!current) return undefined
    if (!current.forkChild || !waiter.caller.forkChild) return current
    return {
      ...current,
      forkChildSigttinSuppressed: waiter.caller.forkChildSigttinSuppressed === true,
      forkChildSigttinHandled: waiter.caller.forkChildSigttinHandled === true,
      forkChildSigttouSuppressed: waiter.caller.forkChildSigttouSuppressed === true,
      forkChildSigttouHandled: waiter.caller.forkChildSigttouHandled === true,
    }
  }

  private checkWaiterAccess(check: () => void): number {
    try {
      check()
      return 0
    } catch (error) {
      return error instanceof ProcessError ? error.errno : EIO
    }
  }

  private dropOrFailWaiter(waiter: TtyWaiter, errno?: number): "removed" {
    this.clearWaiterTimer(waiter)
    waiter.settled = true
    if (errno !== undefined && waiter.park.tryClaim()) {
      waiter.park.complete(-errno)
    }
    return "removed"
  }

  private checkParkedWaiterStopOrInterrupt(
    waiter: TtyWaiter,
    current: TtyCaller,
  ): "waiting" | "removed" | undefined {
    if (current.imageKey === HOST_TTY_IMAGE_KEY) return undefined
    if (this.host.isCallerStopped?.(current)) return "waiting"
    if (waiter.interrupted || this.host.isCallerInterrupted?.(current)) {
      return this.dropOrFailWaiter(waiter, EINTR)
    }
    return undefined
  }

  private tryAdvanceDrain(pair: TtyPair, waiter: DrainWaiter): "removed" | "waiting" {
    const current = this.resolveWaiterCaller(waiter)
    if (!current) return this.dropOrFailWaiter(waiter)
    const guard = this.checkParkedWaiterStopOrInterrupt(waiter, current)
    if (guard) return guard
    const accessErr = this.checkWaiterAccess(() => {
      this.checkSessionForMutate(current, pair)
      if (waiter.role === TtyRole.SLAVE) this.checkBackgroundMutate(current, pair)
    })
    if (accessErr !== 0) return this.dropOrFailWaiter(waiter, accessErr)
    if (pair.discipline.pendingOutputBytes > 0 && pair.discipline.masterOpen) return "waiting"
    if (!waiter.park.tryClaim()) return this.dropOrFailWaiter(waiter)
    waiter.settled = true
    if (waiter.termios) {
      const signals = this.applyTermiosDirect(pair, waiter.termios, waiter.flushInput)
      this.deliverDisciplineSignals(pair, signals)
    }
    waiter.park.complete(0)
    return "removed"
  }

  private tryAdvanceWrite(pair: TtyPair, waiter: WriteWaiter): "removed" | "waiting" {
    const current = this.resolveWaiterCaller(waiter)
    if (!current) return this.dropOrFailWaiter(waiter)
    const guard = this.checkParkedWaiterStopOrInterrupt(waiter, current)
    if (guard) return guard
    if (waiter.role === TtyRole.SLAVE) {
      const accessErr = this.checkWaiterAccess(() => this.checkBackgroundWrite(current, pair))
      if (accessErr !== 0) return this.dropOrFailWaiter(waiter, accessErr)
    }
    if (!pair.discipline.masterOpen) return this.dropOrFailWaiter(waiter, EIO)
    const hasSpace =
      waiter.role === TtyRole.MASTER
        ? pair.discipline.masterIngress.space > 0
        : pair.discipline.outputQueue.space >=
          pair.discipline.neededSlaveWriteSpace(waiter.bytes[0]!)
    if (!hasSpace) return "waiting"
    if (!waiter.park.tryClaim()) return this.dropOrFailWaiter(waiter)
    waiter.settled = true
    const outcome = this.tryWrite(pair, waiter.role, waiter.bytes)
    if (outcome.eio) {
      waiter.park.complete(-EIO)
      return "removed"
    }
    this.deliverDisciplineSignals(pair, outcome.signals)
    waiter.park.complete(outcome.consumed)
    return "removed"
  }

  private tryAdvanceRead(pair: TtyPair, waiter: ReadWaiter): "removed" | "waiting" {
    const current = this.resolveWaiterCaller(waiter)
    if (!current) return this.dropOrFailWaiter(waiter)
    const guard = this.checkParkedWaiterStopOrInterrupt(waiter, current)
    if (guard) return guard
    if (waiter.role === TtyRole.SLAVE) {
      const accessErr = this.checkWaiterAccess(() => this.checkBackgroundRead(current, pair))
      if (accessErr !== 0) return this.dropOrFailWaiter(waiter, accessErr)
    }
    this.reconcileReadTimer(pair, waiter)
    if (!this.isReadWaiterReady(pair, waiter)) {
      this.armReadTimerIfNeeded(pair, waiter)
      return "waiting"
    }
    if (!waiter.park.tryClaim()) return this.dropOrFailWaiter(waiter)
    this.clearWaiterTimer(waiter)
    waiter.settled = true
    const outcome = this.readForWaiter(pair.discipline, waiter)
    if (outcome.kind === "eio") {
      waiter.park.complete(waiter.keepOpenOnSlaveHup ? 0 : -EIO)
      return "removed"
    }
    if (outcome.kind === "data") {
      this.deliverDisciplineSignals(pair, outcome.signals)
      waiter.park.complete(outcome.bytes.byteLength, outcome.bytes)
      return "removed"
    }
    waiter.park.complete(-EAGAIN)
    return "removed"
  }

  private reconcileReadTimer(pair: TtyPair, waiter: ReadWaiter): void {
    if (waiter.role !== TtyRole.SLAVE) return
    const d = pair.discipline
    const modeChanged = waiter.lastTermiosEpoch !== d.termiosEpoch
    const inputFlushed = waiter.lastInputResetEpoch !== d.inputResetEpoch
    const emptyInterbyte = !d.isCanonical && d.vmin > 0 && d.fionreadBytes === 0
    if (!modeChanged && !inputFlushed && !emptyInterbyte && !d.isCanonical && d.vtime > 0) return
    this.clearWaiterTimer(waiter)
    waiter.timerStarted = false
    waiter.timerExpired = false
    waiter.lastTermiosEpoch = d.termiosEpoch
    waiter.lastInputResetEpoch = d.inputResetEpoch
    waiter.lastInputEpoch = d.inputEpoch
  }

  private readForWaiter(discipline: TtyDiscipline, waiter: ReadWaiter): TtyReadOutcome {
    if (waiter.role === TtyRole.MASTER) return discipline.readMaster(waiter.maxBytes)
    if (!discipline.masterOpen) return discipline.readHungUpSlave(waiter.maxBytes)
    return discipline.readSlave(waiter.maxBytes, waiter.timerExpired, false)
  }

  private isReadWaiterReady(pair: TtyPair, waiter: ReadWaiter): boolean {
    const d = pair.discipline
    if (waiter.role === TtyRole.MASTER) {
      if (waiter.keepOpenOnSlaveHup) return d.pendingOutputBytes > 0 || !d.masterOpen
      return d.pendingOutputBytes > 0 || !d.masterOpen || (d.hadSlave && d.slaveHolds === 0)
    }
    if (!d.masterOpen) return true
    if (d.isCanonical) return d.readableCount > 0
    const vmin = d.vmin
    const target = Math.min(waiter.maxBytes, vmin)
    if (waiter.timerExpired) return d.fionreadBytes > 0 || vmin === 0
    if (vmin === 0) return d.fionreadBytes > 0 || d.vtime === 0
    return d.fionreadBytes >= target
  }

  /**
   * Raw-mode VTIME timer management:
   * - VMIN == 0, VTIME > 0: start timer immediately on park (return 0 if no byte arrives).
   * - VMIN > 0, VTIME > 0: start/reset inter-byte timer ONLY when new input bytes arrive
   *   (never restarted by unrelated slave output writes); invalidate on flush/empty/termios change.
   */
  private armReadTimerIfNeeded(pair: TtyPair, waiter: ReadWaiter): void {
    const d = pair.discipline
    if (waiter.role !== TtyRole.SLAVE) return
    this.reconcileReadTimer(pair, waiter)
    if (d.isCanonical || d.vtime <= 0) return
    if (d.vmin === 0 && waiter.timerStarted) return
    if (d.vmin > 0 && d.fionreadBytes === 0) return
    if (d.vmin > 0 && waiter.timerStarted && waiter.lastInputEpoch === d.inputEpoch) return
    waiter.lastInputEpoch = d.inputEpoch
    this.clearWaiterTimer(waiter)
    waiter.timerStarted = true
    const setTimer = this.host.setTimeout ?? ((cb: () => void, ms: number) => setTimeout(cb, ms))
    waiter.timer = setTimer(() => {
      waiter.timer = undefined
      if (waiter.settled) return
      waiter.timerExpired = true
      this.wakeWaiters(pair)
      this.publish(pair)
    }, d.vtime * 100)
  }

  private clearWaiterTimer(waiter: TtyWaiter): void {
    if (waiter.kind !== TtyWaiterKind.READ || waiter.timer === undefined) return
    const clearTimer =
      this.host.clearTimeout ??
      ((handle: ReturnType<typeof setTimeout>) => {
        clearTimeout(handle)
      })
    clearTimer(waiter.timer)
    waiter.timer = undefined
  }

  private cancelWaitersForImage(pair: TtyPair, imageKey: number): void {
    for (let i = pair.waiters.length - 1; i >= 0; i--) {
      const waiter = pair.waiters[i]!
      if (waiter.imageKey !== imageKey) continue
      this.clearWaiterTimer(waiter)
      waiter.settled = true
      pair.waiters.splice(i, 1)
    }
  }

  private addHoldRecord(holder: number, endpointId: number): void {
    let holds = this.holds.get(holder)
    if (!holds) {
      holds = new Map<number, number>()
      this.holds.set(holder, holds)
    }
    holds.set(endpointId, (holds.get(endpointId) ?? 0) + 1)
  }

  private retainEndpointRef(pair: TtyPair, role: TtyRole): void {
    if (role === TtyRole.MASTER) {
      pair.masterHolds++
      return
    }
    pair.slaveHolds++
    pair.discipline.hadSlave = true
    pair.discipline.slaveHolds = pair.slaveHolds
  }

  private addHold(holder: number, pair: TtyPair, role: TtyRole, endpointId: number): void {
    this.addHoldRecord(holder, endpointId)
    this.retainEndpointRef(pair, role)
  }

  private releaseEndpointRef(pair: TtyPair, role: TtyRole): void {
    if (role === TtyRole.MASTER) {
      pair.masterHolds = Math.max(0, pair.masterHolds - 1)
      if (pair.masterHolds === 0 && pair.discipline.masterOpen) {
        this.handleMasterLastClose(pair)
      }
    } else {
      pair.slaveHolds = Math.max(0, pair.slaveHolds - 1)
      pair.discipline.slaveHolds = pair.slaveHolds
      this.wakeWaiters(pair)
      this.publish(pair)
    }
    this.maybeDestroyPair(pair)
  }

  private handleMasterLastClose(pair: TtyPair): void {
    pair.openable = false
    pair.pendingHostAttach = false
    pair.discipline.onMasterClose()
    const prevSid = pair.sid
    const prevFg = pair.foregroundPgid
    this.detachSessionFromPair(pair)
    if (prevSid > 0) {
      this.host.signalSessionLeader(prevSid, Signal.SIGHUP)
      this.host.signalSessionLeader(prevSid, Signal.SIGCONT)
      if (prevFg > 0) {
        this.host.signalGroup(prevSid, prevFg, Signal.SIGHUP)
      }
    }
    this.wakeWaiters(pair)
    pair.discipline.discardSlaveInput()
    this.publish(pair)
  }

  private maybeDestroyPair(pair: TtyPair): void {
    if (pair.masterHolds > 0 || pair.slaveHolds > 0 || pair.transferHolds > 0) return
    if (this.slots[pair.slot] !== pair) return
    for (const waiter of pair.waiters) {
      this.clearWaiterTimer(waiter)
      if (!waiter.settled && waiter.park.tryClaim()) {
        waiter.settled = true
        waiter.park.complete(
          waiter.kind === TtyWaiterKind.READ && waiter.keepOpenOnSlaveHup ? 0 : -EIO,
        )
      }
    }
    pair.waiters.length = 0
    pair.discipline.clearAll()
    this.endpoints.delete(pair.masterEndpointId)
    this.endpoints.delete(pair.slaveEndpointId)
    this.slots[pair.slot] = undefined
    this.publishCleared(pair.slot, pair.generation)
  }

  private requireHeldEndpoint(holder: number, endpointId: number): EndpointLookup {
    const count = this.holds.get(holder)?.get(endpointId)
    if (!count) throw fail(EBADF, "process does not hold TTY endpoint")
    const entry = this.endpoints.get(endpointId)
    if (!entry) throw fail(EBADF, "TTY endpoint is no longer live")
    return entry
  }

  private findFreeSlot(): number {
    for (let i = 0; i < MAX_PTYS; i++) {
      if (!this.slots[i] && this.generations[i]! < MAX_TTY_GENERATION) return i
    }
    return -1
  }

  private publish(pair: TtyPair): void {
    if (this.slots[pair.slot] !== pair) return
    this.writer.publish(pair.slot, {
      generation: pair.generation,
      live: true,
      openable: pair.openable,
      locked: pair.locked,
      uid: pair.uid,
      gid: pair.gid,
      mode: pair.mode,
      master: pair.discipline.masterReadiness(),
      slave: pair.discipline.slaveReadiness(),
      masterIngressSpace: pair.discipline.masterIngress.space,
    })
  }

  private publishCleared(slot: number, generation: number): void {
    const dead = { readable: true, writable: false, hangup: true, nbytes: 0 }
    this.writer.publish(slot, {
      generation,
      live: false,
      openable: false,
      locked: true,
      uid: 0,
      gid: 0,
      mode: 0,
      master: dead,
      slave: dead,
      masterIngressSpace: 0,
    })
  }
}
