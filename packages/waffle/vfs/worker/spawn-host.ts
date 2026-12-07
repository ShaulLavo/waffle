import { decodePathBytes } from "../../core/path-bytes.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { KernelProcessTable } from "../kernel/process-table.js";
import type { AuthorityRequest } from "../transport/authority-lane.js";
import type { VfsKernelDispatcher } from "../transport/kernel-dispatcher.js";
import type { LaneSupervisor } from "../transport/supervisor.js";
import { ROOT_CALLER, type CallerContext } from "../types.js";
import type { KernelWorkerRequest } from "./protocol.js";

type SpawnRequest =
  | AuthorityRequest
  | Extract<
      KernelWorkerRequest,
      {
        type:
          | "attachSpawnedLane"
          | "publishProcess"
          | "attachAuthorityLane"
          | "fenceSpawnLane"
          | "initProcessCwd"
          | "rollbackProcessCwd";
      }
    >;

interface SpawnKernel {
  readonly supervisor: LaneSupervisor;
  readonly dispatcher: VfsKernelDispatcher;
  readonly processTable: KernelProcessTable;
}

/**
 * Spawn records, Phase 1 fork child contexts, and the process owner's authority lanes. A record
 * cloned for the page's own port carries tag 0 and is never fenced. A record cloned or fork child
 * entered on an authority lane carries that lane's id as its tag; the lane's fence seals it, joins
 * its in-flight request, restores any active fork children, and reaps pending records under it.
 */
export class SpawnHost {
  /** Clones and exits served, by where they came from: the page's host port or an authority lane. */
  readonly calls = { port: 0, lane: 0 };

  constructor(private readonly kernel: SpawnKernel) {}

  /** `tag` 0 is the page's host port; any other tag is the authority lane it came from. */
  async handle(req: SpawnRequest, tag: number): Promise<unknown> {
    if (
      req.type === "spawnFds" ||
      req.type === "exitProcess" ||
      req.type === "stageContext" ||
      req.type === "retireContext" ||
      req.type === "forkEnterChild" ||
      req.type === "forkExitChild"
    ) {
      this.count(tag);
    }
    const table = this.kernel.processTable;
    switch (req.type) {
      case "spawnFds":
        return table.spawnProcess(req.parentPid, req.childPid, req.fds, tag);
      case "stageContext":
        return table.stageContext({
          parentPid: req.parentPid,
          parentContextKey: req.parentContextKey,
          childPid: req.childPid,
          taskPid: req.taskPid,
          sameTask: req.sameTask,
          dropCloexec: req.dropCloexec,
          actions: req.actions,
          preopens: req.preopens,
          port: tag,
        });
      case "retireContext":
        if (req.contextKey !== undefined) return table.retireContextByKey(req.contextKey);
        if (req.pid !== undefined) return table.retireContext(req.pid);
        throw new VfsErrnoError(Errno.EINVAL, "retireContext requires pid or contextKey");
      case "forkEnterChild":
        return this.enterForkChild(req.parentLaneId, req.childPid, req.childTaskPid, tag);
      case "forkExitChild":
        return this.exitForkChild(req.childContextKey, req.mode);
      case "exitProcess":
        if (req.retiresChildContextKey !== undefined) {
          await this.exitForkChild(req.retiresChildContextKey, "exit");
        }
        return table.exitProcess(req.pid);
      case "attachSpawnedLane":
        return this.attach(req);
      case "publishProcess":
        return table.publishProcess(req.pid);
      case "attachAuthorityLane":
        return this.attachAuthority(req.laneId, req.sab);
      case "fenceSpawnLane":
        return this.fenceSpawnLane(req.laneId);
      case "initProcessCwd":
        return this.initProcessCwd(req);
      case "rollbackProcessCwd":
        return this.rollbackProcessCwd(req);
    }
  }

  private async initProcessCwd(
    req: Extract<SpawnRequest, { type: "initProcessCwd" }>,
  ): Promise<{ readonly created: boolean; readonly previousCwd?: string }> {
    const { processTable, dispatcher } = this.kernel;
    const caller: CallerContext = { ...(req.caller ?? ROOT_CALLER), pid: req.pid };
    const existing = processTable.getProcess(req.pid);
    const created = !existing;
    let previousCwd: string | undefined;
    if (existing) {
      previousCwd = await processTable
        .getcwd(req.pid)
        .then((bytes) => decodePathBytes(bytes))
        .catch(() => undefined);
    } else {
      processTable.createProcess({ pid: req.pid, caller });
    }
    try {
      if (req.cwd === "/") await processTable.resetCwdToRoot(req.pid);
      else await processTable.chdir(req.pid, req.cwd);
    } catch (err) {
      if (created && !dispatcher.hasAttachedLaneForPid(req.pid)) {
        await processTable.discardUnattachedProcess(req.pid);
      }
      throw err;
    }
    return { created, ...(previousCwd !== undefined ? { previousCwd } : {}) };
  }

  private async rollbackProcessCwd(
    req: Extract<SpawnRequest, { type: "rollbackProcessCwd" }>,
  ): Promise<void> {
    const { processTable, dispatcher } = this.kernel;
    if (req.created) {
      if (!dispatcher.hasAttachedLaneForPid(req.pid)) {
        await processTable.discardUnattachedProcess(req.pid);
      } else {
        await processTable.resetCwdToRoot(req.pid);
      }
      return;
    }
    if (req.previousCwd !== undefined && processTable.getProcess(req.pid)) {
      if (req.previousCwd === "/") await processTable.resetCwdToRoot(req.pid);
      else await processTable.chdir(req.pid, req.previousCwd);
    }
  }

  private count(tag: number): void {
    if (tag === 0) this.calls.port++;
    else this.calls.lane++;
  }

  private enterForkChild(
    parentLaneId: number,
    childPid: number,
    childTaskPid: number,
    authorityTag: number,
  ): bigint {
    const { dispatcher, processTable } = this.kernel;
    const { parentPid, parentIncarnation } = dispatcher.prepareForkEnter(parentLaneId);
    const child = processTable.enterForkChild(
      parentPid,
      parentIncarnation,
      childPid,
      childTaskPid,
      authorityTag,
    );
    try {
      dispatcher.bindLaneToForkChild(parentLaneId, child);
    } catch (err) {
      void this.exitForkChild(child.childContextKey, "exit").catch(() => {});
      throw err;
    }
    return child.childContextKey;
  }

  private exitForkChild(childContextKey: bigint, mode: "exit" | "exec-commit"): Promise<void> {
    const { dispatcher, processTable } = this.kernel;
    return processTable.exitForkChild(childContextKey, mode, (parentContextKey) => {
      dispatcher.rebindLaneFromForkChild(childContextKey, parentContextKey);
    });
  }

  private async fenceSpawnLane(laneId: number): Promise<void> {
    const { dispatcher, processTable } = this.kernel;
    await dispatcher.detachLaneSettled(laneId);
    const forkChildKeys = processTable.listForkChildrenByAuthority(laneId);
    await Promise.all(forkChildKeys.map((key) => this.exitForkChild(key, "exit")));
    await processTable.reapPending(laneId);
  }

  /** On refusal the lane registration and its doorbell are released; nothing stays attached. */
  private async attach(req: Extract<SpawnRequest, { type: "attachSpawnedLane" }>): Promise<void> {
    const { supervisor, processTable, dispatcher } = this.kernel;
    // Retire any fork child context idempotently before hydrating or refusing the successor (I7).
    if (req.retiresChildContextKey !== undefined) {
      await this.exitForkChild(req.retiresChildContextKey, "exec-commit");
    }
    // A lane id already attached belongs to another request: refuse it and leave it untouched.
    if (supervisor.hasLane(req.laneId)) {
      req.doorbellPort.close();
      throw new VfsErrnoError(Errno.EEXIST, "Lane already attached");
    }
    try {
      const admitted = supervisor.registerExternalLane(req.laneId, req.sab);
      const proc = processTable.claimSpawned(req.pid, req.mode, req.parentPid, req.parentCaller);
      if (req.cwd !== undefined) {
        if (req.cwd === "/") await processTable.resetCwdToRoot(req.pid);
        else await processTable.chdir(req.pid, req.cwd);
      }
      await dispatcher.attachLaneSettled(admitted.view, req.doorbellPort, {
        caller: proc.caller,
        generation: req.generation,
        ...(req.slotTable ? { slotTable: req.slotTable } : {}),
      });
      proc.pendingPort = undefined;
    } catch (err) {
      supervisor.releaseLane(req.laneId);
      req.doorbellPort.close();
      throw err;
    }
  }

  /** The lane id is the tag of every record the lane clones. */
  private attachAuthority(laneId: number, sab: SharedArrayBuffer): void {
    const { supervisor, dispatcher } = this.kernel;
    const admitted = supervisor.registerAuthorityLane(laneId, sab);
    try {
      dispatcher.attachAuthorityLane(admitted.view, (request) => this.handle(request, laneId));
    } catch (err) {
      supervisor.releaseLane(laneId);
      throw err;
    }
  }
}
