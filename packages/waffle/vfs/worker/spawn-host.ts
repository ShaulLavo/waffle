import { Errno, VfsErrnoError } from "../errno.js";
import type { KernelProcessTable } from "../kernel/process-table.js";
import type { AuthorityRequest } from "../transport/authority-lane.js";
import type { VfsKernelDispatcher } from "../transport/kernel-dispatcher.js";
import type { LaneSupervisor } from "../transport/supervisor.js";
import type { KernelWorkerRequest } from "./protocol.js";

type SpawnRequest =
  | AuthorityRequest
  | Extract<
      KernelWorkerRequest,
      { type: "attachSpawnedLane" | "publishProcess" | "attachAuthorityLane" | "fenceSpawnLane" }
    >;

interface SpawnKernel {
  readonly supervisor: LaneSupervisor;
  readonly dispatcher: VfsKernelDispatcher;
  readonly processTable: KernelProcessTable;
}

/**
 * Spawn records and the process owner's authority lanes. A record cloned for the page's own
 * port carries tag 0 and is never fenced. A record cloned on an authority lane carries that
 * lane's id as its tag; the lane's fence seals it, joins its in-flight request and reaps the
 * records still pending under it.
 */
export class SpawnHost {
  /** Clones and exits served, by where they came from: the page's host port or an authority lane. */
  readonly calls = { port: 0, lane: 0 };

  constructor(private readonly kernel: SpawnKernel) {}

  /** `tag` 0 is the page's host port; any other tag is the authority lane it came from. */
  async handle(req: SpawnRequest, tag: number): Promise<unknown> {
    if (req.type === "spawnFds" || req.type === "exitProcess") this.count(tag);
    const table = this.kernel.processTable;
    switch (req.type) {
      case "spawnFds":
        return table.spawnProcess(req.parentPid, req.childPid, req.fds, tag);
      case "exitProcess":
        return table.exitProcess(req.pid);
      case "attachSpawnedLane":
        return this.attach(req);
      case "publishProcess":
        return table.publishProcess(req.pid);
      case "attachAuthorityLane":
        return this.attachAuthority(req.laneId, req.sab);
      case "fenceSpawnLane":
        await this.kernel.dispatcher.detachLaneSettled(req.laneId);
        return table.reapPending(req.laneId);
    }
  }

  private count(tag: number): void {
    if (tag === 0) this.calls.port++;
    else this.calls.lane++;
  }

  /** On refusal the lane registration and its doorbell are released; nothing stays attached. */
  private async attach(req: Extract<SpawnRequest, { type: "attachSpawnedLane" }>): Promise<void> {
    const { supervisor, processTable, dispatcher } = this.kernel;
    // A lane id already attached belongs to another request: refuse it and leave it untouched.
    if (supervisor.hasLane(req.laneId)) {
      req.doorbellPort.close();
      throw new VfsErrnoError(Errno.EEXIST, "Lane already attached");
    }
    try {
      const admitted = supervisor.registerExternalLane(req.laneId, req.sab);
      const proc = processTable.claimSpawned(req.pid, req.mode, req.parentPid, req.parentCaller);
      await dispatcher.attachLaneSettled(admitted.view, req.doorbellPort, {
        caller: proc.caller,
        generation: req.generation,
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
    if (supervisor.hasLane(laneId)) throw new VfsErrnoError(Errno.EEXIST, "Lane already attached");
    const admitted = supervisor.registerExternalLane(laneId, sab);
    try {
      dispatcher.attachAuthorityLane(admitted.view, (request) => this.handle(request, laneId));
    } catch (err) {
      supervisor.releaseLane(laneId);
      throw err;
    }
  }
}
