import { createRuntime } from "../../runtime.js";
import {
  SPAWN_LATENCY_CHAIN,
  SPAWN_LATENCY_CHILD,
  SPAWN_LATENCY_ENTRY_LOG,
  SPAWN_LATENCY_PARENT,
  spawnLatencySlot,
  type SpawnLatencyGuests,
} from "./spawn-latency-guests.js";

export interface SpawnLatencyReport {
  readonly spawns: number;
  /** Median and p90 of the guest's `runtime_proc.spawn` return, in microseconds. */
  readonly spawnMedianUs: number;
  readonly spawnP90Us: number;
  /** Median of spawn to reaped child exit, in microseconds. */
  readonly exitMedianUs: number;
  /**
   * With `entry`: medians from the parent's wall clock just before `runtime_proc.spawn` to the
   * first and the last child entering `_start` in that iteration (wall clocks across realms).
   */
  readonly entryFirstMedianUs?: number;
  readonly entryLastMedianUs?: number;
  /** Memory in use with the runtime still live, when the engine reports it. */
  readonly memoryBytes?: number;
}

export interface SpawnLatencyOptions extends SpawnLatencyGuests {
  readonly spawns: number;
  readonly fsWorker: string | URL;
  readonly preview1Worker: string;
  /** The process-owner Worker, on trees that have one; bundled pages must name it. */
  readonly processOwnerWorker?: string;
  /** The notification Worker; bundled pages running built-in Preview 1 raw-file launches name it. */
  readonly notificationWorker?: string;
  /** When true, leave the child unregistered so spawns exercise warmed raw VFS `.wasm` hits. */
  readonly rawChild?: boolean;
  /** Sample memory once the run finished, before disposal. */
  readonly memory?: () => Promise<number | undefined>;
  /** The guests were compiled with `entry`: report spawn-to-entry as well. */
  readonly entry?: boolean;
}

function percentile(sorted: readonly number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!;
}

function spans(bytes: Uint8Array, spawns: number, entry: boolean) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const slot = spawnLatencySlot(entry);
  const spawn: number[] = [];
  const exited: number[] = [];
  const started: bigint[] = [];
  for (let index = 0; index < spawns; index++) {
    spawn.push(Number(view.getBigUint64(index * slot, true)) / 1000);
    exited.push(Number(view.getBigUint64(index * slot + 8, true)) / 1000);
    if (entry) started.push(view.getBigUint64(index * slot + 16, true));
  }
  spawn.sort((a, b) => a - b);
  exited.sort((a, b) => a - b);
  return { spawn, exited, started };
}

/**
 * Pair each iteration's wall start with the child entries logged before the next iteration
 * started: the first and the last of them (a pipeline starts two children).
 */
function entrySpans(started: readonly bigint[], log: Uint8Array) {
  const view = new DataView(log.buffer, log.byteOffset, log.byteLength);
  const entries = Array.from({ length: log.byteLength / 8 }, (_, index) =>
    view.getBigUint64(index * 8, true),
  ).sort((a, b) => (a < b ? -1 : Number(a > b)));
  const first: number[] = [];
  const last: number[] = [];
  let at = 0;
  for (let index = 0; index < started.length; index++) {
    const start = started[index]!;
    const end = started[index + 1];
    while (at < entries.length && entries[at]! < start) at++;
    const from = at;
    while (at < entries.length && (end === undefined || entries[at]! < end)) at++;
    if (at === from) continue;
    first.push(Number(entries[from]! - start) / 1000);
    last.push(Number(entries[at - 1]! - start) / 1000);
  }
  first.sort((a, b) => a - b);
  last.sort((a, b) => a - b);
  return { first, last };
}

/** Runs the parent guest once through the real runtime, broker and Workers. */
export async function measureSpawnLatency(
  options: SpawnLatencyOptions,
): Promise<SpawnLatencyReport> {
  const runtime = createRuntime({
    workers: {
      fs: options.fsWorker,
      preview1: options.preview1Worker,
      ...(options.notificationWorker ? { notification: options.notificationWorker } : {}),
      ...(options.processOwnerWorker ? { processOwner: options.processOwnerWorker } : {}),
    },
    filesystem: { storage: "memory" },
  });
  try {
    runtime.registerAdapter("spawn-latency", (context, service) =>
      service.launchWorker(context, {
        worker: options.preview1Worker,
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
        },
      }),
    );
    for (const [path, source] of [
      [SPAWN_LATENCY_PARENT, options.parent],
      [SPAWN_LATENCY_CHILD, options.child],
      [SPAWN_LATENCY_CHAIN, options.chain],
    ] as const) {
      await runtime.filesystem.writeFile(path, source, { mode: 0o755 });
      if (options.rawChild && path === SPAWN_LATENCY_CHILD) continue;
      // Byte-backed programs carry the interrupt rewrite, as installed commands do.
      runtime.registerProgram(path, { adapter: "spawn-latency", source });
    }
    if (options.rawChild) {
      // Warm the raw VFS revision module cache before the timed loop.
      const warm = await runtime.run(SPAWN_LATENCY_CHILD);
      if (warm.exit?.kind !== "exited" || warm.exit.code !== 0) {
        throw new Error(`spawn-latency raw-file warmup ended with ${JSON.stringify(warm.exit)}`);
      }
    }
    const entry = options.entry === true;
    const bytes = options.spawns * spawnLatencySlot(entry);
    const { exit, stdout } = await runtime.run(SPAWN_LATENCY_PARENT, [], {
      stdout: { limitBytes: bytes },
    });
    if (exit?.kind !== "exited" || exit.code !== 0)
      throw new Error(`spawn-latency parent ended with ${JSON.stringify(exit)}`);
    if (stdout.bytes.byteLength !== bytes)
      throw new Error(`spawn-latency wrote ${stdout.bytes.byteLength} bytes`);
    const { spawn, exited, started } = spans(stdout.bytes, options.spawns, entry);
    const memoryBytes = await options.memory?.();
    const log = entry ? await runtime.filesystem.readFile(SPAWN_LATENCY_ENTRY_LOG) : undefined;
    if (entry && !log) throw new Error("spawn-latency children logged no entry");
    const entered = log ? entrySpans(started, log) : undefined;
    return {
      spawns: options.spawns,
      spawnMedianUs: Math.round(percentile(spawn, 0.5)),
      spawnP90Us: Math.round(percentile(spawn, 0.9)),
      exitMedianUs: Math.round(percentile(exited, 0.5)),
      ...(entered
        ? {
            entryFirstMedianUs: Math.round(percentile(entered.first, 0.5)),
            entryLastMedianUs: Math.round(percentile(entered.last, 0.5)),
          }
        : {}),
      ...(memoryBytes === undefined ? {} : { memoryBytes }),
    };
  } finally {
    await runtime.dispose();
  }
}

/** Served paths of one workload's guests. */
export interface SpawnLatencyWire {
  readonly parent: string;
  readonly child: string;
  readonly chain: string;
}

type MemorySample = () => Promise<{ bytes: number }>;

/** Engines may expose the sampler yet refuse it, as headless Chromium does. */
async function sampleMemory(sample: MemorySample): Promise<number | undefined> {
  try {
    return (await sample.call(performance)).bytes;
  } catch {
    return undefined;
  }
}

/**
 * The in-page half of a browser run: fetch one workload's guests and measure `runs` times.
 * The last run samples memory where the engine supports it.
 */
export async function measureSpawnLatencyPage(options: {
  readonly runs: number;
  readonly spawns: number;
  readonly wire: SpawnLatencyWire;
  readonly processOwnerWorker?: string;
  readonly notificationWorker?: string;
  readonly rawChild?: boolean;
}): Promise<SpawnLatencyReport[]> {
  const load = async (name: string) => new Uint8Array(await (await fetch(name)).arrayBuffer());
  const guests = {
    parent: await load(options.wire.parent),
    child: await load(options.wire.child),
    chain: await load(options.wire.chain),
  };
  const sample = (performance as { measureUserAgentSpecificMemory?: MemorySample })
    .measureUserAgentSpecificMemory;
  const results: SpawnLatencyReport[] = [];
  for (let run = 0; run < options.runs; run++) {
    const last = run === options.runs - 1 && sample && crossOriginIsolated;
    const memory = last ? () => sampleMemory(sample) : undefined;
    results.push(
      await measureSpawnLatency({
        ...guests,
        spawns: options.spawns,
        fsWorker: "/fs-worker.js",
        preview1Worker: "/preview1-worker.js",
        ...(options.notificationWorker ? { notificationWorker: options.notificationWorker } : {}),
        ...(options.processOwnerWorker ? { processOwnerWorker: options.processOwnerWorker } : {}),
        ...(options.rawChild ? { rawChild: true } : {}),
        ...(memory ? { memory } : {}),
      }),
    );
  }
  return results;
}
