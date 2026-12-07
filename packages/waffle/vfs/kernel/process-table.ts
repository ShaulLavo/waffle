import {
  openRequestedWasiRights,
  RIGHTS_ALL,
  RIGHTS_SET_MODE,
  type AliasRightsPair,
} from "../../core/rights.js";
import { encodeBytePath } from "../bytes.js";
import type { RetainedDirRef, VfsEngine } from "../engine.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { ProcfsHooks, ProcfsProcessSnapshot } from "../procfs.js";
import {
  ROOT_CALLER,
  type BytePath,
  type CallerContext,
  type ExecutableCwdContext,
  type OpenOptions,
} from "../types.js";
import {
  CanonicalOfd,
  FD_RIGHT_STAT,
  MAX_OPEN_FDS_PER_PROCESS,
  ProcessFdTable,
  openRightsForAccess,
  type LastRefDrop,
} from "./ofd.js";
import { KernelPtyEndpoint, KernelPtyManager } from "./pty.js";
import type { PinWordRegistry, SharedSlotTableWriter } from "./slot-table.js";
import { UnixSocketRegistry } from "./unix-socket.js";
import {
  applyGuestCloseFrom,
  applyGuestDup2,
  buildStageGuestMap,
  collectStagedVfsEntries,
  deleteKfdRightsFrom,
  openInStagedNamespace,
  StageGuestFdFlag,
  type StageGuestFdSpec,
  type StageVfsEntry,
  type StagedVirtualOfdMeta,
} from "./staged-open.js";
export { StageGuestFdFlag, type StageGuestFdSpec, type StageVfsEntry };

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ROOT_BYTES = new Uint8Array([0x2f]);
const DOT_BYTES = new Uint8Array([0x2e]);

export interface KernelProcessState {
  readonly contextKey: bigint;
  readonly pid: number;
  readonly taskPid: number;
  readonly ppid: number;
  readonly incarnation: bigint;
  readonly pgid: number;
  readonly sid: number;
  generation: bigint;
  comm: string;
  cmdline: Uint8Array;
  exePath: Uint8Array;
  caller: CallerContext;
  cwdRef: RetainedDirRef | undefined;
  cwdGeneration: number;
  cttyPtyId: number | undefined;
  readonly fds: ProcessFdTable;
  readonly threadCancels: Map<number, Set<() => void>>;
  alive: boolean;
  /** Hidden from procfs until `publishProcess`: a spawn or exec successor that can still fail. */
  staged?: boolean;
  /** Host port whose `spawnFds` created this record; cleared when a lane adopts it. */
  pendingPort?: number;
}

export interface CreateProcessOptions {
  readonly pid: number;
  readonly taskPid?: number;
  readonly ppid?: number;
  readonly pgid?: number;
  readonly sid?: number;
  readonly caller?: CallerContext;
  readonly comm?: string;
  readonly cmdline?: readonly string[];
  readonly exePath?: BytePath;
  readonly cttyPtyId?: number;
  readonly cwdRef?: RetainedDirRef;
  readonly slotTable?: SharedSlotTableWriter;
  readonly pinRegistry?: PinWordRegistry;
  readonly onLastFdClosed?: (drop: LastRefDrop) => void;
  readonly onLastRef?: (drop: LastRefDrop) => void;
}

export interface KernelProcessTableOptions {
  readonly pinRegistry?: PinWordRegistry;
  readonly onLastFdClosed?: (drop: LastRefDrop) => void;
  readonly onLastRef?: (drop: LastRefDrop) => void;
}

/** Ordered `posix_spawn` file action applied to a staged successor context (I6). */
export type StageFileAction =
  | {
      readonly kind: "open";
      readonly targetFd: number;
      readonly path: string;
      readonly options: OpenOptions;
      readonly cloexec: boolean;
      readonly nonBlock: boolean;
      readonly rights?: bigint;
      /** Requested WASI base rights for the opened descriptor (capped by root inheriting rights). */
      readonly wasiRightsBase?: bigint;
      /** Requested WASI inheriting rights for the opened descriptor. */
      readonly wasiRightsInheriting?: bigint;
      /** Live staged kernel fd proving root (`/`) namespace authority at this action. */
      readonly rootFd?: number;
      /** Guest descriptor number receiving this open, tracked for later `/dev/fd/N` lookups. */
      readonly guestFd?: number;
    }
  | { readonly kind: "close"; readonly fd: number }
  | { readonly kind: "dup2"; readonly oldFd: number; readonly newFd: number }
  | { readonly kind: "chdir"; readonly path: string; readonly rootFd?: number }
  | { readonly kind: "fchdir"; readonly fd: number; readonly rootFd?: number }
  | { readonly kind: "closefrom"; readonly lowFd: number }
  | { readonly kind: "guestClose"; readonly fd: number }
  | {
      readonly kind: "guestDup2";
      readonly oldFd: number;
      readonly newFd: number;
      readonly kernelFd?: number;
    }
  | { readonly kind: "guestCloseFrom"; readonly lowFd: number };

/** Implicit runtime-managed preopen installed after `FD_CLOEXEC` descriptors drop. */
export interface StagePreopenSpec {
  readonly path: string;
  readonly minFd?: number;
  readonly rights?: bigint;
}

/** Expected parent grant `(fd, slotIncarnation)` verified atomically before `stageContext` clones. */
export interface StageExpectedGrant {
  readonly fd: number;
  readonly slotIncarnation: number;
}

/** Full context staging request: snapshot all descriptors, apply file actions, drop CLOEXEC, install preopens. */
export interface StageContextRequest {
  readonly parentPid?: number;
  readonly parentContextKey?: bigint;
  readonly childPid: number;
  readonly taskPid?: number;
  readonly sameTask?: boolean;
  readonly dropCloexec?: boolean;
  readonly actions?: readonly StageFileAction[];
  readonly preopens?: readonly StagePreopenSpec[];
  /** When set, clone ONLY these parent kernel fds at their original numbers (exact staging). */
  readonly sourceFds?: readonly number[];
  /** Initial staged guest-fd table for `/dev/fd/N` and `/dev/std*` open-action resolution. */
  readonly guestFds?: readonly StageGuestFdSpec[];
  /** Whether the filesystem exposes virtual `/etc/machine-id`. */
  readonly hasMachineId?: boolean;
  /** Whether to reconstruct and return `stagedCwd` (defaults to `true`; omit when unused). */
  readonly includeCwd?: boolean;
  readonly expectedGrants?: readonly StageExpectedGrant[];
  readonly port: number;
}

export interface StageContextResult {
  readonly childContextKey: bigint;
  readonly preopenFds: readonly number[];
  readonly vfsEntries: readonly StageVfsEntry[];
  /** Canonical post-action child working directory, omitted when unlinked/unreconstructible. */
  readonly stagedCwd?: string;
}

export interface EnterForkChildResult {
  readonly parentContextKey: bigint;
  readonly childContextKey: bigint;
  readonly childPid: number;
  readonly childIncarnation: bigint;
}

interface ForkChildRecord {
  readonly parentContextKey: bigint;
  readonly childContextKey: bigint;
  readonly childPid: number;
  readonly authorityTag: number;
  readonly borrowedSlotTable: SharedSlotTableWriter | undefined;
}

interface StageRunState {
  readonly guestFds: Map<number, StageGuestFdSpec>;
  readonly virtualOfds: Map<bigint, StagedVirtualOfdMeta>;
  readonly wasiRightsByKfd: Map<number, AliasRightsPair>;
  readonly hasMachineId: boolean;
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

function adjustCount(counts: Map<number, number>, key: number, delta: number): void {
  const next = (counts.get(key) ?? 0) + delta;
  if (next <= 0) counts.delete(key);
  else counts.set(key, next);
}

/**
 * A staged spawn or exec successor carries its parent's group and session but joins neither
 * until it is published: turn C may still refuse it.
 */
function groupVisible(proc: KernelProcessState): boolean {
  return proc.alive && !proc.staged;
}

/**
 * Authoritative canonical kernel process table uniting K5–K9 semantics (Spec §14 Phase 2):
 * - K5: multiple thread lanes share ONE `ProcessFdTable`, inode-bound `cwdRef`, `caller`, and `ctty`
 * - K6: signal delivery cancels parked lanes (`EINTR`); `exitProcess` retires incarnation lanes, releases POSIX locks, `cwdRef`, and FDs
 * - K7: `forkProcess` atomically snapshots shared OFDs and `cwdRef` synchronously; `execProcess` applies `FD_CLOEXEC`
 * - K8: session-owned controlling terminal `cttyPtyId` wired into `KernelPtyManager` (`/dev/tty`), `ISIG` session-scoped signals, and master hangup detach
 * - K9: shared `UnixSocketRegistry` for `AF_UNIX` bind/connect/`SCM_RIGHTS` with cycle collection
 */
export class KernelProcessTable {
  readonly ptyManager: KernelPtyManager;
  readonly sockets = new UnixSocketRegistry();

  private readonly processes = new Map<number, KernelProcessState>();
  private readonly contextsByKey = new Map<bigint, KernelProcessState>();
  /**
   * Pids retired before any record existed, kept like tombstones: a successor's cleanup can
   * reach the kernel before its create-mode attach does, and that late attach must refuse.
   */
  private readonly retired = new Set<number>();
  /** Context PIDs permanently fenced by `retireContext` (distinct from ordinary task PID reuse). */
  private readonly retiredContexts = new Set<number>();
  /**
   * Exits and context retirements still dropping descriptors, by record: a repeated exit,
   * retirement, or fence joins that record's release.
   */
  private readonly exiting = new Map<KernelProcessState, Promise<void>>();
  /** In-flight retirements indexed by monotonic `contextKey` for joinable teardown by key. */
  private readonly retiringByKey = new Map<bigint, Promise<void>>();
  /** Active Phase 1 fork child contexts borrowing their parent's `slotTableSab` in place (I7). */
  private readonly forkChildren = new Map<bigint, ForkChildRecord>();
  private readonly sessionCtty = new Map<number, number>();
  private readonly liveSidCounts = new Map<number, number>();
  /** Published members per session: only these hold the session's controlling terminal. */
  private readonly publishedSidCounts = new Map<number, number>();
  private readonly livePgidCounts = new Map<number, number>();
  /** Live contexts per POSIX `taskPid`: releasing the last live context drops all task locks. */
  private readonly liveTaskCounts = new Map<number, number>();
  private readonly signalListeners = new Set<(pid: number, signal: number) => void>();
  private readonly exitListeners = new Set<(pid: number, incarnation: bigint) => void>();
  private readonly contextReleaseListeners = new Set<(contextKey: bigint) => void>();
  private readonly pinRegistry: PinWordRegistry | undefined;
  private readonly onLastFdClosed: ((drop: LastRefDrop) => void) | undefined;
  private readonly onLastRef: ((drop: LastRefDrop) => void) | undefined;
  private nextContextKey = 1n;
  private nextIncarnation = 1n;
  private nextGeneration = 1n;

  constructor(
    private readonly engine: VfsEngine,
    options?: KernelProcessTableOptions,
  ) {
    this.pinRegistry = options?.pinRegistry;
    this.onLastFdClosed = options?.onLastFdClosed;
    this.onLastRef = options?.onLastRef;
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

  onContextRelease(listener: (contextKey: bigint) => void): () => void {
    this.contextReleaseListeners.add(listener);
    return () => {
      this.contextReleaseListeners.delete(listener);
    };
  }

  createProcess(options: CreateProcessOptions, fds?: ProcessFdTable): KernelProcessState {
    return this.commitChild(this.buildProcess(options, fds));
  }

  /** A spawn or exec successor's record: it reserves its ids but joins nothing until published. */
  private createStaged(options: CreateProcessOptions, fds?: ProcessFdTable): KernelProcessState {
    const proc = this.buildProcess(options, fds);
    proc.staged = true;
    return this.commitChild(proc);
  }

  private buildProcess(options: CreateProcessOptions, fds?: ProcessFdTable): KernelProcessState {
    this.assertPidAvailable(options.pid);
    const taskPid = options.taskPid ?? fds?.lockOwnerPid ?? options.pid;
    if (fds && fds.lockOwnerPid !== taskPid) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `Supplied FD table lock owner ${fds.lockOwnerPid} disagrees with taskPid ${taskPid}`,
      );
    }
    const caller = cloneCaller(options.caller ?? ROOT_CALLER, options.pid);
    const proc: KernelProcessState = {
      contextKey: this.nextContextKey++,
      pid: options.pid,
      taskPid,
      ppid: options.ppid ?? 0,
      incarnation: this.nextIncarnation++,
      pgid: options.pgid ?? options.pid,
      sid: options.sid ?? options.pid,
      generation: this.nextGeneration++,
      comm: options.comm ?? "waffle-proc",
      cmdline: encodeCmdline(options.cmdline ?? [options.comm ?? "waffle-proc"]),
      exePath: options.exePath ? encodeBytePath(options.exePath) : utf8Encoder.encode("/bin/app"),
      caller,
      cwdRef: options.cwdRef,
      cwdGeneration: 0,
      cttyPtyId: options.cttyPtyId,
      fds:
        fds ??
        new ProcessFdTable(options.pid, this.engine.locks, {
          lockOwnerPid: taskPid,
          slotTable: options.slotTable,
          pinRegistry: options.pinRegistry ?? this.pinRegistry,
          onLastFdClosed: options.onLastFdClosed ?? this.onLastFdClosed,
          onLastRef: options.onLastRef ?? this.onLastRef,
        }),
      threadCancels: new Map(),
      alive: true,
    };
    return proc;
  }

  /**
   * Spawn and exec successors: clone the listed fds of a live parent into a new staged record
   * pending under `port`. Every entry is checked before any is retained, so a refused request
   * retains nothing and leaves no record. Returns the child fds, in request order.
   */
  spawnProcess(
    parentPid: number,
    childPid: number,
    fds: readonly number[],
    port: number,
    taskPid?: number,
    expectedIncarnations?: readonly number[],
  ): number[] {
    const parent = this.requireProcess(parentPid);
    this.assertUnusedPid(childPid);
    this.assertPidAvailable(childPid);
    const childTaskPid = taskPid ?? childPid;
    const table = parent.fds.cloneSelected(childPid, fds, {
      lockOwnerPid: childTaskPid,
      ...(expectedIncarnations ? { expectedIncarnations } : {}),
    });
    const childCwd = parent.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined;
    try {
      const child = this.createStaged(
        {
          pid: childPid,
          taskPid: childTaskPid,
          ppid: parentPid,
          caller: parent.caller,
          cwdRef: childCwd,
          ...this.membership(parent),
        },
        table,
      );
      child.pendingPort = port;
      return Array.from(fds, (_fd, index) => index);
    } catch (err) {
      if (childCwd) void this.engine.releaseRetainedDirectory(childCwd).catch(() => {});
      void table.closeAll().catch(() => {});
      throw err;
    }
  }

  /**
   * The record a spawned lane attaches to. `adopt` takes a live pending record as it is;
   * `create` makes a staged one only when the pid has no record at all, not even a tombstone.
   */
  claimSpawned(
    pid: number,
    mode: "adopt" | "create",
    ppid: number,
    caller: CallerContext,
    taskPid?: number,
  ): KernelProcessState {
    const proc = this.processes.get(pid);
    if (mode === "adopt") {
      if (proc?.alive && proc.pendingPort !== undefined) return proc;
      throw new VfsErrnoError(Errno.ESRCH, `No such process ${pid}`);
    }
    this.assertUnusedPid(pid);
    const parent = this.processes.get(ppid);
    // The child starts with its parent's live mask and working directory, as a fork child does.
    const umask = parent?.caller.umask ?? caller.umask;
    const childCwd = parent?.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined;
    try {
      return this.createStaged({
        pid,
        taskPid,
        ppid,
        caller: { ...caller, umask },
        cwdRef: childCwd,
        ...this.membership(parent),
      });
    } catch (err) {
      if (childCwd) void this.engine.releaseRetainedDirectory(childCwd).catch(() => {});
      throw err;
    }
  }

  /**
   * A spawned child joins its parent's process group and session, as a fork child does. The
   * spawn linearized while the parent was a member, so an exited parent's record still names
   * them; the terminal is whichever one the session holds now.
   */
  private membership(
    parent: KernelProcessState | undefined,
  ): Pick<CreateProcessOptions, "pgid" | "sid" | "cttyPtyId"> {
    if (!parent) return {};
    const cttyPtyId = parent.alive ? parent.cttyPtyId : this.sessionCtty.get(parent.sid);
    return { pgid: parent.pgid, sid: parent.sid, cttyPtyId };
  }

  /**
   * Full context staging (I5/I6): snapshot all descriptors of a live parent (by `parentContextKey`
   * or `parentPid`) and its `cwdRef` into a reversible `staged: true` successor context, apply
   * ordered `posix_spawn` file actions (`open`, `close`, `dup2`, `chdir`, `fchdir`, `closefrom`),
   * drop `FD_CLOEXEC` descriptors before placing implicit runtime-managed preopens in ascending
   * fd order, and leave the parent untouched on failure (zero parent POSIX lock release).
   */
  async stageContext(req: StageContextRequest): Promise<StageContextResult> {
    const parent = this.resolveStageParent(req);
    this.assertUnusedPid(req.childPid);
    this.assertPidAvailable(req.childPid);
    if (req.expectedGrants && req.expectedGrants.length > 0) {
      for (let i = 0; i < req.expectedGrants.length; i++) {
        const grant = req.expectedGrants[i]!;
        const entry = parent.fds.require(grant.fd);
        if (grant.slotIncarnation !== 0 && entry.slotIncarnation !== grant.slotIncarnation) {
          throw new VfsErrnoError(Errno.EBADF, `Descriptor ${grant.fd} slot incarnation mismatch`);
        }
      }
    }
    const childTaskPid = req.sameTask ? parent.taskPid : (req.taskPid ?? req.childPid);
    const childFds =
      req.sourceFds !== undefined
        ? parent.fds.cloneSelectedExact(req.childPid, req.sourceFds, { lockOwnerPid: childTaskPid })
        : parent.fds.cloneForFork(req.childPid, { lockOwnerPid: childTaskPid });
    childFds.setStaged(true);
    let childCwd: RetainedDirRef | undefined;
    let staged: KernelProcessState;
    try {
      childCwd = parent.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined;
      staged = this.createStaged(
        {
          pid: req.childPid,
          taskPid: childTaskPid,
          ppid: req.sameTask ? parent.ppid : parent.pid,
          caller: parent.caller,
          comm: parent.comm,
          exePath: parent.exePath,
          cwdRef: childCwd,
          ...this.membership(parent),
        },
        childFds,
      );
      staged.cmdline = new Uint8Array(parent.cmdline);
      staged.pendingPort = req.port;
    } catch (err) {
      if (childCwd) void this.engine.releaseRetainedDirectory(childCwd).catch(() => {});
      void childFds.retireContext().catch(() => {});
      throw err;
    }
    const runState: StageRunState = {
      guestFds: buildStageGuestMap(req.guestFds),
      virtualOfds: new Map(),
      wasiRightsByKfd: new Map(),
      hasMachineId: req.hasMachineId === true,
    };
    try {
      const actions = req.actions ?? [];
      for (let i = 0; i < actions.length; i++) {
        await this.applyStageAction(staged, actions[i]!, runState);
      }
      if (req.dropCloexec !== false) {
        const cloexec = staged.fds.detachCloexec();
        for (let i = 0; i < cloexec.length; i++) {
          runState.wasiRightsByKfd.delete(cloexec[i]!.fd);
        }
        await staged.fds.releaseDetachedEntries(cloexec);
      }
      const preopenFds = await this.installStagePreopens(staged, req.preopens ?? []);
      const vfsEntries = await collectStagedVfsEntries(
        staged.fds,
        runState.virtualOfds,
        runState.wasiRightsByKfd,
      );
      const stagedCwd =
        req.includeCwd === false ? undefined : await this.reconstructStagedCwd(staged);
      if (!staged.alive) {
        throw new VfsErrnoError(Errno.ESRCH, `Staged process ${staged.pid} retired during staging`);
      }
      if (!req.sameTask) staged.fds.setStaged(false);
      return {
        childContextKey: staged.contextKey,
        preopenFds,
        vfsEntries,
        ...(stagedCwd === undefined ? {} : { stagedCwd }),
      };
    } catch (err) {
      await this.retireContext(staged.pid).catch(() => {});
      throw err;
    }
  }

  private resolveStageParent(req: StageContextRequest): KernelProcessState {
    if (req.parentContextKey !== undefined) {
      const byKey = this.getByContextKey(req.parentContextKey);
      if (!byKey) {
        throw new VfsErrnoError(Errno.ESRCH, `Context ${req.parentContextKey} is not active`);
      }
      return byKey;
    }
    if (req.parentPid !== undefined) return this.requireProcess(req.parentPid);
    throw new VfsErrnoError(Errno.EINVAL, "STAGE_CONTEXT requires parentPid or parentContextKey");
  }

  private async applyStageAction(
    staged: KernelProcessState,
    action: StageFileAction,
    runState: StageRunState,
  ): Promise<void> {
    if (!staged.alive) {
      throw new VfsErrnoError(Errno.ESRCH, `Staged process ${staged.pid} is not active`);
    }
    switch (action.kind) {
      case "open":
        await this.applyStageOpen(staged, action, runState);
        return;
      case "close":
        await staged.fds.close(action.fd);
        runState.wasiRightsByKfd.delete(action.fd);
        return;
      case "dup2": {
        await staged.fds.dup2ForSpawn(action.oldFd, action.newFd);
        if (action.oldFd === action.newFd) return;
        const inherited = runState.wasiRightsByKfd.get(action.oldFd);
        if (inherited) runState.wasiRightsByKfd.set(action.newFd, inherited);
        else runState.wasiRightsByKfd.delete(action.newFd);
        return;
      }
      case "chdir":
        this.requireStageRootAuthority(staged, action.rootFd);
        await this.chdir(staged.pid, action.path);
        return;
      case "fchdir":
        await this.applyStageFchdir(staged, action);
        return;
      case "closefrom":
        await staged.fds.closeFrom(action.lowFd);
        deleteKfdRightsFrom(runState.wasiRightsByKfd, action.lowFd);
        return;
      case "guestClose":
        runState.guestFds.delete(action.fd);
        return;
      case "guestDup2":
        applyGuestDup2(runState.guestFds, action.oldFd, action.newFd, action.kernelFd);
        return;
      case "guestCloseFrom":
        applyGuestCloseFrom(runState.guestFds, action.lowFd);
        return;
    }
  }

  private requireStageRootAuthority(staged: KernelProcessState, rootFd: number | undefined): void {
    if (rootFd === undefined) return;
    const entry = staged.fds.get(rootFd);
    if (!entry || entry.ofd.isClosed || entry.ofd.resource.kind !== "vfs") {
      throw new VfsErrnoError(Errno.EACCES, `Root preopen descriptor ${rootFd} is not open`);
    }
    if ((entry.rights & FD_RIGHT_STAT) === 0n) {
      throw new VfsErrnoError(Errno.EACCES, "Root preopen lacks stat authority");
    }
    const file = entry.ofd.resource.file;
    if (!this.engine.isRootDirectory(file.mountId, file.inode)) {
      throw new VfsErrnoError(Errno.EACCES, "Root preopen does not name the filesystem root");
    }
  }

  private async applyStageFchdir(
    staged: KernelProcessState,
    action: Extract<StageFileAction, { readonly kind: "fchdir" }>,
  ): Promise<void> {
    const entry = staged.fds.get(action.fd);
    if (!entry || entry.ofd.isClosed) {
      throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${action.fd}`);
    }
    if (entry.ofd.resource.kind !== "vfs") {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${action.fd} is not a directory`);
    }
    this.requireStageRootAuthority(staged, action.rootFd);
    await this.fchdir(staged.pid, action.fd);
  }

  /** Reconstruct `pid`'s live retained cwd, or return `null` when unlinked/unreconstructible. */
  async reconstructCwd(pid: number): Promise<string | null> {
    const proc = this.requireProcess(pid);
    return (await this.reconstructStagedCwd(proc)) ?? null;
  }

  private async reconstructStagedCwd(staged: KernelProcessState): Promise<string | undefined> {
    if (!staged.cwdRef) return "/";
    try {
      const bytes = await this.withCwdRef(staged.pid, async (cwd) => {
        if (!cwd) return new Uint8Array(ROOT_BYTES);
        return this.engine.reconstructRetainedDirPath(cwd, staged.caller);
      });
      return utf8Decoder.decode(bytes);
    } catch (err) {
      if (err instanceof VfsErrnoError || err instanceof TypeError) return undefined;
      throw err;
    }
  }

  private async applyStageOpen(
    staged: KernelProcessState,
    action: Extract<StageFileAction, { readonly kind: "open" }>,
    runState: StageRunState,
  ): Promise<void> {
    if (
      !Number.isInteger(action.targetFd) ||
      action.targetFd < 0 ||
      action.targetFd >= MAX_OPEN_FDS_PER_PROCESS
    ) {
      throw new VfsErrnoError(Errno.EBADF, `Invalid target descriptor ${action.targetFd}`);
    }
    this.requireStageRootAuthority(staged, action.rootFd);
    const requestedRights = action.rights ?? openRightsForAccess(action.options.access);
    const defaultWasi = openRequestedWasiRights(
      action.options.access,
      RIGHTS_ALL | RIGHTS_SET_MODE,
    );
    const wasiRightsBase = action.wasiRightsBase ?? defaultWasi.base;
    const wasiRightsInheriting = action.wasiRightsInheriting ?? defaultWasi.inheriting;
    let ofd: CanonicalOfd;
    let rights = requestedRights;
    let retain = false;
    let finalWasiRights: AliasRightsPair | undefined;
    if (action.rootFd !== undefined) {
      const opened = await this.withCwdRef(staged.pid, (cwd) =>
        openInStagedNamespace(
          {
            engine: this.engine,
            caller: staged.caller,
            cwd,
            fds: staged.fds,
            guestFds: runState.guestFds,
            virtualOfds: runState.virtualOfds,
            hasMachineId: runState.hasMachineId,
            pinRegistry: this.pinRegistry,
            onLastFdClosed: this.onLastFdClosed,
            onLastRef: this.onLastRef,
          },
          {
            path: action.path,
            options: action.options,
            nonBlock: action.nonBlock,
            rights: requestedRights,
            wasiRightsBase,
            wasiRightsInheriting,
          },
        ),
      );
      ofd = opened.ofd;
      rights = opened.rights;
      retain = opened.retain;
      finalWasiRights = { base: opened.wasiRightsBase, inheriting: opened.wasiRightsInheriting };
    } else {
      const file = await this.withCwdRef(staged.pid, (cwd) =>
        this.engine.openPath(encodeBytePath(action.path), action.options, staged.caller, cwd),
      );
      ofd = new CanonicalOfd(
        { kind: "vfs", file },
        {
          label: action.path,
          nonBlock: action.nonBlock,
          pinRegistry: this.pinRegistry,
          onLastFdClosed: this.onLastFdClosed,
          onLastRef: this.onLastRef,
        },
      );
    }
    try {
      if (!staged.alive) {
        throw new VfsErrnoError(Errno.ESRCH, `Staged process ${staged.pid} retired during open`);
      }
      await staged.fds.installAt(action.targetFd, ofd, {
        cloexec: action.cloexec,
        rights,
        retain,
      });
      if (finalWasiRights) runState.wasiRightsByKfd.set(action.targetFd, finalWasiRights);
      else runState.wasiRightsByKfd.delete(action.targetFd);
      if (action.guestFd !== undefined) {
        const guestRights = finalWasiRights ?? { base: wasiRightsBase, inheriting: 0n };
        runState.guestFds.set(action.guestFd, {
          guestFd: action.guestFd,
          flags: StageGuestFdFlag.IS_VFS,
          ref: action.targetFd,
          rightsBase: guestRights.base,
          rightsInheriting: guestRights.inheriting,
        });
      }
    } catch (err) {
      if (!retain) await ofd.drop().catch(() => {});
      throw err;
    }
  }

  private async installStagePreopens(
    staged: KernelProcessState,
    preopens: readonly StagePreopenSpec[],
  ): Promise<number[]> {
    const fds: number[] = [];
    for (let i = 0; i < preopens.length; i++) {
      const spec = preopens[i]!;
      const file = await this.withCwdRef(staged.pid, (cwd) =>
        this.engine.openPath(
          encodeBytePath(spec.path),
          { access: "read", directory: true },
          staged.caller,
          cwd,
        ),
      );
      const ofd = new CanonicalOfd(
        { kind: "vfs", file },
        {
          label: spec.path,
          pinRegistry: this.pinRegistry,
          onLastFdClosed: this.onLastFdClosed,
          onLastRef: this.onLastRef,
        },
      );
      try {
        if (!staged.alive) {
          throw new VfsErrnoError(
            Errno.ESRCH,
            `Staged process ${staged.pid} retired during preopen install`,
          );
        }
        const fd = staged.fds.install(ofd, {
          minFd: spec.minFd ?? 3,
          cloexec: false,
          rights: spec.rights,
        });
        fds.push(fd);
      } catch (err) {
        await ofd.drop().catch(() => {});
        throw err;
      }
    }
    return fds;
  }

  /**
   * Enter Phase 1 fork child mode (I7/I13): snapshot `parent -> child` with a fresh `taskPid`,
   * temporarily detach `parent.fds`'s `slotTableSab` and attach it in place to `child.fds`
   * (zero extra SAB allocation), and tag `child` with `authorityTag` so owner-loss fences sweep it.
   */
  enterForkChild(
    parentPid: number,
    parentIncarnation: bigint,
    childPid: number,
    childTaskPid: number,
    authorityTag: number,
  ): EnterForkChildResult {
    const parent = this.requireProcess(parentPid, parentIncarnation);
    this.assertUnusedPid(childPid);
    this.assertPidAvailable(childPid);
    const childFds = parent.fds.cloneForFork(childPid, { lockOwnerPid: childTaskPid });
    const childCwd = parent.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined;
    let child: KernelProcessState;
    try {
      child = this.createStaged(
        {
          pid: childPid,
          taskPid: childTaskPid,
          ppid: parentPid,
          caller: parent.caller,
          comm: parent.comm,
          exePath: parent.exePath,
          cwdRef: childCwd,
          ...this.membership(parent),
        },
        childFds,
      );
      child.cmdline = new Uint8Array(parent.cmdline);
      child.pendingPort = authorityTag;
    } catch (err) {
      if (childCwd) void this.engine.releaseRetainedDirectory(childCwd).catch(() => {});
      void childFds.retireContext().catch(() => {});
      throw err;
    }
    const { writer } = parent.fds.detachSlotTable();
    if (writer) {
      try {
        child.fds.attachSlotTableInPlace(writer);
      } catch (err) {
        parent.fds.reattachSlotTable(writer, new Set());
        void this.retireContext(child.pid).catch(() => {});
        throw err;
      }
    }
    this.forkChildren.set(child.contextKey, {
      parentContextKey: parent.contextKey,
      childContextKey: child.contextKey,
      childPid: child.pid,
      authorityTag,
      borrowedSlotTable: writer,
    });
    return {
      parentContextKey: parent.contextKey,
      childContextKey: child.contextKey,
      childPid: child.pid,
      childIncarnation: child.incarnation,
    };
  }

  /**
   * Idempotently exit Phase 1 fork child mode by monotonic `childContextKey` (I7/I13):
   * detaches the borrowed `slotTableSab` from `child.fds`, reattaches & re-hydrates it on
   * `parent.fds` (if alive), invokes `beforeRetire` so the dispatcher rebinds the parent lane
   * before `onProcessExit` fires, and retires or exits `child`.
   */
  exitForkChild(
    childContextKey: bigint,
    mode: "exit" | "exec-commit",
    beforeRetire?: (parentContextKey: bigint) => void,
  ): Promise<void> {
    const record = this.forkChildren.get(childContextKey);
    if (!record) {
      return this.retiringByKey.get(childContextKey) ?? Promise.resolve();
    }
    this.forkChildren.delete(childContextKey);
    const child = this.contextsByKey.get(childContextKey);
    if (child) {
      const { writer, dirtySlots } = child.fds.detachSlotTable();
      const slotTable = writer ?? record.borrowedSlotTable;
      const parent = this.getByContextKey(record.parentContextKey);
      if (slotTable && parent) {
        parent.fds.reattachSlotTable(slotTable, dirtySlots);
      } else {
        slotTable?.clearAll();
      }
    }
    beforeRetire?.(record.parentContextKey);
    if (!child) {
      return this.retiringByKey.get(childContextKey) ?? Promise.resolve();
    }
    if (mode === "exec-commit") {
      this.retired.add(child.pid);
      this.retiredContexts.add(child.pid);
      return this.startRelease(child, "retire", { releaseCloexecLocks: true });
    }
    return this.exitProcess(child.pid);
  }

  /** List active Phase 1 fork child context keys tagged with `authorityTag` (for `fenceSpawnLane`). */
  listForkChildrenByAuthority(authorityTag: number): readonly bigint[] {
    const keys: bigint[] = [];
    for (const record of this.forkChildren.values()) {
      if (record.authorityTag === authorityTag) keys.push(record.childContextKey);
    }
    return keys;
  }

  /** List active Phase 1 fork child context keys parented by `parentContextKey`. */
  listForkChildrenByParent(parentContextKey: bigint): readonly bigint[] {
    const keys: bigint[] = [];
    for (const record of this.forkChildren.values()) {
      if (record.parentContextKey === parentContextKey) keys.push(record.childContextKey);
    }
    return keys;
  }

  /**
   * Make a live staged record visible. A record that already exited stays gone. If its session
   * lost the terminal while it was staged, it joins without one.
   */
  publishProcess(pid: number): void {
    const proc = this.processes.get(pid);
    if (!proc?.alive || !proc.staged) return;
    proc.staged = false;
    proc.fds.commitStaged();
    adjustCount(this.publishedSidCounts, proc.sid, 1);
    if (this.sessionCtty.get(proc.sid) !== proc.cttyPtyId) proc.cttyPtyId = undefined;
  }

  /**
   * Exit every record still pending under `port` and join its release, including an exit that
   * another request already started, so no caller sees the port clean while an OFD drops.
   */
  async reapPending(port: number): Promise<void> {
    // Each exit registers its release; one sweep then joins every release under the port.
    for (const proc of this.processes.values()) {
      if (proc.alive && proc.pendingPort === port) void this.exitProcess(proc.pid);
    }
    const releases: Promise<void>[] = [];
    for (const [proc, released] of this.exiting) {
      if (proc.pendingPort === port) releases.push(released);
    }
    await Promise.all(releases);
  }

  ensureProcess(caller: CallerContext): KernelProcessState {
    const existing = this.processes.get(caller.pid);
    if (!existing) this.assertUnusedPid(caller.pid);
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

  getByContextKey(key: bigint): KernelProcessState | undefined {
    const proc = this.contextsByKey.get(key);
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

  /**
   * Replace a process's credentials. The file-creation mask is process state, not a
   * credential, so it keeps the process's live value.
   */
  setCaller(pid: number, caller: CallerContext): void {
    const proc = this.requireProcess(pid);
    proc.caller = { ...cloneCaller(caller, pid), umask: proc.caller.umask };
  }

  /**
   * POSIX `umask`: the one live file-creation mask of a process, shared by its threads, applied
   * by every create, inherited by a spawned child and kept by exec. Returns the previous mask.
   */
  exchangeUmask(pid: number, mask: number): number {
    const proc = this.requireProcess(pid);
    const previous = proc.caller.umask;
    proc.caller = { ...proc.caller, umask: mask & 0o777 };
    return previous;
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

  /** Set PTY foreground process group (POSIX `TIOCSPGRP`) verifying session & published group membership. */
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
      if (groupVisible(candidate) && candidate.sid === pair.sessionId && candidate.pgid === pgid) {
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

  /** Acquire `ptyHandle` as `pid`'s controlling terminal on slave open unless `noCtty` is set. */
  maybeAcquireControllingTerminal(pid: number, ptyHandle: unknown, noCtty: boolean): void {
    if (noCtty) return;
    if (!(ptyHandle instanceof KernelPtyEndpoint) || ptyHandle.role !== "slave") return;
    const proc = this.getProcess(pid);
    if (
      proc &&
      proc.cttyPtyId === undefined &&
      proc.pid === proc.sid &&
      ptyHandle.pair.sessionId === 0
    ) {
      this.setControllingTerminal(pid, ptyHandle.id);
    }
  }

  /** Pin the live `cwdRef` for a process pid or staged context key across an async callback. */
  withCwdRefForContext<T>(
    cwdContext: ExecutableCwdContext,
    fn: (cwd: RetainedDirRef | undefined) => Promise<T>,
  ): Promise<T> {
    if ("contextKey" in cwdContext) {
      const proc = this.getByContextKey(cwdContext.contextKey);
      if (!proc) {
        return Promise.reject(
          new VfsErrnoError(Errno.ESRCH, `Context ${cwdContext.contextKey} is not active`),
        );
      }
      return this.withCwdRef(proc.pid, fn);
    }
    return this.withCwdRef(cwdContext.pid, fn);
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
    const { previousRef } = await this.swapCwd(pid, path);
    await this.releaseCwdSnapshot(previousRef);
  }

  /**
   * Atomically swap `pid`'s cwd to `path` after validating directory permissions via
   * `retainDirectory`, transferring ownership of the displaced `previousRef` and returning
   * `(contextKey, appliedGeneration)` with no await window after the swap.
   */
  async swapCwd(
    pid: number,
    path: BytePath,
  ): Promise<{
    readonly contextKey: bigint;
    readonly previousRef: RetainedDirRef | undefined;
    readonly appliedGeneration: number;
  }> {
    const proc = this.requireProcess(pid);
    const raw = encodeBytePath(path);
    const nextRef = await this.withCwdRef(pid, (cwd) =>
      this.engine.retainDirectory(raw, proc.caller, cwd),
    );
    if (!proc.alive) {
      await this.engine.releaseRetainedDirectory(nextRef);
      throw new VfsErrnoError(Errno.ESRCH, `Process ${pid} exited during chdir`);
    }
    const previousRef = proc.cwdRef;
    proc.cwdRef = nextRef;
    const appliedGeneration = ++proc.cwdGeneration;
    return { contextKey: proc.contextKey, previousRef, appliedGeneration };
  }

  /**
   * Internal root reset (bypasses directory search checks because `"/"` is the default root state),
   * transferring ownership of the displaced `previousRef` and returning `(contextKey, appliedGeneration)`.
   */
  swapCwdToRoot(pid: number): {
    readonly contextKey: bigint;
    readonly previousRef: RetainedDirRef | undefined;
    readonly appliedGeneration: number;
  } {
    const proc = this.requireProcess(pid);
    const previousRef = proc.cwdRef;
    proc.cwdRef = undefined;
    const appliedGeneration = ++proc.cwdGeneration;
    return { contextKey: proc.contextKey, previousRef, appliedGeneration };
  }

  /** Change process current working directory to the directory referenced by `dirFd`. */
  async fchdir(pid: number, dirFd: number): Promise<void> {
    const proc = this.requireProcess(pid);
    const entry = proc.fds.get(dirFd);
    if (!entry || entry.ofd.isClosed) {
      throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${dirFd}`);
    }
    if (entry.ofd.resource.kind !== "vfs") {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${dirFd} is not a directory`);
    }
    const file = entry.ofd.resource.file;
    entry.ofd.pinIo();
    let nextRef: RetainedDirRef;
    try {
      nextRef = await this.engine.retainDirectory(DOT_BYTES, proc.caller, {
        mountId: file.mountId,
        dirIno: file.inode,
      });
    } finally {
      await entry.ofd.unpinIo();
    }
    if (!proc.alive) {
      await this.engine.releaseRetainedDirectory(nextRef);
      throw new VfsErrnoError(Errno.ESRCH, `Process ${pid} exited during fchdir`);
    }
    const prevRef = proc.cwdRef;
    proc.cwdRef = nextRef;
    proc.cwdGeneration++;
    await this.releaseCwdSnapshot(prevRef);
  }

  /** Reset process working directory back to the namespace root (`/`), releasing any retained dir. */
  async resetCwdToRoot(pid: number): Promise<void> {
    const { previousRef } = this.swapCwdToRoot(pid);
    await this.releaseCwdSnapshot(previousRef);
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
    for (const listener of this.signalListeners) listener(pid, signal);
    for (const set of Array.from(proc.threadCancels.values())) {
      for (const cancel of Array.from(set)) cancel();
    }
  }

  /** Deliver a signal (e.g. PTY `SIGINT`/`SIGQUIT`/`SIGTSTP`/`SIGWINCH`) to published members of `pgid` (optionally scoped to `requiredSid`). */
  deliverSignalToGroup(pgid: number, signal: number, requiredSid?: number): number {
    let delivered = 0;
    for (const proc of this.processes.values()) {
      if (!groupVisible(proc) || proc.pgid !== pgid) continue;
      if (requiredSid !== undefined && proc.sid !== requiredSid) continue;
      this.deliverSignal(proc.pid, signal);
      delivered++;
    }
    return delivered;
  }

  /**
   * K7 `fork()`: atomically reserve child identity, snapshot & retain shared OFDs and `cwdRef`
   * synchronously before yielding (POSIX record locks are NOT inherited).
   */
  async forkProcess(
    parentPid: number,
    childPid: number,
    taskPid?: number,
  ): Promise<KernelProcessState> {
    const parent = this.requireProcess(parentPid);
    this.assertPidAvailable(childPid);
    const childTaskPid = taskPid ?? childPid;
    const childCaller = cloneCaller(parent.caller, childPid);
    const childCwd = parent.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined;
    try {
      const childFds = parent.fds.cloneForFork(childPid, { lockOwnerPid: childTaskPid });
      const child: KernelProcessState = {
        contextKey: this.nextContextKey++,
        pid: childPid,
        taskPid: childTaskPid,
        ppid: parentPid,
        incarnation: this.nextIncarnation++,
        pgid: parent.pgid,
        sid: parent.sid,
        generation: this.nextGeneration++,
        comm: parent.comm,
        cmdline: new Uint8Array(parent.cmdline),
        exePath: new Uint8Array(parent.exePath),
        caller: childCaller,
        cwdRef: childCwd,
        cwdGeneration: 0,
        cttyPtyId: parent.cttyPtyId,
        fds: childFds,
        threadCancels: new Map(),
        alive: true,
      };
      return this.commitChild(child);
    } catch (err) {
      if (childCwd) await this.engine.releaseRetainedDirectory(childCwd).catch(() => {});
      throw err;
    }
  }

  /**
   * Stage an exec successor context with a fresh `contextKey` sharing `oldPid`'s `taskPid`,
   * cloned `cwdRef` and `caller`, and every non-`FD_CLOEXEC` descriptor across all kinds (I5).
   */
  stageExecSuccessor(
    oldPid: number,
    newPid: number,
    opts?: { readonly slotTable?: SharedSlotTableWriter },
  ): KernelProcessState {
    const prev = this.requireProcess(oldPid);
    this.assertUnusedPid(newPid);
    this.assertPidAvailable(newPid);
    const nextFds = prev.fds.cloneForExec(newPid, prev.taskPid, opts?.slotTable);
    const nextCwd = prev.cwdRef ? this.engine.cloneRetainedDirectory(prev.cwdRef) : undefined;
    try {
      const successor = this.createStaged(
        {
          pid: newPid,
          taskPid: prev.taskPid,
          ppid: prev.ppid,
          pgid: prev.pgid,
          sid: prev.sid,
          caller: prev.caller,
          comm: prev.comm,
          exePath: prev.exePath,
          cttyPtyId: prev.cttyPtyId,
          cwdRef: nextCwd,
          slotTable: opts?.slotTable,
        },
        nextFds,
      );
      successor.cmdline = new Uint8Array(prev.cmdline);
      return successor;
    } catch (err) {
      if (nextCwd) void this.engine.releaseRetainedDirectory(nextCwd).catch(() => {});
      void nextFds.retireContext().catch(() => {});
      throw err;
    }
  }

  /**
   * Retire a superseded context (exec predecessor on commit, or staged successor on rollback):
   * fences the old identity immediately, keeps a joinable tombstone while OFDs drain, releases
   * `FD_CLOEXEC` POSIX record locks when retiring an active predecessor, and preserves `taskPid`'s
   * inherited locks (I5).
   */
  retireContext(pid: number): Promise<void> {
    this.retired.add(pid);
    this.retiredContexts.add(pid);
    const proc = this.processes.get(pid);
    if (!proc) return Promise.resolve();
    return this.startRelease(proc, "retire");
  }

  /** Retire or join an in-flight retirement by monotonic `contextKey`. */
  retireContextByKey(contextKey: bigint): Promise<void> {
    const proc = this.contextsByKey.get(contextKey);
    if (proc) return this.retireContext(proc.pid);
    return this.retiringByKey.get(contextKey) ?? Promise.resolve();
  }

  /**
   * K7 `exec()`: detach every `FD_CLOEXEC` descriptor, bump the `procfs` generation and swap
   * process metadata synchronously BEFORE any `await`, then release the detached descriptors.
   */
  async execProcess(
    pid: number,
    next: {
      readonly comm: string;
      readonly cmdline: readonly string[];
      readonly exePath: BytePath;
    },
  ): Promise<void> {
    const proc = this.requireProcess(pid);
    // Validate & encode all incoming metadata BEFORE mutating FDs or process state!
    const nextCmdline = encodeCmdline(next.cmdline);
    const nextExePath = encodeBytePath(next.exePath);
    const detached = proc.fds.detachCloexec();
    proc.generation = this.nextGeneration++;
    proc.comm = next.comm;
    proc.cmdline = nextCmdline;
    proc.exePath = nextExePath;
    await proc.fds.releaseDetachedEntries(detached);
  }

  /** Release a retained cwd ref returned by `swapCwd`. */
  async releaseCwdSnapshot(ref: RetainedDirRef | undefined): Promise<void> {
    if (ref) await this.engine.releaseRetainedDirectory(ref).catch(() => {});
  }

  /**
   * Restore `pid`'s `cwdRef` to `nextRef` only if `pid` still names the same process incarnation
   * (`expectedContextKey`) and its cwd generation still matches `expectedGeneration`.
   * Always releases whichever ref is not installed.
   */
  async restoreCwdRefIfMatch(
    pid: number,
    expectedContextKey: bigint,
    expectedGeneration: number,
    nextRef: RetainedDirRef | undefined,
  ): Promise<boolean> {
    const proc = this.processes.get(pid);
    if (
      !proc ||
      !proc.alive ||
      proc.contextKey !== expectedContextKey ||
      proc.cwdGeneration !== expectedGeneration
    ) {
      await this.releaseCwdSnapshot(nextRef);
      return false;
    }
    const prevRef = proc.cwdRef;
    proc.cwdRef = nextRef;
    proc.cwdGeneration++;
    await this.releaseCwdSnapshot(prevRef);
    return true;
  }

  /**
   * Roll back a process record created speculatively (for example during `initProcessCwd` before
   * root admission committed) without tombstoning `pid`, guarded by `(contextKey, cwdGeneration)`
   * so PID reuse or later cwd updates are never affected.
   */
  async discardUnattachedProcess(
    pid: number,
    expectedContextKey: bigint,
    expectedGeneration: number,
  ): Promise<boolean> {
    const proc = this.processes.get(pid);
    if (
      !proc ||
      !proc.alive ||
      proc.contextKey !== expectedContextKey ||
      proc.cwdGeneration !== expectedGeneration
    ) {
      return false;
    }
    proc.alive = false;
    this.processes.delete(pid);
    this.contextsByKey.delete(proc.contextKey);
    for (const listener of Array.from(this.contextReleaseListeners)) {
      listener(proc.contextKey);
    }
    adjustCount(this.liveTaskCounts, proc.taskPid, -1);
    this.decrementLiveGroupCounts(proc.sid, proc.pgid);
    if (!proc.staged) adjustCount(this.publishedSidCounts, proc.sid, -1);
    const cwdRef = proc.cwdRef;
    proc.cwdRef = undefined;
    await this.releaseCwdSnapshot(cwdRef);
    return true;
  }

  /**
   * K6 process exit: mark exited, release ALL PID-scoped POSIX locks, detach FDs,
   * and release session controlling-terminal ownership when the last
   * published session member exits — all synchronously BEFORE yielding or admitting PID/SID reuse.
   */
  exitProcess(pid: number): Promise<void> {
    const proc = this.processes.get(pid);
    if (!proc) {
      this.retired.add(pid);
      return Promise.resolve();
    }
    return this.startRelease(proc, "exit");
  }

  /** Register the teardown promise before running synchronous release hooks so listeners join it. */
  private startRelease(
    proc: KernelProcessState,
    mode: "exit" | "retire",
    options?: { readonly releaseCloexecLocks?: boolean },
  ): Promise<void> {
    const pending = this.exiting.get(proc);
    if (pending || !proc.alive) return pending ?? Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const tracked = promise.finally(() => {
      this.exiting.delete(proc);
      if (this.retiringByKey.get(proc.contextKey) === tracked) {
        this.retiringByKey.delete(proc.contextKey);
      }
    });
    this.exiting.set(proc, tracked);
    this.retiringByKey.set(proc.contextKey, tracked);
    void this.release(proc, mode, options).then(resolve, reject);
    return tracked;
  }

  private async release(
    proc: KernelProcessState,
    mode: "exit" | "retire",
    options?: { readonly releaseCloexecLocks?: boolean },
  ): Promise<void> {
    const pid = proc.pid;
    proc.alive = false;
    this.contextsByKey.delete(proc.contextKey);
    for (const listener of Array.from(this.contextReleaseListeners)) {
      listener(proc.contextKey);
    }
    adjustCount(this.liveTaskCounts, proc.taskPid, -1);
    const isLastLiveForTask = !this.liveTaskCounts.has(proc.taskPid);
    this.decrementLiveGroupCounts(proc.sid, proc.pgid);
    if (!proc.staged) adjustCount(this.publishedSidCounts, proc.sid, -1);
    const releaseCloexecLocks = options?.releaseCloexecLocks ?? !proc.staged;
    const detachedFds =
      mode === "exit" || isLastLiveForTask
        ? proc.fds.detachAllForExit({ releaseTaskLocks: isLastLiveForTask })
        : proc.fds.detachAllForContextRetire({ releaseCloexecLocks });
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
    if (cwdRef) await this.engine.releaseRetainedDirectory(cwdRef).catch(() => {});
    for (const entry of detachedFds) {
      await entry.ofd.drop();
    }
    const orphanForkChildren = this.listForkChildrenByParent(proc.contextKey);
    for (let i = 0; i < orphanForkChildren.length; i++) {
      await this.exitForkChild(orphanForkChildren[i]!, "exit").catch(() => {});
    }
  }

  async exitAll(): Promise<void> {
    const exits = Array.from(this.processes.keys(), (pid) => this.exitProcess(pid));
    await Promise.all(exits.concat(Array.from(this.exiting.values())));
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
          if (proc.alive && !proc.staged) pids.push(proc.pid);
        }
        return pids;
      },
      getProcess: (pid: number): ProcfsProcessSnapshot | undefined => {
        const proc = this.processes.get(pid);
        if (!proc || !proc.alive || proc.staged) return undefined;
        return {
          pid: proc.pid,
          ppid: proc.ppid,
          uid: proc.caller.uid,
          gid: proc.caller.gid,
          comm: proc.comm,
          cmdline: proc.cmdline,
          exePath: proc.exePath,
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

  /** Publish a fully built record: shared by create, fork and spawn. */
  private commitChild(proc: KernelProcessState): KernelProcessState {
    this.processes.set(proc.pid, proc);
    this.contextsByKey.set(proc.contextKey, proc);
    adjustCount(this.liveTaskCounts, proc.taskPid, 1);
    this.incrementLiveGroupCounts(proc.sid, proc.pgid);
    if (!proc.staged) adjustCount(this.publishedSidCounts, proc.sid, 1);
    return proc;
  }

  /** A successor pid is fresh: never retired, and no record for it, not even a tombstone. */
  private assertUnusedPid(pid: number): void {
    if (this.retired.has(pid) || this.processes.has(pid))
      throw new VfsErrnoError(Errno.EEXIST, `Process ${pid} already exists`);
  }

  /** Enforce O(1) POSIX PID/PGID/SID reservation: a PID cannot be reused while live, referenced, or context-retired. */
  private assertPidAvailable(pid: number): void {
    if (this.retiredContexts.has(pid)) {
      throw new VfsErrnoError(Errno.EEXIST, `Context PID ${pid} has been retired`);
    }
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
    if (ptyId === undefined || this.publishedSidCounts.has(sid)) return;
    // Only staged members can remain, and they still cache the terminal: drop it as master
    // hangup does. With no live member left, no record caches it.
    if (this.liveSidCounts.has(sid)) this.clearControllingTerminalForSession(ptyId, sid);
    else this.sessionCtty.delete(sid);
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
