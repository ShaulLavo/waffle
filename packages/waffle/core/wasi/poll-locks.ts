import {
  arrayAppend,
  descriptor,
  Int32ArrayConstructor,
  isInstance,
  MapConstructor,
  mapHas,
  mapSet,
  reflectApply,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
} from "../../proc/intrinsics/core.js"
import { SeekWhence } from "../seek-whence.js"
import { type ControlCells, controlLoad, controlWait } from "../control/cells.js"
import { RestartClass, RestartError, runInterruptibleImport } from "../control/signal-restart.js"

const arrayBufferByteLengthGetter = descriptor(ArrayBuffer.prototype, "byteLength")!.get!

function isSharedBackingBuffer(buffer: ArrayBufferLike): boolean {
  try {
    reflectApply(arrayBufferByteLengthGetter, buffer, [])
    return false
  } catch {
    return true
  }
}
import { EOVERFLOW } from "../control/errno.js"
import { type Descriptor, type Readiness, type Resource, type Stream } from "../descriptors.js"
import { type FileHandle, type FileSystem, type LockWaitControl } from "../filesystem.js"
import {
  F_GETLK,
  F_OFD_GETLK,
  F_OFD_SETLK,
  F_OFD_SETLKW,
  F_RDLCK,
  F_SETLKW,
  F_UNLCK,
  F_WRLCK,
  LOCK_EX,
  LOCK_NB,
  LOCK_SH,
  LOCK_UN,
  LOCK_CONFLICT_BYTES,
  LOCK_CONFLICT_LENGTH,
  LOCK_CONFLICT_PID,
  LOCK_CONFLICT_START,
  LOCK_CONFLICT_TYPE,
  LOCK_WHENCE_CURRENT,
  LOCK_WHENCE_END,
  LOCK_WHENCE_SET,
  LockRangeFault,
  resolveLockRange,
} from "./lock-commands.js"
import { GuestWatchReadKind, GuestWatchTable } from "../guest-watch.js"
import { markResourceOfdLocked, resourceOfdId } from "../open-file.js"
import {
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
} from "../rights.js"
import { pollErrorState, pollEventFlags, pollState, pollStateReports } from "./poll-state.js"
import {
  EBADF,
  EFAULT,
  EINTR,
  EINVAL,
  ENOBUFS,
  ENOLCK,
  ENOSYS,
  ENOTCAPABLE,
  ENOTSUP,
  EVENTTYPE_CLOCK,
  EVENTTYPE_FD_READ,
  EVENTTYPE_FD_STATE,
  EVENTTYPE_FD_WRITE,
  isSupportedClock,
  nowNs,
  pollHangup,
  pollMemoryError,
  SUBCLOCK_ABSTIME,
  SUCCESS,
  type SupportedClock,
  type WasiOptions,
  type WasiState,
} from "./constants.js"
import { NodeKinds } from "../node-kinds.js"
import {
  EventRecord,
  SubscriptionRecord,
  SubscriptionClock,
  SubscriptionFdReadwrite,
} from "./layout.js"

export function watchTable(state: WasiState): GuestWatchTable | undefined {
  const source = state.opts.fs.watches
  if (!source) return
  return (state.watches ??= new GuestWatchTable(source))
}

export function watchOpen(state: WasiState, fd: number, flags: number, out: number): number {
  if (state.descriptors.inForkChild) return ENOSYS
  out >>>= 0
  if (out + 4 > state.memory.bytes().length) return EFAULT
  if ((flags >>> 0) & ~1) return EINVAL
  const entry = state.descriptors.get(fd >>> 0)
  if (!entry) return EBADF
  const resource = entry.resource
  if (resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY) return EINVAL
  const required = resource.kind === NodeKinds.DIRECTORY ? RIGHT_FD_READDIR : RIGHT_FD_READ
  if ((entry.rightsBase & required) !== required) return ENOTCAPABLE
  const table = watchTable(state)
  if (!table) return ENOTSUP
  // The kernel checks the right again against the slot's current grant when the watch opens.
  const id = state.descriptors.withGrantRight(entry, required, () =>
    table.open(resource.handle, (flags & 1) !== 0),
  )
  // Reacquire after the service round trip; another thread may have grown shared memory.
  state.memory.view().setUint32(out, id, true)
  return SUCCESS
}

export function watchRead(
  state: WasiState,
  id: number,
  buf: number,
  len: number,
  out: number,
): number {
  return writeWatch(state, id >>> 0, buf, len, out, -1)
}

export function watchNext(
  state: WasiState,
  outId: number,
  buf: number,
  len: number,
  out: number,
): number {
  return writeWatch(state, -1, buf, len, out, outId >>> 0)
}

function writeWatch(
  state: WasiState,
  id: number,
  buf: number,
  len: number,
  out: number,
  outId: number,
): number {
  buf >>>= 0
  len >>>= 0
  out >>>= 0
  const size = state.memory.bytes().length
  if ((outId >= 0 && outId + 4 > size) || buf + len > size || out + 4 > size) return EFAULT
  if (
    (len > 0 && buf < out + 4 && out < buf + len) ||
    (outId >= 0 &&
      ((outId < out + 4 && out < outId + 4) || (len > 0 && buf < outId + 4 && outId < buf + len)))
  )
    return EINVAL
  if (outId >= 0) state.memory.view().setUint32(outId, 0, true)
  const result = id >= 0 ? state.watches?.read(id, len) : state.watches?.readNext(len)
  if (!result) return id >= 0 ? EBADF : 6
  if (result.kind === GuestWatchReadKind.ERROR) return result.errno
  const view = state.memory.view()
  if (outId >= 0) view.setUint32(outId, "id" in result ? result.id : 0, true)
  if (result.kind === GuestWatchReadKind.WATCH_ERROR) {
    view.setUint32(out, 0, true)
    return result.errno
  }
  if (result.kind === GuestWatchReadKind.SHORT) {
    view.setUint32(out, result.needed, true)
    return ENOBUFS
  }
  // Reacquire after the service round trip; another thread may have grown shared memory.
  const bytes = state.memory.bytes()
  let at = buf
  for (let index = 0; index < result.records.length; index++) {
    const record = result.records[index]!
    bytes.set(record, at)
    at += record.length
  }
  state.memory.view().setUint32(out, result.length, true)
  return SUCCESS
}

/**
 * How a blocking kernel wait of this image ends: its fatal, job-stop and signal hooks. A lane's
 * call that can park in the kernel takes it: a lock or a FIFO open.
 */
export function wasiWaitControl(opts: WasiOptions): LockWaitControl | undefined {
  if (
    !opts.checkActive &&
    !opts.checkFatal &&
    !opts.isJobStopped &&
    !opts.parkIfJobStopped &&
    !opts.interruptPending &&
    !opts.interrupt &&
    !opts.wait
  )
    return undefined
  return {
    checkActive: opts.checkActive,
    ...(opts.checkFatal ? { checkFatal: opts.checkFatal } : {}),
    ...(opts.isJobStopped ? { isJobStopped: opts.isJobStopped } : {}),
    ...(opts.parkIfJobStopped ? { parkIfJobStopped: opts.parkIfJobStopped } : {}),
    interruptPending: () =>
      opts.interruptPending?.() ??
      (opts.interrupt !== undefined && controlLoad(opts.interrupt, 0) !== 0),
    wait: opts.wait ? (word, expected, ms) => opts.wait!(word, expected, ms) : undefined,
  }
}

const LOCK_WHENCE: Readonly<Partial<Record<number, SeekWhence>>> = {
  [LOCK_WHENCE_SET]: SeekWhence.Set,
  [LOCK_WHENCE_CURRENT]: SeekWhence.Current,
  [LOCK_WHENCE_END]: SeekWhence.End,
}

export function releasePosixHandle(state: WasiState, resource: Resource): void {
  if (resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY) return
  const tracked = state.posixLockedHandles.delete(resource.handle)
  const locks = state.opts.fs.locks
  if (!locks || !tracked) return
  locks.releasePosix(resource.handle, state.opts.pid ?? 1)
}

/** Release POSIX locks only for descriptors not inherited across a successful execve. */
export function releaseUninheritedPosixLocks(state: WasiState, keptFds: ReadonlySet<number>): void {
  state.descriptors.setOnClose(undefined)
  const closedResources: Resource[] = []
  state.descriptors.visitEntries((entry, fd) => {
    if (!keptFds.has(fd)) closedResources.push(entry.resource)
  })
  for (let i = 0; i < closedResources.length; i++) {
    releasePosixHandle(state, closedResources[i]!)
  }
  state.posixLockedHandles.clear()
}

/** runtime_fs.fd_flock: advisory whole-file lock (flock(2)), OFD-scoped. */
export function fdFlock(state: WasiState, fd: number, operation: number): number {
  const entry = state.descriptors.get(fd >>> 0)
  if (!entry) return EBADF
  if (entry.resource.kind !== NodeKinds.FILE && entry.resource.kind !== NodeKinds.DIRECTORY)
    return EINVAL
  if ((operation & ~(LOCK_SH | LOCK_EX | LOCK_NB | LOCK_UN)) !== 0) return EINVAL
  const base = operation & ~LOCK_NB
  if (base !== LOCK_SH && base !== LOCK_EX && base !== LOCK_UN) return EINVAL
  const resource = entry.resource
  const locks = state.opts.fs.locks
  if (!locks) return ENOTSUP
  const owner = locks.owner ?? 0
  const ofdId = resourceOfdId(resource, owner)
  const blocking = (operation & LOCK_NB) === 0 && base !== LOCK_UN
  if (!blocking) {
    const err = locks.flock(resource.handle, ofdId, operation, undefined)
    if (err === SUCCESS && base !== LOCK_UN) markResourceOfdLocked(resource, owner)
    return err
  }
  const control = wasiWaitControl(state.opts)
  return runInterruptibleImport(
    state.opts.signalDispatcher,
    () => {
      const err = locks.flock(resource.handle, ofdId, operation, control)
      if (err === EINTR && isInterruptPending(state.opts)) {
        throw new RestartError(RestartClass.SYS)
      }
      if (err === SUCCESS) markResourceOfdLocked(resource, owner)
      return err
    },
    () => EINTR,
  )
}

function writeLockConflict(
  state: WasiState,
  out: number,
  conflict: {
    readonly type: number
    readonly pid: number
    readonly start: number
    readonly len: number
  },
): number {
  const view = state.memory.view()
  if (out + LOCK_CONFLICT_BYTES > view.byteLength) return EFAULT
  view.setUint32(out + LOCK_CONFLICT_TYPE, conflict.type, true)
  view.setInt32(out + LOCK_CONFLICT_PID, conflict.pid, true)
  view.setBigInt64(out + LOCK_CONFLICT_START, BigInt(conflict.start), true)
  view.setBigInt64(out + LOCK_CONFLICT_LENGTH, BigInt(conflict.len), true)
  return SUCCESS
}

/** The WASI right a byte-range lock request of `type` needs: a read lock reads, a write lock writes. */
function lockRight(isGet: boolean, type: number): bigint {
  if (isGet) return 0n
  if (type === F_RDLCK) return RIGHT_FD_READ
  if (type === F_WRLCK) return RIGHT_FD_WRITE
  return 0n
}

/** Where an `fd_lock` request's range lies: `start` bytes from what `whence` names, `len` long. */
interface LockSpan {
  readonly whence: SeekWhence
  readonly start: bigint
  readonly len: bigint
}

function isRangeLockType(type: number): type is typeof F_RDLCK | typeof F_WRLCK | typeof F_UNLCK {
  return type === F_RDLCK || type === F_WRLCK || type === F_UNLCK
}

/**
 * The errno for a request refused with `errno` once its whence is known: a bad range wins, as
 * Linux's `flock_to_posix_lock` resolves the range before the type and fcntl checks the access
 * mode after both.
 */
function refuseLock(fs: FileSystem, handle: FileHandle, span: LockSpan, errno: number): number {
  return lockRangeErrno(fs, handle, span) ?? errno
}

/** `F_GETLK`'s conflict record must fit guest memory; other requests need their access right. */
function lockAccessRefusal(
  state: WasiState,
  entry: Descriptor,
  isGet: boolean,
  right: bigint,
  out: number,
): number {
  if (isGet && out + LOCK_CONFLICT_BYTES > state.memory.bytes().length) return EFAULT
  return (entry.rightsBase & right) === right ? SUCCESS : EBADF
}

/**
 * The errno a request's range earns (EINVAL or EOVERFLOW), or undefined when it is valid or its
 * base cannot be read; the kernel resolves the range again for a request that runs.
 */
function lockRangeErrno(fs: FileSystem, handle: FileHandle, span: LockSpan): number | undefined {
  const base = lockBase(fs, handle, span.whence)
  if (base === undefined) return undefined
  const range = resolveLockRange(base, span.start, span.len)
  if (range === LockRangeFault.NEGATIVE) return EINVAL
  if (range === LockRangeFault.OVERFLOW) return EOVERFLOW
  return undefined
}

/** The offset `whence` names: the file's start, the descriptor's offset or the file's end. */
function lockBase(fs: FileSystem, handle: FileHandle, whence: SeekWhence): bigint | undefined {
  if (whence === SeekWhence.Set) return 0n
  try {
    if (whence === SeekWhence.Current) return fs.seek(handle, 0n, SeekWhence.Current)
    return BigInt(fs.stat(handle).size)
  } catch {
    // A base the filesystem cannot report leaves the request's own refusal.
    return undefined
  }
}

/** runtime_fs.fd_lock: POSIX (F_GETLK/F_SETLK/F_SETLKW) and OFD byte-range advisory locks. */
export function fdLock(
  state: WasiState,
  fd: number,
  cmd: number,
  type: number,
  whence: number,
  start: bigint,
  len: bigint,
  outPtr: number,
): number {
  // As Linux's fcntl, a bad descriptor is EBADF before the request is checked.
  const entry = state.descriptors.get(fd >>> 0)
  if (!entry) return EBADF
  if (cmd < F_GETLK || cmd > F_OFD_SETLKW) return EINVAL
  const isGet = cmd === F_GETLK || cmd === F_OFD_GETLK
  // fcntl_getlk refuses an unlock or unknown type first; F_SETLK checks the type after the range.
  if (isGet && type !== F_RDLCK && type !== F_WRLCK) return EINVAL
  const seekWhence = LOCK_WHENCE[whence]
  if (!seekWhence) return EINVAL
  const resource = entry.resource
  if (resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY) return EINVAL
  const span = { whence: seekWhence, start, len }
  if (!isRangeLockType(type)) return refuseLock(state.opts.fs, resource.handle, span, EINVAL)
  const out = outPtr >>> 0
  const right = lockRight(isGet, type)
  const refusal = lockAccessRefusal(state, entry, isGet, right, out)
  if (refusal !== SUCCESS) return refuseLock(state.opts.fs, resource.handle, span, refusal)
  // The kernel checks the right again against the slot's current grant when the request starts.
  const granted = <T>(run: () => T): T =>
    right === 0n ? run() : state.descriptors.withGrantRight(entry, right, run)
  const locks = state.opts.fs.locks
  if (!locks) return ENOTSUP
  const owner = locks.owner ?? 0
  const isOfd = cmd === F_OFD_GETLK || cmd === F_OFD_SETLK || cmd === F_OFD_SETLKW
  if (!isOfd && state.descriptors.inForkChild) return ENOLCK
  const ofdId = isOfd ? resourceOfdId(resource, owner) : undefined
  const range = { type, whence: seekWhence, start, len } as const
  const pid = state.opts.pid ?? 1
  if (isGet) {
    const conflict = locks.getRangeLock(resource.handle, ofdId, range, pid)
    return typeof conflict === "number" ? conflict : writeLockConflict(state, out, conflict)
  }
  const blocking = (cmd === F_SETLKW || cmd === F_OFD_SETLKW) && type !== F_UNLCK
  const finishLock = (err: number): number => {
    if (err !== SUCCESS || type === F_UNLCK) return err
    if (isOfd) {
      markResourceOfdLocked(resource, owner)
      return err
    }
    state.posixLockedHandles.add(resource.handle)
    return err
  }
  if (!blocking) {
    return finishLock(
      granted(() => locks.setRangeLock(resource.handle, ofdId, pid, range, false, undefined)),
    )
  }
  const control = wasiWaitControl(state.opts)
  return runInterruptibleImport(
    state.opts.signalDispatcher,
    () => {
      const err = granted(() =>
        locks.setRangeLock(resource.handle, ofdId, pid, range, true, control),
      )
      if (err === EINTR && isInterruptPending(state.opts)) {
        throw new RestartError(RestartClass.SYS)
      }
      return finishLock(err)
    },
    () => EINTR,
  )
}

export function isInterruptPending(opts: WasiOptions): boolean {
  if (opts.interruptPending) return opts.interruptPending()
  return opts.interrupt !== undefined && controlLoad(opts.interrupt, 0) !== 0
}

function fileReadableBytes(state: WasiState, handle: number): number {
  const size = BigInt(state.opts.fs.stat(handle).size)
  const offset = state.opts.fs.seek(handle, 0n, SeekWhence.Current)
  return offset >= size ? 0 : Number(size - offset)
}

function pollFdEvent(
  state: WasiState,
  sub: { userdata: bigint; type: number; fd: number },
  watched: Stream[],
  watchedMap: Map<Stream, true>,
) {
  const entry = state.descriptors.get(sub.fd)
  if (!entry) return failedPollEvent(sub, EBADF)
  if (!(entry.rightsBase & RIGHT_POLL_FD_READWRITE)) return failedPollEvent(sub, ENOTCAPABLE)
  const resource = entry.resource
  let readiness: Readiness
  if (resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY) {
    readiness = {
      readable: true,
      writable: true,
      hangup: false,
      nbytes:
        resource.kind === NodeKinds.FILE && sub.type === EVENTTYPE_FD_READ
          ? fileReadableBytes(state, resource.handle)
          : 0,
    }
  } else {
    if (resource.unwatchReadiness && !mapHas(watchedMap, resource)) {
      mapSet(watchedMap, resource, true)
      arrayAppend(watched, resource)
    }
    readiness = resource.readiness()
  }
  // An FD_STATE subscription sees the state a read subscription sees, hangups included, but
  // reports only an error or hangup.
  const stateType = sub.type === EVENTTYPE_FD_STATE ? EVENTTYPE_FD_READ : sub.type
  const polled = pollState(resource.kind, entry.rightsBase, stateType, readiness)
  if (!pollStateReports(sub.type, polled)) return
  return {
    ...sub,
    error: readiness.error ?? SUCCESS,
    nbytes: BigInt(sub.type === EVENTTYPE_FD_READ ? (readiness.nbytes ?? 0) : 0),
    flags: pollEventFlags(pollHangup(resource.kind, stateType, readiness), polled),
  }
}

function failedPollEvent(sub: { userdata: bigint; type: number; fd: number }, error: number) {
  return { ...sub, error, nbytes: 0n, flags: pollEventFlags(false, pollErrorState(error)) }
}

function isSharedSingleInt32(word?: ControlCells): word is Int32Array {
  return (
    word !== undefined &&
    isInstance(word, Int32ArrayConstructor) &&
    typedArrayLength(word) === 1 &&
    isSharedBackingBuffer(typedArrayBuffer(word))
  )
}

function sameSharedWord(first: ControlCells | undefined, second: Int32Array): boolean {
  return (
    isSharedSingleInt32(first) &&
    typedArrayBuffer(first) === typedArrayBuffer(second) &&
    typedArrayByteOffset(first) === typedArrayByteOffset(second)
  )
}

function selectUnifiedPollWord(
  state: WasiState,
  subscriptions: readonly PollSub[],
): Int32Array | undefined {
  const dirWake = isSharedSingleInt32(state.opts.directoryWake)
    ? state.opts.directoryWake
    : undefined
  const park = isSharedSingleInt32(state.opts.park) ? state.opts.park : undefined
  if (!dirWake && !park) return undefined
  if (dirWake) {
    for (let i = 0; i < subscriptions.length; i++) {
      const resource = state.descriptors.get(subscriptions[i]!.fd)?.resource
      if (
        resource &&
        resource.kind !== NodeKinds.FILE &&
        resource.kind !== NodeKinds.DIRECTORY &&
        sameSharedWord(resource.notification, dirWake)
      ) {
        return dirWake
      }
    }
  }
  return park ?? dirWake
}

function registerUnifiedPollWakes(
  state: WasiState,
  subscriptions: readonly PollSub[],
  chosenWord: Int32Array,
  unregister: (() => void)[],
): boolean {
  const seen = new MapConstructor<Stream, boolean>()
  let hasUnregisteredAdapter = false
  for (let i = 0; i < subscriptions.length; i++) {
    const resource = state.descriptors.get(subscriptions[i]!.fd)?.resource
    if (!resource || resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY)
      continue
    if (mapHas(seen, resource)) continue
    const shared = sameSharedWord(resource.notification, chosenWord)
    const release = resource.registerWake?.(chosenWord)
    if (release) arrayAppend(unregister, release)
    const covered = shared || release !== undefined
    mapSet(seen, resource, covered)
    if (!covered) hasUnregisteredAdapter = true
  }
  return hasUnregisteredAdapter
}

function observePollNotifications(
  state: WasiState,
  subscriptions: readonly PollSub[],
): { notification?: ControlCells; observed: number; mixedSources: boolean } {
  let notification: ControlCells | undefined
  let notificationBuffer: ArrayBufferLike | undefined
  let notificationOffset = 0
  let observed = 0
  let mixedSources = false
  const observe = (word?: ControlCells) => {
    if (!isSharedSingleInt32(word)) {
      mixedSources = true
      return
    }
    const wordBuffer = typedArrayBuffer(word)
    const wordOffset = typedArrayByteOffset(word)
    if (!notification) {
      notification = word
      notificationBuffer = wordBuffer
      notificationOffset = wordOffset
      observed = controlLoad(word, 0)
      return
    }
    if (notificationBuffer !== wordBuffer || notificationOffset !== wordOffset) mixedSources = true
  }
  for (let i = 0; i < subscriptions.length; i++) {
    const resource = state.descriptors.get(subscriptions[i]!.fd)?.resource
    observe(
      resource && resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY
        ? resource.notification
        : undefined,
    )
  }
  if (state.opts.interrupt) observe(state.opts.interrupt)
  return { notification, observed, mixedSources }
}

type PollEvent = {
  userdata: bigint
  type: number
  error: number
  nbytes: bigint
  flags: number
}

type PollClock = { userdata: bigint; deadline: bigint; clock: SupportedClock }
type PollSub = { userdata: bigint; type: number; fd: number }

function scanPollOneoff(
  state: WasiState,
  clocks: readonly PollClock[],
  subscriptions: readonly PollSub[],
  ready: PollEvent[],
  watched: Stream[],
  watchedMap: Map<Stream, true>,
): number {
  let waitMs = Infinity
  for (let i = 0; i < clocks.length; i++) {
    const c = clocks[i]!
    const remaining = c.deadline - nowNs(c.clock)
    if (remaining <= 0n) {
      arrayAppend(ready, {
        userdata: c.userdata,
        type: EVENTTYPE_CLOCK,
        error: SUCCESS,
        nbytes: 0n,
        flags: 0,
      })
      continue
    }
    waitMs = Math.min(waitMs, Number(remaining) / 1e6)
  }
  for (let i = 0; i < subscriptions.length; i++) {
    const event = pollFdEvent(state, subscriptions[i]!, watched, watchedMap)
    if (event) arrayAppend(ready, event)
  }
  return waitMs
}

function runPollOneoffLoop(
  state: WasiState,
  clocks: readonly PollClock[],
  subscriptions: readonly PollSub[],
  ready: PollEvent[],
  watched: Stream[],
  watchedMap: Map<Stream, true>,
  chosenWord: Int32Array | undefined,
  hasUnregisteredAdapter: boolean,
): number {
  for (;;) {
    // Snapshot before checking readiness. A publisher racing the scan makes wait return
    // not-equal instead of sleeping after its only notification has already happened.
    const observedState = chosenWord
      ? {
          notification: chosenWord as ControlCells,
          observed: controlLoad(chosenWord, 0),
          mixedSources: hasUnregisteredAdapter,
        }
      : observePollNotifications(state, subscriptions)
    state.opts.checkActive?.()
    if (isInterruptPending(state.opts)) return EINTR
    let waitMs = scanPollOneoff(state, clocks, subscriptions, ready, watched, watchedMap)
    if (ready.length > 0) return SUCCESS
    state.opts.checkActive?.()
    if (isInterruptPending(state.opts)) return EINTR
    if (chosenWord) {
      if (hasUnregisteredAdapter) waitMs = Math.min(waitMs, 10)
      if (state.opts.wait) state.opts.wait(chosenWord, observedState.observed, waitMs)
      else controlWait(chosenWord, 0, observedState.observed, waitMs)
      continue
    }
    // Legacy single-word mode without unified park/directoryWake: bound rescans only for mixed/unregistered sources.
    if (observedState.mixedSources) waitMs = Math.min(waitMs, 10)
    if (observedState.notification) {
      if (state.opts.wait)
        state.opts.wait(observedState.notification, observedState.observed, waitMs)
      else controlWait(observedState.notification, 0, observedState.observed, waitMs)
      continue
    }
    state.opts.sleep(subscriptions.length > 0 ? Math.min(waitMs, 10) : waitMs)
  }
}

export function pollOneoff(
  state: WasiState,
  inPtr: number,
  outPtr: number,
  nsubs: number,
  neventsPtr: number,
): number {
  const view = state.memory.view()
  const memoryError = pollMemoryError(view.byteLength, inPtr, outPtr, nsubs, neventsPtr)
  if (memoryError) return memoryError
  const ready: PollEvent[] = []
  const clocks: PollClock[] = []
  const subscriptions: PollSub[] = []
  for (let i = 0; i < nsubs; i++) {
    const sub = inPtr + i * SubscriptionRecord.Bytes
    const userdata = view.getBigUint64(sub, true)
    const type = view.getUint8(sub + SubscriptionRecord.Type)
    if (type === EVENTTYPE_CLOCK) {
      const clock = view.getUint32(sub + SubscriptionClock.Id, true)
      if (!isSupportedClock(clock)) {
        arrayAppend(ready, { userdata, type, error: EINVAL, nbytes: 0n, flags: 0 })
        continue
      }
      const timeout = view.getBigUint64(sub + SubscriptionClock.Timeout, true)
      const abs = (view.getUint16(sub + SubscriptionClock.Flags, true) & SUBCLOCK_ABSTIME) !== 0
      arrayAppend(clocks, { userdata, clock, deadline: abs ? timeout : nowNs(clock) + timeout })
    } else if (
      type === EVENTTYPE_FD_READ ||
      type === EVENTTYPE_FD_WRITE ||
      type === EVENTTYPE_FD_STATE
    ) {
      arrayAppend(subscriptions, {
        userdata,
        type,
        fd: view.getUint32(sub + SubscriptionFdReadwrite.Fd, true),
      })
    } else arrayAppend(ready, { userdata, type, error: EINVAL, nbytes: 0n, flags: 0 })
  }
  const initialCount = ready.length
  return runInterruptibleImport(
    state.opts.signalDispatcher,
    () => {
      const attemptReady: PollEvent[] = []
      for (let i = 0; i < initialCount; i++) arrayAppend(attemptReady, ready[i]!)
      const watched: Stream[] = []
      const watchedMap = new MapConstructor<Stream, true>()
      const unregister: (() => void)[] = []
      const chosenWord = selectUnifiedPollWord(state, subscriptions)
      let loopResult = SUCCESS
      try {
        const hasUnregisteredAdapter = chosenWord
          ? registerUnifiedPollWakes(state, subscriptions, chosenWord, unregister)
          : false
        loopResult = runPollOneoffLoop(
          state,
          clocks,
          subscriptions,
          attemptReady,
          watched,
          watchedMap,
          chosenWord,
          hasUnregisteredAdapter,
        )
      } finally {
        for (let i = unregister.length - 1; i >= 0; i--) unregister[i]!()
        for (let i = 0; i < watched.length; i++) watched[i]!.unwatchReadiness?.()
      }
      if (loopResult === EINTR && isInterruptPending(state.opts)) {
        throw new RestartError(RestartClass.NOHAND)
      }
      if (loopResult !== SUCCESS) return loopResult
      // A service may have reentered or grown memory while waiting.
      const output = state.memory.view()
      for (let i = 0; i < attemptReady.length; i++) {
        const ev = attemptReady[i]!
        const at = outPtr + i * EventRecord.Bytes
        output.setBigUint64(at, ev.userdata, true)
        output.setUint16(at + EventRecord.Error, ev.error, true)
        output.setUint8(at + EventRecord.Type, ev.type)
        output.setBigUint64(at + EventRecord.Nbytes, ev.nbytes, true)
        output.setUint16(at + EventRecord.Flags, ev.flags, true)
      }
      output.setUint32(neventsPtr, attemptReady.length, true)
      return SUCCESS
    },
    () => EINTR,
  )
}
