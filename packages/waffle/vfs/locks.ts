// The imports keep `.js` specifiers because vfs/errno.ts is in the published package's type
// closure. Node-run tools load this module through loadStockLocks (tools/program-wasi-locks.ts),
// whose resolve hook maps them to their `.ts` sources.
import { objectFreeze } from "../proc/intrinsics/core.js";
import { Errno, VfsErrnoError } from "./errno.js";
import type { InodeId, LockConflict, LockRequest } from "./types.js";

/** The lock families a request names: BSD `flock`, POSIX record locks and open-file-description locks. */
export const LockStyle = objectFreeze({
  FLOCK: "flock",
  POSIX: "posix",
  OFD: "ofd",
} as const);

const DEFAULT_MAX_FLOCKS = 4096;
const DEFAULT_MAX_RANGE_LOCKS = 4096;
const DEFAULT_MAX_WAITERS = 512;
const MAX_OFFSET = (1n << 63n) - 1n;
/** The largest offset a requested lock range may reach: Preview 1 reports it in a JS number. */
const MAX_LOCK_OFFSET = BigInt(Number.MAX_SAFE_INTEGER);

export interface LockManagerOptions {
  readonly maxFlocks?: number;
  readonly maxRangeLocks?: number;
  readonly maxWaiters?: number;
  /** Called each time a blocked request starts waiting, after it is queued. */
  readonly onWaiterParked?: () => void;
}

export interface LockIdentity {
  readonly fsId: string;
  readonly ino: InodeId;
}

export interface LockHolder {
  /** The POSIX lock owner: a task id, or a negative key for a context that runs for no task. */
  readonly pid: number;
  readonly ofdId: bigint;
  readonly fdId: bigint;
}

/**
 * The POSIX lock owner of filesystem context `contextKey` when it runs for no task, such as a
 * public file handle. It is negative, so no task id can take it, and F_GETLK reports no pid.
 */
export function taskLessLockOwner(contextKey: number): number {
  return -contextKey;
}

type LockMode = "shared" | "exclusive";

interface RangeLockEntry {
  readonly ownerKey: string;
  readonly style: "posix" | "ofd";
  readonly pid: number;
  readonly ofdId: bigint | undefined;
  mode: LockMode;
  start: bigint;
  end: bigint; // inclusive; MAX_OFFSET means EOF
}

interface LockWaiter {
  readonly inodeKey: string;
  readonly style: "flock" | "posix" | "ofd";
  readonly ownerKey: string;
  readonly pid: number;
  readonly ofdId: bigint;
  readonly fdId: bigint;
  readonly trackDeadlock: boolean;
  readonly getBlockers: () => readonly string[];
  resolved: boolean;
  readonly retry: () => void;
  readonly cancel: (err: VfsErrnoError) => void;
}

interface InodeLockState {
  readonly flocks: Map<bigint, LockMode>;
  ranges: RangeLockEntry[];
  waiters: LockWaiter[];
}

function inodeKeyOf(target: LockIdentity): string {
  return `${target.fsId}\0${target.ino.toString(16)}`;
}

function rangeOwnerKey(style: "posix" | "ofd", holder: LockHolder): string {
  if (style === LockStyle.POSIX) return `p:${holder.pid}`;
  return `o:${holder.ofdId.toString(16)}`;
}

/**
 * `l_pid` for a conflicting lock: -1 for an OFD lock (Linux), and 0 for a holder with no
 * process id, as Linux reports a holder outside the caller's pid namespace.
 */
function reportedLockPid(entry: RangeLockEntry): number {
  if (entry.style === LockStyle.OFD) return -1;
  return entry.pid > 0 ? entry.pid : 0;
}

function normalizeRange(
  start: bigint | undefined,
  length: bigint | undefined,
): { start: bigint; end: bigint } {
  const s = start ?? 0n;
  const len = length ?? 0n;
  if (s < 0n || len < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative lock offset or length");
  if (len === 0n) return { start: s, end: MAX_OFFSET };
  const end = s + len - 1n;
  if (end > MAX_OFFSET) throw new VfsErrnoError(Errno.EINVAL, "Lock range overflows 64-bit offset");
  return { start: s, end };
}

/**
 * The absolute range of a lock request `start` bytes from `base`, the offset its whence names. A
 * zero `length` runs to EOF, and a negative one covers the `-length` bytes before `base + start`.
 */
export function absoluteLockRange(
  base: bigint,
  start: bigint,
  length: bigint,
): { readonly start: bigint; readonly length: bigint } {
  const pos = base + start;
  if (length === 0n) {
    if (pos < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative lock offset");
    if (pos > MAX_LOCK_OFFSET) throw new VfsErrnoError(Errno.EOVERFLOW, "Lock offset overflows");
    return { start: pos, length: 0n };
  }
  const rangeStart = length > 0n ? pos : pos + length;
  const rangeEnd = length > 0n ? pos + length : pos;
  if (rangeStart < 0n || rangeEnd < 0n) {
    throw new VfsErrnoError(Errno.EINVAL, "Negative lock range");
  }
  if (rangeStart > MAX_LOCK_OFFSET || rangeEnd > MAX_LOCK_OFFSET) {
    throw new VfsErrnoError(Errno.EOVERFLOW, "Lock range overflows");
  }
  return { start: rangeStart, length: rangeEnd - rangeStart };
}

function rangesOverlap(aStart: bigint, aEnd: bigint, bStart: bigint, bEnd: bigint): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

function modesConflict(a: LockMode, b: LockMode): boolean {
  return a === "exclusive" || b === "exclusive";
}

function compareBigInt(a: bigint, b: bigint): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Authoritative VFS advisory lock table (Spec Section 4).
 * Keeps flock (OFD), traditional POSIX fcntl (process + live EDEADLK), and OFD fcntl
 * (OFD, no cross-process deadlock detector) strictly separated.
 */
export class VfsLockManager {
  private readonly inodes = new Map<string, InodeLockState>();
  private readonly maxFlocks: number;
  private readonly maxRangeLocks: number;
  private readonly maxWaiters: number;
  private readonly onWaiterParked: (() => void) | undefined;
  private flockCount = 0;
  private rangeCount = 0;
  private waiterCount = 0;
  private interrupted = false;

  constructor(options: LockManagerOptions = {}) {
    this.maxFlocks = options.maxFlocks ?? DEFAULT_MAX_FLOCKS;
    this.maxRangeLocks = options.maxRangeLocks ?? DEFAULT_MAX_RANGE_LOCKS;
    this.maxWaiters = options.maxWaiters ?? DEFAULT_MAX_WAITERS;
    this.onWaiterParked = options.onWaiterParked;
  }

  /** Query conflicting record lock (F_GETLK). Returns undefined when lock would succeed. */
  getRecordLock(
    target: LockIdentity,
    holder: LockHolder,
    request: Pick<LockRequest, "style" | "type" | "start" | "length">,
  ): LockConflict | undefined {
    if (request.style === LockStyle.FLOCK || request.type === "unlock") {
      throw new VfsErrnoError(Errno.EINVAL, "getRecordLock requires posix or ofd read/write lock");
    }
    const { start, end } = normalizeRange(request.start, request.length);
    const state = this.inodes.get(inodeKeyOf(target));
    if (!state) return undefined;
    const owner = rangeOwnerKey(request.style, holder);
    for (const entry of state.ranges) {
      if (entry.ownerKey === owner) continue;
      if (!rangesOverlap(start, end, entry.start, entry.end)) continue;
      if (!modesConflict(request.type, entry.mode)) continue;
      return {
        type: entry.mode,
        pid: reportedLockPid(entry),
        start: entry.start,
        length: entry.end === MAX_OFFSET ? 0n : entry.end - entry.start + 1n,
      };
    }
    return undefined;
  }

  /** Apply flock, POSIX fcntl, or OFD fcntl lock with optional blocking wait and AbortSignal. */
  async lock(target: LockIdentity, holder: LockHolder, request: LockRequest): Promise<void> {
    if (request.signal?.aborted) throw new VfsErrnoError(Errno.EINTR, "Lock aborted");
    if (this.tryLock(target, holder, request) || request.type === "unlock") return;
    if (!request.wait) throw new VfsErrnoError(Errno.EAGAIN, "Lock held by another owner");
    await this.waitForLock(target, holder, request, request.type);
  }

  /**
   * Apply a lock request without waiting: false when another owner's lock conflicts. An unlock
   * always applies. A flock conversion drops the caller's prior lock even when it then conflicts,
   * as flock(2) does.
   */
  tryLock(target: LockIdentity, holder: LockHolder, request: LockRequest): boolean {
    const key = inodeKeyOf(target);
    const state = this.getOrCreateState(key);
    try {
      if (request.style === LockStyle.FLOCK) return this.flockNow(key, state, holder, request.type);
      return this.recordLockNow(key, state, holder, request);
    } finally {
      this.pruneIfEmpty(key, state);
    }
  }

  /**
   * The filesystem is going away: every blocked wait fails EINTR, as Linux fails the lock wait of
   * a process being torn down, and every later wait fails EINTR at once instead of blocking.
   * Held locks and requests that need no wait are unchanged.
   */
  interruptWaits(): void {
    this.interrupted = true;
    for (const [key, state] of this.inodes) {
      this.cancelWaitersMatching(state, () => true, interruptedWait());
      this.pruneIfEmpty(key, state);
    }
  }

  /** Cancel blocked waits belonging to one closing FD without yet waking other waiters. */
  cancelWaitersForFdSlot(target: LockIdentity, holder: LockHolder): void {
    const key = inodeKeyOf(target);
    const state = this.inodes.get(key);
    if (!state) return;
    this.cancelWaitersMatching(
      state,
      (waiter) => waiter.fdId === holder.fdId,
      new VfsErrnoError(Errno.EBADF, "Descriptor closed while waiting for lock"),
    );
    this.pruneIfEmpty(key, state);
  }

  /** Release all POSIX record locks held by `pid` on `target` (e.g. deferred staged close commit). */
  releaseProcessLocksOnInode(target: LockIdentity, pid: number): void {
    const key = inodeKeyOf(target);
    const state = this.inodes.get(key);
    if (!state) return;
    const removed = this.removeOwnerRanges(state, `p:${pid}`);
    if (removed > 0) this.wakeWaiters(key, state);
    this.pruneIfEmpty(key, state);
  }

  /** Cancel blocked waits belonging to one closing FD and release process POSIX locks on target. */
  releaseOnFdClose(target: LockIdentity, holder: LockHolder): void {
    const key = inodeKeyOf(target);
    const state = this.inodes.get(key);
    if (!state) return;
    this.cancelWaitersMatching(
      state,
      (waiter) => waiter.fdId === holder.fdId,
      new VfsErrnoError(Errno.EBADF, "Descriptor closed while waiting for lock"),
    );
    const removed = this.removeOwnerRanges(state, `p:${holder.pid}`);
    if (removed > 0) this.wakeWaiters(key, state);
    this.pruneIfEmpty(key, state);
  }

  /** Release all POSIX record locks and cancel blocked waiters for an exiting process. */
  releaseAllForProcess(pid: number): void {
    const owner = `p:${pid}`;
    for (const [key, state] of this.inodes) {
      this.cancelWaitersMatching(
        state,
        (waiter) => waiter.pid === pid,
        new VfsErrnoError(Errno.EINTR, "Process exited"),
      );
      const removed = this.removeOwnerRanges(state, owner);
      if (removed > 0) this.wakeWaiters(key, state);
      this.pruneIfEmpty(key, state);
    }
  }

  /** Release flock and OFD record locks and cancel all remaining OFD waiters on final OFD close. */
  releaseAllForOfd(target: LockIdentity, ofdId: bigint): void {
    const key = inodeKeyOf(target);
    const state = this.inodes.get(key);
    if (!state) return;
    this.cancelWaitersMatching(
      state,
      (waiter) =>
        waiter.ofdId === ofdId &&
        (waiter.style === LockStyle.FLOCK || waiter.style === LockStyle.OFD),
      new VfsErrnoError(Errno.EBADF, "OFD closed while waiting for lock"),
    );
    let changed = false;
    if (state.flocks.delete(ofdId)) {
      this.flockCount--;
      changed = true;
    }
    if (this.removeOwnerRanges(state, `o:${ofdId.toString(16)}`) > 0) changed = true;
    if (changed) this.wakeWaiters(key, state);
    this.pruneIfEmpty(key, state);
  }

  private getOrCreateState(key: string): InodeLockState {
    let state = this.inodes.get(key);
    if (!state) {
      state = { flocks: new Map(), ranges: [], waiters: [] };
      this.inodes.set(key, state);
    }
    return state;
  }

  private pruneIfEmpty(key: string, state: InodeLockState): void {
    if (state.flocks.size > 0 || state.ranges.length > 0 || state.waiters.length > 0) return;
    this.inodes.delete(key);
  }

  private tryFlockImmediate(
    key: string,
    state: InodeLockState,
    ofdId: bigint,
    mode: LockMode,
  ): boolean {
    for (const [otherOfd, otherMode] of state.flocks) {
      if (otherOfd === ofdId) continue;
      if (modesConflict(mode, otherMode)) return false;
    }
    const existing = state.flocks.get(ofdId);
    if (existing === undefined) {
      if (this.flockCount >= this.maxFlocks) {
        this.pruneIfEmpty(key, state);
        throw new VfsErrnoError(Errno.ENOLCK, "Flock table limit reached");
      }
      this.flockCount++;
    }
    state.flocks.set(ofdId, mode);
    return true;
  }

  private flockNow(
    key: string,
    state: InodeLockState,
    holder: LockHolder,
    type: LockRequest["type"],
  ): boolean {
    if (type === "unlock") {
      if (state.flocks.delete(holder.ofdId)) {
        this.flockCount--;
        this.wakeWaiters(key, state);
      }
      return true;
    }
    const prevMode = state.flocks.get(holder.ofdId);
    if (prevMode === type) return true;
    // Linux flock(2) conversion semantics: changing mode drops the prior lock first so
    // nonblocking failed upgrades do not keep LOCK_SH and two concurrent upgraders cannot deadlock.
    const droppedPrior = prevMode !== undefined;
    if (droppedPrior) {
      state.flocks.delete(holder.ofdId);
      this.flockCount--;
    }
    if (this.tryFlockImmediate(key, state, holder.ofdId, type)) {
      if (droppedPrior && prevMode === "exclusive" && type === "shared") {
        this.wakeWaiters(key, state);
      }
      return true;
    }
    if (droppedPrior) this.wakeWaiters(key, state);
    return false;
  }

  private recordLockNow(
    key: string,
    state: InodeLockState,
    holder: LockHolder,
    request: LockRequest,
  ): boolean {
    const style = request.style as "posix" | "ofd";
    const { start, end } = normalizeRange(request.start, request.length);
    const ownerKey = rangeOwnerKey(style, holder);
    if (request.type === "unlock") {
      if (this.applyRangeDelta(key, state, style, holder, ownerKey, start, end, "unlock")) {
        this.wakeWaiters(key, state);
      }
      return true;
    }
    const mode = request.type;
    if (this.findRangeBlockers(state, ownerKey, start, end, mode).length > 0) return false;
    this.applyRangeDelta(key, state, style, holder, ownerKey, start, end, mode);
    this.wakeWaiters(key, state);
    return true;
  }

  /** Queue a request `tryLock` found blocked until it applies, fails or is cancelled. */
  private waitForLock(
    target: LockIdentity,
    holder: LockHolder,
    request: LockRequest,
    mode: LockMode,
  ): Promise<void> {
    const key = inodeKeyOf(target);
    const state = this.getOrCreateState(key);
    if (request.style === LockStyle.FLOCK) {
      return this.enqueueWait(
        key,
        state,
        LockStyle.FLOCK,
        `f:${holder.ofdId.toString(16)}`,
        holder,
        false,
        () => [],
        request.signal,
        () => this.tryFlockImmediate(key, state, holder.ofdId, mode),
      );
    }
    const style = request.style;
    const { start, end } = normalizeRange(request.start, request.length);
    const ownerKey = rangeOwnerKey(style, holder);
    const getBlockers = () => this.findRangeBlockers(state, ownerKey, start, end, mode);
    const trackDeadlock = style === LockStyle.POSIX;
    if (trackDeadlock && this.wouldDeadlock(ownerKey, getBlockers())) {
      this.pruneIfEmpty(key, state);
      throw new VfsErrnoError(Errno.EDEADLK, "POSIX record lock deadlock detected");
    }
    return this.enqueueWait(
      key,
      state,
      style,
      ownerKey,
      holder,
      trackDeadlock,
      getBlockers,
      request.signal,
      () => {
        if (getBlockers().length > 0) return false;
        this.applyRangeDelta(key, state, style, holder, ownerKey, start, end, mode);
        return true;
      },
    );
  }

  private findRangeBlockers(
    state: InodeLockState,
    ownerKey: string,
    start: bigint,
    end: bigint,
    mode: LockMode,
  ): string[] {
    const set = new Set<string>();
    for (const entry of state.ranges) {
      if (entry.ownerKey === ownerKey) continue;
      if (!rangesOverlap(start, end, entry.start, entry.end)) continue;
      if (!modesConflict(mode, entry.mode)) continue;
      set.add(entry.ownerKey);
    }
    return Array.from(set);
  }

  private wouldDeadlock(requester: string, initialBlockers: readonly string[]): boolean {
    const visited = new Set<string>();
    const stack = Array.from(initialBlockers);
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === requester) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      this.pushLiveWaiterBlockers(current, stack);
    }
    return false;
  }

  private pushLiveWaiterBlockers(ownerKey: string, stack: string[]): void {
    for (const state of this.inodes.values()) {
      for (const waiter of state.waiters) {
        if (!waiter.trackDeadlock || waiter.resolved || waiter.ownerKey !== ownerKey) continue;
        stack.push(...waiter.getBlockers());
      }
    }
  }

  private enqueueWait(
    inodeKey: string,
    state: InodeLockState,
    style: "flock" | "posix" | "ofd",
    ownerKey: string,
    holder: LockHolder,
    trackDeadlock: boolean,
    getBlockers: () => readonly string[],
    signal: AbortSignal | undefined,
    attempt: () => boolean,
  ): Promise<void> {
    if (this.interrupted) {
      this.pruneIfEmpty(inodeKey, state);
      throw interruptedWait();
    }
    if (this.waiterCount >= this.maxWaiters) {
      this.pruneIfEmpty(inodeKey, state);
      throw new VfsErrnoError(Errno.ENOLCK, "Lock waiter limit reached");
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = this.createWaiter(
        inodeKey,
        state,
        style,
        ownerKey,
        holder,
        trackDeadlock,
        getBlockers,
        signal,
        attempt,
        resolve,
        reject,
      );
      state.waiters.push(waiter);
      this.waiterCount++;
      this.onWaiterParked?.();
    });
  }

  private createWaiter(
    inodeKey: string,
    state: InodeLockState,
    style: "flock" | "posix" | "ofd",
    ownerKey: string,
    holder: LockHolder,
    trackDeadlock: boolean,
    getBlockers: () => readonly string[],
    signal: AbortSignal | undefined,
    attempt: () => boolean,
    resolve: () => void,
    reject: (err: unknown) => void,
  ): LockWaiter {
    const onAbort = () => waiter.cancel(new VfsErrnoError(Errno.EINTR, "Lock wait interrupted"));
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      const idx = state.waiters.indexOf(waiter);
      if (idx >= 0) {
        state.waiters.splice(idx, 1);
        this.waiterCount--;
      }
      this.pruneIfEmpty(inodeKey, state);
    };
    const waiter: LockWaiter = {
      inodeKey,
      style,
      ownerKey,
      pid: holder.pid,
      ofdId: holder.ofdId,
      fdId: holder.fdId,
      trackDeadlock,
      getBlockers,
      resolved: false,
      retry: () => this.attemptWaiter(waiter, attempt, cleanup, resolve, reject),
      cancel: (err) => {
        if (waiter.resolved) return;
        waiter.resolved = true;
        cleanup();
        reject(err);
      },
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    return waiter;
  }

  private attemptWaiter(
    waiter: LockWaiter,
    attempt: () => boolean,
    cleanup: () => void,
    resolve: () => void,
    reject: (err: unknown) => void,
  ): void {
    if (waiter.resolved) return;
    try {
      if (!attempt()) return;
      waiter.resolved = true;
      cleanup();
      resolve();
    } catch (err) {
      waiter.resolved = true;
      cleanup();
      reject(err);
    }
  }

  private wakeWaiters(key: string, state: InodeLockState): void {
    for (const waiter of Array.from(state.waiters)) {
      if (!waiter.resolved) waiter.retry();
    }
    this.pruneIfEmpty(key, state);
  }

  private cancelWaitersMatching(
    state: InodeLockState,
    predicate: (waiter: LockWaiter) => boolean,
    err: VfsErrnoError,
  ): void {
    for (const waiter of Array.from(state.waiters)) {
      if (predicate(waiter)) waiter.cancel(err);
    }
  }

  private removeOwnerRanges(state: InodeLockState, ownerKey: string): number {
    const before = state.ranges.length;
    state.ranges = state.ranges.filter((entry) => entry.ownerKey !== ownerKey);
    const removed = before - state.ranges.length;
    this.rangeCount -= removed;
    return removed;
  }

  private applyRangeDelta(
    key: string,
    state: InodeLockState,
    style: "posix" | "ofd",
    holder: LockHolder,
    ownerKey: string,
    start: bigint,
    end: bigint,
    action: LockMode | "unlock",
  ): boolean {
    const otherEntries: RangeLockEntry[] = [];
    const ownerEntries: RangeLockEntry[] = [];
    for (const entry of state.ranges) {
      if (entry.ownerKey === ownerKey) ownerEntries.push(entry);
      else otherEntries.push(entry);
    }

    const updatedOwner = subtractRange(ownerEntries, start, end);
    if (action !== "unlock") {
      updatedOwner.push({
        ownerKey,
        style,
        pid: holder.pid,
        ofdId: style === LockStyle.OFD ? holder.ofdId : undefined,
        mode: action,
        start,
        end,
      });
    }
    const mergedOwner = coalesceOwnerRanges(updatedOwner);
    const delta = mergedOwner.length - ownerEntries.length;
    if (this.rangeCount + delta > this.maxRangeLocks) {
      this.pruneIfEmpty(key, state);
      throw new VfsErrnoError(Errno.ENOLCK, "Record lock table limit reached");
    }
    this.rangeCount += delta;
    state.ranges = otherEntries.concat(mergedOwner);
    return delta !== 0 || action === "unlock" || ownerEntries.length > 0;
  }
}

function subtractRange(
  entries: readonly RangeLockEntry[],
  cutStart: bigint,
  cutEnd: bigint,
): RangeLockEntry[] {
  const out: RangeLockEntry[] = [];
  for (const entry of entries) {
    if (!rangesOverlap(entry.start, entry.end, cutStart, cutEnd)) {
      out.push(entry);
      continue;
    }
    if (entry.start < cutStart) {
      out.push({ ...entry, end: cutStart - 1n });
    }
    if (entry.end > cutEnd) {
      out.push({ ...entry, start: cutEnd + 1n });
    }
  }
  return out;
}

function coalesceOwnerRanges(entries: RangeLockEntry[]): RangeLockEntry[] {
  if (entries.length <= 1) return entries;
  entries.sort((a, b) => compareBigInt(a.start, b.start));
  const out: RangeLockEntry[] = [entries[0]!];
  for (let i = 1; i < entries.length; i++) {
    const prev = out[out.length - 1]!;
    const cur = entries[i]!;
    if (prev.mode === cur.mode && prev.end < MAX_OFFSET && prev.end + 1n >= cur.start) {
      if (cur.end > prev.end) prev.end = cur.end;
      continue;
    }
    out.push(cur);
  }
  return out;
}

function interruptedWait(): VfsErrnoError {
  return new VfsErrnoError(Errno.EINTR, "Lock wait interrupted: the filesystem is shutting down");
}
