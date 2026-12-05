import { createRuntime, type RuntimeOptions } from "../index.js";
import { defineProgramPackage, installPrograms } from "../programs/index.js";

/** How a run ended: a positive exit code, or the negated terminating signal. */
type SignalCaseEnd = number;

export interface SignalCase {
  readonly name: string;
  readonly stdout: string;
  readonly end: SignalCaseEnd;
}

/** `tests/fixtures/signal-guest.c`'s cases. Linux gives the same results natively. */
export const signalCases: readonly SignalCase[] = [
  { name: "blocked-default", stdout: "survived\npending 1\n", end: -2 },
  { name: "blocked-handler", stdout: "held 0 pending 1\ndelivered 1 pending 0\n", end: 0 },
  {
    name: "disposition-change",
    stdout:
      "term pending 1\nterm after ignore 0\nusr2 after default 1\nusr2 handled 1\n" +
      "chld pending 1\nchld after default 0\nhandled 1\n",
    end: 0,
  },
  { name: "abort-blocked", stdout: "", end: -6 },
  { name: "abort-ignored", stdout: "", end: -6 },
  { name: "abort-handler", stdout: "handler\n", end: -6 },
  {
    name: "spawn",
    stdout:
      "child int 1 usr2 0 term 0\nchosen ended -15\nchild int 0 usr2 1 term 0\ninherited ended -15\n",
    end: 0,
  },
];

export interface SignalCaseResult {
  readonly name: string;
  readonly stdout: string;
  readonly end: SignalCaseEnd | null;
}

const path = "/bin/signal-guest";

/**
 * Run every signal case through one real runtime: its process owner, preview1
 * Workers and the kernel's signal cells. Browser pages pass their Worker entry points.
 */
export async function runSignalCases(
  source: Uint8Array,
  options: RuntimeOptions = {},
): Promise<SignalCaseResult[]> {
  const runtime = createRuntime(options);
  const bytes = source.slice();
  const results: SignalCaseResult[] = [];
  try {
    await installPrograms(runtime, [
      defineProgramPackage({ name: "signals", programs: [{ path, source: async () => bytes }] }),
    ]);
    for (const { name } of signalCases) {
      const { exit, stdout } = await runtime.run(path, [name], { deadlineMs: 30_000 });
      let end: SignalCaseEnd | null = null;
      if (exit?.kind === "exited") end = exit.code;
      if (exit?.kind === "signaled") end = -exit.code;
      results.push({ name, stdout: new TextDecoder().decode(stdout.bytes), end });
    }
  } finally {
    await runtime.dispose();
  }
  return results;
}
