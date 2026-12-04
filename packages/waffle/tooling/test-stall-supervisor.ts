/**
 * The supervisor behind `test-stall-reporter.ts`. It runs `bun test` as an owned command
 * (`scripts/owned-command.ts`): its own process group and, on Linux, every process that carries
 * the command's owner token, so a child a test starts through a shell is retired too. Everything
 * it started is retired before it exits, after a pass, a failure, a stall, a signal, or the
 * reporter's own death: it runs in a process group of its own, so it outlives a reporter killed
 * with SIGKILL, notices the reporter is gone and tears the run down. A SIGKILL of this
 * supervisor itself is out of scope.
 *
 * Stall: no test started or ended for `WAFFLE_TEST_STALL_SECONDS` (default 300). It prints each
 * test process's file in flight and every thread's state and native stack, stops the run, and
 * exits 1. A SIGTERM or SIGINT stops the run and exits 143 or 130. Otherwise it exits with
 * `bun test`'s code.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { CommandCleanupError, startOwned } from "../scripts/owned-command.ts";

const PACKAGE = join(import.meta.dir, "..");
const PRELOAD = join(import.meta.dir, "test-progress-preload.ts");
const POLL_MS = 1000;
/** The longest timer the runtime keeps; the run has no deadline of its own. */
const NO_DEADLINE_MS = 2 ** 31 - 1;
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const;

const stallMs = Number(process.env.WAFFLE_TEST_STALL_SECONDS ?? 300) * 1000;
if (!(stallMs > 0)) throw new Error("WAFFLE_TEST_STALL_SECONDS must be a positive number");
const reporter = Number(process.env.WAFFLE_TEST_REPORTER);
if (!Number.isInteger(reporter) || reporter <= 0)
  throw new Error("Run tooling/test-stall-reporter.ts, which starts this supervisor");
const scratch = mkdtempSync(join(tmpdir(), "waffle-test-progress-"));
const progress = join(scratch, "marks");
writeFileSync(progress, "");

const stop = new AbortController();
let exit: number | undefined;
const stopWith = (code: number) => {
  exit ??= code;
  stop.abort();
};
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => stopWith(SIGNAL_EXIT[signal]));

const tests = startOwned(["bun", "test", "--preload", PRELOAD].concat(Bun.argv.slice(2)), {
  cwd: PACKAGE,
  env: { ...process.env, WAFFLE_TEST_PROGRESS: progress },
  output: "inherit",
  timeoutMs: NO_DEADLINE_MS,
  signal: stop.signal,
});
let seen = 0;
let since = performance.now();
const timer = setInterval(() => {
  if (stop.signal.aborted) return;
  if (!reporterAlive()) return stopWith(1);
  const size = statSync(progress).size;
  const now = performance.now();
  if (size !== seen) {
    seen = size;
    since = now;
    return;
  }
  if (now - since < stallMs) return;
  console.error(`\n${stallReport(now - since)}\n[test-stall] stopping the test run.`);
  stopWith(1);
}, POLL_MS);
process.exitCode = await settle();

async function settle(): Promise<number> {
  try {
    const { exitCode } = await tests.result;
    rmSync(scratch, { recursive: true, force: true });
    return exit ?? exitCode;
  } catch (error) {
    if (!(error instanceof CommandCleanupError)) throw error;
    console.error(`[test-stall] ${error.message}: ${scratch}`);
    return 1;
  } finally {
    clearInterval(timer);
  }
}

/** The reporter is this supervisor's parent until it dies; then the run has no one to report to. */
function reporterAlive(): boolean {
  if (process.platform === "linux") return parentOf(process.pid) === reporter;
  try {
    process.kill(reporter, 0);
    return true;
  } catch {
    return false;
  }
}

function parentOf(pid: number): number {
  const stat = readProc(`/proc/${pid}/stat`);
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
}

function stallReport(quiet: number): string {
  return [`[test-stall] no test started or ended for ${Math.round(quiet / 1000)} s.`]
    .concat(inFlight(progress), Array.from(processTree(tests.pid), nativeStacks))
    .join("\n");
}

/** Each test process's last mark: a test in flight, or between tests of a file. */
function inFlight(progress: string): string[] {
  const last = new Map<string, { sign: string; at: number; file: string }>();
  for (const line of readFileSync(progress, "utf8").split("\n")) {
    const [sign, pid, at, ...file] = line.split(" ");
    if (sign && pid) last.set(pid, { sign, at: Number(at), file: file.join(" ") });
  }
  if (!last.size) return ["[test-stall] no test started yet."];
  return Array.from(last, ([pid, mark]) => {
    const where = relative(PACKAGE, mark.file);
    const state = mark.sign === "+" ? "a test is in flight in" : "between tests of";
    const age = Math.round((Date.now() - mark.at) / 1000);
    return `[test-stall] pid ${pid}: ${state} ${where} (last mark ${age} s ago)`;
  });
}

/** `root` and its descendants, parents first. */
function processTree(root: number): number[] {
  const children = Bun.spawnSync(["pgrep", "-P", String(root)]).stdout.toString();
  const pids = children.split("\n").filter(Boolean).map(Number);
  return [root].concat(pids.flatMap(processTree));
}

/**
 * Every thread's name, state and kernel wait channel from /proc, then its native stack from gdb
 * (with sudo where ptrace needs it) when gdb can attach. Bun's release binary is stripped, so
 * its own frames show as addresses; thread names and libc frames still tell a futex wait apart.
 */
function nativeStacks(pid: number): string {
  const header = `[test-stall] threads of pid ${pid}: ${commandLine(pid)}\n${procThreads(pid)}`;
  const gdb = ["gdb", "-p", String(pid), "-batch", "-ex", "thread apply all bt 30"];
  for (const command of [gdb, ["sudo", "-n"].concat(gdb)]) {
    const stacks = run(command);
    if (stacks?.includes("\nThread ")) return `${header}\n${withoutGdbNoise(stacks)}`;
  }
  return `${header}\n(gdb could not attach)`;
}

function withoutGdbNoise(stacks: string): string {
  return stacks
    .split("\n")
    .filter((line) => !/^\[New LWP |^\[Thread debugging |^Using host libthread_db /.test(line))
    .join("\n");
}

function run(command: string[]): string | undefined {
  try {
    const result = Bun.spawnSync(command, { timeout: 120_000, stderr: "pipe" });
    return result.stdout.toString();
  } catch {
    return undefined;
  }
}

function commandLine(pid: number): string {
  return readProc(`/proc/${pid}/cmdline`).replaceAll("\0", " ").trim();
}

function procThreads(pid: number): string {
  return procTasks(pid)
    .map((task) => {
      const stat = readProc(`/proc/${pid}/task/${task}/stat`);
      const name = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      const wchan = readProc(`/proc/${pid}/task/${task}/wchan`);
      return `  ${task} ${name} state=${state} wchan=${wchan}`;
    })
    .join("\n");
}

function procTasks(pid: number): string[] {
  try {
    return readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
}

function readProc(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
