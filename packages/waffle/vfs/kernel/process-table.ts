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
  allocateDescriptionId,
  FD_RIGHT_STAT,
  MAX_OPEN_FDS_PER_PROCESS,
  ProcessFdTable,
  openRightsForAccess,
  type LastRefDrop,
  OfdResourceKind,
} from "./ofd.js";
import type { FifoPipes, FifoTable } from "./fifo.js";
import type { EndpointHoldHooks } from "./endpoint-holds.js";
import type { PinWordRegistry, SharedSlotTableWriter } from "./slot-table.js";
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
import { OpenAccess } from "../../core/open-access.js";
import { ForkExitMode } from "./fork-exit-mode.js";
import { StageActionKind } from "./stage-action-kind.js";
import { lockOwnerOf, NO_TASK, NO_TASK_BINDING, type TaskBinding } from "./task-binding.js";
export { StageGuestFdFlag, type StageGuestFdSpec, type StageVfsEntry };

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ROOT_BYTES = new Uint8Array([0x2f]);
const DOT_BYTES = new Uint8Array([0x2e]);

export interface KernelProcessState {
  /** The context key: the filesystem kernel's only identity for a context. Never a pid. */
  readonly context: number;
  /** `context` as the bigint the fork, retire and socket requests name it by. */
  readonly contextKey: bigint;
  /** The owner task this context runs for (process identity and lock owner only), or `NO_TASK`. */
  readonly taskPid: number;
  /** The owner task's parent, or `NO_TASK`. */
  readonly parentTaskPid: number;
  readonly incarnation: bigint;
  generation: bigint;
  comm: string;
  cmdline: Uint8Array;
  exePath: Uint8Array;
  caller: CallerContext;
  cwdRef: RetainedDirRef | undefined;
  cwdGeneration: number;
  readonly fds: ProcessFdTable;
  readonly threadCancels: Map<number, Set<() => void>>;
  alive: boolean;
  /** Hidden from procfs until `publishProcess`: a spawn or exec successor that can still fail. */
  staged?: boolean;
  /** Host port whose `spawnFds` created this record; cleared when a lane adopts it. */
  pendingPort?: number;
}

export interface CreateProcessOptions {
  readonly context: number;
  /** Absent: the context runs for no task. */
  readonly task?: TaskBinding;
  /**
   * Who owns the record's POSIX locks. An exec successor passes its source's, so the locks
   * survive the exec whether or not it runs for a task. Absent: `lockOwnerOf(context, task)`.
   */
  readonly lockOwner?: number;
  readonly caller?: CallerContext;
  readonly comm?: string;
  readonly cmdline?: readonly string[];
  readonly exePath?: BytePath;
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
  readonly onContextInherited?: (sourceContext: number, childContext: number) => void;
  readonly onContextRetired?: (context: number) => void;
  /** Hold the endpoints lanes hand over (`EndpointHolds`). */
  readonly endpointHolds?: EndpointHoldHooks;
  /** Where FIFO pipes come from, once a page serves them. */
  readonly fifoPipes?: () => FifoPipes | undefined;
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
  readonly parentContext?: number;
  readonly parentContextKey?: bigint;
  readonly childContext: number;
  /** The new task a spawned child runs for; `sameTask` successors keep their parent's. */
  readonly task?: TaskBinding;
  readonly sameTask?: boolean;
  readonly dropCloexec?: boolean;
  readonly actions?: readonly StageFileAction[];
  readonly preopens?: readonly StagePreopenSpec[];
  /** When set, clone ONLY these parent kernel fds at their original numbers (exact staging). */
  readonly sourceFds?: readonly number[];
  /** `sourceFds` are fds to keep: any kind, and one the parent does not hold is skipped. */
  readonly heldFds?: boolean;
  /** Initial staged guest-fd table for `/dev/fd/N` and `/dev/std*` open-action resolution. */
  readonly guestFds?: readonly StageGuestFdSpec[];
  /** The root has a machine ID, so it serves `/etc/machine-id` (core/synthetic-files.ts). */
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
  /** The child's context, which the parent's lane rebinds to. */
  readonly childContext: number;
  readonly childIncarnation: bigint;
}

interface ForkChildRecord {
  readonly parentContextKey: bigint;
  readonly childContextKey: bigint;
  readonly authorityTag: number;
  readonly borrowedSlotTable: SharedSlotTableWriter | undefined;
}

interface StageRunState {
  readonly guestFds: Map<number, StageGuestFdSpec>;
  readonly virtualOfds: Map<bigint, StagedVirtualOfdMeta>;
  readonly wasiRightsByKfd: Map<number, AliasRightsPair>;
  readonly hasMachineId: boolean;
}

/** A context's caller names the context in `contextKey`, the lane attach key. */
function cloneCaller(caller: CallerContext, context: number): CallerContext {
  return { ...caller, contextKey: context, groups: Array.from(caller.groups ?? []) };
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
 * Authoritative canonical kernel process table for VFS contexts:
 * - multiple thread lanes share ONE `ProcessFdTable`, inode-bound `cwdRef`, and `caller`
 * - signal delivery cancels parked lanes (`EINTR`); `exitProcess` retires incarnation lanes, releases POSIX locks, `cwdRef`, and FDs
 * - `forkProcess` atomically snapshots shared OFDs and `cwdRef` synchronously; `execProcess` applies `FD_CLOEXEC`
 */
export class KernelProcessTable {
  /** Every context by its key. A released record stays as a tombstone until replaced. */
  private readonly processes = new Map<number, KernelProcessState>();
  /**
   * Contexts retired before any record existed, kept like tombstones: a successor's cleanup can
   * reach the kernel before its create-mode attach does, and that late attach must refuse.
   */
  private readonly retired = new Set<number>();
  /** Contexts permanently fenced by `retireContext`; an exited context may be created again. */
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
  /** Live contexts per lock owner: releasing the last live context drops all its locks. */
  private readonly liveLockOwners = new Map<number, number>();
  private readonly signalListeners = new Set<(context: number, signal: number) => void>();
  private readonly exitListeners = new Set<(context: number, incarnation: bigint) => void>();
  private readonly contextReleaseListeners = new Set<(contextKey: bigint) => void>();
  private readonly pinRegistry: PinWordRegistry | undefined;
  private readonly onLastFdClosed: ((drop: LastRefDrop) => void) | undefined;
  private readonly onLastRef: ((drop: LastRefDrop) => void) | undefined;
  private readonly onContextInherited:
    | ((sourceContext: number, childContext: number) => void)
    | undefined;
  private readonly onContextRetired: ((context: number) => void) | undefined;
  private readonly endpointHolds: EndpointHoldHooks | undefined;
  private readonly fifoPipes: (() => FifoPipes | undefined) | undefined;
  /** The FIFOs open now, across every process: loaded on the first FIFO open. */
  private fifoTable: Promise<FifoTable> | undefined;
  private nextIncarnation = 1n;
  private nextGeneration = 1n;

  constructor(
    private readonly engine: VfsEngine,
    options?: KernelProcessTableOptions,
  ) {
    this.pinRegistry = options?.pinRegistry;
    this.onLastFdClosed = options?.onLastFdClosed;
    this.onLastRef = options?.onLastRef;
    this.endpointHolds = options?.endpointHolds;
    this.fifoPipes = options?.fifoPipes;
    this.onContextInherited = options?.onContextInherited;
    this.onContextRetired = options?.onContextRetired;
  }
  /** The FIFOs open now, across every process. The table loads on the first FIFO open. */
  fifos(): Promise<FifoTable> {
    this.fifoTable ??= import("./fifo.js").then(
      ({ FifoTable }) => new FifoTable(() => this.fifoPipes?.(), allocateDescriptionId),
    );
    return this.fifoTable;
  }

  onSignalDelivered(listener: (context: number, signal: number) => void): () => void {
    this.signalListeners.add(listener);
    return () => {
      this.signalListeners.delete(listener);
    };
  }

  onProcessExit(listener: (context: number, incarnation: bigint) => void): () => void {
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
  private createStaged(
    options: CreateProcessOptions,
    fds?: ProcessFdTable,
    sourceContext?: number,
  ): KernelProcessState {
    const proc = this.buildProcess(options, fds);
    proc.staged = true;
    return this.commitChild(proc, sourceContext);
  }

  private buildProcess(options: CreateProcessOptions, fds?: ProcessFdTable): KernelProcessState {
    const { context } = options;
    this.assertContextAvailable(context);
    const task = options.task ?? NO_TASK_BINDING;
    const lockOwner = options.lockOwner ?? lockOwnerOf(context, task.taskPid);
    if (fds && fds.lockOwnerPid !== lockOwner) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `Supplied FD table lock owner ${fds.lockOwnerPid} disagrees with ${lockOwner}`,
      );
    }
    const caller = cloneCaller(options.caller ?? ROOT_CALLER, context);
    const proc: KernelProcessState = {
      context,
      contextKey: BigInt(context),
      taskPid: task.taskPid,
      parentTaskPid: task.parentTaskPid,
      incarnation: this.nextIncarnation++,
      generation: this.nextGeneration++,
      comm: options.comm ?? "waffle-proc",
      cmdline: encodeCmdline(options.cmdline ?? [options.comm ?? "waffle-proc"]),
      exePath: options.exePath ? encodeBytePath(options.exePath) : utf8Encoder.encode("/bin/app"),
      caller,
      cwdRef: options.cwdRef,
      cwdGeneration: 0,
      fds:
        fds ??
        new ProcessFdTable(this.engine.locks, {
          lockOwnerPid: lockOwner,
          slotTable: options.slotTable,
          pinRegistry: options.pinRegistry ?? this.pinRegistry,
          onLastFdClosed: options.onLastFdClosed ?? this.onLastFdClosed,
          onLastRef: options.onLastRef ?? this.onLastRef,
          endpointHolds: this.endpointHolds,
        }),
      threadCancels: new Map(),
      alive: true,
    };
    return proc;
  }

  /**
   * Spawn and exec successors: clone the listed fds of a live source into a new staged record
   * pending under `port`, each at its `targets` entry (`0..n-1` when absent). A spawned child
   * runs for `task`; without one the record is the source's exec successor and keeps its task.
   * Every entry is checked before any is retained, so a refused request retains nothing and
   * leaves no record. Returns the child fds, in request order.
   */
  spawnProcess(
    sourceContext: number,
    childContext: number,
    fds: readonly number[],
    port: number,
    task?: TaskBinding,
    expectedIncarnations?: readonly number[],
    targets?: readonly number[],
  ): number[] {
    const source = this.requireProcess(sourceContext);
    this.assertUnusedContext(childContext);
    this.assertContextAvailable(childContext);
    const lineage = lineageOf(childContext, task, source);
    const table = source.fds.cloneSelected(fds, {
      lockOwnerPid: lineage.lockOwner,
      ...(expectedIncarnations ? { expectedIncarnations } : {}),
      ...(targets ? { targets } : {}),
    });
    const childCwd = source.cwdRef ? this.engine.cloneRetainedDirectory(source.cwdRef) : undefined;
    try {
      const child = this.createStaged(
        { context: childContext, ...lineage, caller: source.caller, cwdRef: childCwd },
        table,
        sourceContext,
      );
      child.pendingPort = port;
      return targets ? targets.slice() : Array.from(fds, (_fd, index) => index);
    } catch (err) {
      if (childCwd) void this.engine.releaseRetainedDirectory(childCwd).catch(() => {});
      void table.closeAll().catch(() => {});
      throw err;
    }
  }

  /**
   * The record a spawned lane attaches to. `adopt` takes a live pending record as it is;
   * `create` makes a staged one only when the context has no record at all, not even a
   * tombstone. A created record runs for `task`, or without one keeps its source's (exec).
   */
  claimSpawned(
    context: number,
    mode: "adopt" | "create",
    sourceContext: number,
    caller: CallerContext,
    task?: TaskBinding,
  ): KernelProcessState {
    const proc = this.processes.get(context);
    if (mode === "adopt") {
      if (proc?.alive && proc.pendingPort !== undefined) return proc;
      throw new VfsErrnoError(Errno.ESRCH, `No such context ${context}`);
    }
    this.assertUnusedContext(context);
    const source = this.processes.get(sourceContext);
    // The child starts with its source's live mask and working directory, as a fork child does.
    const umask = source?.caller.umask ?? caller.umask;
    const childCwd = source?.cwdRef ? this.engine.cloneRetainedDirectory(source.cwdRef) : undefined;
    try {
      return this.createStaged(
        {
          context,
          ...lineageOf(context, task, source),
          caller: { ...caller, umask },
          cwdRef: childCwd,
        },
        undefined,
        sourceContext,
      );
    } catch (err) {
      if (childCwd) void this.engine.releaseRetainedDirectory(childCwd).catch(() => {});
      throw err;
    }
  }

  /**
   * Full context staging (I5/I6): snapshot all descriptors of a live parent (by `parentContextKey`
   * or `parentContext`) and its `cwdRef` into a reversible `staged: true` successor context, apply
   * ordered `posix_spawn` file actions (`open`, `close`, `dup2`, `chdir`, `fchdir`, `closefrom`),
   * drop `FD_CLOEXEC` descriptors before placing implicit runtime-managed preopens in ascending
   * fd order, and leave the parent untouched on failure (zero parent POSIX lock release).
   */
  async stageContext(req: StageContextRequest): Promise<StageContextResult> {
    const parent = this.resolveStageParent(req);
    this.assertUnusedContext(req.childContext);
    this.assertContextAvailable(req.childContext);
    if (req.expectedGrants && req.expectedGrants.length > 0) {
      for (let i = 0; i < req.expectedGrants.length; i++) {
        const grant = req.expectedGrants[i]!;
        const entry = parent.fds.require(grant.fd);
        if (grant.slotIncarnation !== 0 && entry.slotIncarnation !== grant.slotIncarnation) {
          throw new VfsErrnoError(Errno.EBADF, `Descriptor ${grant.fd} slot incarnation mismatch`);
        }
      }
    }
    const lineage = lineageOf(
      req.childContext,
      req.sameTask ? undefined : (req.task ?? NO_TASK_BINDING),
      parent,
    );
    const childFds = cloneStageFds(parent.fds, req, lineage.lockOwner);
    childFds.setStaged(true);
    let childCwd: RetainedDirRef | undefined;
    let staged: KernelProcessState;
    try {
      childCwd = parent.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined;
      staged = this.createStaged(
        {
          context: req.childContext,
          ...lineage,
          caller: parent.caller,
          comm: parent.comm,
          exePath: parent.exePath,
          cwdRef: childCwd,
        },
        childFds,
        parent.context,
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
        throw new VfsErrnoError(
          Errno.ESRCH,
          `Staged process ${staged.context} retired during staging`,
        );
      }
      if (!req.sameTask) staged.fds.setStaged(false);
      return {
        childContextKey: staged.contextKey,
        preopenFds,
        vfsEntries,
        ...(stagedCwd === undefined ? {} : { stagedCwd }),
      };
    } catch (err) {
      await this.retireContext(staged.context).catch(() => {});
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
    if (req.parentContext !== undefined) return this.requireProcess(req.parentContext);
    throw new VfsErrnoError(
      Errno.EINVAL,
      "STAGE_CONTEXT requires parentContext or parentContextKey",
    );
  }

  private async applyStageAction(
    staged: KernelProcessState,
    action: StageFileAction,
    runState: StageRunState,
  ): Promise<void> {
    if (!staged.alive) {
      throw new VfsErrnoError(Errno.ESRCH, `Staged process ${staged.context} is not active`);
    }
    switch (action.kind) {
      case StageActionKind.OPEN:
        await this.applyStageOpen(staged, action, runState);
        return;
      case StageActionKind.CLOSE:
        staged.fds.close(action.fd);
        runState.wasiRightsByKfd.delete(action.fd);
        return;
      case StageActionKind.DUP2: {
        staged.fds.dup2ForSpawn(action.oldFd, action.newFd);
        if (action.oldFd === action.newFd) return;
        const inherited = runState.wasiRightsByKfd.get(action.oldFd);
        if (inherited) runState.wasiRightsByKfd.set(action.newFd, inherited);
        else runState.wasiRightsByKfd.delete(action.newFd);
        return;
      }
      case StageActionKind.CHDIR:
        this.requireStageRootAuthority(staged, action.rootFd);
        await this.chdir(staged.context, action.path);
        return;
      case StageActionKind.FCHDIR:
        await this.applyStageFchdir(staged, action);
        return;
      case StageActionKind.CLOSEFROM:
        staged.fds.closeFrom(action.lowFd);
        deleteKfdRightsFrom(runState.wasiRightsByKfd, action.lowFd);
        return;
      case StageActionKind.GUEST_CLOSE:
        runState.guestFds.delete(action.fd);
        return;
      case StageActionKind.GUEST_DUP2:
        applyGuestDup2(runState.guestFds, action.oldFd, action.newFd, action.kernelFd);
        return;
      case StageActionKind.GUEST_CLOSE_FROM:
        applyGuestCloseFrom(runState.guestFds, action.lowFd);
        return;
    }
  }

  private requireStageRootAuthority(staged: KernelProcessState, rootFd: number | undefined): void {
    if (rootFd === undefined) return;
    const entry = staged.fds.get(rootFd);
    if (!entry || entry.ofd.isClosed || entry.ofd.resource.kind !== OfdResourceKind.VFS) {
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
    if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${action.fd} is not a directory`);
    }
    this.requireStageRootAuthority(staged, action.rootFd);
    await this.fchdir(staged.context, action.fd);
  }

  /** Reconstruct `context`'s live retained cwd, or return `null` when unlinked/unreconstructible. */
  async reconstructCwd(context: number): Promise<string | null> {
    const proc = this.requireProcess(context);
    return (await this.reconstructStagedCwd(proc)) ?? null;
  }

  private async reconstructStagedCwd(staged: KernelProcessState): Promise<string | undefined> {
    if (!staged.cwdRef) return "/";
    try {
      const bytes = await this.withCwdRef(staged.context, async (cwd) => {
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
      const opened = await this.withCwdRef(staged.context, (cwd) =>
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
      const file = await this.withCwdRef(staged.context, (cwd) =>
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
        throw new VfsErrnoError(
          Errno.ESRCH,
          `Staged process ${staged.context} retired during open`,
        );
      }
      staged.fds.installAt(action.targetFd, ofd, {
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
      const file = await this.withCwdRef(staged.context, (cwd) =>
        this.engine.openPath(
          encodeBytePath(spec.path),
          { access: OpenAccess.READ, directory: true },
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
            `Staged process ${staged.context} retired during preopen install`,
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
    parentContext: number,
    parentIncarnation: bigint,
    childContext: number,
    childTaskPid: number,
    authorityTag: number,
  ): EnterForkChildResult {
    const parent = this.requireProcess(parentContext, parentIncarnation);
    this.assertUnusedContext(childContext);
    this.assertContextAvailable(childContext);
    const childFds = parent.fds.cloneForFork({
      lockOwnerPid: lockOwnerOf(childContext, childTaskPid),
      keepReservations: true,
      keepRuntimeBand: true,
    });
    const childCwd = parent.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined;
    let child: KernelProcessState;
    try {
      child = this.createStaged(
        {
          context: childContext,
          task: { taskPid: childTaskPid, parentTaskPid: parent.taskPid },
          caller: parent.caller,
          comm: parent.comm,
          exePath: parent.exePath,
          cwdRef: childCwd,
        },
        childFds,
        parentContext,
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
        void this.retireContext(child.context).catch(() => {});
        throw err;
      }
    }
    this.forkChildren.set(child.contextKey, {
      parentContextKey: parent.contextKey,
      childContextKey: child.contextKey,
      authorityTag,
      borrowedSlotTable: writer,
    });
    return {
      parentContextKey: parent.contextKey,
      childContextKey: child.contextKey,
      childContext: child.context,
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
    mode: ForkExitMode,
    beforeRetire?: (parentContextKey: bigint) => void,
  ): Promise<void> {
    const record = this.forkChildren.get(childContextKey);
    if (!record) {
      return this.retiringByKey.get(childContextKey) ?? Promise.resolve();
    }
    this.forkChildren.delete(childContextKey);
    const child = this.getByContextKey(childContextKey);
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
      this.onContextRetired?.(contextOfKey(childContextKey));
      return this.retiringByKey.get(childContextKey) ?? Promise.resolve();
    }
    if (mode === ForkExitMode.EXEC_COMMIT) {
      this.retired.add(child.context);
      this.retiredContexts.add(child.context);
      return this.startRelease(child, "retire", { releaseCloexecLocks: true });
    }
    return this.exitProcess(child.context);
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

  /** Make a live staged record visible. A record that already exited stays gone. */
  publishProcess(context: number): void {
    const proc = this.processes.get(context);
    if (!proc?.alive || !proc.staged) return;
    proc.staged = false;
    proc.fds.commitStaged();
  }

  /**
   * Exit every record still pending under `port` and join its release, including an exit that
   * another request already started, so no caller sees the port clean while an OFD drops.
   */
  async reapPending(port: number): Promise<void> {
    // Each exit registers its release; one sweep then joins every release under the port.
    for (const proc of this.processes.values()) {
      if (proc.alive && proc.pendingPort === port) void this.exitProcess(proc.context);
    }
    const releases: Promise<void>[] = [];
    for (const [proc, released] of this.exiting) {
      if (proc.pendingPort === port) releases.push(released);
    }
    await Promise.all(releases);
  }

  ensureProcess(caller: CallerContext): KernelProcessState {
    const existing = this.processes.get(caller.contextKey);
    if (!existing) this.assertUnusedContext(caller.contextKey);
    if (existing) {
      if (!existing.alive) {
        throw new VfsErrnoError(Errno.EBADF, `Process ${caller.contextKey} has already exited`);
      }
      return existing;
    }
    return this.createProcess({ context: caller.contextKey, caller });
  }

  getProcess(context: number): KernelProcessState | undefined {
    const proc = this.processes.get(context);
    return proc?.alive ? proc : undefined;
  }

  getByContextKey(key: bigint): KernelProcessState | undefined {
    return this.getProcess(contextOfKey(key));
  }

  isIncarnationAlive(context: number, incarnation: bigint): boolean {
    const proc = this.processes.get(context);
    return proc !== undefined && proc.alive && proc.incarnation === incarnation;
  }

  /** True once `context` has been exited or context-retired (excludes discarded unattached records). */
  isRetired(context: number): boolean {
    if (this.retired.has(context) || this.retiredContexts.has(context)) return true;
    const proc = this.processes.get(context);
    return proc !== undefined && !proc.alive;
  }

  requireProcess(context: number, expectedIncarnation?: bigint): KernelProcessState {
    const proc = this.processes.get(context);
    if (!proc || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, `Context ${context} is not active`);
    }
    if (expectedIncarnation !== undefined && proc.incarnation !== expectedIncarnation) {
      throw new VfsErrnoError(Errno.ESRCH, `Context ${context} incarnation expired`);
    }
    return proc;
  }

  /**
   * Replace a process's credentials. The file-creation mask is process state, not a
   * credential, so it keeps the process's live value.
   */
  setCaller(context: number, caller: CallerContext): void {
    const proc = this.requireProcess(context);
    proc.caller = { ...cloneCaller(caller, context), umask: proc.caller.umask };
  }

  /**
   * POSIX `umask`: the one live file-creation mask of a process, shared by its threads, applied
   * by every create, inherited by a spawned child and kept by exec. Returns the previous mask.
   */
  exchangeUmask(context: number, mask: number): number {
    const proc = this.requireProcess(context);
    const previous = proc.caller.umask;
    proc.caller = { ...proc.caller, umask: mask & 0o777 };
    return previous;
  }

  /** Pin the live `cwdRef` for a process context, staged context key, or active fork child across an async callback. */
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
      return this.withCwdRef(proc.context, fn);
    }
    if ("forkParentContext" in cwdContext) {
      const parent = this.getProcess(cwdContext.forkParentContext);
      if (!parent) {
        return Promise.reject(
          new VfsErrnoError(
            Errno.ESRCH,
            `Parent context ${cwdContext.forkParentContext} is not active`,
          ),
        );
      }
      const child = this.activeForkChildForParent(parent.contextKey);
      if (!child) {
        return Promise.reject(
          new VfsErrnoError(
            Errno.ESRCH,
            `Context ${cwdContext.forkParentContext} has no active fork child`,
          ),
        );
      }
      return this.withCwdRef(child.context, fn);
    }
    return this.withCwdRef(cwdContext.context, fn);
  }

  /** The fork child borrowing `parentContextKey`'s lane; a parent has at most one. */
  private activeForkChildForParent(parentContextKey: bigint): KernelProcessState | undefined {
    for (const record of this.forkChildren.values()) {
      if (record.parentContextKey === parentContextKey)
        return this.getByContextKey(record.childContextKey);
    }
    return undefined;
  }

  /** Run an async VFS operation with a pinned reference to `context`'s inode-bound `cwd`. */
  async withCwdRef<T>(
    context: number,
    fn: (cwd: RetainedDirRef | undefined) => Promise<T>,
  ): Promise<T> {
    const proc = this.requireProcess(context);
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
  async chdir(context: number, path: BytePath): Promise<void> {
    const { previousRef } = await this.swapCwd(context, path);
    await this.releaseCwdSnapshot(previousRef);
  }

  /**
   * Atomically swap `context`'s cwd to `path` after validating directory permissions via
   * `retainDirectory`, transferring ownership of the displaced `previousRef` and returning
   * `(incarnation, appliedGeneration)` with no await window after the swap.
   */
  async swapCwd(
    context: number,
    path: BytePath,
  ): Promise<{
    readonly incarnation: bigint;
    readonly previousRef: RetainedDirRef | undefined;
    readonly appliedGeneration: number;
  }> {
    const proc = this.requireProcess(context);
    const raw = encodeBytePath(path);
    const nextRef = await this.withCwdRef(context, (cwd) =>
      this.engine.retainDirectory(raw, proc.caller, cwd),
    );
    if (!proc.alive) {
      await this.engine.releaseRetainedDirectory(nextRef);
      throw new VfsErrnoError(Errno.ESRCH, `Context ${context} exited during chdir`);
    }
    const previousRef = proc.cwdRef;
    proc.cwdRef = nextRef;
    const appliedGeneration = ++proc.cwdGeneration;
    return { incarnation: proc.incarnation, previousRef, appliedGeneration };
  }

  /**
   * Internal root reset (bypasses directory search checks because `"/"` is the default root state),
   * transferring ownership of the displaced `previousRef` and returning `(incarnation, appliedGeneration)`.
   */
  swapCwdToRoot(context: number): {
    readonly incarnation: bigint;
    readonly previousRef: RetainedDirRef | undefined;
    readonly appliedGeneration: number;
  } {
    const proc = this.requireProcess(context);
    const previousRef = proc.cwdRef;
    proc.cwdRef = undefined;
    const appliedGeneration = ++proc.cwdGeneration;
    return { incarnation: proc.incarnation, previousRef, appliedGeneration };
  }

  /** Change process current working directory to the directory referenced by `dirFd`. */
  async fchdir(context: number, dirFd: number): Promise<void> {
    const proc = this.requireProcess(context);
    const entry = proc.fds.get(dirFd);
    if (!entry || entry.ofd.isClosed) {
      throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${dirFd}`);
    }
    if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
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
      throw new VfsErrnoError(Errno.ESRCH, `Context ${context} exited during fchdir`);
    }
    const prevRef = proc.cwdRef;
    proc.cwdRef = nextRef;
    proc.cwdGeneration++;
    await this.releaseCwdSnapshot(prevRef);
  }

  /** Reset process working directory back to the namespace root (`/`), releasing any retained dir. */
  async resetCwdToRoot(context: number): Promise<void> {
    const { previousRef } = this.swapCwdToRoot(context);
    await this.releaseCwdSnapshot(previousRef);
  }

  /** Reconstruct the current canonical absolute pathname of `context`'s retained working directory. */
  async getcwd(context: number): Promise<Uint8Array> {
    const proc = this.requireProcess(context);
    if (!proc.cwdRef) return new Uint8Array(ROOT_BYTES);
    return this.withCwdRef(context, async (cwd) => {
      if (!cwd) return new Uint8Array(ROOT_BYTES);
      return this.engine.reconstructRetainedDirPath(cwd, proc.caller);
    });
  }

  /** Register a lane/thread cancellation callback for signal-safe wait interruption (`K6`). */
  registerThreadCancel(context: number, tid: number, cancel: () => void): () => void {
    const proc = this.requireProcess(context);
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

  /** Deliver a signal to `context`, waking any parked blocking syscalls/locks/socket waits with `EINTR`. */
  deliverSignal(context: number, signal: number): void {
    const proc = this.processes.get(context);
    if (!proc || !proc.alive) throw new VfsErrnoError(Errno.ESRCH, `No such context ${context}`);
    for (const listener of this.signalListeners) listener(context, signal);
    for (const set of Array.from(proc.threadCancels.values())) {
      for (const cancel of Array.from(set)) cancel();
    }
  }

  /**
   * K7 `fork()`: atomically reserve child identity, snapshot & retain shared OFDs and `cwdRef`
   * synchronously before yielding (POSIX record locks are NOT inherited).
   */
  async forkProcess(
    parentContext: number,
    childContext: number,
    childTaskPid: number = NO_TASK,
  ): Promise<KernelProcessState> {
    const parent = this.requireProcess(parentContext);
    this.assertContextAvailable(childContext);
    const childCaller = cloneCaller(parent.caller, childContext);
    const childCwd = parent.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined;
    try {
      const childFds = parent.fds.cloneForFork({
        lockOwnerPid: lockOwnerOf(childContext, childTaskPid),
        keepReservations: true,
      });
      const child: KernelProcessState = {
        context: childContext,
        contextKey: BigInt(childContext),
        taskPid: childTaskPid,
        parentTaskPid: parent.taskPid,
        incarnation: this.nextIncarnation++,
        generation: this.nextGeneration++,
        comm: parent.comm,
        cmdline: new Uint8Array(parent.cmdline),
        exePath: new Uint8Array(parent.exePath),
        caller: childCaller,
        cwdRef: childCwd,
        cwdGeneration: 0,
        fds: childFds,
        threadCancels: new Map(),
        alive: true,
      };
      return this.commitChild(child, parentContext);
    } catch (err) {
      if (childCwd) await this.engine.releaseRetainedDirectory(childCwd).catch(() => {});
      throw err;
    }
  }

  /**
   * Stage an exec successor context with a fresh context key sharing `oldContext`'s task,
   * cloned `cwdRef` and `caller`, and every non-`FD_CLOEXEC` descriptor across all kinds (I5).
   */
  stageExecSuccessor(
    oldContext: number,
    newContext: number,
    opts?: { readonly slotTable?: SharedSlotTableWriter },
  ): KernelProcessState {
    const prev = this.requireProcess(oldContext);
    this.assertUnusedContext(newContext);
    this.assertContextAvailable(newContext);
    const lineage = inheritedLineage(prev);
    const nextFds = prev.fds.cloneForExec(lineage.lockOwner, opts?.slotTable);
    const nextCwd = prev.cwdRef ? this.engine.cloneRetainedDirectory(prev.cwdRef) : undefined;
    try {
      const successor = this.createStaged(
        {
          context: newContext,
          ...lineage,
          caller: prev.caller,
          comm: prev.comm,
          exePath: prev.exePath,
          cwdRef: nextCwd,
          slotTable: opts?.slotTable,
        },
        nextFds,
        prev.context,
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
   * `FD_CLOEXEC` POSIX record locks when retiring an active predecessor, and preserves its task's
   * inherited locks (I5).
   */
  retireContext(context: number): Promise<void> {
    this.retired.add(context);
    this.retiredContexts.add(context);
    const proc = this.processes.get(context);
    if (!proc) {
      this.onContextRetired?.(context);
      return Promise.resolve();
    }
    return this.startRelease(proc, "retire");
  }

  /** Retire or join an in-flight retirement by `contextKey`. */
  retireContextByKey(contextKey: bigint): Promise<void> {
    const proc = this.getByContextKey(contextKey);
    if (proc) return this.retireContext(proc.context);
    return this.retiringByKey.get(contextKey) ?? Promise.resolve();
  }

  /**
   * K7 `exec()`: detach every `FD_CLOEXEC` descriptor, bump the `procfs` generation and swap
   * process metadata synchronously BEFORE any `await`, then release the detached descriptors.
   */
  async execProcess(
    context: number,
    next: {
      readonly comm: string;
      readonly cmdline: readonly string[];
      readonly exePath: BytePath;
    },
  ): Promise<void> {
    const proc = this.requireProcess(context);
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
   * Restore `context`'s `cwdRef` to `nextRef` only if `context` still names the same process incarnation
   * (`expectedIncarnation`) and its cwd generation still matches `expectedGeneration`.
   * Always releases whichever ref is not installed.
   */
  async restoreCwdRefIfMatch(
    context: number,
    expectedIncarnation: bigint,
    expectedGeneration: number,
    nextRef: RetainedDirRef | undefined,
  ): Promise<boolean> {
    const proc = this.processes.get(context);
    if (
      !proc ||
      !proc.alive ||
      proc.incarnation !== expectedIncarnation ||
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
   * root admission committed) without tombstoning `context`, guarded by `(incarnation, cwdGeneration)`
   * so context reuse or later cwd updates are never affected.
   */
  async discardUnattachedProcess(
    context: number,
    expectedIncarnation: bigint,
    expectedGeneration: number,
  ): Promise<boolean> {
    const proc = this.processes.get(context);
    if (
      !proc ||
      !proc.alive ||
      proc.incarnation !== expectedIncarnation ||
      proc.cwdGeneration !== expectedGeneration
    ) {
      return false;
    }
    proc.alive = false;
    this.processes.delete(context);
    this.onContextRetired?.(context);
    for (const listener of Array.from(this.contextReleaseListeners)) {
      listener(proc.contextKey);
    }
    adjustCount(this.liveLockOwners, proc.fds.lockOwnerPid, -1);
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
  exitProcess(context: number): Promise<void> {
    const proc = this.processes.get(context);
    if (!proc) {
      this.retired.add(context);
      this.onContextRetired?.(context);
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
    const { context } = proc;
    proc.alive = false;
    for (const listener of Array.from(this.contextReleaseListeners)) {
      listener(proc.contextKey);
    }
    adjustCount(this.liveLockOwners, proc.fds.lockOwnerPid, -1);
    const isLastLiveForTask = !this.liveLockOwners.has(proc.fds.lockOwnerPid);
    const releaseCloexecLocks = options?.releaseCloexecLocks ?? !proc.staged;
    const detachedFds =
      mode === "exit" || isLastLiveForTask
        ? proc.fds.detachAllForExit({ releaseTaskLocks: isLastLiveForTask })
        : proc.fds.detachAllForContextRetire({ releaseCloexecLocks });
    this.onContextRetired?.(context);
    for (const listener of Array.from(this.exitListeners)) {
      listener(context, proc.incarnation);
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
    // Descriptors closed before the release still reclaim their descriptions; the tombstone
    // resolves only after those finish, and their failures fail the release.
    let reclaimFailure: { readonly error: unknown } | undefined;
    await proc.fds.reclaimed().catch((error: unknown) => {
      reclaimFailure = { error };
    });
    const orphanForkChildren = this.listForkChildrenByParent(proc.contextKey);
    for (let i = 0; i < orphanForkChildren.length; i++) {
      await this.exitForkChild(orphanForkChildren[i]!, ForkExitMode.EXIT).catch(() => {});
    }
    if (reclaimFailure) throw reclaimFailure.error;
  }

  async exitAll(): Promise<void> {
    const exits = Array.from(this.processes.keys(), (context) => this.exitProcess(context));
    await Promise.all(exits.concat(Array.from(this.exiting.values())));
  }

  /**
   * Wire `ProcfsDriver` hooks exposing live `/proc/<pid>/{status,cmdline,exe,fd/<n>}`, named by
   * owner task id. A context with no task is not listed, and its `/proc/self` does not exist.
   */
  createProcfsHooks(): ProcfsHooks {
    return {
      listPids: () => {
        const pids = new Set<number>();
        for (const proc of this.processes.values()) {
          if (isProcfsVisible(proc)) pids.add(proc.taskPid);
        }
        return Array.from(pids);
      },
      selfPid: (caller: CallerContext) => {
        const proc = this.getProcess(caller.contextKey);
        return proc && proc.taskPid !== NO_TASK ? proc.taskPid : undefined;
      },
      getProcess: (pid: number): ProcfsProcessSnapshot | undefined => {
        const proc = this.taskImage(pid);
        if (!proc) return undefined;
        return {
          pid: proc.taskPid,
          ppid: proc.parentTaskPid,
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

  /**
   * The context `/proc/<taskPid>` shows: the task's newest published live context. An exec
   * predecessor still draining shows until its successor publishes.
   */
  private taskImage(taskPid: number): KernelProcessState | undefined {
    if (taskPid === NO_TASK) return undefined;
    let newest: KernelProcessState | undefined;
    for (const proc of this.processes.values()) {
      if (!isProcfsVisible(proc) || proc.taskPid !== taskPid) continue;
      if (!newest || proc.context > newest.context) newest = proc;
    }
    return newest;
  }

  /** Publish a fully built record: shared by create, fork and spawn. */
  private commitChild(proc: KernelProcessState, sourceContext?: number): KernelProcessState {
    this.processes.set(proc.context, proc);
    adjustCount(this.liveLockOwners, proc.fds.lockOwnerPid, 1);
    if (sourceContext !== undefined) this.onContextInherited?.(sourceContext, proc.context);
    return proc;
  }

  /** A successor context is fresh: never retired, and no record for it, not even a tombstone. */
  private assertUnusedContext(context: number): void {
    if (this.retired.has(context) || this.processes.has(context))
      throw new VfsErrnoError(Errno.EEXIST, `Context ${context} already exists`);
  }

  /** A context key is never live twice and never reused once retired. */
  private assertContextAvailable(context: number): void {
    if (this.retiredContexts.has(context)) {
      throw new VfsErrnoError(Errno.EEXIST, `Context ${context} has been retired`);
    }
    const existing = this.processes.get(context);
    if (existing?.alive) {
      throw new VfsErrnoError(Errno.EEXIST, `Context ${context} already exists`);
    }
  }
}

/** The task a context runs for and the owner of its POSIX locks. */
interface Lineage {
  readonly task: TaskBinding;
  readonly lockOwner: number;
}

/** An exec successor keeps its source's task and lock owner, so the task's locks survive (I5). */
function inheritedLineage(source: KernelProcessState): Lineage {
  return { task: taskOf(source), lockOwner: source.fds.lockOwnerPid };
}

/**
 * A new context runs for `task` when it names one; without one it is `source`'s exec successor,
 * and with neither it runs for no task.
 */
function lineageOf(
  context: number,
  task: TaskBinding | undefined,
  source: KernelProcessState | undefined,
): Lineage {
  if (task) return { task, lockOwner: lockOwnerOf(context, task.taskPid) };
  if (source) return inheritedLineage(source);
  return { task: NO_TASK_BINDING, lockOwner: lockOwnerOf(context, NO_TASK) };
}

/** The task a context runs for, as its exec successor inherits it. */
function taskOf(proc: KernelProcessState): TaskBinding {
  return { taskPid: proc.taskPid, parentTaskPid: proc.parentTaskPid };
}

/** The context a bigint context key names; a key no context can have names none. */
function contextOfKey(key: bigint): number {
  return key > 0n && key <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(key) : 0;
}

/** Listed in `/proc`: live, published, and running for a task. */
function isProcfsVisible(proc: KernelProcessState): boolean {
  return proc.alive && !proc.staged && proc.taskPid !== NO_TASK;
}

/** The staged child's first descriptor table: the selected parent fds, or all of them for a fork. */
function cloneStageFds(
  parentFds: ProcessFdTable,
  req: StageContextRequest,
  lockOwnerPid: number,
): ProcessFdTable {
  const options = { lockOwnerPid };
  if (req.sourceFds === undefined) return parentFds.cloneForFork(options);
  if (req.heldFds) return parentFds.cloneHeld(req.sourceFds, options);
  return parentFds.cloneSelectedExact(req.sourceFds, options);
}
