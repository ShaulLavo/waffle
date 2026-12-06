import { Errno, VfsErrnoError } from "../errno.js";
import type { KernelProcessTable } from "../kernel/process-table.js";
import type { VfsKernelDispatcher } from "../transport/kernel-dispatcher.js";
import type { LaneSupervisor } from "../transport/supervisor.js";
import type { PostReply } from "./page-replies.js";
import type { KernelWorkerRequest } from "./protocol.js";

/** The only requests a bound spawn port may send. */
const SPAWN_PORT_REQUESTS: ReadonlySet<KernelWorkerRequest["type"]> = new Set([
  "spawnFds",
  "exitProcess",
]);

type SpawnRequest = Extract<
  KernelWorkerRequest,
  { type: "spawnFds" | "attachSpawnedLane" | "publishProcess" | "fenceSpawnPort" }
>;

interface SpawnKernel {
  readonly supervisor: LaneSupervisor;
  readonly dispatcher: VfsKernelDispatcher;
  readonly processTable: KernelProcessTable;
}

/** Answers one request that arrived on `tag`, the way the page port's requests are answered. */
type Serve = (req: KernelWorkerRequest, tag: number, post: PostReply) => Promise<unknown>;

/**
 * Spawn records and their host ports. The page's own port is tag 0: it is never fenced and may
 * send anything. A bound port may send only `spawnFds` and `exitProcess`; its fence refuses
 * later requests, joins the admitted ones and reaps the records still pending under it.
 */
export class SpawnHost {
  /** Admitted requests that have not settled yet, per bound port. */
  private readonly ops = new Map<number, Set<Promise<void>>>();
  private readonly fenced = new Set<number>();
  private nextTag = 1;

  constructor(
    private readonly kernel: SpawnKernel,
    private readonly serve: Serve,
  ) {}

  admit(tag: number, type: KernelWorkerRequest["type"]): void {
    if (tag === 0) return;
    if (this.ops.has(tag) && !this.fenced.has(tag) && SPAWN_PORT_REQUESTS.has(type)) return;
    throw new VfsErrnoError(Errno.EBADF, "Spawn port refused");
  }

  track(tag: number, settled: Promise<void>): void {
    const ops = this.ops.get(tag);
    if (!ops) return;
    ops.add(settled);
    void settled.finally(() => ops.delete(settled));
  }

  async handle(req: SpawnRequest, tag: number): Promise<unknown> {
    const table = this.kernel.processTable;
    switch (req.type) {
      case "spawnFds":
        return table.spawnProcess(req.parentPid, req.childPid, req.fds, tag);
      case "attachSpawnedLane":
        return this.attach(req);
      case "publishProcess":
        return table.publishProcess(req.pid);
      case "fenceSpawnPort":
        await this.fence(req.spawnPort);
        return table.reapPending(req.spawnPort);
    }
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

  bind(port: MessagePort): number {
    const tag = this.nextTag++;
    this.ops.set(tag, new Set());
    const post: PostReply = (response, transfer = []) => port.postMessage(response, transfer);
    port.onmessage = (event: MessageEvent) => {
      void this.serve(event.data as KernelWorkerRequest, tag, post);
    };
    return tag;
  }

  async discardPort(tag: number, port: MessagePort): Promise<void> {
    port.onmessage = null;
    port.close();
    await this.fence(tag);
    await this.kernel.processTable.reapPending(tag);
    this.ops.delete(tag);
    this.fenced.delete(tag);
  }

  /** Each request on the port lands wholly before the fence or is refused after it. */
  private async fence(tag: number): Promise<void> {
    const ops = this.ops.get(tag);
    if (!ops) throw new VfsErrnoError(Errno.EINVAL, "Spawn port refused");
    this.fenced.add(tag);
    while (ops.size > 0) await Promise.allSettled(Array.from(ops));
  }
}
