/**
 * Runs `bun test` with this package's arguments and fails it when it stalls. A test that blocks
 * its thread forever (an untimed `Atomics.wait`) cannot be stopped by Bun's per-test timeout,
 * so the job would hang until CI kills it, with no word of where. When no test starts or ends
 * for `WAFFLE_TEST_STALL_SECONDS` (default 300), this prints the test files still in flight and
 * the native thread stacks of every test process, stops them, and exits 1.
 *
 * Usage: bun tooling/test-stall-reporter.ts ./tests --parallel=2
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const PACKAGE = join(import.meta.dir, "..");
const PRELOAD = join(import.meta.dir, "test-progress-preload.ts");
const POLL_MS = 1000;

const stallMs = Number(process.env.WAFFLE_TEST_STALL_SECONDS ?? 300) * 1000;
if (!(stallMs > 0)) throw new Error("WAFFLE_TEST_STALL_SECONDS must be a positive number");
const scratch = mkdtempSync(join(tmpdir(), "waffle-test-progress-"));
const progress = join(scratch, "marks");
writeFileSync(progress, "");

const tests = Bun.spawn(["bun", "test", "--preload", PRELOAD].concat(Bun.argv.slice(2)), {
  cwd: PACKAGE,
  stdio: ["inherit", "inherit", "inherit"],
  env: { ...process.env, WAFFLE_TEST_PROGRESS: progress },
});
let seen = 0;
let since = performance.now();
const timer = setInterval(() => {
  const size = statSync(progress).size;
  const now = performance.now();
  if (size !== seen) {
    seen = size;
    since = now;
    return;
  }
  if (now - since >= stallMs) stalled(now - since);
}, POLL_MS);
const code = await tests.exited;
clearInterval(timer);
rmSync(scratch, { recursive: true, force: true });
process.exit(code);

function stalled(quiet: number): void {
  clearInterval(timer);
  const report = [`[test-stall] no test started or ended for ${Math.round(quiet / 1000)} s.`]
    .concat(inFlight(), Array.from(processTree(tests.pid), nativeStacks))
    .join("\n");
  console.error(`\n${report}\n[test-stall] stopping the test run.`);
  for (const pid of processTree(tests.pid)) kill(pid);
  rmSync(scratch, { recursive: true, force: true });
  process.exit(1);
}

/** Each test process's last mark: a test in flight, or between tests of a file. */
function inFlight(): string[] {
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

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}
