import { createRuntime } from "../../runtime.js";
import { SPAWN_LATENCY_CHILD, SPAWN_LATENCY_PARENT } from "./spawn-latency-guests.js";

export interface SpawnLatencyReport {
  readonly spawns: number;
  /** Median and p90 of the guest's `runtime_proc.spawn` return, in microseconds. */
  readonly spawnMedianUs: number;
  readonly spawnP90Us: number;
  /** Median of spawn to reaped child exit, in microseconds. */
  readonly exitMedianUs: number;
}

export interface SpawnLatencyOptions {
  readonly parent: Uint8Array<ArrayBuffer>;
  readonly child: Uint8Array<ArrayBuffer>;
  readonly spawns: number;
  readonly fsWorker: string | URL;
  readonly preview1Worker: string;
}

function percentile(sorted: readonly number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!;
}

/** Runs the parent guest once through the real runtime, broker and Workers. */
export async function measureSpawnLatency(
  options: SpawnLatencyOptions,
): Promise<SpawnLatencyReport> {
  const runtime = createRuntime({
    workers: { fs: options.fsWorker },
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
    ] as const) {
      // Byte-backed programs carry the interrupt rewrite, as installed commands do.
      runtime.registerProgram(path, { adapter: "spawn-latency", source });
      await runtime.filesystem.writeFile(path, source);
    }
    const { exit, stdout } = await runtime.run(SPAWN_LATENCY_PARENT, [], {
      stdout: { limitBytes: options.spawns * 16 },
    });
    if (exit?.kind !== "exited" || exit.code !== 0)
      throw new Error(`spawn-latency parent ended with ${JSON.stringify(exit)}`);
    const bytes = stdout.bytes;
    if (bytes.byteLength !== options.spawns * 16)
      throw new Error(`spawn-latency wrote ${bytes.byteLength} bytes`);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const spawn: number[] = [];
    const exited: number[] = [];
    for (let index = 0; index < options.spawns; index++) {
      spawn.push(Number(view.getBigUint64(index * 16, true)) / 1000);
      exited.push(Number(view.getBigUint64(index * 16 + 8, true)) / 1000);
    }
    spawn.sort((a, b) => a - b);
    exited.sort((a, b) => a - b);
    return {
      spawns: options.spawns,
      spawnMedianUs: Math.round(percentile(spawn, 0.5)),
      spawnP90Us: Math.round(percentile(spawn, 0.9)),
      exitMedianUs: Math.round(percentile(exited, 0.5)),
    };
  } finally {
    await runtime.dispose();
  }
}
