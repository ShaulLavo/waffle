import { createRuntime, type RuntimeOptions } from "../runtime.js";
import {
  posixModeCases,
  posixModesHome,
  posixModesProgram,
  type PosixModeCase,
} from "./fixtures/posix-modes-expected.js";

export interface PosixModeRun {
  readonly name: PosixModeCase;
  readonly lines: readonly string[];
  readonly exit: unknown;
  readonly stderr: string;
}

const decoder = new TextDecoder();

/**
 * Runs every case of the posix-modes C program through one real runtime, each
 * in its own fresh directory, and returns each case's output lines.
 */
export async function runPosixModeCases(
  source: Uint8Array<ArrayBuffer>,
  preview1Worker: string,
  workers?: RuntimeOptions["workers"],
): Promise<PosixModeRun[]> {
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    ...(workers ? { workers } : {}),
  });
  try {
    runtime.registerAdapter("posix-modes", (context, service) =>
      service.launchWorker(context, {
        worker: preview1Worker,
        request: { module: context.module, args: context.request.argv, env: context.request.env },
      }),
    );
    runtime.registerProgram(posixModesProgram, { adapter: "posix-modes", source });
    await runtime.filesystem.writeFile(posixModesProgram, source, { mode: 0o755 });
    const runs: PosixModeRun[] = [];
    for (const name of Object.keys(posixModeCases) as PosixModeCase[]) {
      const directory = `/work/${name}`;
      await runtime.filesystem.mkdirp(directory);
      const result = await runtime.run(posixModesProgram, [name, directory], {
        env: { HOME: posixModesHome },
        deadlineMs: 60_000,
      });
      runs.push({
        name,
        lines: decoder.decode(result.stdout.bytes).split("\n").filter(Boolean),
        exit: result.exit,
        stderr: decoder.decode(result.stderr.bytes),
      });
    }
    return runs;
  } finally {
    await runtime.dispose();
  }
}

/** Differences between each run and its expected lines; empty when every case matched. */
export function posixModeMismatches(runs: readonly PosixModeRun[]): string[] {
  return runs.flatMap((run) => {
    const expected = posixModeCases[run.name];
    const exited = run.exit as { kind?: string; code?: number } | undefined;
    const problems: string[] = [];
    if (exited?.kind !== "exited" || exited.code !== 0)
      problems.push(`${run.name}: exit ${JSON.stringify(run.exit)} ${run.stderr}`);
    if (run.lines.join("\n") !== expected.join("\n"))
      problems.push(`${run.name}: got\n${run.lines.join("\n")}\nexpected\n${expected.join("\n")}`);
    return problems;
  });
}
