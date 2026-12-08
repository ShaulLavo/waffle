import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createRuntime, type Runtime } from "@waffle-os/runtime";
import { defineProgramPackage } from "@waffle-os/runtime/programs";
import { gitWasi } from "../src/index.ts";
import { nativeGitBinary } from "../scripts/build-git-wasi.ts";
import { FixtureName, type BuiltFixtures } from "./fixtures.ts";
import type {
  GitScenario,
  NativePathField,
  RequiredTrace2Child,
  ScenarioStep,
} from "./scenarios.ts";

export const MaintenanceMode = {
  FOREGROUND: "foreground",
  DISABLED: "disabled",
} as const;

export type MaintenanceModeValue = (typeof MaintenanceMode)[keyof typeof MaintenanceMode];

export interface Trace2ChildProcess {
  readonly sid: string;
  readonly startArgv: readonly string[];
  readonly cmdName: string | undefined;
  readonly exitCode: number | undefined;
}

export interface Trace2ChildLaunch {
  readonly parentSid: string;
  readonly childId: number;
  readonly useShell: boolean;
  readonly argv: readonly string[];
  readonly childExitCode: number | undefined;
  readonly childProcess: Trace2ChildProcess | undefined;
}

export interface StepOutcome {
  readonly args: readonly string[];
  readonly exit: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly markerBytes?: Buffer;
  readonly expectedCountObjectsSizeKiB?: number;
  readonly trace2Launches: readonly Trace2ChildLaunch[];
}

interface RawStepOutput {
  readonly exit: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

type GitStep = Extract<ScenarioStep, { kind: "git" }>;
type NonGitStep = Exclude<ScenarioStep, GitStep>;

const STEP_TIMEOUT_MS = 60_000;
const STDIO_LIMIT_BYTES = 8 << 20;
const PTY_COLS = 80;
const PTY_ROWS = 24;
const SIGNAL_EXIT_BASE = 128;
const UNKNOWN_EXIT_CODE = -1;
const SECTOR_SIZE_BYTES = 512;
const KIB_BYTES = 1024;
const PAGE_SIZE_BYTES = 4096;
const SECTORS_PER_PAGE = PAGE_SIZE_BYTES / SECTOR_SIZE_BYTES;
const FILE_MODE = 0o644;
const EXEC_MODE = 0o755;
const NEWLINE_BYTE = 0x0a;
const PAGER_ACTIVE_HEADER = Buffer.from("PAGER-ACTIVE\n");
const COUNT_OBJECTS_SIZE_PREFIX = Buffer.from("size: ");

const ExitKind = {
  EXITED: "exited",
  SIGNALED: "signaled",
} as const;

const Trace2EventKind = {
  START: "start",
  CMD_NAME: "cmd_name",
  EXIT: "exit",
  CHILD_START: "child_start",
  CHILD_EXIT: "child_exit",
} as const;

const NativePathBase = {
  ROOT: "root",
  NATIVE_BIN: "nativeBin",
} as const;

function exitCodeOf(
  exit:
    | { readonly kind: "exited"; readonly code: number }
    | { readonly kind: "signaled"; readonly signal: number }
    | { readonly kind: string }
    | null
    | undefined,
): number {
  if (!exit) return UNKNOWN_EXIT_CODE;
  if (exit.kind === ExitKind.EXITED && "code" in exit) return exit.code;
  if (exit.kind === ExitKind.SIGNALED && "signal" in exit) return SIGNAL_EXIT_BASE + exit.signal;
  return UNKNOWN_EXIT_CODE;
}

function baseGitEnv(
  rootPrefix: string,
  mode: MaintenanceModeValue,
  clearEnv: readonly string[] = [],
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const maintenance: Record<string, string> =
    mode === MaintenanceMode.FOREGROUND
      ? {
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: "maintenance.autoDetach",
          GIT_CONFIG_VALUE_0: "false",
          GIT_CONFIG_KEY_1: "gc.autoDetach",
          GIT_CONFIG_VALUE_1: "false",
        }
      : {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "maintenance.auto",
          GIT_CONFIG_VALUE_0: "false",
        };
  const env: Record<string, string> = {
    HOME: `${rootPrefix}/home`,
    PATH: "/usr/bin:/bin",
    TZ: "UTC",
    LC_ALL: "C",
    TERM: "dumb",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "A U Thor",
    GIT_AUTHOR_EMAIL: "author@example.com",
    GIT_AUTHOR_DATE: "1112911993 -0700",
    GIT_COMMITTER_NAME: "C O Mitter",
    GIT_COMMITTER_EMAIL: "committer@example.com",
    GIT_COMMITTER_DATE: "1112912053 -0700",
    GIT_EDITOR: ":",
    GIT_PAGER: "cat",
    GIT_MERGE_AUTOEDIT: "no",
    ...maintenance,
    ...extra,
  };
  for (const key of clearEnv) delete env[key];
  return env;
}

interface RawTrace2Event {
  readonly event?: unknown;
  readonly sid?: unknown;
  readonly child_id?: unknown;
  readonly use_shell?: unknown;
  readonly argv?: unknown;
  readonly name?: unknown;
  readonly code?: unknown;
}

interface MutableProcessTrace {
  readonly sid: string;
  startArgv: string[];
  cmdName: string | undefined;
  exitCode: number | undefined;
}

interface RawChildStart {
  readonly parentSid: string;
  readonly childId: number;
  readonly useShell: boolean;
  readonly argv: readonly string[];
}

function stringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function isDirectChildSid(parentSid: string, candidateSid: string): boolean {
  const prefix = `${parentSid}/`;
  if (!candidateSid.startsWith(prefix)) return false;
  return !candidateSid.slice(prefix.length).includes("/");
}

function getOrCreateProcessTrace(
  map: Map<string, MutableProcessTrace>,
  sid: string,
): MutableProcessTrace {
  const existing = map.get(sid);
  if (existing) return existing;
  const created: MutableProcessTrace = {
    sid,
    startArgv: [],
    cmdName: undefined,
    exitCode: undefined,
  };
  map.set(sid, created);
  return created;
}

function recordTrace2Event(
  event: RawTrace2Event,
  processes: Map<string, MutableProcessTrace>,
  starts: RawChildStart[],
  exits: Map<string, number>,
): void {
  if (typeof event.sid !== "string") return;
  if (event.event === Trace2EventKind.START && Array.isArray(event.argv)) {
    getOrCreateProcessTrace(processes, event.sid).startArgv = event.argv.map(String);
    return;
  }
  if (event.event === Trace2EventKind.CMD_NAME && typeof event.name === "string") {
    getOrCreateProcessTrace(processes, event.sid).cmdName = event.name;
    return;
  }
  if (event.event === Trace2EventKind.EXIT && typeof event.code === "number") {
    getOrCreateProcessTrace(processes, event.sid).exitCode = event.code;
    return;
  }
  if (
    event.event === Trace2EventKind.CHILD_START &&
    typeof event.child_id === "number" &&
    Array.isArray(event.argv)
  ) {
    starts.push({
      parentSid: event.sid,
      childId: event.child_id,
      useShell: Boolean(event.use_shell),
      argv: event.argv.map(String),
    });
    return;
  }
  if (
    event.event === Trace2EventKind.CHILD_EXIT &&
    typeof event.child_id === "number" &&
    typeof event.code === "number"
  ) {
    exits.set(`${event.sid}:${event.child_id}`, event.code);
  }
}

function matchDirectChildProcess(
  start: RawChildStart,
  processes: readonly MutableProcessTrace[],
  consumedSids: Set<string>,
): Trace2ChildProcess | undefined {
  // Only git child processes emit GIT_TRACE2_EVENT entries; non-git hooks/helpers must not claim them.
  const firstArg = start.argv[0];
  if (!firstArg || (firstArg !== "git" && basename(firstArg) !== "git")) return undefined;
  const expectedTail = start.argv.slice(1);
  for (const candidate of processes) {
    if (consumedSids.has(candidate.sid)) continue;
    if (!isDirectChildSid(start.parentSid, candidate.sid)) continue;
    if (!stringArraysEqual(candidate.startArgv.slice(1), expectedTail)) continue;
    consumedSids.add(candidate.sid);
    return candidate;
  }
  return undefined;
}

function parseTrace2Launches(jsonl: string): Trace2ChildLaunch[] {
  const processes = new Map<string, MutableProcessTrace>();
  const starts: RawChildStart[] = [];
  const exits = new Map<string, number>();

  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    recordTrace2Event(JSON.parse(trimmed) as RawTrace2Event, processes, starts, exits);
  }

  const processList = Array.from(processes.values());
  const consumedSids = new Set<string>();
  return starts.map((start) => ({
    parentSid: start.parentSid,
    childId: start.childId,
    useShell: start.useShell,
    argv: start.argv,
    childExitCode: exits.get(`${start.parentSid}:${start.childId}`),
    childProcess: matchDirectChildProcess(start, processList, consumedSids),
  }));
}

function isForegroundMaintenanceArgv(argv: readonly string[]): boolean {
  return (
    argv.length === 6 &&
    argv[0] === "git" &&
    argv[1] === "maintenance" &&
    argv[2] === "run" &&
    argv[3] === "--auto" &&
    (argv[4] === "--quiet" || argv[4] === "--no-quiet") &&
    argv[5] === "--no-detach"
  );
}

function countVerifiedMaintenanceLaunches(
  label: string,
  side: string,
  launches: readonly Trace2ChildLaunch[],
): number {
  let count = 0;
  for (const launch of launches) {
    const mentionsMaintenance = launch.argv.includes("maintenance");
    if (!mentionsMaintenance) continue;
    assert.ok(
      isForegroundMaintenanceArgv(launch.argv),
      `${label} [${side}]: unexpected maintenance child argv ${JSON.stringify(launch.argv)}`,
    );
    assert.equal(launch.useShell, false, `${label} [${side}]: maintenance child must not use shell`);
    assert.equal(
      launch.childExitCode,
      0,
      `${label} [${side}]: maintenance child_exit failed (code=${String(launch.childExitCode)})`,
    );
    assert.ok(
      launch.childProcess !== undefined,
      `${label} [${side}]: maintenance child_start had no correlated child process trace2 events`,
    );
    assert.equal(
      launch.childProcess.cmdName,
      "maintenance",
      `${label} [${side}]: maintenance child cmd_name mismatch`,
    );
    assert.equal(
      launch.childProcess.exitCode,
      0,
      `${label} [${side}]: maintenance child process exited with ${String(launch.childProcess.exitCode)}`,
    );
    count++;
  }
  return count;
}

function assertRequiredTrace2Child(
  label: string,
  side: string,
  launches: readonly Trace2ChildLaunch[],
  spec: RequiredTrace2Child,
): void {
  const requireNoShell = spec.requireNoShell ?? true;
  const matched = launches.find(
    (launch) =>
      stringArraysEqual(launch.argv, spec.argv) &&
      (!requireNoShell || launch.useShell === false) &&
      launch.childExitCode === 0 &&
      launch.childProcess !== undefined &&
      launch.childProcess.cmdName === spec.cmdName &&
      launch.childProcess.exitCode === 0,
  );
  assert.ok(
    matched !== undefined,
    `${label} [${side}]: trace2 did not verify child ${JSON.stringify(spec.argv)} (cmd_name=${spec.cmdName}) completing with exit 0; observed=${JSON.stringify(launches)}`,
  );
}

function isCountObjectsStep(args: readonly string[]): boolean {
  return args.includes("count-objects");
}

function computeNativeLooseSizeKiB(repoDir: string): number {
  const objectsDir = join(repoDir, ".git/objects");
  if (!existsSync(objectsDir)) return 0;
  let totalBytes = 0;
  for (const fanout of readdirSync(objectsDir)) {
    if (!/^[0-9a-f]{2}$/.test(fanout)) continue;
    const sub = join(objectsDir, fanout);
    for (const entry of readdirSync(sub)) {
      const st = lstatSync(join(sub, entry));
      if (st.isFile()) totalBytes += st.blocks * SECTOR_SIZE_BYTES;
    }
  }
  return Math.floor(totalBytes / KIB_BYTES);
}

async function computeWaffleLooseSizeKiB(runtime: Runtime): Promise<number> {
  const objectsDir = "/repo/.git/objects";
  const top = await runtime.filesystem.lookup(objectsDir);
  if (!top || top.kind !== "dir") return 0;
  let totalBlocks = 0;
  const files = await runtime.filesystem.listFiles(objectsDir);
  for (const rel of files) {
    const normalized = rel.startsWith("/") ? rel : `${objectsDir}/${rel}`;
    if (!/^\/repo\/\.git\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/.test(normalized)) continue;
    const stat = await runtime.filesystem.stat(normalized);
    if (!stat || stat.kind !== "file") continue;
    // Waffle's tmpfs/diskfs reports 8 x 512-byte sectors per 4 KiB page (0 for empty files).
    const blocks = stat.size === 0 ? 0 : Math.ceil(stat.size / PAGE_SIZE_BYTES) * SECTORS_PER_PAGE;
    totalBlocks += blocks;
  }
  return Math.floor((totalBlocks * SECTOR_SIZE_BYTES) / KIB_BYTES);
}

function makeFixturePackage(fixtures: BuiltFixtures) {
  return defineProgramPackage({
    name: "git-wasi-test-fixtures",
    programs: [
      { path: "/usr/bin/true", aliases: ["/bin/true"], wasm: fixtures.wasmUrls[FixtureName.TRUE] },
      { path: `/usr/bin/${FixtureName.MARKER}`, wasm: fixtures.wasmUrls[FixtureName.MARKER] },
      { path: `/usr/bin/${FixtureName.TEXTCONV}`, wasm: fixtures.wasmUrls[FixtureName.TEXTCONV] },
      { path: `/usr/bin/${FixtureName.PAGER}`, wasm: fixtures.wasmUrls[FixtureName.PAGER] },
      {
        path: `/usr/bin/${FixtureName.CWD_SUCCESSOR}`,
        wasm: fixtures.wasmUrls[FixtureName.CWD_SUCCESSOR],
      },
      { path: `/usr/bin/${FixtureName.NOEXEC}`, wasm: fixtures.wasmUrls[FixtureName.NOEXEC] },
    ],
  });
}

async function readTerminalToEnd(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    assert.ok(total <= STDIO_LIMIT_BYTES, `Waffle PTY output exceeded ${STDIO_LIMIT_BYTES} bytes`);
    chunks.push(next.value);
  }
  return Buffer.concat(chunks);
}

async function readOptionalWaffleBytes(
  runtime: Runtime,
  path: string,
): Promise<Buffer | undefined> {
  const lookup = await runtime.filesystem.lookup(path);
  if (lookup?.kind !== "file") return undefined;
  const bytes = await runtime.filesystem.readFile(path);
  return bytes ? Buffer.from(bytes) : undefined;
}

async function runWafflePtyStep(
  runtime: Runtime,
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
): Promise<RawStepOutput> {
  const terminal = runtime.openTerminal({ cols: PTY_COLS, rows: PTY_ROWS });
  const reader = terminal.output.getReader();
  const outputPromise = readTerminalToEnd(reader);
  let proc: ReturnType<Runtime["spawn"]> | undefined;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    proc = runtime.spawn("/usr/bin/git", Array.from(args), {
      cwd,
      env,
      terminal,
      deadlineMs: STEP_TIMEOUT_MS,
    });
    const timeoutError = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Waffle PTY step timed out after ${STEP_TIMEOUT_MS}ms: git ${args.join(" ")}`));
      }, STEP_TIMEOUT_MS + 5_000);
    });
    const run = await Promise.race([proc.result, timeoutError]);
    settled = true;
    clearTimeout(timer);
    if (run.stopRequested) {
      throw new Error(
        `Waffle PTY step stopped (${run.stopRequested}): git ${args.join(" ")}`,
      );
    }
    terminal.close();
    const rawOutput = await outputPromise;
    return { exit: exitCodeOf(run.exit), stdout: rawOutput, stderr: Buffer.alloc(0) };
  } finally {
    clearTimeout(timer);
    if (proc && !settled) {
      await proc.kill().catch(() => undefined);
    }
    terminal.close();
    await reader.cancel().catch(() => undefined);
    await outputPromise.catch(() => undefined);
  }
}

async function applyWaffleFsStep(
  runtime: Runtime,
  step: NonGitStep,
  fixtures: BuiltFixtures,
  hookIndex: number,
): Promise<void> {
  if (step.kind === "write") {
    const target = `/repo/${step.path}`;
    await runtime.filesystem.mkdirp(dirname(target));
    await runtime.filesystem.writeFile(target, step.text, { mode: FILE_MODE });
    return;
  }
  if (step.kind === "remove") {
    await runtime.filesystem.remove(`/repo/${step.path}`);
    return;
  }
  if (step.kind === "mkdir") {
    await runtime.filesystem.mkdirp(`/repo/${step.path}`);
    return;
  }
  const hookPkg = defineProgramPackage({
    name: `hook-${hookIndex}`,
    programs: [{ path: `/repo/${step.path}`, wasm: fixtures.wasmUrls[step.fixture] }],
  });
  await runtime.programs.onDemand(hookPkg);
}

async function runWaffleGitStep(
  runtime: Runtime,
  step: GitStep,
  mode: MaintenanceModeValue,
  traceIndex: number,
): Promise<StepOutcome> {
  const tracePath = `/tmp/trace2-${traceIndex}.jsonl`;
  const captureTrace2 = mode === MaintenanceMode.FOREGROUND || Boolean(step.requireTrace2Child);
  const extraEnv: Record<string, string> = {
    GIT_EXEC_PATH: "/usr/bin",
    ...(captureTrace2 ? { GIT_TRACE2_EVENT: tracePath } : {}),
    ...(step.markerFile ? { PAGER_MARKER_PATH: step.markerFile } : {}),
  };
  const env = baseGitEnv("", mode, step.clearEnv, extraEnv);
  const cwd = step.cwd ?? "/repo";

  let output: RawStepOutput;
  if (step.pty) {
    output = await runWafflePtyStep(runtime, step.args, cwd, env);
  } else {
    const run = await runtime.run("/usr/bin/git", Array.from(step.args), {
      cwd,
      env,
      deadlineMs: STEP_TIMEOUT_MS,
      stdout: { limitBytes: STDIO_LIMIT_BYTES },
      stderr: { limitBytes: STDIO_LIMIT_BYTES },
    });
    if (run.stopRequested) {
      throw new Error(
        `Waffle git step stopped (${run.stopRequested}): git ${step.args.join(" ")}`,
      );
    }
    assert.equal(
      run.stdout.truncated,
      false,
      `Waffle stdout truncated at ${STDIO_LIMIT_BYTES} bytes: git ${step.args.join(" ")}`,
    );
    assert.equal(
      run.stderr.truncated,
      false,
      `Waffle stderr truncated at ${STDIO_LIMIT_BYTES} bytes: git ${step.args.join(" ")}`,
    );
    output = {
      exit: exitCodeOf(run.exit),
      stdout: Buffer.from(run.stdout.bytes),
      stderr: Buffer.from(run.stderr.bytes),
    };
  }

  const traceBytes = captureTrace2 ? await readOptionalWaffleBytes(runtime, tracePath) : undefined;
  const trace2Launches = traceBytes ? parseTrace2Launches(traceBytes.toString("utf8")) : [];
  const markerBytes = step.markerFile
    ? await readOptionalWaffleBytes(runtime, step.markerFile)
    : undefined;
  const expectedCountObjectsSizeKiB = isCountObjectsStep(step.args)
    ? await computeWaffleLooseSizeKiB(runtime)
    : undefined;

  return {
    args: step.args,
    exit: output.exit,
    stdout: output.stdout,
    stderr: output.stderr,
    markerBytes,
    expectedCountObjectsSizeKiB,
    trace2Launches,
  };
}

async function runWaffleScenario(
  scenario: GitScenario,
  fixtures: BuiltFixtures,
  mode: MaintenanceModeValue,
): Promise<StepOutcome[]> {
  const runtime = createRuntime();
  const outcomes: StepOutcome[] = [];
  let traceIndex = 0;
  try {
    await runtime.programs.onDemand(gitWasi, makeFixturePackage(fixtures));
    await runtime.filesystem.mkdirp("/repo");
    await runtime.filesystem.mkdirp("/home");
    await runtime.filesystem.mkdirp("/tmp");
    // Ensure non-executable fixture binding is 0o644 so exec fails with EACCES.
    await runtime.filesystem.chmod(`/usr/bin/${FixtureName.NOEXEC}`, FILE_MODE);

    for (const step of scenario.steps) {
      if (step.kind !== "git") {
        await applyWaffleFsStep(runtime, step, fixtures, traceIndex);
        continue;
      }
      outcomes.push(await runWaffleGitStep(runtime, step, mode, traceIndex++));
    }
  } finally {
    await runtime.dispose();
  }
  return outcomes;
}

const NATIVE_PTY_PYTHON = `
import fcntl, os, pty, select, struct, subprocess, sys, termios

cols = int(sys.argv[1])
rows = int(sys.argv[2])
cwd = sys.argv[3]
cmd = sys.argv[4:]

master, slave = pty.openpty()
attrs = termios.tcgetattr(slave)
attrs[1] |= termios.OPOST | termios.ONLCR
termios.tcsetattr(slave, termios.TCSANOW, attrs)
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, cwd=cwd, close_fds=True)
os.close(slave)

chunks = []
while True:
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        chunks.append(data)
    elif proc.poll() is not None:
        try:
            while True:
                r2, _, _ = select.select([master], [], [], 0.05)
                if not r2:
                    break
                data = os.read(master, 65536)
                if not data:
                    break
                chunks.append(data)
        except OSError:
            pass
        break

os.close(master)
rc = proc.wait()
sys.stdout.buffer.write(b"".join(chunks))
sys.exit(rc if rc >= 0 else 128 - rc)
`;

function assertNativeSpawnSucceeded(
  run: ReturnType<typeof spawnSync>,
  description: string,
): number {
  if (run.error) {
    throw new Error(`Native oracle runner failed (${description}): ${run.error.message}`, {
      cause: run.error,
    });
  }
  if (run.signal !== null) {
    throw new Error(`Native oracle killed by signal ${run.signal} (${description})`);
  }
  if (run.status === null) {
    throw new Error(`Native oracle exited without a status code (${description})`);
  }
  return run.status;
}

function runNativePtyStep(
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
): RawStepOutput {
  const run = spawnSync(
    "python3",
    ["-c", NATIVE_PTY_PYTHON, String(PTY_COLS), String(PTY_ROWS), cwd, nativeGitBinary].concat(
      args,
    ),
    {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: STDIO_LIMIT_BYTES,
      timeout: STEP_TIMEOUT_MS,
    },
  );
  const exit = assertNativeSpawnSucceeded(run, `pty git ${args.join(" ")}`);
  const helperStderr = Buffer.isBuffer(run.stderr) ? run.stderr : Buffer.alloc(0);
  if (helperStderr.length > 0) {
    throw new Error(
      `Native PTY helper emitted unexpected stderr: ${helperStderr.toString("utf8")}`,
    );
  }
  return {
    exit,
    stdout: Buffer.isBuffer(run.stdout) ? run.stdout : Buffer.alloc(0),
    stderr: Buffer.alloc(0),
  };
}

function mapNativeArg(arg: string, root: string, nativeBinDir: string): string {
  const noexecMarker = `/usr/bin/${FixtureName.NOEXEC}`;
  if (arg.includes(noexecMarker)) {
    return arg.replaceAll(noexecMarker, join(nativeBinDir, FixtureName.NOEXEC));
  }
  if (arg.startsWith("/") && !arg.startsWith("/usr") && !arg.startsWith("/no/")) {
    return root + arg;
  }
  return arg;
}

function applyNativePathFields(
  stream: "stdout" | "stderr",
  bytes: Buffer,
  fields: readonly NativePathField[] | undefined,
  root: string,
  nativeBinDir: string,
  label: string,
): Buffer {
  if (!fields || fields.length === 0) return bytes;
  let result = bytes;
  for (const field of fields) {
    if (field.stream !== stream) continue;
    const nativePath =
      field.base === NativePathBase.NATIVE_BIN
        ? join(nativeBinDir, basename(field.virtualPath))
        : root + field.virtualPath;
    const needle = Buffer.from(field.before + nativePath + field.after);
    const replacement = Buffer.from(field.before + field.virtualPath + field.after);
    const index = result.indexOf(needle);
    assert.notEqual(
      index,
      -1,
      `${label}: expected pinned native path field ${JSON.stringify(field.virtualPath)} in ${stream}`,
    );
    assert.equal(
      result.indexOf(needle, index + needle.length),
      -1,
      `${label}: pinned native path field ${JSON.stringify(field.virtualPath)} matched multiple times in ${stream}`,
    );
    result = Buffer.concat([
      result.subarray(0, index),
      replacement,
      result.subarray(index + needle.length),
    ]);
  }
  return result;
}

function applyNativeFsStep(root: string, step: NonGitStep, fixtures: BuiltFixtures): void {
  if (step.kind === "write") {
    const target = join(root, "repo", step.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, step.text, { mode: FILE_MODE });
    return;
  }
  if (step.kind === "remove") {
    unlinkSync(join(root, "repo", step.path));
    return;
  }
  if (step.kind === "mkdir") {
    mkdirSync(join(root, "repo", step.path), { recursive: true });
    return;
  }
  const hookPath = join(root, "repo", step.path);
  mkdirSync(dirname(hookPath), { recursive: true });
  copyFileSync(fixtures.nativePaths[step.fixture], hookPath);
  chmodSync(hookPath, EXEC_MODE);
}

function runNativeGitStep(
  root: string,
  step: GitStep,
  fixtures: BuiltFixtures,
  mode: MaintenanceModeValue,
  traceIndex: number,
  stepLabel: string,
): StepOutcome {
  const tracePath = join(root, "tmp", `trace2-${traceIndex}.jsonl`);
  const captureTrace2 = mode === MaintenanceMode.FOREGROUND || Boolean(step.requireTrace2Child);
  const markerPath = step.markerFile ? root + step.markerFile : undefined;
  const extraEnv: Record<string, string> = {
    PATH: `${fixtures.nativeBinDir}:${dirname(nativeGitBinary)}:/usr/bin:/bin`,
    GIT_EXEC_PATH: dirname(nativeGitBinary),
    ...(captureTrace2 ? { GIT_TRACE2_EVENT: tracePath } : {}),
    ...(markerPath ? { PAGER_MARKER_PATH: markerPath } : {}),
  };
  const env = baseGitEnv(root, mode, step.clearEnv, extraEnv);
  const argv = step.args.map((arg) => mapNativeArg(arg, root, fixtures.nativeBinDir));
  const cwd = step.cwd ? root + step.cwd : join(root, "repo");

  let output: RawStepOutput;
  if (step.pty) {
    output = runNativePtyStep(argv, cwd, env);
  } else {
    const run = spawnSync(nativeGitBinary, argv, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: STDIO_LIMIT_BYTES,
      timeout: STEP_TIMEOUT_MS,
    });
    const exit = assertNativeSpawnSucceeded(run, `git ${step.args.join(" ")}`);
    output = {
      exit,
      stdout: Buffer.isBuffer(run.stdout) ? run.stdout : Buffer.alloc(0),
      stderr: Buffer.isBuffer(run.stderr) ? run.stderr : Buffer.alloc(0),
    };
  }

  const mappedStdout = applyNativePathFields(
    "stdout",
    output.stdout,
    step.nativePathFields,
    root,
    fixtures.nativeBinDir,
    stepLabel,
  );
  const mappedStderr = applyNativePathFields(
    "stderr",
    output.stderr,
    step.nativePathFields,
    root,
    fixtures.nativeBinDir,
    stepLabel,
  );
  const trace2Launches =
    captureTrace2 && existsSync(tracePath)
      ? parseTrace2Launches(readFileSync(tracePath, "utf8"))
      : [];
  const markerBytes = markerPath && existsSync(markerPath) ? readFileSync(markerPath) : undefined;
  const expectedCountObjectsSizeKiB = isCountObjectsStep(step.args)
    ? computeNativeLooseSizeKiB(join(root, "repo"))
    : undefined;

  return {
    args: step.args,
    exit: output.exit,
    stdout: mappedStdout,
    stderr: mappedStderr,
    markerBytes,
    expectedCountObjectsSizeKiB,
    trace2Launches,
  };
}

function runNativeScenario(
  scenario: GitScenario,
  fixtures: BuiltFixtures,
  mode: MaintenanceModeValue,
): StepOutcome[] {
  const scratchParent =
    process.env.GIT_WASI_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir();
  mkdirSync(scratchParent, { recursive: true });
  const root = mkdtempSync(resolve(scratchParent, "waffle-git-native-run-"));
  const outcomes: StepOutcome[] = [];
  let traceIndex = 0;
  try {
    for (const dir of ["repo", "home", "tmp"]) mkdirSync(join(root, dir));
    for (const step of scenario.steps) {
      if (step.kind !== "git") {
        applyNativeFsStep(root, step, fixtures);
        continue;
      }
      const stepLabel = `${scenario.name} [${mode}] step ${traceIndex} (git ${step.args.join(" ")})`;
      outcomes.push(runNativeGitStep(root, step, fixtures, mode, traceIndex++, stepLabel));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return outcomes;
}

function formatByteMismatch(label: string, stream: string, waffle: Buffer, native: Buffer): string {
  const maxPreview = 256;
  const minLen = Math.min(waffle.length, native.length);
  let diffAt = minLen;
  for (let i = 0; i < minLen; i++) {
    if (waffle[i] !== native[i]) {
      diffAt = i;
      break;
    }
  }
  const start = Math.max(0, diffAt - 32);
  return [
    `${label}: ${stream} byte mismatch at offset ${diffAt} (waffle=${waffle.length}B, native=${native.length}B)`,
    `  waffle hex: ${waffle.subarray(start, start + maxPreview).toString("hex")}`,
    `  native hex: ${native.subarray(start, start + maxPreview).toString("hex")}`,
    `  waffle latin1: ${JSON.stringify(waffle.subarray(start, start + maxPreview).toString("latin1"))}`,
    `  native latin1: ${JSON.stringify(native.subarray(start, start + maxPreview).toString("latin1"))}`,
  ].join("\n");
}

function assertExactBytes(label: string, stream: string, waffle: Buffer, native: Buffer): void {
  if (Buffer.compare(waffle, native) === 0) return;
  assert.fail(formatByteMismatch(label, stream, waffle, native));
}

function splitCountObjectsSizeLine(
  buf: Buffer,
  label: string,
  side: string,
): { readonly before: Buffer; readonly line: Buffer; readonly after: Buffer } {
  let lineStart = -1;
  if (buf.subarray(0, COUNT_OBJECTS_SIZE_PREFIX.length).equals(COUNT_OBJECTS_SIZE_PREFIX)) {
    lineStart = 0;
  } else {
    const marker = Buffer.concat([Buffer.from([NEWLINE_BYTE]), COUNT_OBJECTS_SIZE_PREFIX]);
    const idx = buf.indexOf(marker);
    if (idx !== -1) lineStart = idx + 1;
  }
  assert.notEqual(lineStart, -1, `${label} [${side}]: count-objects output missing 'size: ' line`);
  const nlIdx = buf.indexOf(NEWLINE_BYTE, lineStart);
  const lineEnd = nlIdx === -1 ? buf.length : nlIdx;
  return {
    before: buf.subarray(0, lineStart),
    line: buf.subarray(lineStart, lineEnd),
    after: buf.subarray(lineEnd),
  };
}

function checkCountObjectsStdoutBytes(
  label: string,
  nativeOut: Buffer,
  waffleOut: Buffer,
  expectedNativeSize: number,
  expectedWaffleSize: number,
): void {
  const nativeParts = splitCountObjectsSizeLine(nativeOut, label, "native");
  const waffleParts = splitCountObjectsSizeLine(waffleOut, label, "waffle");
  assertExactBytes(label, "count-objects stdout (before size:)", waffleParts.before, nativeParts.before);
  assertExactBytes(
    label,
    "count-objects native size: line",
    nativeParts.line,
    Buffer.from(`size: ${expectedNativeSize}`),
  );
  assertExactBytes(
    label,
    "count-objects waffle size: line",
    waffleParts.line,
    Buffer.from(`size: ${expectedWaffleSize}`),
  );
  assertExactBytes(label, "count-objects stdout (after size:)", waffleParts.after, nativeParts.after);
}

function assertStepExpectations(
  label: string,
  spec: GitStep,
  waffleOutcome: StepOutcome,
): void {
  if (spec.expectExit !== undefined) {
    assert.equal(waffleOutcome.exit, spec.expectExit, `${label}: unexpected exit code`);
  }
  if (spec.expectStdoutPrefix !== undefined) {
    const prefix = Buffer.from(spec.expectStdoutPrefix, "latin1");
    assert.ok(
      waffleOutcome.stdout.length >= prefix.length &&
        waffleOutcome.stdout.subarray(0, prefix.length).equals(prefix),
      `${label}: stdout did not start with expected prefix (${prefix.toString("hex")})`,
    );
  }
  if (spec.expectStderrExact !== undefined) {
    assertExactBytes(
      label,
      "expected stderr",
      waffleOutcome.stderr,
      Buffer.from(spec.expectStderrExact, "latin1"),
    );
  }
}

function assertStepOutcome(
  label: string,
  spec: GitStep,
  nativeOutcome: StepOutcome,
  waffleOutcome: StepOutcome,
  mode: MaintenanceModeValue,
): number {
  assert.equal(
    waffleOutcome.exit,
    nativeOutcome.exit,
    `${label}: exit code mismatch (waffle stderr=${JSON.stringify(waffleOutcome.stderr.toString("latin1"))})`,
  );
  if (isCountObjectsStep(nativeOutcome.args)) {
    checkCountObjectsStdoutBytes(
      label,
      nativeOutcome.stdout,
      waffleOutcome.stdout,
      nativeOutcome.expectedCountObjectsSizeKiB!,
      waffleOutcome.expectedCountObjectsSizeKiB!,
    );
  } else {
    assertExactBytes(label, "stdout", waffleOutcome.stdout, nativeOutcome.stdout);
  }
  assertExactBytes(label, "stderr", waffleOutcome.stderr, nativeOutcome.stderr);
  assertStepExpectations(label, spec, waffleOutcome);

  if (spec.markerFile) {
    assert.ok(nativeOutcome.markerBytes !== undefined, `${label}: native pager marker missing`);
    assert.ok(waffleOutcome.markerBytes !== undefined, `${label}: waffle pager marker missing`);
    assert.ok(
      waffleOutcome.markerBytes.subarray(0, PAGER_ACTIVE_HEADER.length).equals(PAGER_ACTIVE_HEADER),
      `${label}: missing PAGER-ACTIVE header`,
    );
    assertExactBytes(label, "pager marker", waffleOutcome.markerBytes, nativeOutcome.markerBytes);
  }

  if (spec.requireTrace2Child) {
    assertRequiredTrace2Child(label, "native", nativeOutcome.trace2Launches, spec.requireTrace2Child);
    assertRequiredTrace2Child(label, "waffle", waffleOutcome.trace2Launches, spec.requireTrace2Child);
  }

  if (mode !== MaintenanceMode.FOREGROUND) return 0;
  const nativeMaintCount = countVerifiedMaintenanceLaunches(
    label,
    "native",
    nativeOutcome.trace2Launches,
  );
  const waffleMaintCount = countVerifiedMaintenanceLaunches(
    label,
    "waffle",
    waffleOutcome.trace2Launches,
  );
  assert.equal(
    waffleMaintCount,
    nativeMaintCount,
    `${label}: foreground auto-maintenance launch count mismatch (native=${nativeMaintCount}, waffle=${waffleMaintCount})`,
  );
  return waffleMaintCount;
}

export async function verifyScenarioAgainstOracle(
  scenario: GitScenario,
  fixtures: BuiltFixtures,
  mode: MaintenanceModeValue,
): Promise<{ readonly steps: number; readonly maintenanceLaunches: number }> {
  const native = runNativeScenario(scenario, fixtures, mode);
  const waffle = await runWaffleScenario(scenario, fixtures, mode);
  assert.equal(waffle.length, native.length, `${scenario.name}: step count mismatch`);

  const gitSteps = scenario.steps.filter((step): step is GitStep => step.kind === "git");
  let maintenanceLaunches = 0;

  for (let i = 0; i < native.length; i++) {
    const label = `${scenario.name} [${mode}] step ${i} (git ${native[i]!.args.join(" ")})`;
    maintenanceLaunches += assertStepOutcome(label, gitSteps[i]!, native[i]!, waffle[i]!, mode);
  }

  return { steps: native.length, maintenanceLaunches };
}
