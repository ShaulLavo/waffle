/**
 * The supervisor behind `reporter.ts`. It runs `bun test` as an owned command
 * (`scripts/owned-command.ts`): its own process group and, on Linux, every process that carries
 * the run's token, so a child a test starts through a shell is retired too. The token travels in
 * `WAFFLE_TEST_RUN`, not the owner variable, so each test still owns the commands it starts as an
 * outermost owner, exactly as under a plain `bun test`. Everything
 * it started is retired before it exits, after a pass, a failure, a stall, a signal, or the
 * reporter's own death: it runs in a process group of its own, so it outlives a reporter killed
 * with SIGKILL, notices the reporter is gone and tears the run down. A SIGKILL of this
 * supervisor itself is out of scope.
 *
 * Stall: no test started or ended for `WAFFLE_TEST_STALL_SECONDS` (default 300). The run has
 * failed from then on, even if the stalled test later finishes. It prints each test process's
 * file in flight at once, then every thread's state and native stack, collected under one
 * deadline that a signal or the run's end cuts short, and stops the run whether or not
 * collection succeeded; it exits 1. The stack tools run as owned commands too, so none outlives
 * the supervisor or holds its output open. A progress file it cannot read stops the run and
 * exits 1 as well. A SIGTERM or SIGINT stops the run and exits 143 or
 * 130, whatever else happened. Otherwise it exits with `bun test`'s code.
 */
import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { CommandCleanupError, startOwned, type OwnedCommand } from "../../scripts/owned-command.ts";

const PACKAGE = join(import.meta.dir, "..", "..");
const PRELOAD = join(import.meta.dir, "progress-preload.ts");
const POLL_MS = 1000;
/** The longest timer the runtime keeps; the run has no deadline of its own. */
const NO_DEADLINE_MS = 2 ** 31 - 1;
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const;
/** One deadline for all stack collection; the run stops when it passes. */
const STACKS_MS = 60_000;

const stallMs = Number(process.env.WAFFLE_TEST_STALL_SECONDS ?? 300) * 1000;
if (!(stallMs > 0)) throw new Error("WAFFLE_TEST_STALL_SECONDS must be a positive number");
const reporter = Number(process.env.WAFFLE_TEST_REPORTER);
if (!Number.isInteger(reporter) || reporter <= 0)
  throw new Error("Run tooling/test-stall/reporter.ts, which starts this supervisor");
const scratch = mkdtempSync(join(tmpdir(), "waffle-test-progress-"));
const progress = join(scratch, "marks");
writeFileSync(progress, "");

const stop = new AbortController();
/** A signal's exit code, which wins over every other outcome. */
let signalled: number | undefined;
/** The supervisor failed the run itself: a declared stall, or a reporter that died. */
let failed = false;
const fail = () => {
  failed = true;
  stop.abort();
};
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    signalled ??= SIGNAL_EXIT[signal];
    stop.abort();
  });

const tests = launch();
let seen = 0;
let stacks = Promise.resolve();
let since = performance.now();
const timer = setInterval(() => {
  if (stop.signal.aborted) return;
  if (!reporterAlive()) return fail();
  if (failed) return;
  const size = marksSize();
  if (size === undefined) return fail();
  const now = performance.now();
  if (size !== seen) {
    seen = size;
    since = now;
    return;
  }
  if (now - since < stallMs) return;
  failed = true;
  const quiet = Math.round((now - since) / 1000);
  console.error(
    [`\n[test-stall] no test started or ended for ${quiet} s.`].concat(inFlight()).join("\n"),
  );
  stacks = reportStacks();
}, POLL_MS);
process.exitCode = await settle();

/** `bun test` as an owned command; scratch goes with a launch that fails. */
function launch(): OwnedCommand {
  try {
    return startOwned([process.execPath, "test", "--preload", PRELOAD].concat(Bun.argv.slice(2)), {
      cwd: PACKAGE,
      env: { ...process.env, WAFFLE_TEST_PROGRESS: progress },
      marker: "WAFFLE_TEST_RUN",
      output: "inherit",
      timeoutMs: NO_DEADLINE_MS,
      signal: stop.signal,
    });
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}

/**
 * The progress file's size, read through a descriptor opened for reading, so a file this
 * supervisor can no longer read (gone, or its permissions changed) fails the run, which stops.
 */
function marksSize(): number | undefined {
  try {
    const marks = openSync(progress, "r");
    try {
      return fstatSync(marks).size;
    } finally {
      closeSync(marks);
    }
  } catch (error) {
    console.error(
      `[test-stall] cannot read the progress marks, stopping the test run: ${String(error)}`,
    );
    return undefined;
  }
}

/** Stacks of every test process, then stop the run, even if collecting them failed. */
async function reportStacks(): Promise<void> {
  const deadline = AbortSignal.any([stop.signal, AbortSignal.timeout(STACKS_MS)]);
  try {
    for (const pid of await processTree(tests.pid, deadline)) {
      if (deadline.aborted) break;
      console.error(await nativeStacks(pid, deadline));
    }
    if (deadline.aborted) console.error("[test-stall] stack collection was cut short.");
  } catch (error) {
    console.error(`[test-stall] stack collection failed: ${String(error)}`);
  } finally {
    console.error("[test-stall] stopping the test run.");
    stop.abort();
  }
}

async function settle(): Promise<number> {
  const [outcome] = await Promise.allSettled([tests.result]);
  clearInterval(timer);
  // The run is over: cut any stack collection short and wait until its tools retired.
  stop.abort();
  await stacks;
  if (outcome.status === "fulfilled") {
    rmSync(scratch, { recursive: true, force: true });
    return signalled ?? (failed ? 1 : outcome.value.exitCode);
  }
  if (!(outcome.reason instanceof CommandCleanupError)) throw outcome.reason;
  console.error(`[test-stall] ${outcome.reason.message}: ${scratch}`);
  return 1;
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
  const stat = readText(`/proc/${pid}/stat`);
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
}

/** Each test process's last mark: a test in flight, or between tests of a file. */
function inFlight(): string[] {
  const last = new Map<string, { sign: string; at: number; file: string }>();
  for (const line of readText(progress).split("\n")) {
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

/** `root` and its descendants, parents first: from /proc on Linux, else from pgrep. */
async function processTree(root: number, signal: AbortSignal): Promise<number[]> {
  const listed =
    process.platform === "linux"
      ? procChildren(root)
      : ((await capture(["pgrep", "-P", String(root)], signal)) ?? "");
  const children = listed.split(/\s+/).filter(Boolean).map(Number);
  const subtrees = await Promise.all(children.map((child) => processTree(child, signal)));
  return [root].concat(subtrees.flat());
}

function procChildren(pid: number): string {
  return procTasks(pid)
    .map((task) => readText(`/proc/${pid}/task/${task}/children`))
    .join(" ");
}

/**
 * Every thread's name, state and kernel wait channel from /proc, then its native stack from gdb
 * (with sudo where ptrace needs it) when gdb can attach. Bun's release binary is stripped, so
 * its own frames show as addresses; thread names and libc frames still tell a futex wait apart.
 */
async function nativeStacks(pid: number, signal: AbortSignal): Promise<string> {
  const header = `[test-stall] threads of pid ${pid}: ${commandLine(pid)}\n${procThreads(pid)}`;
  const gdb = ["gdb", "-p", String(pid), "-batch", "-ex", "thread apply all bt 30"];
  for (const command of [gdb, ["sudo", "-n"].concat(gdb)]) {
    const stacks = await capture(command, signal);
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

/**
 * A tool's stdout, or undefined when it is missing or was stopped. It runs as an owned command:
 * stopping it when `signal` aborts retires everything it started, and its output drains within
 * a bound even if something else kept the pipe.
 */
async function capture(command: string[], signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted) return undefined;
  let tool: OwnedCommand;
  try {
    tool = startOwned(command, { output: "pipe", timeoutMs: STACKS_MS, signal });
  } catch {
    return undefined;
  }
  const { stdout, stopped } = await tool.result;
  return stopped ? undefined : stdout;
}

function commandLine(pid: number): string {
  return readText(`/proc/${pid}/cmdline`).replaceAll("\0", " ").trim();
}

function procThreads(pid: number): string {
  return procTasks(pid)
    .map((task) => {
      const stat = readText(`/proc/${pid}/task/${task}/stat`);
      const name = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      const wchan = readText(`/proc/${pid}/task/${task}/wchan`);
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

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
