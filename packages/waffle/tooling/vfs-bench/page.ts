import { SharedFilesystem } from "../../browser/shared-fs.ts";
import type { GuestReply, GuestRequest } from "./guest.ts";
import type { GuestStep } from "./workloads.ts";

/** The timed workloads; one run performs them in this order. */
export type Workload = "install" | "vite" | "scan" | "reopen" | "edit" | "hot" | "save";
export type Backend = "indexeddb" | "opfs";

export interface WorkloadSample {
  readonly workload: Workload;
  /** Time the workload took, as its guest (or, for `reopen`, the page) saw it. */
  readonly ms: number;
  /** Time a whole-runtime sync then took to make the workload's writes durable. */
  readonly settleMs: number;
  readonly calls: number;
  readonly bytes: number;
  /** Median single-operation latency, for workloads that record one. */
  readonly p50Ms?: number;
  /** Total milliseconds per phase, for workloads that split their time (`save`). */
  readonly phases?: Readonly<Record<string, number>>;
}

export interface BenchRequest {
  readonly backend: Backend;
  /** Unique per run, so no run sees another run's workspace. */
  readonly tag: string;
}

function open(backend: Backend, name: string): SharedFilesystem {
  return new SharedFilesystem({
    storage: backend,
    name,
    worker: new URL("fs-worker.js", location.href),
  });
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** One guest Worker serves every step; each step gets a new lane, as a new process would. */
class Guest {
  private readonly worker = new Worker(new URL("guest.js", location.href), {
    type: "module",
    name: "vfs-bench-guest",
  });

  async step(fs: SharedFilesystem, step: GuestStep): Promise<Extract<GuestReply, { ok: true }>> {
    const connection = fs.fork();
    const reply = await new Promise<GuestReply>((resolve, reject) => {
      this.worker.onmessage = (event: MessageEvent<GuestReply>) => resolve(event.data);
      this.worker.onerror = (event) => reject(new Error(event.message));
      this.worker.postMessage({ step, connection } satisfies GuestRequest, [connection.port]);
    });
    await fs.quiesce(connection);
    if (!reply.ok) throw new Error(`guest step ${step} failed: ${reply.error}`);
    return reply;
  }

  close(): void {
    this.worker.terminate();
  }
}

async function settle(fs: SharedFilesystem): Promise<number> {
  const started = performance.now();
  await fs.sync();
  return performance.now() - started;
}

async function timed(
  guest: Guest,
  fs: SharedFilesystem,
  workload: Workload,
  step: GuestStep = workload as GuestStep,
): Promise<WorkloadSample> {
  const reply = await guest.step(fs, step);
  return {
    workload,
    ms: reply.ms,
    settleMs: await settle(fs),
    calls: reply.calls,
    bytes: reply.bytes,
    ...(reply.samples ? { p50Ms: median(reply.samples) } : {}),
    ...(reply.phases ? { phases: reply.phases } : {}),
  };
}

async function reopened(backend: Backend, name: string): Promise<SharedFilesystem> {
  const fs = open(backend, name);
  await fs.ready();
  return fs;
}

/** Install, start a dev server over it, crawl it, then reopen it cold. */
async function projectSession(guest: Guest, request: BenchRequest): Promise<WorkloadSample[]> {
  const name = `vfs-bench-${request.tag}-project`;
  let fs = await reopened(request.backend, name);
  const samples: WorkloadSample[] = [];
  try {
    samples.push(await timed(guest, fs, "install"));
    samples.push(await timed(guest, fs, "vite"));
    samples.push(await timed(guest, fs, "scan"));
    await fs.dispose();
    const started = performance.now();
    fs = await reopened(request.backend, name);
    const reply = await guest.step(fs, "reopen");
    samples.push({
      workload: "reopen",
      ms: performance.now() - started,
      settleMs: await settle(fs),
      calls: reply.calls,
      bytes: reply.bytes,
    });
  } finally {
    await fs.dispose();
  }
  return samples;
}

/** Edit a huge file the reopened kernel has never read, then hot traffic and durable saves. */
async function dataSession(guest: Guest, request: BenchRequest): Promise<WorkloadSample[]> {
  const name = `vfs-bench-${request.tag}-data`;
  let fs = await reopened(request.backend, name);
  const samples: WorkloadSample[] = [];
  try {
    await guest.step(fs, "huge-setup");
    await fs.dispose();
    fs = await reopened(request.backend, name);
    samples.push(await timed(guest, fs, "edit"));
    await guest.step(fs, "hot-setup");
    await settle(fs);
    samples.push(await timed(guest, fs, "hot"));
    samples.push(await timed(guest, fs, "save"));
  } finally {
    await fs.dispose();
  }
  return samples;
}

/**
 * The runner imports this from the served page bundle and calls it in the page.
 * @browserEntry
 */
export async function runVfsBench(request: BenchRequest): Promise<WorkloadSample[]> {
  const guest = new Guest();
  try {
    return (await projectSession(guest, request)).concat(await dataSession(guest, request));
  } finally {
    guest.close();
  }
}
