import { createRuntime } from "../../runtime.js";
import {
  SPAWN_LATENCY_CHAIN,
  SPAWN_LATENCY_CHILD,
  SPAWN_LATENCY_PARENT,
  type SpawnLatencyGuests,
} from "./spawn-latency-guests.js";

export interface SpawnLatencyReport {
  readonly spawns: number;
  /** Median and p90 of the guest's `runtime_proc.spawn` return, in microseconds. */
  readonly spawnMedianUs: number;
  readonly spawnP90Us: number;
  /** Median of spawn to reaped child exit, in microseconds. */
  readonly exitMedianUs: number;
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
}

function percentile(sorted: readonly number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!;
}

function spans(bytes: Uint8Array, spawns: number) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const spawn: number[] = [];
  const exited: number[] = [];
  for (let index = 0; index < spawns; index++) {
    spawn.push(Number(view.getBigUint64(index * 16, true)) / 1000);
    exited.push(Number(view.getBigUint64(index * 16 + 8, true)) / 1000);
  }
  spawn.sort((a, b) => a - b);
  exited.sort((a, b) => a - b);
  return { spawn, exited };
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
    const { exit, stdout } = await runtime.run(SPAWN_LATENCY_PARENT, [], {
      stdout: { limitBytes: options.spawns * 16 },
    });
    if (exit?.kind !== "exited" || exit.code !== 0)
      throw new Error(`spawn-latency parent ended with ${JSON.stringify(exit)}`);
    if (stdout.bytes.byteLength !== options.spawns * 16)
      throw new Error(`spawn-latency wrote ${stdout.bytes.byteLength} bytes`);
    const { spawn, exited } = spans(stdout.bytes, options.spawns);
    const memoryBytes = await options.memory?.();
    return {
      spawns: options.spawns,
      spawnMedianUs: Math.round(percentile(spawn, 0.5)),
      spawnP90Us: Math.round(percentile(spawn, 0.9)),
      exitMedianUs: Math.round(percentile(exited, 0.5)),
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
