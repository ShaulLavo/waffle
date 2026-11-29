import { type ControlCells, controlLoad, controlWait } from "../control/cells.js";
import { type DescriptorTable, type Resource } from "../descriptors.js";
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
  type LockWaitControl,
} from "../filesystem.js";
import { GuestWatchTable } from "../guest-watch.js";
import { markResourceOfdLocked, resourceOfdId } from "../open-file.js";
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../rights.js";
import {
  EBADF,
  EFAULT,
  EINTR,
  EINVAL,
  ENOBUFS,
  ENOTCAPABLE,
  ENOTSUP,
  EOVERFLOW,
  EVENTRWFLAGS_HANGUP,
  EVENTTYPE_CLOCK,
  EVENTTYPE_FD_READ,
  isSupportedClock,
  MAX_FILE_SIZE,
  nowNs,
  pollHangup,
  pollMemoryError,
  SUBCLOCK_ABSTIME,
  SUCCESS,
  type SupportedClock,
  type WasiOptions,
  type WasiState,
} from "./constants.js";

export function watchTable(state: WasiState): GuestWatchTable | undefined {
  const source = state.opts.fs.watches;
  if (!source) return;
  return (state.watches ??= new GuestWatchTable(source));
}

export function watchOpen(state: WasiState, fd: number, flags: number, out: number): number {
  out >>>= 0;
  if (out + 4 > state.memory.bytes().length) return EFAULT;
  if ((flags >>> 0) & ~1) return EINVAL;
  const entry = state.descriptors.get(fd >>> 0);
  if (!entry) return EBADF;
  const resource = entry.resource;
  if (resource.kind !== "file" && resource.kind !== "directory") return EINVAL;
  const table = watchTable(state);
  if (!table) return ENOTSUP;
  const id = table.open(resource.handle, (flags & 1) !== 0);
  // Reacquire after the service round trip; another thread may have grown shared memory.
  state.memory.view().setUint32(out, id, true);
  return SUCCESS;
}

export function watchRead(
  state: WasiState,
  id: number,
  buf: number,
  len: number,
  out: number,
): number {
  return writeWatch(state, id >>> 0, buf, len, out, -1);
}

export function watchNext(
  state: WasiState,
  outId: number,
  buf: number,
  len: number,
  out: number,
): number {
  return writeWatch(state, -1, buf, len, out, outId >>> 0);
}

function writeWatch(
  state: WasiState,
  id: number,
  buf: number,
  len: number,
  out: number,
  outId: number,
): number {
  buf >>>= 0;
  len >>>= 0;
  out >>>= 0;
  const size = state.memory.bytes().length;
  if ((outId >= 0 && outId + 4 > size) || buf + len > size || out + 4 > size) return EFAULT;
  if (
    (len > 0 && buf < out + 4 && out < buf + len) ||
    (outId >= 0 &&
      ((outId < out + 4 && out < outId + 4) || (len > 0 && buf < outId + 4 && outId < buf + len)))
  )
    return EINVAL;
  if (outId >= 0) state.memory.view().setUint32(outId, 0, true);
  const result = id >= 0 ? state.watches?.read(id, len) : state.watches?.readNext(len);
  if (!result) return id >= 0 ? EBADF : 6;
  if (result.kind === "error") return result.errno;
  const view = state.memory.view();
  if (outId >= 0) view.setUint32(outId, "id" in result ? result.id : 0, true);
  if (result.kind === "watch_error") {
    view.setUint32(out, 0, true);
    return result.errno;
  }
  if (result.kind === "short") {
    view.setUint32(out, result.needed, true);
    return ENOBUFS;
  }
  // Reacquire after the service round trip; another thread may have grown shared memory.
  const bytes = state.memory.bytes();
  let at = buf;
  for (let index = 0; index < result.records.length; index++) {
    const record = result.records[index]!;
    bytes.set(record, at);
    at += record.length;
  }
  state.memory.view().setUint32(out, result.length, true);
  return SUCCESS;
}

function lockWaitControl(opts: WasiOptions): LockWaitControl | undefined {
  if (!opts.checkActive && !opts.interruptPending && !opts.interrupt && !opts.wait)
    return undefined;
  return {
    checkActive: opts.checkActive,
    interruptPending: () =>
      opts.interruptPending?.() ??
      (opts.interrupt !== undefined && controlLoad(opts.interrupt, 0) !== 0),
    wait: opts.wait ? (word, expected, ms) => opts.wait!(word, expected, ms) : undefined,
  };
}

function resolveRangeBase(
  opts: WasiOptions,
  resource: Extract<Resource, { kind: "file" | "directory" }>,
  whence: number,
): bigint | null {
  switch (whence) {
    case 0:
      return 0n;
    case 1:
      return BigInt(resource.kind === "file" ? resource.offset : 0);
    case 2:
      return BigInt(opts.fs.stat(resource.handle).size);
    default:
      return null;
  }
}

function resolveRange(
  opts: WasiOptions,
  resource: Extract<Resource, { kind: "file" | "directory" }>,
  whence: number,
  start: bigint,
  len: bigint,
): { readonly start: number; readonly len: number } | number {
  const base = resolveRangeBase(opts, resource, whence);
  if (base === null) return EINVAL;
  const pos = base + start;
  if (len === 0n) {
    if (pos < 0n) return EINVAL;
    if (pos > MAX_FILE_SIZE) return EOVERFLOW;
    return { start: Number(pos), len: 0 };
  }
  const rangeStart = len > 0n ? pos : pos + len;
  const rangeEnd = len > 0n ? pos + len : pos;
  if (rangeStart < 0n || rangeEnd < 0n) return EINVAL;
  if (rangeStart > MAX_FILE_SIZE || rangeEnd > MAX_FILE_SIZE) return EOVERFLOW;
  return { start: Number(rangeStart), len: Number(rangeEnd - rangeStart) };
}

export function releasePosixHandle(state: WasiState, resource: Resource): void {
  if (resource.kind !== "file" && resource.kind !== "directory") return;
  const tracked = state.posixLockedHandles?.delete(resource.handle) === true;
  const locks = state.opts.fs.locks;
  if (!locks) return;
  if (!tracked && !locks.hasActivePosixLocks?.()) return;
  locks.releasePosix(resource.handle, state.opts.pid ?? 1);
}

/** Release POSIX locks only for descriptors not inherited across a successful execve. */
export function releaseUninheritedPosixLocks(state: WasiState, keptFds: ReadonlySet<number>): void {
  state.descriptors.setOnClose(undefined);
  const closedResources: Resource[] = [];
  state.descriptors.forEach((entry, fd) => {
    if (!keptFds.has(fd)) closedResources.push(entry.resource);
  });
  for (let i = 0; i < closedResources.length; i++) {
    releasePosixHandle(state, closedResources[i]!);
  }
  state.posixLockedHandles?.clear();
}

/** runtime_fs.fd_flock: advisory whole-file lock (flock(2)), OFD-scoped. */
export function fdFlock(state: WasiState, fd: number, operation: number): number {
  const entry = state.descriptors.get(fd >>> 0);
  if (!entry) return EBADF;
  if (entry.resource.kind !== "file" && entry.resource.kind !== "directory") return EINVAL;
  if ((operation & ~(LOCK_SH | LOCK_EX | LOCK_NB | LOCK_UN)) !== 0) return EINVAL;
  const base = operation & ~LOCK_NB;
  if (base !== LOCK_SH && base !== LOCK_EX && base !== LOCK_UN) return EINVAL;
  const locks = state.opts.fs.locks;
  if (!locks) return ENOTSUP;
  const owner = locks.owner ?? 0;
  const ofdId = resourceOfdId(entry.resource, owner);
  const blocking = (operation & LOCK_NB) === 0 && base !== LOCK_UN;
  const err = locks.flock(
    entry.resource.handle,
    ofdId,
    operation,
    blocking ? lockWaitControl(state.opts) : undefined,
  );
  if (err === SUCCESS && base !== LOCK_UN) markResourceOfdLocked(entry.resource, owner);
  return err;
}

function writeLockConflict(
  state: WasiState,
  out: number,
  conflict: {
    readonly type: number;
    readonly pid: number;
    readonly start: number;
    readonly len: number;
  },
): number {
  const view = state.memory.view();
  if (out + 24 > view.byteLength) return EFAULT;
  view.setUint32(out, conflict.type, true);
  view.setInt32(out + 4, conflict.pid, true);
  view.setBigInt64(out + 8, BigInt(conflict.start), true);
  view.setBigInt64(out + 16, BigInt(conflict.len), true);
  return SUCCESS;
}

function validateLockDescriptor(
  descriptors: DescriptorTable,
  fd: number,
  isGet: boolean,
  type: number,
): Extract<Resource, { kind: "file" | "directory" }> | number {
  const entry = descriptors.get(fd >>> 0);
  if (!entry) return EBADF;
  if (entry.resource.kind !== "file" && entry.resource.kind !== "directory") return EINVAL;
  if (!isGet && type === F_RDLCK && !(entry.rightsBase & RIGHT_FD_READ)) return EBADF;
  if (!isGet && type === F_WRLCK && !(entry.rightsBase & RIGHT_FD_WRITE)) return EBADF;
  return entry.resource;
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
  if (cmd < F_GETLK || cmd > F_OFD_SETLKW) return EINVAL;
  if (type !== F_RDLCK && type !== F_WRLCK && type !== F_UNLCK) return EINVAL;
  if (whence < 0 || whence > 2) return EINVAL;
  const isGet = cmd === F_GETLK || cmd === F_OFD_GETLK;
  const out = outPtr >>> 0;
  if (isGet && out + 24 > state.memory.bytes().length) return EFAULT;
  const resource = validateLockDescriptor(state.descriptors, fd, isGet, type);
  if (typeof resource === "number") return resource;
  const locks = state.opts.fs.locks;
  if (!locks) return ENOTSUP;
  const resolved = resolveRange(state.opts, resource, whence, start, len);
  if (typeof resolved === "number") return resolved;
  const owner = locks.owner ?? 0;
  const isOfd = cmd === F_OFD_GETLK || cmd === F_OFD_SETLK || cmd === F_OFD_SETLKW;
  const ofdId = isOfd ? resourceOfdId(resource, owner) : undefined;
  const range = { type, start: resolved.start, len: resolved.len } as const;
  const pid = state.opts.pid ?? 1;
  if (isGet) {
    const conflict = locks.getRangeLock(resource.handle, ofdId, range, pid);
    return typeof conflict === "number" ? conflict : writeLockConflict(state, out, conflict);
  }
  const blocking = (cmd === F_SETLKW || cmd === F_OFD_SETLKW) && type !== F_UNLCK;
  const err = locks.setRangeLock(
    resource.handle,
    ofdId,
    pid,
    range,
    blocking,
    blocking ? lockWaitControl(state.opts) : undefined,
  );
  if (err !== SUCCESS || type === F_UNLCK) return err;
  if (isOfd) {
    markResourceOfdLocked(resource, owner);
    return err;
  }
  (state.posixLockedHandles ??= new Set()).add(resource.handle);
  return err;
}

function isInterruptPending(opts: WasiOptions): boolean {
  if (opts.interruptPending) return opts.interruptPending();
  return opts.interrupt !== undefined && controlLoad(opts.interrupt, 0) !== 0;
}

function pollFdEvent(state: WasiState, sub: { userdata: bigint; type: number; fd: number }) {
  const entry = state.descriptors.get(sub.fd);
  if (!entry) return { ...sub, error: EBADF, nbytes: 0n, flags: 0 };
  if (!(entry.rightsBase & RIGHT_POLL_FD_READWRITE))
    return { ...sub, error: ENOTCAPABLE, nbytes: 0n, flags: 0 };
  const resource = entry.resource;
  const readiness =
    resource.kind === "file" || resource.kind === "directory"
      ? {
          readable: true,
          writable: true,
          hangup: false,
          nbytes:
            resource.kind === "file"
              ? Math.max(0, state.opts.fs.stat(resource.handle).size - resource.offset)
              : 0,
        }
      : resource.readiness();
  const hangup = pollHangup(resource.kind, sub.type, readiness);
  if (!(sub.type === EVENTTYPE_FD_READ ? readiness.readable : readiness.writable) && !hangup)
    return;
  return {
    ...sub,
    error: readiness.error ?? SUCCESS,
    nbytes: BigInt(sub.type === EVENTTYPE_FD_READ ? (readiness.nbytes ?? 0) : 0),
    flags: hangup ? EVENTRWFLAGS_HANGUP : 0,
  };
}

function observePollNotifications(
  state: WasiState,
  subscriptions: readonly { userdata: bigint; type: number; fd: number }[],
): { notification?: ControlCells; observed: number; mixedSources: boolean } {
  let notification: ControlCells | undefined;
  let observed = 0;
  let mixedSources = false;
  const observe = (word?: ControlCells) => {
    if (
      !word ||
      typeof SharedArrayBuffer === "undefined" ||
      !(word.buffer instanceof SharedArrayBuffer) ||
      word.length !== 1
    ) {
      mixedSources = true;
      return;
    }
    if (!notification) {
      notification = word;
      observed = controlLoad(word, 0);
      return;
    }
    if (notification.buffer !== word.buffer || notification.byteOffset !== word.byteOffset)
      mixedSources = true;
  };
  for (const sub of subscriptions) {
    const resource = state.descriptors.get(sub.fd)?.resource;
    observe(
      resource && resource.kind !== "file" && resource.kind !== "directory"
        ? resource.notification
        : undefined,
    );
  }
  if (state.opts.interrupt) observe(state.opts.interrupt);
  return { notification, observed, mixedSources };
}

export function pollOneoff(
  state: WasiState,
  inPtr: number,
  outPtr: number,
  nsubs: number,
  neventsPtr: number,
): number {
  const view = state.memory.view();
  const memoryError = pollMemoryError(view.byteLength, inPtr, outPtr, nsubs, neventsPtr);
  if (memoryError) return memoryError;
  type Event = { userdata: bigint; type: number; error: number; nbytes: bigint; flags: number };
  const ready: Event[] = [];
  const clocks: { userdata: bigint; deadline: bigint; clock: SupportedClock }[] = [];
  const subscriptions: { userdata: bigint; type: number; fd: number }[] = [];
  for (let i = 0; i < nsubs; i++) {
    const sub = inPtr + i * 48;
    const userdata = view.getBigUint64(sub, true);
    const type = view.getUint8(sub + 8);
    if (type === EVENTTYPE_CLOCK) {
      const clock = view.getUint32(sub + 16, true);
      if (!isSupportedClock(clock)) {
        ready.push({ userdata, type, error: EINVAL, nbytes: 0n, flags: 0 });
        continue;
      }
      const timeout = view.getBigUint64(sub + 24, true);
      const abs = (view.getUint16(sub + 40, true) & SUBCLOCK_ABSTIME) !== 0;
      clocks.push({ userdata, clock, deadline: abs ? timeout : nowNs(clock) + timeout });
    } else if (type === EVENTTYPE_FD_READ || type === 2) {
      subscriptions.push({ userdata, type, fd: view.getUint32(sub + 16, true) });
    } else ready.push({ userdata, type, error: EINVAL, nbytes: 0n, flags: 0 });
  }
  for (;;) {
    // Snapshot before checking readiness. A publisher racing the scan makes wait return
    // not-equal instead of sleeping after its only notification has already happened.
    const { notification, observed, mixedSources } = observePollNotifications(state, subscriptions);
    if (isInterruptPending(state.opts)) return EINTR;
    let waitMs = Infinity;
    for (const c of clocks) {
      const remaining = c.deadline - nowNs(c.clock);
      if (remaining <= 0n)
        ready.push({
          userdata: c.userdata,
          type: EVENTTYPE_CLOCK,
          error: SUCCESS,
          nbytes: 0n,
          flags: 0,
        });
      else waitMs = Math.min(waitMs, Number(remaining) / 1e6);
    }
    for (const sub of subscriptions) {
      const event = pollFdEvent(state, sub);
      if (event) ready.push(event);
    }
    if (ready.length > 0) break;
    if (isInterruptPending(state.opts)) return EINTR;
    // Advisory signal hints can repeat the same value after the readiness scan, losing
    // a notify before wait. Bound rescans for those as well as independent sources.
    if (mixedSources || state.opts.interruptPending) waitMs = Math.min(waitMs, 10);
    if (notification) {
      if (state.opts.wait) state.opts.wait(notification, observed, waitMs);
      else controlWait(notification, 0, observed, waitMs);
    } else state.opts.sleep(subscriptions.length > 0 ? Math.min(waitMs, 10) : waitMs);
  }
  // A service may have reentered or grown memory while waiting.
  const output = state.memory.view();
  ready.forEach((ev, i) => {
    const at = outPtr + i * 32;
    output.setBigUint64(at, ev.userdata, true);
    output.setUint16(at + 8, ev.error, true);
    output.setUint8(at + 10, ev.type);
    output.setBigUint64(at + 16, ev.nbytes, true);
    output.setUint16(at + 24, ev.flags, true);
  });
  output.setUint32(neventsPtr, ready.length, true);
  return SUCCESS;
}
