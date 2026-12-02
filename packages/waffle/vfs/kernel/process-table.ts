import { encodeBytePath, joinPathComponents, parseBytePath } from "../bytes.js";
import type { VfsEngine } from "../engine.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { ProcfsHooks, ProcfsProcessSnapshot } from "../procfs.js";
import {
  ROOT_CALLER,
  type BytePath,
  type CallerContext,
  type CapturedImageLease,
} from "../types.js";
import { ProcessFdTable } from "./ofd.js";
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
  pgid: number;
  sid: number;
  generation: bigint;
  comm: string;
  cmdline: Uint8Array;
  exePath: Uint8Array;
  imageBinding: ProcessImageHandle | undefined;
  resourceFd: number | undefined;
  caller: CallerContext;
  cwd: Uint8Array;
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
  readonly cwd?: BytePath;
  readonly comm?: string;
  readonly cmdline?: readonly string[];
  readonly exePath?: BytePath;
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

function normalizeAbsoluteBytes(raw: Uint8Array): Uint8Array {
  const parsed = parseBytePath(raw);
  const stack: Uint8Array[] = [];
  for (const comp of parsed.components) {
    if (comp.byteLength === 1 && comp[0] === 0x2e) continue;
    if (comp.byteLength === 2 && comp[0] === 0x2e && comp[1] === 0x2e) {
      stack.pop();
      continue;
    }
    stack.push(comp);
  }
  return joinPathComponents(stack, true);
}

/**
 * Authoritative canonical kernel process table uniting K5–K9 semantics (Spec §14 Phase 2):
 * - K5: multiple thread lanes share ONE `ProcessFdTable`, `cwd`, `caller`, and `ctty`
 * - K6: signal delivery cancels parked lanes (`EINTR`); `exitProcess` releases all POSIX locks & FDs
 * - K7: `forkProcess` clones OFDs (no POSIX locks); `execProcess` applies `FD_CLOEXEC`
 * - K8: controlling terminal `cttyPtyId` wired into `KernelPtyManager` (`/dev/tty`) and `ISIG` pgid signals
 * - K9: shared `UnixSocketRegistry` for `AF_UNIX` bind/connect/`SCM_RIGHTS`
 */
export class KernelProcessTable {
  readonly ptyManager: KernelPtyManager;
  readonly sockets = new UnixSocketRegistry();

  private readonly processes = new Map<number, KernelProcessState>();
  private readonly signalListeners = new Set<(pid: number, signal: number) => void>();
  private nextGeneration = 1n;

  constructor(private readonly engine: VfsEngine) {
    this.ptyManager = new KernelPtyManager((pgid, sig) => {
      this.deliverSignalToGroup(pgid, sig);
    });
  }

  onSignalDelivered(listener: (pid: number, signal: number) => void): () => void {
    this.signalListeners.add(listener);
    return () => {
      this.signalListeners.delete(listener);
    };
  }

  createProcess(options: CreateProcessOptions): KernelProcessState {
    const existing = this.processes.get(options.pid);
    if (existing?.alive) {
      throw new VfsErrnoError(Errno.EEXIST, `Process ${options.pid} already exists`);
    }
    const caller = cloneCaller(options.caller ?? ROOT_CALLER, options.pid);
    const cwd = options.cwd ? normalizeAbsoluteBytes(encodeBytePath(options.cwd)) : ROOT_BYTES;
    const proc: KernelProcessState = {
      pid: options.pid,
      ppid: options.ppid ?? 0,
      pgid: options.pgid ?? options.pid,
      sid: options.sid ?? options.pid,
      generation: this.nextGeneration++,
      comm: options.comm ?? "waffle-proc",
      cmdline: encodeCmdline(options.cmdline ?? [options.comm ?? "waffle-proc"]),
      exePath: options.exePath ? encodeBytePath(options.exePath) : utf8Encoder.encode("/bin/app"),
      imageBinding: undefined,
      resourceFd: undefined,
      caller,
      cwd,
      cttyPtyId: options.cttyPtyId,
      fds: new ProcessFdTable(options.pid, this.engine.locks),
      pendingSignals: [],
      threadCancels: new Map(),
      alive: true,
    };
    this.processes.set(options.pid, proc);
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

  requireProcess(pid: number): KernelProcessState {
    const proc = this.processes.get(pid);
    if (!proc || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, `Process ${pid} is not active`);
    }
    return proc;
  }

  setCaller(pid: number, caller: CallerContext): void {
    const proc = this.requireProcess(pid);
    proc.caller = cloneCaller(caller, pid);
  }

  /** Set a process's controlling terminal PTY ID (used by `/dev/tty` and `setsid`/slave open). */
  setControllingTerminal(pid: number, ptyId: number | undefined): void {
    const proc = this.requireProcess(pid);
    proc.cttyPtyId = ptyId;
    if (ptyId !== undefined) {
      this.ptyManager.getPair(ptyId)?.attachSession(proc.sid, proc.pgid);
    }
  }

  getControllingPtyId(pid: number): number | undefined {
    return this.processes.get(pid)?.alive ? this.processes.get(pid)!.cttyPtyId : undefined;
  }

  /** Change process current working directory after verifying it exists and is a searchable directory. */
  async chdir(pid: number, path: BytePath): Promise<Uint8Array> {
    const proc = this.requireProcess(pid);
    const raw = this.resolvePathForProcess(pid, encodeBytePath(path));
    const canonical = await this.engine.resolveDirectoryPath(raw, proc.caller);
    proc.cwd = canonical;
    return new Uint8Array(proc.cwd);
  }

  getcwd(pid: number): Uint8Array {
    return new Uint8Array(this.requireProcess(pid).cwd);
  }

  /**
   * Resolve a relative or absolute raw byte path against the process's `cwd` WITHOUT collapsing
   * `..` or trailing slashes lexically so `VfsEngine` follows symlinks and checks `ENOTDIR` first.
   */
  resolvePathForProcess(pid: number, rawPath: Uint8Array): Uint8Array {
    const proc = this.requireProcess(pid);
    if (rawPath.byteLength === 0 || rawPath[0] === 0x2f) {
      return rawPath;
    }
    const base = proc.cwd;
    const needsSlash = base.byteLength === 0 || base[base.byteLength - 1] !== 0x2f;
    const combined = new Uint8Array(base.byteLength + (needsSlash ? 1 : 0) + rawPath.byteLength);
    combined.set(base, 0);
    let pos = base.byteLength;
    if (needsSlash) combined[pos++] = 0x2f;
    combined.set(rawPath, pos);
    return combined;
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

  /** Deliver a signal (e.g. PTY `SIGINT`/`SIGQUIT`/`SIGTSTP`/`SIGWINCH`) to all live members of `pgid`. */
  deliverSignalToGroup(pgid: number, signal: number): number {
    let delivered = 0;
    for (const proc of this.processes.values()) {
      if (!proc.alive || proc.pgid !== pgid) continue;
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
   * K7 `fork()`: clone process credentials, `pgid`/`sid`/`cwd`/`ctty`, and FD table (retaining
   * shared OFDs with shared offsets and `flock`/OFD locks, while NOT inheriting POSIX record locks).
   */
  async forkProcess(parentPid: number, childPid: number): Promise<KernelProcessState> {
    const parent = this.requireProcess(parentPid);
    const existing = this.processes.get(childPid);
    if (existing?.alive) {
      throw new VfsErrnoError(Errno.EEXIST, `Child pid ${childPid} already exists`);
    }
    const childCaller = cloneCaller(parent.caller, childPid);
    const childFds = await parent.fds.cloneForFork(childPid, childCaller);
    parent.imageBinding?.retain();
    const child: KernelProcessState = {
      pid: childPid,
      ppid: parentPid,
      pgid: parent.pgid,
      sid: parent.sid,
      generation: this.nextGeneration++,
      comm: parent.comm,
      cmdline: new Uint8Array(parent.cmdline),
      exePath: new Uint8Array(parent.exePath),
      imageBinding: parent.imageBinding,
      resourceFd: parent.resourceFd,
      caller: childCaller,
      cwd: new Uint8Array(parent.cwd),
      cttyPtyId: parent.cttyPtyId,
      fds: childFds,
      pendingSignals: [],
      threadCancels: new Map(),
      alive: true,
    };
    this.processes.set(childPid, child);
    return child;
  }

  /**
   * K7 `exec()`: close all `FD_CLOEXEC` descriptors, keep non-cloexec descriptors,
   * bump `procfs` generation, swap executable image binding, and update image metadata.
   */
  async execProcess(
    pid: number,
    next: {
      readonly comm: string;
      readonly cmdline: readonly string[];
      readonly exePath: BytePath;
      readonly imageBinding?: ProcessImageHandle;
    },
  ): Promise<void> {
    const proc = this.requireProcess(pid);
    await proc.fds.applyExecCloexec();
    const prevBinding = proc.imageBinding;
    proc.generation = this.nextGeneration++;
    proc.comm = next.comm;
    proc.cmdline = encodeCmdline(next.cmdline);
    proc.exePath = encodeBytePath(next.exePath);
    proc.imageBinding = next.imageBinding;
    if (prevBinding && prevBinding !== next.imageBinding) {
      await prevBinding.release().catch(() => {});
    }
  }

  /**
   * K6 process exit: mark exited, wake all parked thread waits, release ALL POSIX record locks
   * held by `pid` (even across forked OFD shares!), drop every FD, and release image leases.
   */
  async exitProcess(pid: number): Promise<void> {
    const proc = this.processes.get(pid);
    if (!proc || !proc.alive) return;
    proc.alive = false;
    for (const set of Array.from(proc.threadCancels.values())) {
      for (const cancel of Array.from(set)) cancel();
    }
    proc.threadCancels.clear();
    await proc.fds.closeAll();
    const binding = proc.imageBinding;
    proc.imageBinding = undefined;
    proc.resourceFd = undefined;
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
        return {
          pid: proc.pid,
          ppid: proc.ppid,
          uid: proc.caller.uid,
          gid: proc.caller.gid,
          comm: proc.comm,
          cmdline: proc.cmdline,
          exePath: proc.exePath,
          ...(proc.imageBinding ? { exeLease: proc.imageBinding.exeLease } : {}),
          generation: proc.generation,
          alive: proc.alive,
          fds: proc.fds.listEntries().map((entry) => ({
            fd: entry.fd,
            label: utf8Encoder.encode(entry.ofd.label),
          })),
        };
      },
    };
  }
}
