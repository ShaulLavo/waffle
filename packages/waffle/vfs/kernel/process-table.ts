import type { KernelSystemInfo } from "../../core/filesystem.js"
import {
  openRequestedWasiRights,
  RIGHTS_ALL,
  RIGHTS_SET_MODE,
  type AliasRightsPair,
} from "../../core/rights.js"
import { encodeBytePath } from "../bytes.js"
import type { RetainedDirRef, VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  ROOT_CALLER,
  type BytePath,
  type CallerContext,
  type ExecutableCwdContext,
  type OpenOptions,
} from "../types.js"
import {
  CanonicalOfd,
  allocateDescriptionId,
  FD_RIGHT_STAT,
  MAX_OPEN_FDS_PER_PROCESS,
  ProcessFdTable,
  openRightsForAccess,
  type LastRefDrop,
  OfdResourceKind,
} from "./ofd.js"
import { installFifo } from "./fifo-install.js"
import type { StageContinuation } from "./stage-completions.js"
import type { VfsOpenFile } from "../ofd.js"
import type { FifoPipes, FifoTable } from "./fifo.js"
import { ExecReservation, type ExecSelection, type ExecSnapshot } from "./exec-successor.js"
import type { EndpointHoldHooks } from "./endpoint-holds.js"
import type { PinWordRegistry, SharedSlotTableWriter } from "./slot-table.js"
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
} from "./staged-open.js"
import { OpenAccess } from "../../core/open-access.js"
import { ForkExitMode } from "./fork-exit-mode.js"
import { StageActionKind } from "./stage-action-kind.js"
import { workerClock, type KernelClock } from "./kernel-clock.js"
import { lockOwnerOf, NO_TASK, NO_TASK_BINDING, type TaskBinding } from "./task-binding.js"
import { checkImage, resolvedImage, type ImageRecord } from "./image-record.js"
export { StageGuestFdFlag, type StageGuestFdSpec, type StageVfsEntry }

const KERNEL_RELEASE = "6.12.0"
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const ROOT_BYTES = new Uint8Array([0x2f])
const DOT_BYTES = new Uint8Array([0x2e])

export interface FsContext {
  /** The context key: the filesystem kernel's only identity for a context. Never a pid. */
  readonly context: number
  /** `context` as the bigint the fork, retire and socket requests name it by. */
  readonly contextKey: bigint
  /** The owner task this context runs for (process identity and lock owner only), or `NO_TASK`. */
  readonly taskPid: number
  readonly incarnation: bigint
  /** The program the context runs, for `/proc`; absent for a context that runs none. */
  image: ImageRecord | undefined
  /**
   * When the process this context runs for started, in kernel-clock milliseconds since boot. A
   * new process takes the clock's reading; an exec successor keeps its source's, as Linux keeps
   * a task's `start_time` across `execve`.
   */
  readonly started: number
  caller: CallerContext
  cwdRef: RetainedDirRef | undefined
  cwdGeneration: number
  readonly fds: ProcessFdTable
  readonly threadCancels: Map<number, Set<() => void>>
  alive: boolean
  /** Hidden from procfs until `publishProcess`: a spawn or exec successor that can still fail. */
  staged?: boolean
  /** The action loop continues outside its authority turn. Cleared only on collection. */
  continuation?: StageContinuation
  /** Present until a reserved exec context has been populated or rolled back. */
  exec?: ExecReservation
  /** Host port whose `spawnFds` created this record; cleared when a lane adopts it. */
  pendingPort?: number
}

export interface CreateProcessOptions {
  readonly context: number
  /** Absent: the context runs for no task. */
  readonly task?: TaskBinding
  /**
   * Who owns the record's POSIX locks. An exec successor passes its source's, so the locks
   * survive the exec whether or not it runs for a task. Absent: `lockOwnerOf(context, task)`.
   */
  readonly lockOwner?: number
  /** An exec successor passes its source's start time. Absent: the kernel clock's reading now. */
  readonly started?: number
  readonly caller?: CallerContext
  readonly image?: ImageRecord
  readonly cwdRef?: RetainedDirRef
  readonly slotTable?: SharedSlotTableWriter
  readonly pinRegistry?: PinWordRegistry
  readonly onLastFdClosed?: (drop: LastRefDrop) => void
  readonly onLastRef?: (drop: LastRefDrop) => void
}

export interface FsContextTableOptions {
  readonly pinRegistry?: PinWordRegistry
  readonly onLastFdClosed?: (drop: LastRefDrop) => void
  readonly onLastRef?: (drop: LastRefDrop) => void
  readonly onContextInherited?: (sourceContext: number, childContext: number) => void
  readonly onContextRetired?: (context: number) => void
  /** Hold the endpoints lanes hand over (`EndpointHolds`). */
  readonly endpointHolds?: EndpointHoldHooks
  /** Where FIFO pipes come from, once a page serves them. */
  readonly fifoPipes?: () => FifoPipes | undefined
  /** What stamps a new process's start time. Absent: the kernel Worker's own clock. */
  readonly clock?: KernelClock
}

/** Ordered `posix_spawn` file action applied to a staged successor context (I6). */
export type StageFileAction =
  | {
      readonly kind: "open"
      readonly targetFd: number
      readonly path: string
      readonly options: OpenOptions
      readonly cloexec: boolean
      readonly nonBlock: boolean
      readonly rights?: bigint
      /** Requested WASI base rights for the opened descriptor (capped by root inheriting rights). */
      readonly wasiRightsBase?: bigint
      /** Requested WASI inheriting rights for the opened descriptor. */
      readonly wasiRightsInheriting?: bigint
      /** Live staged kernel fd proving root (`/`) namespace authority at this action. */
      readonly rootFd?: number
      /** Guest number to hide during lookup and rebind on success in exact descriptor mode. */
      readonly guestFd?: number
    }
  | { readonly kind: "close"; readonly fd: number }
  | { readonly kind: "dup2"; readonly oldFd: number; readonly newFd: number }
  | { readonly kind: "chdir"; readonly path: string; readonly rootFd?: number }
  | { readonly kind: "fchdir"; readonly fd: number; readonly rootFd?: number }
  | { readonly kind: "closefrom"; readonly lowFd: number }
  | { readonly kind: "guestClose"; readonly fd: number }
  | {
      readonly kind: "guestDup2"
      readonly oldFd: number
      readonly newFd: number
      readonly kernelFd?: number
    }
  | { readonly kind: "guestCloseFrom"; readonly lowFd: number }

/** Implicit runtime-managed preopen installed after `FD_CLOEXEC` descriptors drop. */
export interface StagePreopenSpec {
  readonly path: string
  readonly minFd?: number
  readonly rights?: bigint
}

/** Expected parent grant `(fd, slotIncarnation)` verified atomically before `stageContext` clones. */
export interface StageExpectedGrant {
  readonly fd: number
  readonly slotIncarnation: number
}

/** Full context staging request: snapshot all descriptors, apply file actions, drop CLOEXEC, install preopens. */
export interface StageContextRequest {
  readonly parentContext?: number
  readonly parentContextKey?: bigint
  readonly childContext: number
  /** The new task a spawned child runs for; `sameTask` successors keep their parent's. */
  readonly task?: TaskBinding
  readonly sameTask?: boolean
  /** The image the child runs; absent, it keeps its parent's. */
  readonly image?: ImageRecord
  readonly dropCloexec?: boolean
  readonly actions?: readonly StageFileAction[]
  readonly preopens?: readonly StagePreopenSpec[]
  /** When set, clone ONLY these parent kernel fds at their original numbers (exact staging). */
  readonly sourceFds?: readonly number[]
  /** `sourceFds` are fds to keep: any kind, and one the parent does not hold is skipped. */
  readonly heldFds?: boolean
  /**
   * The parent fds the child keeps by slot: each held pipe end among them gets the child's own ring
   * reference (`inheritHolds`). Absent, exact staging's `sourceFds`, and otherwise none: an end the
   * child's bindings carry by ring transfer replaces its slot, so it needs no reference.
   */
  readonly endpointFds?: readonly number[]
  /** Initial staged guest-fd table for `/dev/fd/N` and `/dev/std*` open-action resolution. */
  readonly guestFds?: readonly StageGuestFdSpec[]
  /** The root has a machine ID, so it serves `/etc/machine-id` (core/synthetic-files.ts). */
  readonly hasMachineId?: boolean
  /** Whether to reconstruct and return `stagedCwd` (defaults to `true`; omit when unused). */
  readonly includeCwd?: boolean
  readonly expectedGrants?: readonly StageExpectedGrant[]
  readonly port: number
}

export interface StageContextResult {
  readonly childContextKey: bigint
  readonly preopenFds: readonly number[]
  readonly vfsEntries: readonly StageVfsEntry[]
  /** Canonical post-action child working directory, omitted when unlinked/unreconstructible. */
  readonly stagedCwd?: string
}

export interface EnterForkChildResult {
  readonly parentContextKey: bigint
  readonly childContextKey: bigint
  /** The child's context, which the parent's lane rebinds to. */
  readonly childContext: number
  readonly childIncarnation: bigint
}

interface ForkChildRecord {
  readonly parentContextKey: bigint
  readonly childContextKey: bigint
  readonly authorityTag: number
  readonly borrowedSlotTable: SharedSlotTableWriter | undefined
}

type SuspendStage = (child: FsContext, parent: FsContext) => AbortSignal

interface StageRunState {
  readonly parent: FsContext
  readonly suspend?: SuspendStage
  readonly guestFds: Map<number, StageGuestFdSpec>
  readonly virtualOfds: Map<bigint, StagedVirtualOfdMeta>
  readonly wasiRightsByKfd: Map<number, AliasRightsPair>
  readonly hasMachineId: boolean
}

/** A context's caller names the context in `contextKey`, the lane attach key. */
function cloneCaller(caller: CallerContext, context: number): CallerContext {
  return { ...caller, contextKey: context, groups: Array.from(caller.groups ?? []) }
}

function adjustCount(counts: Map<number, number>, key: number, delta: number): void {
  const next = (counts.get(key) ?? 0) + delta
  if (next <= 0) counts.delete(key)
  else counts.set(key, next)
}

/**
 * The filesystem kernel's contexts, by context key:
 * - multiple thread lanes share ONE `ProcessFdTable`, inode-bound `cwdRef`, and `caller`
 * - signal delivery cancels parked lanes (`EINTR`); `exitProcess` retires incarnation lanes, releases POSIX locks, `cwdRef`, and FDs
 * - `enterForkChild` snapshots shared OFDs and `cwdRef` synchronously; an exec stages a
 *   successor context without the `FD_CLOEXEC` descriptors and retires the predecessor
 */
export class FsContextTable {
  /** Every context by its key. A released record stays as a tombstone until replaced. */
  private readonly processes = new Map<number, FsContext>()
  /**
   * Contexts retired before any record existed, kept like tombstones: a successor's cleanup can
   * reach the kernel before its create-mode attach does, and that late attach must refuse.
   */
  private readonly retired = new Set<number>()
  /** Contexts permanently fenced by `retireContext`; an exited context may be created again. */
  private readonly retiredContexts = new Set<number>()
  /**
   * Exits and context retirements still dropping descriptors, by record: a repeated exit,
   * retirement, or fence joins that record's release.
   */
  private readonly exiting = new Map<FsContext, Promise<void>>()
  /** In-flight retirements indexed by monotonic `contextKey` for joinable teardown by key. */
  private readonly retiringByKey = new Map<bigint, Promise<void>>()
  /** Active Phase 1 fork child contexts borrowing their parent's `slotTableSab` in place (I7). */
  private readonly forkChildren = new Map<bigint, ForkChildRecord>()
  /** Live contexts per lock owner: releasing the last live context drops all its locks. */
  private readonly liveLockOwners = new Map<number, number>()
  private readonly signalListeners = new Set<(context: number, signal: number) => void>()
  private readonly exitListeners = new Set<(context: number, incarnation: bigint) => void>()
  private readonly contextReleaseListeners = new Set<(contextKey: bigint) => void>()
  private readonly leavingListeners = new Set<(proc: Readonly<FsContext>) => void>()
  private readonly pinRegistry: PinWordRegistry | undefined
  private readonly onLastFdClosed: ((drop: LastRefDrop) => void) | undefined
  private readonly onLastRef: ((drop: LastRefDrop) => void) | undefined
  private readonly onContextInherited:
    | ((sourceContext: number, childContext: number) => void)
    | undefined
  private readonly onContextRetired: ((context: number) => void) | undefined
  private readonly endpointHolds: EndpointHoldHooks | undefined
  private readonly fifoPipes: (() => FifoPipes | undefined) | undefined
  private readonly clock: KernelClock
  /** Boot facts shared by the libc requests and every procfs mount. */
  readonly systemInfo: KernelSystemInfo
  /** The FIFOs open now, across every process: loaded on the first FIFO open. */
  private fifoTable: Promise<FifoTable> | undefined
  private nextIncarnation = 1n
  /** The highest task pid any context has run for; see `lastTaskPid`. */
  private highestTaskPid = NO_TASK

  constructor(
    private readonly engine: VfsEngine,
    options?: FsContextTableOptions,
  ) {
    this.pinRegistry = options?.pinRegistry
    this.onLastFdClosed = options?.onLastFdClosed
    this.onLastRef = options?.onLastRef
    this.endpointHolds = options?.endpointHolds
    this.fifoPipes = options?.fifoPipes
    this.onContextInherited = options?.onContextInherited
    this.onContextRetired = options?.onContextRetired
    this.clock = options?.clock ?? workerClock
    this.systemInfo = {
      cpus: navigator.hardwareConcurrency,
      release: KERNEL_RELEASE,
    }
  }
  /** The FIFOs open now, across every process. The table loads on the first FIFO open. */
  fifos(): Promise<FifoTable> {
    this.fifoTable ??= import("./fifo.js").then(
      ({ FifoTable }) => new FifoTable(() => this.fifoPipes?.(), allocateDescriptionId),
    )
    return this.fifoTable
  }

  onSignalDelivered(listener: (context: number, signal: number) => void): () => void {
    this.signalListeners.add(listener)
    return () => {
      this.signalListeners.delete(listener)
    }
  }

  onProcessExit(listener: (context: number, incarnation: bigint) => void): () => void {
    this.exitListeners.add(listener)
    return () => {
      this.exitListeners.delete(listener)
    }
  }

  /** Called as a context exits or retires, while its image and credentials are still on it. */
  onContextLeaving(listener: (proc: Readonly<FsContext>) => void): () => void {
    this.leavingListeners.add(listener)
    return () => {
      this.leavingListeners.delete(listener)
    }
  }

  onContextRelease(listener: (contextKey: bigint) => void): () => void {
    this.contextReleaseListeners.add(listener)
    return () => {
      this.contextReleaseListeners.delete(listener)
    }
  }

  createProcess(options: CreateProcessOptions, fds?: ProcessFdTable): FsContext {
    return this.commitChild(this.buildProcess(options, fds))
  }

  /** A spawn or exec successor's record: it reserves its ids but joins nothing until published. */
  private createStaged(
    options: CreateProcessOptions,
    fds?: ProcessFdTable,
    sourceContext?: number,
  ): FsContext {
    const proc = this.buildProcess(options, fds)
    proc.staged = true
    return this.commitChild(proc, sourceContext)
  }

  private buildProcess(options: CreateProcessOptions, fds?: ProcessFdTable): FsContext {
    const { context } = options
    this.assertContextAvailable(context)
    const task = options.task ?? NO_TASK_BINDING
    const lockOwner = options.lockOwner ?? lockOwnerOf(context, task.taskPid)
    if (fds && fds.lockOwnerPid !== lockOwner) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `Supplied FD table lock owner ${fds.lockOwnerPid} disagrees with ${lockOwner}`,
      )
    }
    const caller = cloneCaller(options.caller ?? ROOT_CALLER, context)
    this.highestTaskPid = Math.max(this.highestTaskPid, task.taskPid)
    const proc: FsContext = {
      context,
      contextKey: BigInt(context),
      taskPid: task.taskPid,
      incarnation: this.nextIncarnation++,
      image: options.image,
      started: options.started ?? this.clock.sinceBoot(),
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
    }
    return proc
  }

  /** Admit an exec without copying slots. The attached successor stays private until publish. */
  async reserveExec(
    sourceContext: number,
    childContext: number,
    selection: ExecSelection,
    port: number,
    image?: ImageRecord,
  ): Promise<readonly number[]> {
    this.admitImage(image)
    const source = this.requireProcess(sourceContext)
    this.assertUnusedContext(childContext)
    this.assertContextAvailable(childContext)
    const exec = new ExecReservation(source, selection)
    const child = this.createStaged(
      {
        context: childContext,
        ...inheritedLineage(source),
        caller: source.caller,
        image: image ?? source.image,
      },
      undefined,
      sourceContext,
    )
    child.fds.setStaged(true)
    child.exec = exec
    child.pendingPort = port
    try {
      // Relative executable lookup uses this retained directory while admission is pending.
      if (source.cwdRef) child.cwdRef = this.engine.cloneRetainedDirectory(source.cwdRef)
      await exec.reserve(child)
      if (!child.alive) throw new VfsErrnoError(Errno.ESRCH, "Exec reservation retired")
      return exec.targets
    } catch (error) {
      await this.retireContext(childContext)
      throw error
    }
  }

  /** Consume one reservation. Read slots, credentials and cwd together, before the first wait. */
  async populateExec(context: number): Promise<ExecSnapshot | undefined> {
    const child = this.requireProcess(context)
    const exec = child.exec
    if (!exec || child.pendingPort !== undefined || !exec.source.alive)
      throw new VfsErrnoError(Errno.ESRCH, "No attached exec reservation")
    const source = exec.source
    const slots = exec.populate(child.fds)
    child.fds.finishExecHolds()
    if (!slots) {
      child.exec = undefined
      return
    }
    child.caller = cloneCaller(source.caller, context)
    const previous = child.cwdRef
    child.cwdRef = source.cwdRef ? this.engine.cloneRetainedDirectory(source.cwdRef) : undefined
    child.cwdGeneration++
    await Promise.all([
      source.fds.inheritHolds(child.fds, child.taskPid),
      this.releaseCwdSnapshot(previous),
    ])
    const stagedCwd = await this.reconstructCwd(context)
    child.exec = undefined
    return { slots, stagedCwd }
  }

  /**
   * Spawn: clone the listed fds of a live source into a new staged record
   * pending under `port`, each at its `targets` entry (`0..n-1` when absent). A spawned child
   * runs for `task` with a new start time. The record runs `image`, or the source's without one.
   * Every entry is checked
   * before any is retained, so a refused request retains nothing and leaves no record. A held pipe
   * end gets the record's own ring reference (`inheritHolds`); a refused reference retires the
   * record. Resolves to the child fds, in request order.
   */
  async spawnProcess(
    sourceContext: number,
    childContext: number,
    fds: readonly number[],
    port: number,
    task?: TaskBinding,
    expectedIncarnations?: readonly number[],
    targets?: readonly number[],
    image?: ImageRecord,
  ): Promise<number[]> {
    this.admitImage(image)
    const source = this.requireProcess(sourceContext)
    this.assertUnusedContext(childContext)
    this.assertContextAvailable(childContext)
    const lineage = spawnLineage(childContext, task)
    const table = source.fds.cloneSelected(fds, {
      lockOwnerPid: lineage.lockOwner,
      ...(expectedIncarnations ? { expectedIncarnations } : {}),
      ...(targets ? { targets } : {}),
    })
    const childCwd = source.cwdRef ? this.engine.cloneRetainedDirectory(source.cwdRef) : undefined
    let child: FsContext
    try {
      child = this.createStaged(
        {
          context: childContext,
          ...lineage,
          caller: source.caller,
          image: image ?? source.image,
          cwdRef: childCwd,
        },
        table,
        sourceContext,
      )
      child.pendingPort = port
    } catch (err) {
      if (childCwd) void this.engine.releaseRetainedDirectory(childCwd).catch(() => {})
      void table.closeAll().catch(() => {})
      throw err
    }
    await this.inheritHolds(source, child)
    return targets ? targets.slice() : Array.from(fds, (_fd, index) => index)
  }

  /**
   * Give new record `child` its own ring reference on each held pipe end it cloned from `source`,
   * or on those at the fds `keep` names, for its task's pid: a spawned child's own, an exec
   * successor's its source's. A refusal releases the references `child` already took, whatever its
   * pid's fate, and retires `child` before it rejects.
   */
  private async inheritHolds(
    source: FsContext,
    child: FsContext,
    keep?: readonly number[],
    fork = false,
  ): Promise<void> {
    try {
      await source.fds.inheritHolds(child.fds, child.taskPid, keep)
      if (!child.alive) {
        throw new VfsErrnoError(Errno.ESRCH, `Process ${child.context} retired during staging`)
      }
    } catch (err) {
      child.fds.retireHolds()
      return rejectStage(err, this.retireContext(child.context), fork)
    }
  }

  /**
   * The record a spawned lane attaches to. `adopt` takes a live pending record as it is; `create`
   * makes a staged one only when the context has no record at all, not even a tombstone. A
   * created record is a new process. An exec always adopts its reserved context.
   */
  claimSpawned(
    context: number,
    mode: "adopt" | "create",
    sourceContext: number,
    caller: CallerContext,
    task?: TaskBinding,
    image?: ImageRecord,
  ): FsContext {
    const proc = this.processes.get(context)
    if (mode === "adopt") {
      if (proc?.alive && proc.pendingPort !== undefined && !proc.continuation) return proc
      throw new VfsErrnoError(Errno.ESRCH, `No such context ${context}`)
    }
    this.assertUnusedContext(context)
    this.admitImage(image)
    const source = this.processes.get(sourceContext)
    // The child starts with its source's live mask and working directory, as a fork child does.
    const umask = source?.caller.umask ?? caller.umask
    const childCwd = source?.cwdRef ? this.engine.cloneRetainedDirectory(source.cwdRef) : undefined
    try {
      return this.createStaged(
        {
          context,
          ...spawnLineage(context, task),
          caller: { ...caller, umask },
          image: image ?? source?.image,
          cwdRef: childCwd,
        },
        undefined,
        sourceContext,
      )
    } catch (err) {
      if (childCwd) void this.engine.releaseRetainedDirectory(childCwd).catch(() => {})
      throw err
    }
  }

  /**
   * Full context staging (I5/I6): snapshot all descriptors of a live parent (by `parentContextKey`
   * or `parentContext`) and its `cwdRef` into a reversible `staged: true` successor context, apply
   * ordered `posix_spawn` file actions (`open`, `close`, `dup2`, `chdir`, `fchdir`, `closefrom`),
   * drop `FD_CLOEXEC` descriptors before placing implicit runtime-managed preopens in ascending
   * fd order, and leave the parent untouched on failure (zero parent POSIX lock release).
   */
  async stageContext(
    req: StageContextRequest,
    suspend?: SuspendStage,
  ): Promise<StageContextResult> {
    this.admitImage(req.image)
    const parent = this.resolveStageParent(req)
    this.assertUnusedContext(req.childContext)
    this.assertContextAvailable(req.childContext)
    if (req.expectedGrants && req.expectedGrants.length > 0) {
      for (let i = 0; i < req.expectedGrants.length; i++) {
        const grant = req.expectedGrants[i]!
        const entry = parent.fds.require(grant.fd)
        if (grant.slotIncarnation !== 0 && entry.slotIncarnation !== grant.slotIncarnation) {
          throw new VfsErrnoError(Errno.EBADF, `Descriptor ${grant.fd} slot incarnation mismatch`)
        }
      }
    }
    const lineage = req.sameTask
      ? inheritedLineage(parent)
      : spawnLineage(req.childContext, req.task)
    const fork = isPrivateForkStage(req)
    const childFds = cloneStageFds(parent.fds, req, lineage.lockOwner, fork)
    childFds.setStaged(true)
    let childCwd: RetainedDirRef | undefined
    let staged: FsContext
    try {
      childCwd = parent.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined
      staged = this.createStaged(
        {
          context: req.childContext,
          ...lineage,
          caller: parent.caller,
          image: req.image ?? parent.image,
          cwdRef: childCwd,
        },
        childFds,
        parent.context,
      )
      staged.pendingPort = req.port
    } catch (err) {
      const cleanup = joinReleases([this.releaseCwdSnapshot(childCwd), childFds.retireContext()])
      return rejectStage(err, cleanup, fork)
    }
    await this.inheritHolds(parent, staged, fork ? undefined : stagedEndpointFds(req), fork)
    const runState: StageRunState = {
      parent,
      suspend,
      guestFds: buildStageGuestMap(req.guestFds),
      virtualOfds: new Map(),
      wasiRightsByKfd: new Map(),
      hasMachineId: req.hasMachineId === true,
    }
    try {
      const actions = req.actions ?? []
      for (let i = 0; i < actions.length; i++) {
        await this.applyStageAction(staged, actions[i]!, runState)
      }
      if (req.dropCloexec !== false) {
        const cloexec = staged.fds.detachCloexec()
        for (let i = 0; i < cloexec.length; i++) {
          runState.wasiRightsByKfd.delete(cloexec[i]!.fd)
        }
        await staged.fds.releaseDetachedEntries(cloexec)
      }
      const preopenFds = await this.installStagePreopens(staged, req.preopens ?? [])
      const vfsEntries = await collectStagedVfsEntries(
        staged.fds,
        runState.virtualOfds,
        runState.wasiRightsByKfd,
      )
      const stagedCwd =
        req.includeCwd === false ? undefined : await this.reconstructStagedCwd(staged)
      if (!staged.alive) {
        throw new VfsErrnoError(
          Errno.ESRCH,
          `Staged process ${staged.context} retired during staging`,
        )
      }
      if (!req.sameTask) staged.fds.setStaged(false)
      return {
        childContextKey: staged.contextKey,
        preopenFds,
        vfsEntries,
        ...(stagedCwd === undefined ? {} : { stagedCwd }),
      }
    } catch (err) {
      // A suspended action cannot join its own release. Its attachment retires it on settlement.
      if (staged.continuation) throw err
      return rejectStage(err, this.retireContext(staged.context), fork)
    }
  }

  private resolveStageParent(req: StageContextRequest): FsContext {
    if (req.parentContextKey !== undefined) {
      const byKey = this.getByContextKey(req.parentContextKey)
      if (!byKey) {
        throw new VfsErrnoError(Errno.ESRCH, `Context ${req.parentContextKey} is not active`)
      }
      return byKey
    }
    if (req.parentContext !== undefined) return this.requireProcess(req.parentContext)
    throw new VfsErrnoError(
      Errno.EINVAL,
      "STAGE_CONTEXT requires parentContext or parentContextKey",
    )
  }

  private async applyStageAction(
    staged: FsContext,
    action: StageFileAction,
    runState: StageRunState,
  ): Promise<void> {
    if (!staged.alive || staged.continuation?.cancel.signal.aborted) {
      throw new VfsErrnoError(Errno.ESRCH, `Staged process ${staged.context} is not active`)
    }
    switch (action.kind) {
      case StageActionKind.OPEN:
        await this.applyStageOpen(staged, action, runState)
        return
      case StageActionKind.CLOSE:
        staged.fds.close(action.fd)
        runState.wasiRightsByKfd.delete(action.fd)
        return
      case StageActionKind.DUP2: {
        staged.fds.dup2ForSpawn(action.oldFd, action.newFd)
        if (action.oldFd === action.newFd) return
        const inherited = runState.wasiRightsByKfd.get(action.oldFd)
        if (inherited) runState.wasiRightsByKfd.set(action.newFd, inherited)
        else runState.wasiRightsByKfd.delete(action.newFd)
        return
      }
      case StageActionKind.CHDIR:
        this.requireStageRootAuthority(staged, action.rootFd)
        await this.chdir(staged.context, action.path)
        return
      case StageActionKind.FCHDIR:
        await this.applyStageFchdir(staged, action)
        return
      case StageActionKind.CLOSEFROM:
        staged.fds.closeFrom(action.lowFd)
        deleteKfdRightsFrom(runState.wasiRightsByKfd, action.lowFd)
        return
      case StageActionKind.GUEST_CLOSE:
        runState.guestFds.delete(action.fd)
        return
      case StageActionKind.GUEST_DUP2:
        applyGuestDup2(runState.guestFds, action.oldFd, action.newFd, action.kernelFd)
        return
      case StageActionKind.GUEST_CLOSE_FROM:
        applyGuestCloseFrom(runState.guestFds, action.lowFd)
        return
    }
  }

  private requireStageRootAuthority(staged: FsContext, rootFd: number | undefined): void {
    if (rootFd === undefined) return
    const entry = staged.fds.get(rootFd)
    if (!entry || entry.ofd.isClosed || entry.ofd.resource.kind !== OfdResourceKind.VFS) {
      throw new VfsErrnoError(Errno.EACCES, `Root preopen descriptor ${rootFd} is not open`)
    }
    if ((entry.rights & FD_RIGHT_STAT) === 0n) {
      throw new VfsErrnoError(Errno.EACCES, "Root preopen lacks stat authority")
    }
    const file = entry.ofd.resource.file
    if (!this.engine.isRootDirectory(file.mountId, file.inode)) {
      throw new VfsErrnoError(Errno.EACCES, "Root preopen does not name the filesystem root")
    }
  }

  private async applyStageFchdir(
    staged: FsContext,
    action: Extract<StageFileAction, { readonly kind: "fchdir" }>,
  ): Promise<void> {
    const entry = staged.fds.get(action.fd)
    if (!entry || entry.ofd.isClosed) {
      throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${action.fd}`)
    }
    if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${action.fd} is not a directory`)
    }
    this.requireStageRootAuthority(staged, action.rootFd)
    await this.fchdir(staged.context, action.fd)
  }

  /** Reconstruct `context`'s live retained cwd, or return `null` when unlinked/unreconstructible. */
  async reconstructCwd(context: number): Promise<string | null> {
    const proc = this.requireProcess(context)
    return (await this.reconstructStagedCwd(proc)) ?? null
  }

  private async reconstructStagedCwd(staged: FsContext): Promise<string | undefined> {
    if (!staged.cwdRef) return "/"
    try {
      const bytes = await this.withCwdRef(staged.context, async (cwd) => {
        if (!cwd) return new Uint8Array(ROOT_BYTES)
        return this.engine.reconstructRetainedDirPath(cwd, staged.caller)
      })
      return utf8Decoder.decode(bytes)
    } catch (err) {
      if (err instanceof VfsErrnoError || err instanceof TypeError) return undefined
      throw err
    }
  }

  private async applyStageOpen(
    staged: FsContext,
    action: Extract<StageFileAction, { readonly kind: "open" }>,
    runState: StageRunState,
  ): Promise<void> {
    if (
      !Number.isInteger(action.targetFd) ||
      action.targetFd < 0 ||
      action.targetFd >= MAX_OPEN_FDS_PER_PROCESS
    ) {
      throw new VfsErrnoError(Errno.EBADF, `Invalid target descriptor ${action.targetFd}`)
    }
    this.requireStageRootAuthority(staged, action.rootFd)
    const rootCap =
      action.rootFd === undefined
        ? RIGHTS_ALL | RIGHTS_SET_MODE
        : staged.fds.require(action.rootFd).grant.inheriting
    // Every staged open closes its kernel target before lookup. Only exact
    // actions also have a guest number to hide from aliases such as /dev/fd/N.
    if (action.guestFd !== undefined) runState.guestFds.delete(action.guestFd)
    staged.fds.closeIfCurrent(action.targetFd)
    runState.wasiRightsByKfd.delete(action.targetFd)
    const requestedRights = action.rights ?? openRightsForAccess(action.options.access)
    const allowFifo = runState.suspend !== undefined
    const defaultWasi = openRequestedWasiRights(action.options.access, RIGHTS_ALL | RIGHTS_SET_MODE)
    const wasiRightsBase = action.wasiRightsBase ?? defaultWasi.base
    const wasiRightsInheriting = action.wasiRightsInheriting ?? defaultWasi.inheriting
    let ofd: CanonicalOfd
    let rights = requestedRights
    let retain = false
    let finalWasiRights: AliasRightsPair | undefined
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
          allowFifo,
        ),
      )
      if ("fifo" in opened)
        return this.installStageFifo(staged, runState, action, opened.fifo, rootCap)
      ofd = opened.ofd
      rights = opened.rights
      retain = opened.retain
      finalWasiRights = { base: opened.wasiRightsBase, inheriting: opened.wasiRightsInheriting }
    } else {
      const file = await this.withCwdRef(staged.context, (cwd) =>
        this.engine.openPath(
          encodeBytePath(action.path),
          allowFifo ? { ...action.options, fifo: true } : action.options,
          staged.caller,
          cwd,
        ),
      )
      if (file.fifo) return this.installStageFifo(staged, runState, action, file, rootCap)
      ofd = new CanonicalOfd(
        { kind: "vfs", file },
        {
          label: action.path,
          nonBlock: action.nonBlock,
          pinRegistry: this.pinRegistry,
          onLastFdClosed: this.onLastFdClosed,
          onLastRef: this.onLastRef,
        },
      )
    }
    try {
      if (!staged.alive) {
        throw new VfsErrnoError(Errno.ESRCH, `Staged process ${staged.context} retired during open`)
      }
      staged.fds.installAt(action.targetFd, ofd, {
        cloexec: action.cloexec,
        rights,
        retain,
      })
      if (finalWasiRights) runState.wasiRightsByKfd.set(action.targetFd, finalWasiRights)
      else runState.wasiRightsByKfd.delete(action.targetFd)
      this.bindStageGuestFd(
        runState,
        action,
        finalWasiRights ?? { base: wasiRightsBase, inheriting: 0n },
      )
    } catch (err) {
      if (!retain) await ofd.drop().catch(() => {})
      throw err
    }
  }

  private bindStageGuestFd(
    state: StageRunState,
    action: Extract<StageFileAction, { readonly kind: "open" }>,
    grant: AliasRightsPair,
  ): void {
    if (action.guestFd === undefined) return
    state.guestFds.set(action.guestFd, {
      guestFd: action.guestFd,
      flags: StageGuestFdFlag.IS_VFS,
      ref: action.targetFd,
      rightsBase: grant.base,
      rightsInheriting: grant.inheriting,
    })
  }

  private async installStageFifo(
    staged: FsContext,
    state: StageRunState,
    action: Extract<StageFileAction, { readonly kind: "open" }>,
    file: VfsOpenFile,
    rootCap: bigint,
  ): Promise<void> {
    const { parent } = state
    let signal: AbortSignal
    try {
      signal = staged.continuation?.cancel.signal ?? state.suspend!(staged, parent)
    } catch (error) {
      await file.close({ skipPosixRelease: true }).catch(() => {})
      throw error
    }
    const requested = openRequestedWasiRights(action.options.access, rootCap)
    const rights = action.rights ?? openRightsForAccess(action.options.access)
    const base = rights === 0n ? 0n : requested.base & (action.wasiRightsBase ?? requested.base)
    const fd = await installFifo(this, {
      file,
      context: parent.context,
      options: action.options,
      nonBlock: action.nonBlock,
      cloexec: action.cloexec,
      signal,
      authorize: () => ({ base, inheriting: 0n }),
      commit(ofd, options) {
        if (!staged.alive || !parent.alive) throw new VfsErrnoError(Errno.ESRCH)
        return staged.fds.installAt(action.targetFd, ofd, {
          ...options,
          rights: options.rights! & rights,
        })
      },
    })
    const { grant } = staged.fds.require(fd)
    state.wasiRightsByKfd.set(fd, grant)
    this.bindStageGuestFd(state, action, grant)
  }

  private async installStagePreopens(
    staged: FsContext,
    preopens: readonly StagePreopenSpec[],
  ): Promise<number[]> {
    const fds: number[] = []
    for (let i = 0; i < preopens.length; i++) {
      const spec = preopens[i]!
      const file = await this.withCwdRef(staged.context, (cwd) =>
        this.engine.openPath(
          encodeBytePath(spec.path),
          { access: OpenAccess.READ, directory: true },
          staged.caller,
          cwd,
        ),
      )
      const ofd = new CanonicalOfd(
        { kind: "vfs", file },
        {
          label: spec.path,
          pinRegistry: this.pinRegistry,
          onLastFdClosed: this.onLastFdClosed,
          onLastRef: this.onLastRef,
        },
      )
      try {
        if (!staged.alive) {
          throw new VfsErrnoError(
            Errno.ESRCH,
            `Staged process ${staged.context} retired during preopen install`,
          )
        }
        const fd = staged.fds.install(ofd, {
          minFd: spec.minFd ?? 3,
          cloexec: false,
          rights: spec.rights,
        })
        fds.push(fd)
      } catch (err) {
        await ofd.drop().catch(() => {})
        throw err
      }
    }
    return fds
  }

  /**
   * Enter Phase 1 fork child mode (I7/I13): snapshot `parent -> child` with a fresh `taskPid`,
   * temporarily detach `parent.fds`'s `slotTableSab` and attach it in place to `child.fds`
   * (zero extra SAB allocation), and tag `child` with `authorityTag` so owner-loss fences sweep it.
   * The child exits with its parent (`release`), so it borrows the parent's ring references on the
   * held pipe ends it shares and reserves none; only an exec successor, which may outlive the
   * forking process, takes references of its own. The borrow ends when the parent's release
   * starts: that release drops the parent's references before it exits the fork child, so the
   * dying fork child's relayed I/O fails in between.
   */
  enterForkChild(
    parentContext: number,
    parentIncarnation: bigint,
    childContext: number,
    childTaskPid: number,
    authorityTag: number,
  ): EnterForkChildResult {
    const parent = this.requireProcess(parentContext, parentIncarnation)
    this.assertUnusedContext(childContext)
    this.assertContextAvailable(childContext)
    const childFds = parent.fds.cloneForFork({
      lockOwnerPid: lockOwnerOf(childContext, childTaskPid),
      keepReservations: true,
      keepRuntimeBand: true,
      borrowHolds: true,
    })
    const childCwd = parent.cwdRef ? this.engine.cloneRetainedDirectory(parent.cwdRef) : undefined
    let child: FsContext
    try {
      child = this.createStaged(
        {
          context: childContext,
          task: { taskPid: childTaskPid },
          caller: parent.caller,
          image: parent.image,
          cwdRef: childCwd,
        },
        childFds,
        parentContext,
      )
      child.pendingPort = authorityTag
    } catch (err) {
      if (childCwd) void this.engine.releaseRetainedDirectory(childCwd).catch(() => {})
      void childFds.retireContext().catch(() => {})
      throw err
    }
    const { writer } = parent.fds.detachSlotTable()
    if (writer) {
      try {
        child.fds.attachSlotTableInPlace(writer)
      } catch (err) {
        parent.fds.reattachSlotTable(writer, new Set())
        void this.retireContext(child.context).catch(() => {})
        throw err
      }
    }
    this.forkChildren.set(child.contextKey, {
      parentContextKey: parent.contextKey,
      childContextKey: child.contextKey,
      authorityTag,
      borrowedSlotTable: writer,
    })
    return {
      parentContextKey: parent.contextKey,
      childContextKey: child.contextKey,
      childContext: child.context,
      childIncarnation: child.incarnation,
    }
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
    const record = this.forkChildren.get(childContextKey)
    if (!record) {
      return this.retiringByKey.get(childContextKey) ?? Promise.resolve()
    }
    this.forkChildren.delete(childContextKey)
    const child = this.getByContextKey(childContextKey)
    if (child) {
      const { writer, dirtySlots } = child.fds.detachSlotTable()
      const slotTable = writer ?? record.borrowedSlotTable
      const parent = this.getByContextKey(record.parentContextKey)
      if (slotTable && parent) {
        parent.fds.reattachSlotTable(slotTable, dirtySlots)
      } else {
        slotTable?.clearAll()
      }
    }
    beforeRetire?.(record.parentContextKey)
    if (!child) {
      this.onContextRetired?.(contextOfKey(childContextKey))
      return this.retiringByKey.get(childContextKey) ?? Promise.resolve()
    }
    if (mode === ForkExitMode.EXEC_COMMIT) {
      this.retired.add(child.context)
      this.retiredContexts.add(child.context)
      return this.startRelease(child, "retire", { releaseCloexecLocks: true })
    }
    return this.exitProcess(child.context)
  }

  /** List active Phase 1 fork child context keys tagged with `authorityTag` (for `fenceSpawnLane`). */
  listForkChildrenByAuthority(authorityTag: number): readonly bigint[] {
    const keys: bigint[] = []
    for (const record of this.forkChildren.values()) {
      if (record.authorityTag === authorityTag) keys.push(record.childContextKey)
    }
    return keys
  }

  /** List active Phase 1 fork child context keys parented by `parentContextKey`. */
  listForkChildrenByParent(parentContextKey: bigint): readonly bigint[] {
    const keys: bigint[] = []
    for (const record of this.forkChildren.values()) {
      if (record.parentContextKey === parentContextKey) keys.push(record.childContextKey)
    }
    return keys
  }

  /**
   * The highest task pid any context has run for, never lower after a reap. Pids are issued in
   * order and never reused, so it is the last pid issued among the processes that reached this
   * kernel: `/proc` reports it as Linux's last pid and count of processes created.
   */
  lastTaskPid(): number {
    return this.highestTaskPid
  }

  /** Make a live staged record visible. A record that already exited stays gone. */
  publishProcess(context: number): void {
    const proc = this.processes.get(context)
    if (!proc?.alive || !proc.staged || proc.exec || proc.continuation) return
    proc.staged = false
    proc.fds.commitStaged()
  }

  /**
   * Refuse an image no record may take, before anything is retained. Every request that hands a
   * record an image passes here: a spawn's clone, stage or attach, an exec successor's, and a
   * root's adoption.
   */
  admitImage(image: ImageRecord | undefined): void {
    if (image) checkImage(image)
  }

  /** Replace the record: the old image may also belong to a fork child. */
  setComm(context: number, comm: Uint8Array): void {
    const proc = this.requireProcess(context)
    proc.image = proc.image ? { ...proc.image, comm } : { cmdline: new Uint8Array(0), comm }
  }

  /** An adopted root's record names the program its embedder runs it with; a set image stays. */
  requestImage(context: number, image: ImageRecord): void {
    const proc = this.processes.get(context)
    if (proc?.alive && !proc.image) proc.image = image
  }

  /**
   * The page resolved `context`'s image: replace the staged record once with the argv admission
   * produced and the leased file's path. A record that exited or runs no image stays as it is.
   */
  publishImage(context: number, argv: readonly string[], exePath: string | undefined): void {
    const proc = this.processes.get(context)
    if (!proc?.alive || !proc.image) return
    proc.image = resolvedImage(proc.image, argv, exePath)
  }

  /**
   * Exit every record still pending under `port` and join its release, including an exit that
   * another request already started, so no caller sees the port clean while an OFD drops.
   */
  async reapPending(port: number): Promise<void> {
    // Each exit registers its release; one sweep then joins every release under the port.
    for (const proc of this.processes.values()) {
      if (proc.alive && proc.pendingPort === port) void this.exitProcess(proc.context)
    }
    const releases: Promise<void>[] = []
    for (const [proc, released] of this.exiting) {
      if (proc.pendingPort === port) releases.push(released)
    }
    await Promise.all(releases)
  }

  ensureProcess(caller: CallerContext): FsContext {
    const existing = this.processes.get(caller.contextKey)
    if (!existing) this.assertUnusedContext(caller.contextKey)
    if (existing) {
      if (!existing.alive) {
        throw new VfsErrnoError(Errno.EBADF, `Process ${caller.contextKey} has already exited`)
      }
      return existing
    }
    return this.createProcess({ context: caller.contextKey, caller })
  }

  getProcess(context: number): FsContext | undefined {
    const proc = this.processes.get(context)
    return proc?.alive ? proc : undefined
  }

  getByContextKey(key: bigint): FsContext | undefined {
    return this.getProcess(contextOfKey(key))
  }

  isIncarnationAlive(context: number, incarnation: bigint): boolean {
    const proc = this.processes.get(context)
    return proc !== undefined && proc.alive && proc.incarnation === incarnation
  }

  /** True once `context` has been exited or context-retired (excludes discarded unattached records). */
  isRetired(context: number): boolean {
    if (this.retired.has(context) || this.retiredContexts.has(context)) return true
    const proc = this.processes.get(context)
    return proc !== undefined && !proc.alive
  }

  requireProcess(context: number, expectedIncarnation?: bigint): FsContext {
    const proc = this.processes.get(context)
    if (!proc || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, `Context ${context} is not active`)
    }
    if (expectedIncarnation !== undefined && proc.incarnation !== expectedIncarnation) {
      throw new VfsErrnoError(Errno.ESRCH, `Context ${context} incarnation expired`)
    }
    return proc
  }

  /**
   * Replace a process's credentials. The file-creation mask is process state, not a
   * credential, so it keeps the process's live value.
   */
  setCaller(context: number, caller: CallerContext): void {
    const proc = this.requireProcess(context)
    proc.caller = { ...cloneCaller(caller, context), umask: proc.caller.umask }
  }

  /**
   * POSIX `umask`: the one live file-creation mask of a process, shared by its threads, applied
   * by every create, inherited by a spawned child and kept by exec. Returns the previous mask.
   */
  exchangeUmask(context: number, mask: number): number {
    const proc = this.requireProcess(context)
    const previous = proc.caller.umask
    proc.caller = { ...proc.caller, umask: mask & 0o777 }
    return previous
  }

  /** Pin the live `cwdRef` for a process context, staged context key, or active fork child across an async callback. */
  withCwdRefForContext<T>(
    cwdContext: ExecutableCwdContext,
    fn: (cwd: RetainedDirRef | undefined) => Promise<T>,
  ): Promise<T> {
    if ("contextKey" in cwdContext) {
      const proc = this.getByContextKey(cwdContext.contextKey)
      if (!proc) {
        return Promise.reject(
          new VfsErrnoError(Errno.ESRCH, `Context ${cwdContext.contextKey} is not active`),
        )
      }
      return this.withCwdRef(proc.context, fn)
    }
    if ("forkParentContext" in cwdContext) {
      const parent = this.getProcess(cwdContext.forkParentContext)
      if (!parent) {
        return Promise.reject(
          new VfsErrnoError(
            Errno.ESRCH,
            `Parent context ${cwdContext.forkParentContext} is not active`,
          ),
        )
      }
      const child = this.activeForkChildForParent(parent.contextKey)
      if (!child) {
        return Promise.reject(
          new VfsErrnoError(
            Errno.ESRCH,
            `Context ${cwdContext.forkParentContext} has no active fork child`,
          ),
        )
      }
      return this.withCwdRef(child.context, fn)
    }
    return this.withCwdRef(cwdContext.context, fn)
  }

  /** Only the caller currently borrowing its parent's lane can name its unpublished pid. */
  activeForkCaller(
    context: number,
    pid: number,
  ): { parent: FsContext; child: FsContext } | undefined {
    if (!this.forkChildren.size) return undefined
    const record = this.forkChildren.get(BigInt(context))
    if (!record) return undefined
    const child = this.getByContextKey(record.childContextKey)
    if (!child || child.taskPid !== pid) return undefined
    const parent = this.getByContextKey(record.parentContextKey)
    if (!parent || parent.taskPid === NO_TASK) return undefined
    return { parent, child }
  }

  /** The fork child borrowing `parentContextKey`'s lane; a parent has at most one. */
  private activeForkChildForParent(parentContextKey: bigint): FsContext | undefined {
    for (const record of this.forkChildren.values()) {
      if (record.parentContextKey === parentContextKey)
        return this.getByContextKey(record.childContextKey)
    }
    return undefined
  }

  /** Run an async VFS operation with a pinned reference to `context`'s inode-bound `cwd`. */
  async withCwdRef<T>(
    context: number,
    fn: (cwd: RetainedDirRef | undefined) => Promise<T>,
  ): Promise<T> {
    const proc = this.requireProcess(context)
    const pinned = proc.cwdRef ? this.engine.cloneRetainedDirectory(proc.cwdRef) : undefined
    let bodyErr: unknown
    let hasBodyErr = false
    let result!: T
    try {
      result = await fn(pinned)
    } catch (err) {
      hasBodyErr = true
      bodyErr = err
    }
    if (pinned) {
      try {
        await this.engine.releaseRetainedDirectory(pinned)
      } catch (releaseErr) {
        if (!hasBodyErr) throw releaseErr
      }
    }
    if (hasBodyErr) throw bodyErr
    return result
  }

  /** Change process current working directory by retaining the verified directory `(mountId, ino)`. */
  async chdir(context: number, path: BytePath): Promise<void> {
    const { previousRef } = await this.swapCwd(context, path)
    await this.releaseCwdSnapshot(previousRef)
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
    readonly incarnation: bigint
    readonly previousRef: RetainedDirRef | undefined
    readonly appliedGeneration: number
  }> {
    const proc = this.requireProcess(context)
    const raw = encodeBytePath(path)
    const nextRef = await this.withCwdRef(context, (cwd) =>
      this.engine.retainDirectory(raw, proc.caller, cwd),
    )
    if (!proc.alive) {
      await this.engine.releaseRetainedDirectory(nextRef)
      throw new VfsErrnoError(Errno.ESRCH, `Context ${context} exited during chdir`)
    }
    const previousRef = proc.cwdRef
    proc.cwdRef = nextRef
    const appliedGeneration = ++proc.cwdGeneration
    return { incarnation: proc.incarnation, previousRef, appliedGeneration }
  }

  /**
   * Internal root reset (bypasses directory search checks because `"/"` is the default root state),
   * transferring ownership of the displaced `previousRef` and returning `(incarnation, appliedGeneration)`.
   */
  swapCwdToRoot(context: number): {
    readonly incarnation: bigint
    readonly previousRef: RetainedDirRef | undefined
    readonly appliedGeneration: number
  } {
    const proc = this.requireProcess(context)
    const previousRef = proc.cwdRef
    proc.cwdRef = undefined
    const appliedGeneration = ++proc.cwdGeneration
    return { incarnation: proc.incarnation, previousRef, appliedGeneration }
  }

  /** Change process current working directory to the directory referenced by `dirFd`. */
  async fchdir(context: number, dirFd: number): Promise<void> {
    const proc = this.requireProcess(context)
    const entry = proc.fds.get(dirFd)
    if (!entry || entry.ofd.isClosed) {
      throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${dirFd}`)
    }
    if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
      throw new VfsErrnoError(Errno.ENOTDIR, `Descriptor ${dirFd} is not a directory`)
    }
    const file = entry.ofd.resource.file
    entry.ofd.pinIo()
    let nextRef: RetainedDirRef
    try {
      nextRef = await this.engine.retainDirectory(DOT_BYTES, proc.caller, {
        mountId: file.mountId,
        dirIno: file.inode,
      })
    } finally {
      await entry.ofd.unpinIo()
    }
    if (!proc.alive) {
      await this.engine.releaseRetainedDirectory(nextRef)
      throw new VfsErrnoError(Errno.ESRCH, `Context ${context} exited during fchdir`)
    }
    const prevRef = proc.cwdRef
    proc.cwdRef = nextRef
    proc.cwdGeneration++
    await this.releaseCwdSnapshot(prevRef)
  }

  /** Reset process working directory back to the namespace root (`/`), releasing any retained dir. */
  async resetCwdToRoot(context: number): Promise<void> {
    const { previousRef } = this.swapCwdToRoot(context)
    await this.releaseCwdSnapshot(previousRef)
  }

  /** Reconstruct the current canonical absolute pathname of `context`'s retained working directory. */
  async getcwd(context: number): Promise<Uint8Array> {
    const proc = this.requireProcess(context)
    if (!proc.cwdRef) return new Uint8Array(ROOT_BYTES)
    return this.withCwdRef(context, async (cwd) => {
      if (!cwd) return new Uint8Array(ROOT_BYTES)
      return this.engine.reconstructRetainedDirPath(cwd, proc.caller)
    })
  }

  /** Register a lane/thread cancellation callback for signal-safe wait interruption (`K6`). */
  registerThreadCancel(context: number, tid: number, cancel: () => void): () => void {
    const proc = this.requireProcess(context)
    let set = proc.threadCancels.get(tid)
    if (!set) {
      set = new Set()
      proc.threadCancels.set(tid, set)
    }
    set.add(cancel)
    return () => {
      set.delete(cancel)
      if (set.size === 0) proc.threadCancels.delete(tid)
    }
  }

  /** Deliver a signal to `context`, waking any parked blocking syscalls/locks/socket waits with `EINTR`. */
  deliverSignal(context: number, signal: number): void {
    const proc = this.processes.get(context)
    if (!proc || !proc.alive) throw new VfsErrnoError(Errno.ESRCH, `No such context ${context}`)
    for (const listener of this.signalListeners) listener(context, signal)
    for (const set of Array.from(proc.threadCancels.values())) {
      for (const cancel of Array.from(set)) cancel()
    }
  }

  /**
   * Retire a superseded context (exec predecessor on commit, or staged successor on rollback):
   * fences the old identity immediately, keeps a joinable tombstone while OFDs drain, releases
   * `FD_CLOEXEC` POSIX record locks when retiring an active predecessor, and preserves its task's
   * inherited locks (I5).
   */
  retireContext(context: number): Promise<void> {
    this.retired.add(context)
    this.retiredContexts.add(context)
    const proc = this.processes.get(context)
    if (!proc) {
      this.onContextRetired?.(context)
      return Promise.resolve()
    }
    return this.startRelease(proc, "retire")
  }

  /** Retire or join an in-flight retirement by `contextKey`. */
  retireContextByKey(contextKey: bigint): Promise<void> {
    const proc = this.getByContextKey(contextKey)
    if (proc) return this.retireContext(proc.context)
    return this.retiringByKey.get(contextKey) ?? Promise.resolve()
  }

  /** Release a retained cwd ref returned by `swapCwd`. */
  async releaseCwdSnapshot(ref: RetainedDirRef | undefined): Promise<void> {
    if (ref) await this.engine.releaseRetainedDirectory(ref).catch(() => {})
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
    const proc = this.processes.get(context)
    if (
      !proc ||
      !proc.alive ||
      proc.incarnation !== expectedIncarnation ||
      proc.cwdGeneration !== expectedGeneration
    ) {
      await this.releaseCwdSnapshot(nextRef)
      return false
    }
    const prevRef = proc.cwdRef
    proc.cwdRef = nextRef
    proc.cwdGeneration++
    await this.releaseCwdSnapshot(prevRef)
    return true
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
    const proc = this.processes.get(context)
    if (
      !proc ||
      !proc.alive ||
      proc.incarnation !== expectedIncarnation ||
      proc.cwdGeneration !== expectedGeneration
    ) {
      return false
    }
    proc.alive = false
    this.processes.delete(context)
    this.onContextRetired?.(context)
    for (const listener of Array.from(this.contextReleaseListeners)) {
      listener(proc.contextKey)
    }
    adjustCount(this.liveLockOwners, proc.fds.lockOwnerPid, -1)
    const cwdRef = proc.cwdRef
    proc.cwdRef = undefined
    await this.releaseCwdSnapshot(cwdRef)
    return true
  }

  /**
   * K6 process exit: mark exited, release ALL PID-scoped POSIX locks, detach FDs,
   * and release session controlling-terminal ownership when the last
   * published session member exits — all synchronously BEFORE yielding or admitting PID/SID reuse.
   */
  exitProcess(context: number): Promise<void> {
    const proc = this.processes.get(context)
    if (!proc) {
      this.retired.add(context)
      this.onContextRetired?.(context)
      return Promise.resolve()
    }
    return this.startRelease(proc, "exit")
  }

  /** Register the teardown promise before running synchronous release hooks so listeners join it. */
  private startRelease(
    proc: FsContext,
    mode: "exit" | "retire",
    options?: { readonly releaseCloexecLocks?: boolean },
  ): Promise<void> {
    const pending = this.exiting.get(proc)
    if (pending) return pending
    if (!proc.alive) return this.retiringByKey.get(proc.contextKey) ?? Promise.resolve()
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    // A failed stage reply may be followed by rollback by key. Keep failed cleanup
    // joinable on the tombstone so the second caller cannot mistake it for success.
    const tracked = promise.finally(() => this.exiting.delete(proc))
    const forget = () => {
      if (this.retiringByKey.get(proc.contextKey) === tracked)
        this.retiringByKey.delete(proc.contextKey)
    }
    void tracked.then(forget, () => {
      if (!proc.staged) forget()
    })
    this.exiting.set(proc, tracked)
    this.retiringByKey.set(proc.contextKey, tracked)
    void this.release(proc, mode, options).then(resolve, reject)
    return tracked
  }

  private async release(
    proc: FsContext,
    mode: "exit" | "retire",
    options?: { readonly releaseCloexecLocks?: boolean },
  ): Promise<void> {
    const { context } = proc
    for (const listener of Array.from(this.leavingListeners)) listener(proc)
    proc.alive = false
    if (proc.continuation) {
      proc.continuation.cancel.abort()
      await proc.continuation.task.catch(() => {})
      proc.continuation = undefined
    }
    proc.exec = undefined
    for (const listener of Array.from(this.contextReleaseListeners)) {
      listener(proc.contextKey)
    }
    adjustCount(this.liveLockOwners, proc.fds.lockOwnerPid, -1)
    const isLastLiveForTask = !this.liveLockOwners.has(proc.fds.lockOwnerPid)
    const releaseCloexecLocks = options?.releaseCloexecLocks ?? !proc.staged
    // A record that never ran keeps no pid of its own to revoke: an exec successor's lives on in
    // its source, so the ring references it inherited go back here.
    const detachedFds =
      mode === "exit" || isLastLiveForTask
        ? proc.fds.detachAllForExit({
            releaseTaskLocks: isLastLiveForTask,
            retireHolds: proc.staged === true,
          })
        : proc.fds.detachAllForContextRetire({ releaseCloexecLocks })
    this.onContextRetired?.(context)
    for (const listener of Array.from(this.exitListeners)) {
      listener(context, proc.incarnation)
    }
    for (const set of Array.from(proc.threadCancels.values())) {
      for (const cancel of Array.from(set)) cancel()
    }
    proc.threadCancels.clear()
    const cwdRef = proc.cwdRef
    proc.cwdRef = undefined
    if (cwdRef) await this.engine.releaseRetainedDirectory(cwdRef).catch(() => {})
    for (const entry of detachedFds) {
      await entry.ofd.drop()
    }
    // Descriptors closed before the release still reclaim their descriptions; the tombstone
    // resolves only after those finish, and their failures fail the release.
    let reclaimFailure: { readonly error: unknown } | undefined
    await proc.fds.reclaimed().catch((error: unknown) => {
      reclaimFailure = { error }
    })
    const orphanForkChildren = this.listForkChildrenByParent(proc.contextKey)
    for (let i = 0; i < orphanForkChildren.length; i++) {
      await this.exitForkChild(orphanForkChildren[i]!, ForkExitMode.EXIT).catch(() => {})
    }
    if (reclaimFailure) throw reclaimFailure.error
  }

  async exitAll(): Promise<void> {
    const exits = Array.from(this.processes.keys(), (context) => this.exitProcess(context))
    await joinReleases(exits.concat(Array.from(this.exiting.values())))
  }

  /** Publish a fully built record: shared by create, fork and spawn. */
  private commitChild(proc: FsContext, sourceContext?: number): FsContext {
    this.processes.set(proc.context, proc)
    adjustCount(this.liveLockOwners, proc.fds.lockOwnerPid, 1)
    if (sourceContext !== undefined) this.onContextInherited?.(sourceContext, proc.context)
    return proc
  }

  /** A successor context is fresh: never retired, and no record for it, not even a tombstone. */
  private assertUnusedContext(context: number): void {
    if (this.retired.has(context) || this.processes.has(context))
      throw new VfsErrnoError(Errno.EEXIST, `Context ${context} already exists`)
  }

  /** A context key is never live twice and never reused once retired. */
  private assertContextAvailable(context: number): void {
    if (this.retiredContexts.has(context)) {
      throw new VfsErrnoError(Errno.EEXIST, `Context ${context} has been retired`)
    }
    const existing = this.processes.get(context)
    if (existing?.alive) {
      throw new VfsErrnoError(Errno.EEXIST, `Context ${context} already exists`)
    }
  }
}

async function joinReleases(releases: readonly Promise<void>[]): Promise<void> {
  const settled = await Promise.allSettled(releases)
  const failed = settled.find((result) => result.status === "rejected")
  if (failed) throw failed.reason
}

/** Spawn reports the operation's errno. A fork cannot report a recoverable error
 * without proof of rollback. Failed retirements stay joinable by context key. */
async function rejectStage(error: unknown, cleanup: Promise<void>, fork: boolean): Promise<never> {
  try {
    await cleanup
  } catch (failure) {
    if (fork) throw failure
  }
  throw error
}

/** The task a context runs for, the owner of its POSIX locks, and a kept start time. */
interface Lineage {
  readonly task: TaskBinding
  readonly lockOwner: number
  readonly started?: number
}

/**
 * An exec successor keeps its source's task and lock owner, so the task's locks survive (I5),
 * and its start time, since it is the same process.
 */
function inheritedLineage(source: FsContext): Lineage {
  return { task: taskOf(source), lockOwner: source.fds.lockOwnerPid, started: source.started }
}

/** A spawn starts a new process, including when the caller has no owner task. */
function spawnLineage(context: number, task: TaskBinding = NO_TASK_BINDING): Lineage {
  return { task, lockOwner: lockOwnerOf(context, task.taskPid) }
}

/** The task a context runs for, as its exec successor inherits it. */
function taskOf(proc: FsContext): TaskBinding {
  return { taskPid: proc.taskPid }
}

/** The context a bigint context key names; a key no context can have names none. */
function contextOfKey(key: bigint): number {
  return key > 0n && key <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(key) : 0
}

/** Only a new task keeping its whole table and close-on-exec flags continues the same image. */
function isPrivateForkStage(req: StageContextRequest): boolean {
  return (
    req.dropCloexec === false &&
    !req.sameTask &&
    req.task !== undefined &&
    req.image === undefined &&
    !req.actions?.length &&
    !req.preopens?.length &&
    req.sourceFds === undefined &&
    req.endpointFds === undefined
  )
}

/** The fds whose held pipe ends a staged child keeps by slot (`StageContextRequest.endpointFds`). */
function stagedEndpointFds(req: StageContextRequest): readonly number[] {
  if (req.endpointFds !== undefined) return req.endpointFds
  if (req.heldFds || req.sourceFds === undefined) return []
  return req.sourceFds
}

/** The staged child's first descriptor table: the selected parent fds, or all of them for a fork. */
function cloneStageFds(
  parentFds: ProcessFdTable,
  req: StageContextRequest,
  lockOwnerPid: number,
  keepReservations: boolean,
): ProcessFdTable {
  const options = { lockOwnerPid, keepReservations }
  if (req.sourceFds === undefined) return parentFds.cloneForFork(options)
  if (req.heldFds) return parentFds.cloneHeld(req.sourceFds, options)
  return parentFds.cloneSelectedExact(req.sourceFds, options)
}
