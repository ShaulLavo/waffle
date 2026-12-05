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
  { name: "spawn", stdout: "child usr2 1 term 0\nchild ended -15\n", end: 0 },
  { name: "exec-ignore", stdout: "inherited ignore\nstill ignored 0\n", end: 0 },
  { name: "reset-handler", stdout: "handler\nreset 1\n", end: 0 },
  {
    name: "first-realtime",
    stdout: "add 0 full 32 0 33 0 34 1\npending 1\ndel 0 member 0\n",
    end: -34,
  },
  { name: "stop-query", stdout: "query 0 default 1\nset -1 einval 1\n", end: 0 },
  { name: "exec-mask-usr1", stdout: "default 1 blocked 1 pending 1\n", end: -10 },
  { name: "exec-mask-int", stdout: "default 1 blocked 1 pending 1\n", end: -2 },
  {
    name: "exec-mask-chld",
    stdout: "default 1 blocked 1 pending 1\nunblocked pending 0\n",
    end: 0,
  },
];

/** `tests/fixtures/abort-guest.c` linked as a Waffle command: abort ends it with SIGABRT. */
const abortCommandCase: SignalCase = { name: "abort-command", stdout: "", end: -6 };

/** Every case a runtime run reports, in order. */
export const runtimeSignalCases: readonly SignalCase[] = signalCases.concat(abortCommandCase);

export interface SignalCaseResult {
  readonly name: string;
  readonly stdout: string;
  readonly end: SignalCaseEnd | null;
}

export interface SignalGuests {
  /** `signal-guest.wasm`. */
  readonly signals: Uint8Array;
  /** `abort-command.wasm`. */
  readonly abortCommand: Uint8Array;
}

const signalPath = "/bin/signal-guest";
const abortPath = "/bin/abort-command";

/**
 * Run every case in `runtimeSignalCases` through one real runtime: its process owner, preview1
 * Workers and the kernel's signal cells. Browser pages pass their Worker entry points.
 */
export async function runSignalCases(
  guests: SignalGuests,
  options: RuntimeOptions = {},
): Promise<SignalCaseResult[]> {
  const runtime = createRuntime(options);
  const signals = guests.signals.slice();
  const abortCommand = guests.abortCommand.slice();
  const results: SignalCaseResult[] = [];
  try {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "signals",
        programs: [
          { path: signalPath, source: async () => signals },
          { path: abortPath, source: async () => abortCommand },
        ],
      }),
    ]);
    for (const { name } of signalCases) {
      results.push(await runCase(runtime, name, signalPath, [name]));
    }
    results.push(await runCase(runtime, abortCommandCase.name, abortPath, []));
  } finally {
    await runtime.dispose();
  }
  return results;
}

async function runCase(
  runtime: ReturnType<typeof createRuntime>,
  name: string,
  path: string,
  args: readonly string[],
): Promise<SignalCaseResult> {
  const { exit, stdout } = await runtime.run(path, args.slice(), { deadlineMs: 30_000 });
  let end: SignalCaseEnd | null = null;
  if (exit?.kind === "exited") end = exit.code;
  if (exit?.kind === "signaled") end = -exit.code;
  return { name, stdout: new TextDecoder().decode(stdout.bytes), end };
}
