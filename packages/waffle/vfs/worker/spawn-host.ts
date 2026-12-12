import { ExecReservation } from "../kernel/exec-successor.js"
import { SLOT_BYTES } from "../kernel/slot-table.js"
import type { RetainedDirRef } from "../engine-helpers.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { ForkExitMode } from "../kernel/fork-exit-mode.js"
import type { ImageRecord } from "../kernel/image-record.js"
import type { FsContextTable } from "../kernel/process-table.js"
import type { AuthorityRequest } from "../transport/authority-lane.js"
import type { VfsKernelDispatcher } from "../transport/kernel-dispatcher.js"
import type { LaneSupervisor } from "../transport/supervisor.js"
import { ROOT_CALLER, type CallerContext } from "../types.js"
import { KernelRequestType, type KernelWorkerRequest } from "./protocol.js"

type SpawnRequest =
  | AuthorityRequest
  | Extract<
      KernelWorkerRequest,
      {
        type:
          | typeof KernelRequestType.RETIRE_CONTEXT
          | typeof KernelRequestType.RESERVE_EXEC
          | typeof KernelRequestType.POPULATE_EXEC
          | typeof KernelRequestType.ATTACH_SPAWNED_LANE
          | typeof KernelRequestType.PUBLISH_PROCESS
          | typeof KernelRequestType.PUBLISH_IMAGE
          | typeof KernelRequestType.ATTACH_AUTHORITY_LANE
          | typeof KernelRequestType.FENCE_SPAWN_LANE
          | typeof KernelRequestType.INIT_PROCESS_CWD
          | typeof KernelRequestType.COMMIT_PROCESS_CWD
          | typeof KernelRequestType.ROLLBACK_PROCESS_CWD
      }
    >

interface PendingCwdTx {
  readonly context: number
  /** Incarnation of the record the swap touched, so a stale rollback never hits a re-created context. */
  readonly incarnation: bigint
  readonly created: boolean
  readonly prevRef: RetainedDirRef | undefined
  readonly appliedGeneration: number
  /** The root's program, applied when the adoption commits and dropped when it rolls back. */
  readonly image: ImageRecord | undefined
}

/** The tag of the page's host port; every other tag names the authority lane a request came from. */
const PAGE_PORT_TAG = 0

interface SpawnKernel {
  readonly supervisor: LaneSupervisor
  readonly dispatcher: VfsKernelDispatcher
  readonly processTable: FsContextTable
}

/**
 * Spawn records, Phase 1 fork child contexts, and the process owner's authority lanes. A record
 * cloned for the page's own port carries tag 0 and is never fenced. A record cloned or fork child
 * entered on an authority lane carries that lane's id as its tag; the lane's fence seals it, joins
 * its in-flight request, restores any active fork children, and reaps pending records under it.
 */
export class SpawnHost {
  /** Clones and exits served, by where they came from: the page's host port or an authority lane. */
  readonly calls = { port: 0, lane: 0 }
  /** Lanes attached to a record a spawn or exec staged, and to one the attach created. */
  readonly attaches = { adopted: 0, created: 0 }
  private readonly pendingCwdTx = new Map<number, PendingCwdTx>()
  private nextCwdTxId = 1

  constructor(private readonly kernel: SpawnKernel) {}

  /** `tag` is `PAGE_PORT_TAG` for the page's host port, or the authority lane a request came from. */
  async handle(req: SpawnRequest, tag: number): Promise<unknown> {
    if (
      req.type === KernelRequestType.RESERVE_EXEC ||
      req.type === "spawnFds" ||
      req.type === KernelRequestType.EXIT_PROCESS ||
      req.type === "stageContext" ||
      req.type === KernelRequestType.RETIRE_CONTEXT ||
      req.type === "forkEnterChild" ||
      req.type === "forkExitChild"
    ) {
      this.count(tag)
    }
    const table = this.kernel.processTable
    switch (req.type) {
      case KernelRequestType.RESERVE_EXEC:
        return table.reserveExec(req.sourceContext, req.childContext, req, tag, req.image)
      case KernelRequestType.POPULATE_EXEC:
        return table.populateExec(req.context)
      case "spawnFds":
        return table.spawnProcess(
          req.sourceContext,
          req.childContext,
          req.fds,
          tag,
          req.task,
          req.expectedIncarnations,
          req.targets,
          req.image,
        )
      case "stageContext":
        return table.stageContext({
          parentContext: req.parentContext,
          parentContextKey: req.parentContextKey,
          childContext: req.childContext,
          task: req.task,
          sameTask: req.sameTask,
          dropCloexec: req.dropCloexec,
          actions: req.actions,
          preopens: req.preopens,
          ...(req.sourceFds !== undefined ? { sourceFds: req.sourceFds } : {}),
          ...(req.heldFds ? { heldFds: true } : {}),
          ...(req.endpointFds !== undefined ? { endpointFds: req.endpointFds } : {}),
          ...(req.guestFds !== undefined ? { guestFds: req.guestFds } : {}),
          ...(req.hasMachineId ? { hasMachineId: true } : {}),
          ...(req.includeCwd !== undefined ? { includeCwd: req.includeCwd } : {}),
          ...(req.expectedGrants !== undefined ? { expectedGrants: req.expectedGrants } : {}),
          ...(req.image === undefined ? {} : { image: req.image }),
          port: tag,
        })
      case KernelRequestType.RETIRE_CONTEXT:
        if ("successor" in req) return table.retireContext(req.context, req.successor)
        if (req.contextKey !== undefined) return table.retireContextByKey(req.contextKey)
        if (req.context !== undefined) return table.retireContext(req.context)
        throw new VfsErrnoError(Errno.EINVAL, "retireContext requires context or contextKey")
      case "forkEnterChild":
        return this.enterForkChild(req.parentLaneId, req.childContext, req.childTaskPid, tag)
      case "forkExitChild":
        return this.exitForkChild(req.childContextKey, req.mode)
      case KernelRequestType.EXIT_PROCESS:
        if (req.retiresChildContextKey !== undefined) {
          await this.exitForkChild(req.retiresChildContextKey, ForkExitMode.EXIT)
        }
        return table.exitProcess(req.context)
      case KernelRequestType.ATTACH_SPAWNED_LANE:
        return this.attach(req)
      case KernelRequestType.PUBLISH_PROCESS:
        return table.publishProcess(req.context)
      case KernelRequestType.PUBLISH_IMAGE:
        return table.publishImage(req.context, req.argv, req.exePath)
      case KernelRequestType.ATTACH_AUTHORITY_LANE:
        return this.attachAuthority(req.laneId, req.sab, req.doorbellPort)
      case KernelRequestType.FENCE_SPAWN_LANE:
        return this.fenceSpawnLane(req.laneId)
      case KernelRequestType.INIT_PROCESS_CWD:
        return this.initProcessCwd(req)
      case KernelRequestType.COMMIT_PROCESS_CWD:
        return this.commitProcessCwd(req.txId)
      case KernelRequestType.ROLLBACK_PROCESS_CWD:
        return this.rollbackProcessCwd(req.txId)
    }
  }

  /** Release any unsettled transactional cwd snapshots during kernel teardown. */
  async releasePendingCwdTx(): Promise<void> {
    const txs = Array.from(this.pendingCwdTx.values())
    this.pendingCwdTx.clear()
    for (const tx of txs) {
      await this.kernel.processTable.releaseCwdSnapshot(tx.prevRef)
    }
  }

  private async initProcessCwd(
    req: Extract<SpawnRequest, { type: typeof KernelRequestType.INIT_PROCESS_CWD }>,
  ): Promise<number> {
    const { processTable, dispatcher } = this.kernel
    const { context } = req
    processTable.admitImage(req.image)
    const caller: CallerContext = { ...(req.caller ?? ROOT_CALLER), contextKey: context }
    const existing = processTable.getProcess(context)
    const created = !existing
    const createdProc = created ? processTable.createProcess({ context, caller }) : undefined
    let swapped: {
      readonly incarnation: bigint
      readonly previousRef: RetainedDirRef | undefined
      readonly appliedGeneration: number
    }
    try {
      swapped =
        req.cwd === "/"
          ? processTable.swapCwdToRoot(context)
          : await processTable.swapCwd(context, req.cwd)
    } catch (err) {
      if (createdProc && !dispatcher.hasAttachedLaneForContext(context)) {
        await processTable.discardUnattachedProcess(context, createdProc.incarnation, 0)
      }
      throw err
    }
    const txId = this.nextCwdTxId++
    this.pendingCwdTx.set(txId, {
      context,
      incarnation: swapped.incarnation,
      created,
      prevRef: swapped.previousRef,
      appliedGeneration: swapped.appliedGeneration,
      image: req.image,
    })
    return txId
  }

  private async commitProcessCwd(txId: number): Promise<void> {
    const tx = this.pendingCwdTx.get(txId)
    if (!tx) return
    this.pendingCwdTx.delete(txId)
    if (tx.image) this.kernel.processTable.requestImage(tx.context, tx.image)
    await this.kernel.processTable.releaseCwdSnapshot(tx.prevRef)
  }

  private async rollbackProcessCwd(txId: number): Promise<void> {
    const tx = this.pendingCwdTx.get(txId)
    if (!tx) return
    this.pendingCwdTx.delete(txId)
    const { processTable, dispatcher } = this.kernel
    if (tx.created) {
      await processTable.releaseCwdSnapshot(tx.prevRef)
      if (!dispatcher.hasAttachedLaneForContext(tx.context)) {
        await processTable.discardUnattachedProcess(
          tx.context,
          tx.incarnation,
          tx.appliedGeneration,
        )
      } else {
        await processTable.restoreCwdRefIfMatch(
          tx.context,
          tx.incarnation,
          tx.appliedGeneration,
          undefined,
        )
      }
      return
    }
    await processTable.restoreCwdRefIfMatch(
      tx.context,
      tx.incarnation,
      tx.appliedGeneration,
      tx.prevRef,
    )
  }

  private count(tag: number): void {
    if (tag === PAGE_PORT_TAG) this.calls.port++
    else this.calls.lane++
  }

  private enterForkChild(
    parentLaneId: number,
    childContext: number,
    childTaskPid: number,
    authorityTag: number,
  ): bigint {
    const { dispatcher, processTable } = this.kernel
    const { parentContext, parentIncarnation } = dispatcher.prepareForkEnter(parentLaneId)
    const child = processTable.enterForkChild(
      parentContext,
      parentIncarnation,
      childContext,
      childTaskPid,
      authorityTag,
    )
    try {
      dispatcher.bindLaneToForkChild(parentLaneId, child)
    } catch (err) {
      void this.exitForkChild(child.childContextKey, ForkExitMode.EXIT).catch(() => {})
      throw err
    }
    return child.childContextKey
  }

  private exitForkChild(childContextKey: bigint, mode: ForkExitMode): Promise<void> {
    const { dispatcher, processTable } = this.kernel
    return processTable.exitForkChild(childContextKey, mode, (parentContextKey) => {
      dispatcher.rebindLaneFromForkChild(childContextKey, parentContextKey)
    })
  }

  private async fenceSpawnLane(laneId: number): Promise<void> {
    const { dispatcher, processTable } = this.kernel
    await dispatcher.detachLaneSettled(laneId)
    const forkChildKeys = processTable.listForkChildrenByAuthority(laneId)
    await Promise.all(forkChildKeys.map((key) => this.exitForkChild(key, ForkExitMode.EXIT)))
    await processTable.reapPending(laneId)
  }

  /** On refusal the lane registration and its doorbell are released; nothing stays attached. */
  private async attach(
    req: Extract<SpawnRequest, { type: typeof KernelRequestType.ATTACH_SPAWNED_LANE }>,
  ): Promise<{ readonly stagedCwd: string | null } | undefined> {
    const { supervisor, processTable, dispatcher } = this.kernel
    // Retire any fork child context idempotently before hydrating or refusing the successor (I7).
    if (req.retiresChildContextKey !== undefined) {
      await this.exitForkChild(req.retiresChildContextKey, ForkExitMode.EXEC_COMMIT)
    }
    // A lane id already attached belongs to another request: refuse it and leave it untouched.
    if (supervisor.hasLane(req.laneId)) {
      req.doorbellPort.close()
      throw new VfsErrnoError(Errno.EEXIST, "Lane already attached")
    }
    try {
      const admitted = supervisor.registerExternalLane(req.laneId, req.sab)
      const proc = processTable.claimSpawned(
        req.context,
        req.mode,
        req.sourceContext,
        req.parentCaller,
        req.task,
        req.image,
      )
      if (req.slotTable && proc.exec instanceof ExecReservation)
        proc.exec.checkCapacity(req.slotTable.byteLength / SLOT_BYTES)
      let stagedCwd: string | null | undefined
      if (req.cwd !== undefined) {
        if (req.cwd === "/") await processTable.resetCwdToRoot(req.context)
        else await processTable.chdir(req.context, req.cwd)
      } else {
        stagedCwd = await processTable.reconstructCwd(req.context)
      }
      await dispatcher.attachLaneSettled(admitted.view, req.doorbellPort, {
        caller: proc.caller,
        generation: req.generation,
        ...(req.slotTable ? { slotTable: req.slotTable } : {}),
        ...(req.park ? { park: req.park } : {}),
      })
      proc.pendingPort = undefined
      if (req.mode === "adopt") this.attaches.adopted++
      else this.attaches.created++
      return stagedCwd === undefined ? undefined : { stagedCwd }
    } catch (err) {
      supervisor.releaseLane(req.laneId)
      req.doorbellPort.close()
      throw err
    }
  }

  /** The lane id is the tag of every record the lane clones. */
  private attachAuthority(
    laneId: number,
    sab: SharedArrayBuffer,
    doorbellPort?: MessagePort,
  ): void {
    const { supervisor, dispatcher } = this.kernel
    let admitted
    try {
      admitted = supervisor.registerAuthorityLane(laneId, sab)
    } catch (err) {
      doorbellPort?.close()
      throw err
    }
    try {
      dispatcher.attachAuthorityLane(
        admitted.view,
        (request) => this.handle(request, laneId),
        doorbellPort,
      )
    } catch (err) {
      supervisor.releaseLane(laneId)
      doorbellPort?.close()
      throw err
    }
  }
}
