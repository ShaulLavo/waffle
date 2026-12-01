import { Errno, VfsErrnoError } from "./errno.js";
import type { InodeId, LockConflict, LockRequest } from "./types.js";

const DEFAULT_MAX_FLOCKS = 4096;
const DEFAULT_MAX_RANGE_LOCKS = 4096;
const DEFAULT_MAX_WAITERS = 512;
const MAX_OFFSET = (1n << 63n) - 1n;

export interface LockManagerOptions {
  readonly maxFlocks?: number;
  readonly maxRangeLocks?: number;
  readonly maxWaiters?: number;
}

export interface LockIdentity {
  readonly dev: bigint;
  readonly ino: InodeId;
}

export interface LockHolder {
  readonly pid: number;
  readonly ofdId: bigint;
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
  readonly id: number;
  readonly inodeKey: string;
  readonly style: "flock" | "posix" | "ofd";
  readonly ownerKey: string;
  readonly trackDeadlock: boolean;
  blockers: readonly string[];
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
  return `${target.dev.toString(16)}:${target.ino.toString(16)}`;
}

function rangeOwnerKey(style: "posix" | "ofd", holder: LockHolder): string {
  if (style === "posix") return `p:${holder.pid}`;
  return `o:${holder.ofdId.toString(16)}`;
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

function rangesOverlap(aStart: bigint, aEnd: bigint, bStart: bigint, bEnd: bigint): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

function modesConflict(a: LockMode, b: LockMode): boolean {
  return a === "exclusive" || b === "exclusive";
}

/**
 * Authoritative VFS advisory lock table (Spec Section 4).
 * Keeps flock (OFD), traditional POSIX fcntl (process + EDEADLK), and OFD fcntl
 * (OFD, no cross-process deadlock detector) strictly separated.
 */
export class VfsLockManager {
  private readonly inodes = new Map<string, InodeLockState>();
  private readonly maxFlocks: number;
  private readonly maxRangeLocks: number;
  private readonly maxWaiters: number;
  private flockCount = 0;
  private rangeCount = 0;
  private waiterCount = 0;
  private nextWaiterId = 1;

  constructor(options: LockManagerOptions = {}) {
    this.maxFlocks = options.maxFlocks ?? DEFAULT_MAX_FLOCKS;
    this.maxRangeLocks = options.maxRangeLocks ?? DEFAULT_MAX_RANGE_LOCKS;
    this.maxWaiters = options.maxWaiters ?? DEFAULT_MAX_WAITERS;
  }

  /** Query conflicting record lock (F_GETLK). Returns undefined when lock would succeed. */
  getRecordLock(
    target: LockIdentity,
    holder: LockHolder,
    request: Pick<LockRequest, "style" | "type" | "start" | "length">,
  ): LockConflict | undefined {
    if (request.style === "flock" || request.type === "unlock") {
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
        pid: entry.style === "ofd" ? -1 : entry.pid,
        start: entry.start,
        length: entry.end === MAX_OFFSET ? 0n : entry.end - entry.start + 1n,
      };
    }
    return undefined;
  }

  /** Apply flock, POSIX fcntl, or OFD fcntl lock with optional blocking wait and AbortSignal. */
  async lock(target: LockIdentity, holder: LockHolder, request: LockRequest): Promise<void> {
    if (request.signal?.aborted) throw new VfsErrnoError(Errno.EINTR, "Lock aborted");
    if (request.style === "flock") {
      await this.applyFlock(target, holder, request);
      return;
    }
    await this.applyRecordLock(target, holder, request);
  }

  /** Release all traditional POSIX record locks held by `pid` on `target` (called on ANY FD close). */
  releasePosixLocksForProcessOnInode(target: LockIdentity, pid: number): void {
    const key = inodeKeyOf(target);
    const state = this.inodes.get(key);
    if (!state) return;
    const owner = `p:${pid}`;
    const removed = this.removeOwnerRanges(state, owner);
    if (removed > 0) this.wakeWaiters(key, state);
    this.pruneIfEmpty(key, state);
  }

  /** Release all POSIX record locks and cancel blocked waiters for an exiting process. */
  releaseAllForProcess(pid: number): void {
    const owner = `p:${pid}`;
    for (const [key, state] of this.inodes) {
      this.cancelWaitersByOwner(state, owner, new VfsErrnoError(Errno.EINTR, "Process exited"));
      const removed = this.removeOwnerRanges(state, owner);
      if (removed > 0) this.wakeWaiters(key, state);
      this.pruneIfEmpty(key, state);
    }
  }

  /** Release flock and OFD record locks when an OFD's final reference closes. */
  releaseAllForOfd(target: LockIdentity, ofdId: bigint): void {
    const key = inodeKeyOf(target);
    const state = this.inodes.get(key);
    if (!state) return;
    let changed = false;
    if (state.flocks.delete(ofdId)) {
      this.flockCount--;
      changed = true;
    }
    const ofdOwner = `o:${ofdId.toString(16)}`;
    this.cancelWaitersByOwner(state, ofdOwner, new VfsErrnoError(Errno.EBADF, "OFD closed"));
    if (this.removeOwnerRanges(state, ofdOwner) > 0) changed = true;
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

  private tryFlockImmediate(state: InodeLockState, ofdId: bigint, mode: LockMode): boolean {
    for (const [otherOfd, otherMode] of state.flocks) {
      if (otherOfd === ofdId) continue;
      if (modesConflict(mode, otherMode)) return false;
    }
    if (!state.flocks.has(ofdId)) {
      if (this.flockCount >= this.maxFlocks) {
        throw new VfsErrnoError(Errno.ENOLCK, "Flock table limit reached");
      }
      this.flockCount++;
    }
    state.flocks.set(ofdId, mode);
    return true;
  }

  private async applyFlock(
    target: LockIdentity,
    holder: LockHolder,
    request: LockRequest,
  ): Promise<void> {
    const key = inodeKeyOf(target);
    const state = this.getOrCreateState(key);
    if (request.type === "unlock") {
      if (state.flocks.delete(holder.ofdId)) {
        this.flockCount--;
        this.wakeWaiters(key, state);
      }
      this.pruneIfEmpty(key, state);
      return;
    }
    if (this.tryFlockImmediate(state, holder.ofdId, request.type)) return;
    if (!request.wait) throw new VfsErrnoError(Errno.EAGAIN, "File is locked");
    const ownerKey = `f:${holder.ofdId.toString(16)}`;
    await this.enqueueWait(key, state, "flock", ownerKey, false, [], request.signal, () =>
      this.tryFlockImmediate(state, holder.ofdId, request.type as LockMode),
    );
  }

  private async applyRecordLock(
    target: LockIdentity,
    holder: LockHolder,
    request: LockRequest,
  ): Promise<void> {
    const style = request.style as "posix" | "ofd";
    const { start, end } = normalizeRange(request.start, request.length);
    const key = inodeKeyOf(target);
    const state = this.getOrCreateState(key);
    const ownerKey = rangeOwnerKey(style, holder);

    if (request.type === "unlock") {
      if (this.applyRangeDelta(state, style, holder, ownerKey, start, end, "unlock")) {
        this.wakeWaiters(key, state);
      }
      this.pruneIfEmpty(key, state);
      return;
    }

    const mode = request.type;
    const blockers = this.findRangeBlockers(state, ownerKey, start, end, mode);
    if (blockers.length === 0) {
      this.applyRangeDelta(state, style, holder, ownerKey, start, end, mode);
      this.wakeWaiters(key, state);
      return;
    }
    if (!request.wait) throw new VfsErrnoError(Errno.EAGAIN, "Record lock conflict");

    // Deadlock detection applies ONLY to traditional POSIX process-associated record locks (§4).
    const trackDeadlock = style === "posix";
    if (trackDeadlock && this.wouldDeadlock(ownerKey, blockers)) {
      throw new VfsErrnoError(Errno.EDEADLK, "POSIX record lock deadlock detected");
    }

    await this.enqueueWait(
      key,
      state,
      style,
      ownerKey,
      trackDeadlock,
      blockers,
      request.signal,
      () => {
        const curBlockers = this.findRangeBlockers(state, ownerKey, start, end, mode);
        if (curBlockers.length > 0) return false;
        this.applyRangeDelta(state, style, holder, ownerKey, start, end, mode);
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
      this.pushWaiterBlockers(current, stack);
    }
    return false;
  }

  private pushWaiterBlockers(ownerKey: string, stack: string[]): void {
    for (const state of this.inodes.values()) {
      for (const waiter of state.waiters) {
        if (!waiter.trackDeadlock || waiter.resolved || waiter.ownerKey !== ownerKey) continue;
        stack.push(...waiter.blockers);
      }
    }
  }

  private enqueueWait(
    inodeKey: string,
    state: InodeLockState,
    style: "flock" | "posix" | "ofd",
    ownerKey: string,
    trackDeadlock: boolean,
    blockers: readonly string[],
    signal: AbortSignal | undefined,
    attempt: () => boolean,
  ): Promise<void> {
    if (this.waiterCount >= this.maxWaiters) {
      throw new VfsErrnoError(Errno.ENOLCK, "Lock waiter limit reached");
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
        const idx = state.waiters.indexOf(waiter);
        if (idx >= 0) {
          state.waiters.splice(idx, 1);
          this.waiterCount--;
        }
        this.pruneIfEmpty(inodeKey, state);
      };
      const onAbort = () => {
        if (waiter.resolved) return;
        waiter.resolved = true;
        cleanup();
        reject(new VfsErrnoError(Errno.EINTR, "Lock wait interrupted"));
      };
      const retryWaiter = () => {
        if (waiter.resolved) return;
        this.attemptWaiter(waiter, attempt, cleanup, resolve, reject);
      };
      const waiter: LockWaiter = {
        id: this.nextWaiterId++,
        inodeKey,
        style,
        ownerKey,
        trackDeadlock,
        blockers,
        resolved: false,
        retry: retryWaiter,
        cancel: (err: VfsErrnoError) => {
          if (waiter.resolved) return;
          waiter.resolved = true;
          cleanup();
          reject(err);
        },
      };
      state.waiters.push(waiter);
      this.waiterCount++;
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private attemptWaiter(
    waiter: LockWaiter,
    attempt: () => boolean,
    cleanup: () => void,
    resolve: () => void,
    reject: (reason?: unknown) => void,
  ): void {
    try {
      if (!attempt()) return;
      waiter.resolved = true;
      cleanup();
      resolve();
    } catch (error) {
      waiter.resolved = true;
      cleanup();
      reject(error);
    }
  }

  private removeOwnerRanges(state: InodeLockState, ownerKey: string): number {
    const before = state.ranges.length;
    state.ranges = state.ranges.filter((entry) => entry.ownerKey !== ownerKey);
    const removed = before - state.ranges.length;
    this.rangeCount -= removed;
    return removed;
  }

  private cancelWaitersByOwner(state: InodeLockState, ownerKey: string, err: VfsErrnoError): void {
    const matching = state.waiters.filter((w) => w.ownerKey === ownerKey && !w.resolved);
    for (const waiter of matching) waiter.cancel(err);
  }

  private wakeWaiters(key: string, state: InodeLockState): void {
    const snapshot = state.waiters.slice();
    for (const waiter of snapshot) {
      if (waiter.resolved) continue;
      waiter.retry();
    }
    this.pruneIfEmpty(key, state);
  }

  /** Split, replace, or remove ranges owned by `ownerKey` and coalesce adjacent identical segments. */
  private applyRangeDelta(
    state: InodeLockState,
    style: "posix" | "ofd",
    holder: LockHolder,
    ownerKey: string,
    start: bigint,
    end: bigint,
    nextType: LockMode | "unlock",
  ): boolean {
    const others: RangeLockEntry[] = [];
    const mine: RangeLockEntry[] = [];
    for (const entry of state.ranges) {
      if (entry.ownerKey === ownerKey) mine.push(entry);
      else others.push(entry);
    }
    const rebuilt: RangeLockEntry[] = [];
    let modified = false;
    for (const entry of mine) {
      if (!rangesOverlap(start, end, entry.start, entry.end)) {
        rebuilt.push(entry);
        continue;
      }
      modified = true;
      if (entry.start < start) {
        rebuilt.push({ ...entry, end: start - 1n });
      }
      if (entry.end > end) {
        rebuilt.push({ ...entry, start: end + 1n });
      }
    }
    if (nextType !== "unlock") {
      rebuilt.push({
        ownerKey,
        style,
        pid: holder.pid,
        ofdId: style === "ofd" ? holder.ofdId : undefined,
        mode: nextType,
        start,
        end,
      });
      modified = true;
    }
    const merged = coalesceOwnerRanges(rebuilt);
    const delta = merged.length - mine.length;
    if (delta > 0 && this.rangeCount + delta > this.maxRangeLocks) {
      throw new VfsErrnoError(Errno.ENOLCK, "Record lock table limit reached");
    }
    state.ranges = others.concat(merged);
    this.rangeCount += delta;
    return modified;
  }
}

function compareBigInt(a: bigint, b: bigint): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function coalesceOwnerRanges(entries: RangeLockEntry[]): RangeLockEntry[] {
  if (entries.length <= 1) return entries;
  entries.sort((a, b) => compareBigInt(a.start, b.start));
  const out: RangeLockEntry[] = [entries[0]!];
  for (let i = 1; i < entries.length; i++) {
    const cur = entries[i]!;
    const prev = out[out.length - 1]!;
    if (prev.mode === cur.mode && prev.end + 1n >= cur.start) {
      if (cur.end > prev.end) prev.end = cur.end;
      continue;
    }
    out.push(cur);
  }
  return out;
}
