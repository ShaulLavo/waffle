import { encodeBytePath } from "../bytes.js";
import type { RetainedDirRef, VfsEngine } from "../engine.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { ProcfsHooks, ProcfsProcessSnapshot } from "../procfs.js";
import {
  ROOT_CALLER,
  type BytePath,
  type CallerContext,
  type CapturedImageLease,
} from "../types.js";
import { CanonicalOfd, ProcessFdTable } from "./ofd.js";
import { KernelPtyManager } from "./pty.js";
import { UnixSocketRegistry } from "./unix-socket.js";

const utf8Encoder = new TextEncoder();
const ROOT_BYTES = new Uint8Array([0x2f]);

/** Structural refcounted handle to a process's active executable image lease (avoids cycles). */
export interface ProcessImageHandle {
  readonly exeLease: CapturedImageLease;
  retain(): void;
  release(): Promise<void>;
}

export interface KernelProcessState {
  readonly pid: number;
  readonly ppid: number;
  readonly incarnation: bigint;
  readonly pgid: number;
  readonly sid: number;
  generation: bigint;
  comm: string;
  cmdline: Uint8Array;
  exePath: Uint8Array;
  imageBinding: ProcessImageHandle | undefined;
  resourceOfd: CanonicalOfd | undefined;
  exeLease: CapturedImageLease | undefined;
  caller: CallerContext;
  cwdRef: RetainedDirRef | undefined;
  cttyPtyId: number | undefined;
  readonly fds: ProcessFdTable;
  readonly pendingSignals: number[];
  readonly threadCancels: Map<number, Set<() => void>>;
  alive: boolean;
}

export interface CreateProcessOptions {
  readonly pid: number;
  readonly ppid?: number;
  readonly pgid?: number;
  readonly sid?: number;
  readonly caller?: CallerContext;
  readonly comm?: string;
  readonly cmdline?: readonly string[];
  readonly exePath?: BytePath;
  readonly exeLease?: CapturedImageLease;
  readonly cttyPtyId?: number;
}

function cloneCaller(caller: CallerContext, pid: number): CallerContext {
  return { ...caller, pid, groups: Array.from(caller.groups ?? []) };
}

function encodeCmdline(args: readonly string[]): Uint8Array {
  if (args.length === 0) return new Uint8Array(0);
  const parts = args.map((a) => utf8Encoder.encode(a));
  let total = 0;
  for (const p of parts) total += p.byteLength + 1;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
    out[pos++] = 0;
  }
  return out;
}

/**
 * Authoritative canonical kernel process table uniting K5–K9 semantics (Spec §14 Phase 2):
 * - K5: multiple thread lanes share ONE `ProcessFdTable`, inode-bound `cwdRef`, `caller`, and `ctty`
 * - K6: signal delivery cancels parked lanes (`EINTR`); `exitProcess` retires incarnation lanes, releases POSIX locks, `cwdRef`, `exeLease`, and FDs
 * - K7: `forkProcess` atomically snapshots shared OFDs, `cwdRef`, and `exeLease` synchronously; `execProcess` applies `FD_CLOEXEC`
 * - K8: session-owned controlling terminal `cttyPtyId` wired into `KernelPtyManager` (`/dev/tty`), `ISIG` session-scoped signals, and master hangup detach
 * - K9: shared `UnixSocketRegistry` for `AF_UNIX` bind/connect/`SCM_RIGHTS` with cycle collection
 */
export class KernelProcessTable {
  readonly ptyManager: KernelPtyManager;
  readonly sockets = new UnixSocketRegistry();

  private readonly processes = new Map<number, KernelProcessState>();
  private readonly sessionCtty = new Map<number, number>();
  private readonly liveSidCounts = new Map<number, number>();
  private readonly livePgidCounts = new Map<number, number>();
  private readonly signalListeners = new Set<(pid: number, signal: number) => void>();
  private readonly exitListeners = new Set<(pid: number, incarnation: bigint) => void>();
  private nextIncarnation = 1n;
  private nextGeneration = 1n;

  constructor(private readonly engine: VfsEngine) {
    this.ptyManager = new KernelPtyManager(
      (sid, pgid, sig) => {
        this.deliverSignalToGroup(pgid, sig, sid);
      },
      (ptyId, sid) => {
        this.clearControllingTerminalForSession(ptyId, sid);
      },
    );
  }

  onSignalDelivered(listener: (pid: number, signal: number) => void): () => void {
    this.signalListeners.add(listener);
    return () => {
      this.signalListeners.delete(listener);
    };
  }

  onProcessExit(listener: (pid: number, incarnation: bigint) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  createProcess(options: CreateProcessOptions): KernelProcessState {
    this.assertPidAvailable(options.pid);
    const caller = cloneCaller(options.caller ?? ROOT_CALLER, options.pid);
    const proc: KernelProcessState = {
      pid: options.pid,
      ppid: options.ppid ?? 0,
      incarnation: this.nextIncarnation++,
      pgid: options.pgid ?? options.pid,
      sid: options.sid ?? options.pid,
      generation: this.nextGeneration++,
      comm: options.comm ?? "waffle-proc",
      cmdline: encodeCmdline(options.cmdline ?? [options.comm ?? "waffle-proc"]),
      exePath: options.exePath ? encodeBytePath(options.exePath) : utf8Encoder.encode("/bin/app"),
      imageBinding: undefined,
      resourceOfd: undefined,
      exeLease: options.exeLease,
      caller,
      cwdRef: undefined,
      cttyPtyId: options.cttyPtyId,
      fds: new ProcessFdTable(options.pid, this.engine.locks),
      pendingSignals: [],
      threadCancels: new Map(),
      alive: true,
    };
    this.processes.set(options.pid, proc);
    this.incrementLiveGroupCounts(proc.sid, proc.pgid);
    return proc;
  }

  ensureProcess(caller: CallerContext): KernelProcessState {
    const existing = this.processes.get(caller.pid);
    if (existing) {
      if (!existing.alive) {
        throw new VfsErrnoError(Errno.EBADF, `Process ${caller.pid} has already exited`);
      }
      return existing;
    }
    return this.createProcess({ pid: caller.pid, caller });
  }

  getProcess(pid: number): KernelProcessState | undefined {
    const proc = this.processes.get(pid);
    return proc?.alive ? proc : undefined;
  }

  isIncarnationAlive(pid: number, incarnation: bigint): boolean {
    const proc = this.processes.get(pid);
    return proc !== undefined && proc.alive && proc.incarnation === incarnation;
  }

  requireProcess(pid: number, expectedIncarnation?: bigint): KernelProcessState {
    const proc = this.processes.get(pid);
    if (!proc || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, `Process ${pid} is not active`);
    }
    if (expectedIncarnation !== undefined && proc.incarnation !== expectedIncarnation) {
      throw new VfsErrnoError(Errno.ESRCH, `Process ${pid} incarnation expired`);
    }
    return proc;
  }

  setCaller(pid: number, caller: CallerContext): void {
    const proc = this.requireProcess(pid);
    proc.caller = cloneCaller(caller, pid);
  }

  /** Attach or replace a captured executable lease backing `/proc/<pid>/exe`. */
  async bindExeLease(pid: number, lease: CapturedImageLease | undefined): Promise<void> {
    const proc = this.requireProcess(pid);
    const prev = proc.exeLease;
    proc.exeLease = lease;
    if (prev && prev !== lease) {
      await this.engine.releaseImageLease(prev).catch(() => {});
    }
  }

  /**
   * Attach a controlling terminal to a session leader (POSIX `TIOCSCTTY` / open slave without `O_NOCTTY`).
   * Enforces session-leader identity, exclusive session ownership, and active master state.
   */
  setControllingTerminal(pid: number, ptyId: number | undefined): void {
    const proc = this.requireProcess(pid);
    if (ptyId === undefined) {
      if (proc.pid === proc.sid) this.sessionCtty.delete(proc.sid);
      proc.cttyPtyId = undefined;
      return;
    }
    if (proc.pid !== proc.sid) {
      throw new VfsErrnoError(
        Errno.EPERM,
        "Only a session leader can acquire a controlling terminal",
      );
    }
    const existingCtty = this.getControllingPtyId(pid);
    if (existingCtty !== undefined && existingCtty !== ptyId) {
      throw new VfsErrnoError(Errno.EPERM, "Process already has a controlling terminal");
    }
    const pair = this.ptyManager.getPair(ptyId);
    if (!pair || !pair.masterOpen) {
      throw new VfsErrnoError(Errno.ENXIO, "PTY pair is not active");
    }
    if (pair.sessionId !== 0 && pair.sessionId !== proc.sid) {
      throw new VfsErrnoError(Errno.EPERM, "Terminal is already owned by another session");
    }
    pair.attachSession(proc.sid, proc.pgid);
    this.sessionCtty.set(proc.sid, ptyId);
    for (const member of this.processes.values()) {
      if (member.alive && member.sid === proc.sid) {
        member.cttyPtyId = ptyId;
      }
    }
  }

  /** Set PTY foreground process group (POSIX `TIOCSPGRP`) verifying session & live group membership. */
  setForegroundProcessGroup(pid: number, ptyId: number, pgid: number): void {
    const proc = this.requireProcess(pid);
    if (!Number.isInteger(pgid) || pgid <= 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid process group id");
    }
    const pair = this.ptyManager.getPair(ptyId);
    if (!pair || !pair.masterOpen || pair.sessionId === 0) {
      throw new VfsErrnoError(Errno.ENOTTY, "Terminal has no controlling session");
    }
    if (proc.sid !== pair.sessionId) {
      throw new VfsErrnoError(Errno.EPERM, "Process is not in the terminal's session");
    }
    let hasMember = false;
    for (const candidate of this.processes.values()) {
      if (candidate.alive && candidate.sid === pair.sessionId && candidate.pgid === pgid) {
        hasMember = true;
        break;
      }
    }
    if (!hasMember) {
      throw new VfsErrnoError(Errno.EPERM, `Process group ${pgid} is not in terminal's session`);
    }
    pair.setForegroundPgid(pgid);
  }

  getControllingPtyId(pid: number): number | undefined {
    const proc = this.processes.get(pid);
    if (!proc || !proc.alive) return undefined;
    return this.sessionCtty.get(proc.sid) ?? proc.cttyPtyId;
  }

  /** Run an async VFS operation with a pinned reference to `pid`'s inode-bound `cwd`. */
  async withCwdRef<T>(
    pid: number,
    fn: (cwd: RetainedDirRef | undefined) => Promise<T>,
  ): Promise<T> {
    const proc = this.requireProcess(pid);
    const pinned = proc.cwdRef ? this.engine.cloneRetainedDirectory(proc.cwdRef) : undefined;
    let bodyErr: unknown;
    let hasBodyErr = false;
    let result!: T;
    try {
      result = await fn(pinned);
    } catch (err) {
      hasBodyErr = true;
      bodyErr = err;
    }
    if (pinned) {
      try {
        await this.engine.releaseRetainedDirectory(pinned);
      } catch (releaseErr) {
        if (!hasBodyErr) throw releaseErr;
      }
    }
    if (hasBodyErr) throw bodyErr;
    return result;
  }

  /** Change process current working directory by retaining the verified directory `(mountId, ino)`. */
  async chdir(pid: number, path: BytePath): Promise<void> {
    const proc = this.requireProcess(pid);
    const raw = encodeBytePath(path);
    const nextRef = await this.withCwdRef(pid, (cwd) =>
      this.engine.retainDirectory(raw, proc.caller, cwd),
    );
    if (!proc.alive) {
      await this.engine.releaseRetainedDirectory(nextRef);
      throw new VfsErrnoError(Errno.ESRCH, `Process ${pid} exited during chdir`);
    }
    const prevRef = proc.cwdRef;
    proc.cwdRef = nextRef;
    if (prevRef) {
      await this.engine.releaseRetainedDirectory(prevRef).catch(() => {});
    }
  }

  /** Reconstruct the current canonical absolute pathname of `pid`'s retained working directory. */
  async getcwd(pid: number): Promise<Uint8Array> {
    const proc = this.requireProcess(pid);
    if (!proc.cwdRef) return new Uint8Array(ROOT_BYTES);
    return this.withCwdRef(pid, async (cwd) => {
      if (!cwd) return new Uint8Array(ROOT_BYTES);
      return this.engine.reconstructRetainedDirPath(cwd, proc.caller);
    });
  }

  /** Register a lane/thread cancellation callback for signal-safe wait interruption (`K6`). */
  registerThreadCancel(pid: number, tid: number, cancel: () => void): () => void {
    const proc = this.requireProcess(pid);
    let set = proc.threadCancels.get(tid);
    if (!set) {
      set = new Set();
      proc.threadCancels.set(tid, set);
    }
    set.add(cancel);
    return () => {
      set.delete(cancel);
      if (set.size === 0) proc.threadCancels.delete(tid);
    };
  }

  /** Deliver a signal to `pid`, waking any parked blocking syscalls/locks/PTY/socket waits with `EINTR`. */
  deliverSignal(pid: number, signal: number): void {
    const proc = this.processes.get(pid);
    if (!proc || !proc.alive) throw new VfsErrnoError(Errno.ESRCH, `No such process ${pid}`);
    proc.pendingSignals.push(signal);
    for (const listener of this.signalListeners) listener(pid, signal);
    for (const set of Array.from(proc.threadCancels.values())) {
      for (const cancel of Array.from(set)) cancel();
    }
  }

  /** Deliver a signal (e.g. PTY `SIGINT`/`SIGQUIT`/`SIGTSTP`/`SIGWINCH`) to live members of `pgid` (optionally scoped to `requiredSid`). */
  deliverSignalToGroup(pgid: number, signal: number, requiredSid?: number): number {
    let delivered = 0;
    for (const proc of this.processes.values()) {
      if (!proc.alive || proc.pgid !== pgid) continue;
      if (requiredSid !== undefined && proc.sid !== requiredSid) continue;
      this.deliverSignal(proc.pid, signal);
      delivered++;
    }
    return delivered;
  }

  /** Consume pending signals recorded for `pid`. */
  drainPendingSignals(pid: number): readonly number[] {
    const proc = this.processes.get(pid);
    if (!proc) return [];
    return proc.pendingSignals.splice(0);
  }

  /**
   * K7 `fork()`: atomically reserve child identity, snapshot & retain shared OFDs, `cwdRef`,
   * and `exeLease` synchronously before yielding (POSIX record locks are NOT inherited).
   */
  async forkProcess(parentPid: number, childPid: number): Promise<KernelProcessState> {
    const parent = this.requireProcess(parentPid);
    this.assertPidAvailable(childPid);
    const childCaller = cloneCaller(parent.caller, childPid);
    const childCwd = parent.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined;
    let childExeLease: CapturedImageLease | undefined;
    let childImageBinding: ProcessImageHandle | undefined;
    try {
      if (parent.imageBinding) {
        parent.imageBinding.retain();
        childImageBinding = parent.imageBinding;
      } else if (parent.exeLease) {
        this.engine.retainImageLease(parent.exeLease);
        childExeLease = parent.exeLease;
      }
      const childFds = parent.fds.cloneForFork(childPid);
      const child: KernelProcessState = {
        pid: childPid,
        ppid: parentPid,
        incarnation: this.nextIncarnation++,
        pgid: parent.pgid,
        sid: parent.sid,
        generation: this.nextGeneration++,
        comm: parent.comm,
        cmdline: new Uint8Array(parent.cmdline),
        exePath: new Uint8Array(parent.exePath),
        imageBinding: childImageBinding,
        resourceOfd: parent.resourceOfd,
        exeLease: childExeLease,
        caller: childCaller,
        cwdRef: childCwd,
        cttyPtyId: parent.cttyPtyId,
        fds: childFds,
        pendingSignals: [],
        threadCancels: new Map(),
        alive: true,
      };
      this.processes.set(childPid, child);
      this.incrementLiveGroupCounts(child.sid, child.pgid);
      return child;
    } catch (err) {
      if (childImageBinding) await childImageBinding.release().catch(() => {});
      if (childExeLease) await this.engine.releaseImageLease(childExeLease).catch(() => {});
      if (childCwd) await this.engine.releaseRetainedDirectory(childCwd).catch(() => {});
      throw err;
    }
  }

  /**
   * K7 `exec()`: atomically reserve optional resource FD against the post-CLOEXEC table,
   * detach `FD_CLOEXEC` and prior resource preopen (by OFD identity), install the new resource FD,
   * bump `procfs` generation, and swap image binding/lease synchronously BEFORE any `await`.
   */
  async execProcess(
    pid: number,
    next: {
      readonly comm: string;
      readonly cmdline: readonly string[];
      readonly exePath: BytePath;
      readonly imageBinding?: ProcessImageHandle;
      readonly exeLease?: CapturedImageLease;
      readonly resourceOfd?: CanonicalOfd;
      readonly resourceMinFd?: number;
      readonly resourceRights?: bigint;
    },
  ): Promise<number | undefined> {
    const proc = this.requireProcess(pid);
    // Validate & encode all incoming metadata BEFORE mutating FDs or process state!
    const nextCmdline = encodeCmdline(next.cmdline);
    const nextExePath = encodeBytePath(next.exePath);
    const { detached, installedFd } = proc.fds.commitExecFds({
      ...(proc.resourceOfd ? { removeOfd: proc.resourceOfd } : {}),
      ...(next.resourceOfd
        ? {
            installResource: {
              ofd: next.resourceOfd,
              minFd: next.resourceMinFd ?? 3,
              rights: next.resourceRights ?? 0n,
            },
          }
        : {}),
    });
    const prevBinding = proc.imageBinding;
    const prevLease = proc.exeLease;
    const nextBinding = next.imageBinding;
    const nextLease = nextBinding ? undefined : next.exeLease;
    const releaseOldBinding = prevBinding && prevBinding !== nextBinding ? prevBinding : undefined;
    const releaseOldLease = prevLease && prevLease !== nextLease ? prevLease : undefined;
    proc.generation = this.nextGeneration++;
    proc.comm = next.comm;
    proc.cmdline = nextCmdline;
    proc.exePath = nextExePath;
    proc.imageBinding = nextBinding;
    proc.resourceOfd = next.resourceOfd;
    proc.exeLease = nextLease;
    await proc.fds.releaseDetachedEntries(detached);
    if (releaseOldBinding) {
      await releaseOldBinding.release().catch(() => {});
    }
    if (releaseOldLease) {
      await this.engine.releaseImageLease(releaseOldLease).catch(() => {});
    }
    return installedFd;
  }

  /**
   * K6 process exit: mark exited, release ALL PID-scoped POSIX locks, detach FDs, clear
   * image/resource state, and release session controlling-terminal ownership when the last
   * session member exits — all synchronously BEFORE yielding or admitting PID/SID reuse.
   */
  async exitProcess(pid: number): Promise<void> {
    const proc = this.processes.get(pid);
    if (!proc || !proc.alive) return;
    proc.alive = false;
    this.decrementLiveGroupCounts(proc.sid, proc.pgid);
    const detachedFds = proc.fds.detachAllForExit();
    this.cleanupEmptySessionCtty(proc.sid);
    for (const listener of Array.from(this.exitListeners)) {
      listener(pid, proc.incarnation);
    }
    for (const set of Array.from(proc.threadCancels.values())) {
      for (const cancel of Array.from(set)) cancel();
    }
    proc.threadCancels.clear();
    const cwdRef = proc.cwdRef;
    proc.cwdRef = undefined;
    const exeLease = proc.exeLease;
    proc.exeLease = undefined;
    const binding = proc.imageBinding;
    proc.imageBinding = undefined;
    proc.resourceOfd = undefined;
    if (cwdRef) await this.engine.releaseRetainedDirectory(cwdRef).catch(() => {});
    if (exeLease) await this.engine.releaseImageLease(exeLease).catch(() => {});
    for (const entry of detachedFds) {
      await entry.ofd.drop();
    }
    if (binding) await binding.release().catch(() => {});
  }

  async exitAll(): Promise<void> {
    for (const pid of Array.from(this.processes.keys())) {
      await this.exitProcess(pid);
    }
  }

  /** Wire `DevfsDriver` hooks for `/dev/ptmx`, `/dev/pts/<n>`, and `/dev/tty`. */
  createDevfsHooks() {
    return this.ptyManager.createDevfsHooks((pid) => this.getControllingPtyId(pid));
  }

  /** Wire `ProcfsDriver` hooks exposing live `/proc/<pid>/{status,cmdline,exe,fd/<n>}`. */
  createProcfsHooks(): ProcfsHooks {
    return {
      listPids: () => {
        const pids: number[] = [];
        for (const proc of this.processes.values()) {
          if (proc.alive) pids.push(proc.pid);
        }
        return pids;
      },
      getProcess: (pid: number): ProcfsProcessSnapshot | undefined => {
        const proc = this.processes.get(pid);
        if (!proc || !proc.alive) return undefined;
        const activeLease = proc.imageBinding?.exeLease ?? proc.exeLease;
        return {
          pid: proc.pid,
          ppid: proc.ppid,
          uid: proc.caller.uid,
          gid: proc.caller.gid,
          comm: proc.comm,
          cmdline: proc.cmdline,
          exePath: proc.exePath,
          ...(activeLease ? { exeLease: activeLease } : {}),
          generation: proc.generation,
          alive: proc.alive,
          fds: proc.fds.listEntries().map((entry) => ({
            fd: entry.fd,
            label: utf8Encoder.encode(entry.ofd.label),
          })),
        };
      },
      acquireExeLease: (
        pid: number,
        expectedGeneration: bigint,
      ): CapturedImageLease | undefined => {
        const proc = this.processes.get(pid);
        if (!proc || !proc.alive || proc.generation !== expectedGeneration) return undefined;
        const lease = proc.imageBinding?.exeLease ?? proc.exeLease;
        if (!lease) return undefined;
        this.engine.retainImageLease(lease);
        return lease;
      },
      formatExePath: async (pid: number, expectedGeneration: bigint): Promise<Uint8Array> => {
        const proc = this.processes.get(pid);
        if (!proc || !proc.alive || proc.generation !== expectedGeneration) {
          throw new VfsErrnoError(Errno.ENOENT, "Process has exited or exec'd");
        }
        const lease = proc.imageBinding?.exeLease ?? proc.exeLease;
        if (!lease) return new Uint8Array(proc.exePath);
        return this.engine.reconstructInodePath(lease.mountId, lease.retainedInode, proc.exePath);
      },
    };
  }

  /** Enforce O(1) POSIX PID/PGID/SID reservation: a PID cannot be reused while any live process references it. */
  private assertPidAvailable(pid: number): void {
    const existing = this.processes.get(pid);
    if (existing?.alive) {
      throw new VfsErrnoError(Errno.EEXIST, `Process ${pid} already exists`);
    }
    if (this.liveSidCounts.has(pid) || this.livePgidCounts.has(pid)) {
      throw new VfsErrnoError(
        Errno.EEXIST,
        `PID ${pid} is reserved while active session or process group members remain`,
      );
    }
  }

  private incrementLiveGroupCounts(sid: number, pgid: number): void {
    this.liveSidCounts.set(sid, (this.liveSidCounts.get(sid) ?? 0) + 1);
    this.livePgidCounts.set(pgid, (this.livePgidCounts.get(pgid) ?? 0) + 1);
  }

  private decrementLiveGroupCounts(sid: number, pgid: number): void {
    const nextSid = (this.liveSidCounts.get(sid) ?? 1) - 1;
    if (nextSid <= 0) this.liveSidCounts.delete(sid);
    else this.liveSidCounts.set(sid, nextSid);
    const nextPgid = (this.livePgidCounts.get(pgid) ?? 1) - 1;
    if (nextPgid <= 0) this.livePgidCounts.delete(pgid);
    else this.livePgidCounts.set(pgid, nextPgid);
  }

  private cleanupEmptySessionCtty(sid: number): void {
    const ptyId = this.sessionCtty.get(sid);
    if (ptyId === undefined || this.liveSidCounts.has(sid)) return;
    this.sessionCtty.delete(sid);
    this.ptyManager.getPair(ptyId)?.detachSession(sid);
  }

  private clearControllingTerminalForSession(ptyId: number, sid: number): void {
    if (this.sessionCtty.get(sid) === ptyId) {
      this.sessionCtty.delete(sid);
    }
    for (const proc of this.processes.values()) {
      if (proc.alive && proc.sid === sid && proc.cttyPtyId === ptyId) {
        proc.cttyPtyId = undefined;
      }
    }
  }
}
