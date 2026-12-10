import { createRuntime, type WorkerSource } from "../../runtime.js";
import { PG, PG_GATED, PG_SCENARIOS } from "./process-groups-paths.js";

export type ProcessGroupGuests = Record<string, Uint8Array<ArrayBuffer>>;

export interface ProcessGroupRunOptions {
  readonly guests: ProcessGroupGuests;
  readonly fsWorker: WorkerSource;
  readonly processOwnerWorker?: WorkerSource;
  readonly notificationWorker?: WorkerSource;
  readonly preview1Worker: WorkerSource;
}

export type ProcessGroupReports = Record<string, readonly number[]>;

/**
 * Runs one scenario as a runtime root through the real broker and Workers. Gated programs
 * launch only after the scenario writes its first stderr marker.
 */
async function runScenario(path: string, options: ProcessGroupRunOptions): Promise<number[]> {
  const runtime = createRuntime({
    workers: {
      fs: options.fsWorker,
      ...(options.processOwnerWorker ? { processOwner: options.processOwnerWorker } : {}),
      ...(options.notificationWorker ? { notification: options.notificationWorker } : {}),
    },
    filesystem: { storage: "memory" },
  });
  const opened = Promise.withResolvers<void>();
  try {
    const launch =
      (gated: boolean) =>
      async (
        context: Parameters<Parameters<typeof runtime.registerAdapter>[1]>[0],
        service: Parameters<Parameters<typeof runtime.registerAdapter>[1]>[1],
      ) => {
        if (gated) await opened.promise;
        return service.launchWorker(context, {
          worker: options.preview1Worker,
          request: {
            module: context.module,
            args: context.request.argv,
            env: context.request.env,
            interruptible: context.interruptible,
          },
        });
      };
    runtime.registerAdapter("pg", launch(false));
    runtime.registerAdapter("pg-gated", launch(true));
    for (const [program, source] of Object.entries(options.guests)) {
      const adapter = PG_GATED.includes(program) ? "pg-gated" : "pg";
      runtime.registerProgram(program, { adapter, source });
      await runtime.filesystem.writeFile(program, source, { mode: 0o755 });
    }
    const { exit, stdout } = await runtime.run(path, [], {
      stdout: { limitBytes: 4096 },
      stderr: { limitBytes: 4096, onChunk: () => void opened.resolve() },
    });
    if (exit?.kind !== "exited" || exit.code !== 0)
      throw new Error(`${path} ended with ${JSON.stringify(exit)}`);
    const bytes = stdout.bytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return Array.from({ length: bytes.byteLength >> 2 }, (_, index) =>
      view.getInt32(index * 4, true),
    );
  } finally {
    opened.resolve();
    await runtime.dispose();
  }
}

export async function runProcessGroupScenarios(
  options: ProcessGroupRunOptions,
): Promise<ProcessGroupReports> {
  const reports: Record<string, number[]> = {};
  for (const path of PG_SCENARIOS) reports[path] = await runScenario(path, options);
  return reports;
}

const ACCES = -2;
const NOENT = -44;
const NOTSUP = -58;
const PERM = -63;
const SRCH = -71;
const signaled = (signal: number) => 1000 + signal;

function expectEqual(found: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    found.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

/** Every mismatch between the scenario records and POSIX, as readable lines. */
export function processGroupFailures(reports: ProcessGroupReports): string[] {
  const found: string[] = [];
  // A host launch joins its runtime root's session and group, so it can start its own session.
  const [self = 0, root = 0] = reports[PG.host] ?? [];
  expectEqual(found, "host launch", reports[PG.host], [
    self,
    root,
    root,
    root,
    self,
    PERM,
    SRCH,
    0,
  ]);
  if (self === root) found.push("host launch leads its runtime root's group");

  const [parent = 0, session = 0, a = 0, , , b = 0, , c = 0] = reports[PG.attrs] ?? [];
  expectEqual(found, "spawn attributes", reports[PG.attrs], [
    parent,
    session,
    a,
    a,
    session,
    b,
    a,
    c,
    c,
    c,
    PERM,
    PERM,
    0,
    signaled(15),
    signaled(15),
    0,
    signaled(9),
    SRCH,
  ]);
  if (!(a > 0 && b > 0 && c > 0)) found.push(`spawn attributes: bad pids ${a} ${b} ${c}`);

  const [, , leader = 0, joined = 0, , gated = 0] = reports[PG.reserved] ?? [];
  expectEqual(found, "reserved signal", reports[PG.reserved], [
    0,
    0,
    leader,
    joined,
    leader,
    gated,
    signaled(15),
    0,
    signaled(15),
  ]);

  expectEqual(found, "exec racing setpgid", reports[PG.execRace], [0, 1, ACCES, 0, signaled(15)]);
  expectEqual(found, "failed exec rollback reopens generation 1", reports[PG.execFail], [
    NOENT,
    NOTSUP,
    0,
    1,
    0,
    1,
    9,
  ]);

  // The mover records first; its parent, the scenario root, records last.
  const [mover = 0] = reports[PG.move] ?? [];
  const [moveRoot = 0, group = 0] = (reports[PG.move] ?? []).slice(-3);
  expectEqual(found, "parent moving groups while spawning", reports[PG.move], [
    mover,
    group,
    0,
    group,
    mover,
    group,
    0,
    0,
    0,
    signaled(15),
    signaled(15),
    moveRoot,
    group,
    0,
  ]);

  // The thread member records first, then its process.
  const [member = 0, , , , process = 0, inherited = 0] = reports[PG.threads] ?? [];
  expectEqual(found, "thread member", reports[PG.threads], [
    process,
    inherited,
    process,
    process,
    process,
    inherited,
    0,
    process,
    process,
    PERM,
  ]);
  if (member !== process || process === inherited)
    found.push(`thread member ${member} is not process ${process} outside group ${inherited}`);
  return found;
}
