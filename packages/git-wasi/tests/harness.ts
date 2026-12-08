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
  readonly childPid: number | undefined;
  readonly useShell: boolean;
  readonly argv: readonly string[];
  readonly childExitCode: number | undefined;
  readonly childProcess: Trace2ChildProcess | undefined;
}

export interface PackFiles {
  readonly pack: Buffer;
  readonly idx: Buffer;
}

export interface StepOutcome {
  readonly args: readonly string[];
  readonly exit: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly markerBytes?: Buffer;
  readonly packFiles?: PackFiles;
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
const PACK_HEADER_V2 = Buffer.from("PACK\x00\x00\x00\x02", "latin1");
const PACK_IDX_HEADER_V2 = Buffer.from([0xff, 0x74, 0x4f, 0x63, 0x00, 0x00, 0x00, 0x02]);
const COUNT_OBJECTS_SIZE_PREFIX = Buffer.from("size: ");
const OUTER_PTY_TIMEOUT_SLACK_MS = 10_000;
const HEX_RADIX = 16;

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
  readonly pid?: unknown;
  readonly use_shell?: unknown;
  readonly argv?: unknown;
  readonly name?: unknown;
  readonly code?: unknown;
}

interface RawChildExit {
  readonly code: number;
  readonly pid: number;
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

function parseSidPid(sid: string): number | undefined {
  const leaf = sid.slice(sid.lastIndexOf("/") + 1);
  const match = /-P([0-9a-fA-F]+)$/.exec(leaf);
  if (!match) return undefined;
  return Number.parseInt(match[1]!, HEX_RADIX);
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
  exits: Map<string, RawChildExit>,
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
    typeof event.code === "number" &&
    typeof event.pid === "number"
  ) {
    exits.set(`${event.sid}:${event.child_id}`, { code: event.code, pid: event.pid });
  }
}

function matchDirectChildProcess(
  start: RawChildStart,
  exit: RawChildExit | undefined,
  processes: readonly MutableProcessTrace[],
  consumedSids: Set<string>,
): Trace2ChildProcess | undefined {
  // Only git child processes emit GIT_TRACE2_EVENT entries; non-git hooks/helpers must not claim them.
  const firstArg = start.argv[0];
  if (!firstArg || (firstArg !== "git" && basename(firstArg) !== "git")) return undefined;
  if (!exit || exit.pid <= 0) return undefined;
  for (const candidate of processes) {
    if (consumedSids.has(candidate.sid)) continue;
    if (!isDirectChildSid(start.parentSid, candidate.sid)) continue;
    if (parseSidPid(candidate.sid) !== exit.pid) continue;
    consumedSids.add(candidate.sid);
    return candidate;
  }
  return undefined;
}

export function parseTrace2Launches(jsonl: string): Trace2ChildLaunch[] {
  const processes = new Map<string, MutableProcessTrace>();
  const starts: RawChildStart[] = [];
  const exits = new Map<string, RawChildExit>();

  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    recordTrace2Event(JSON.parse(trimmed) as RawTrace2Event, processes, starts, exits);
  }

  const processList = Array.from(processes.values());
  const consumedSids = new Set<string>();
  return starts.map((start) => {
    const exit = exits.get(`${start.parentSid}:${start.childId}`);
    return {
      parentSid: start.parentSid,
      childId: start.childId,
      childPid: exit?.pid,
      useShell: start.useShell,
      argv: start.argv,
      childExitCode: exit?.code,
      childProcess: matchDirectChildProcess(start, exit, processList, consumedSids),
    };
  });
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
    assert.equal(
      launch.useShell,
      false,
      `${label} [${side}]: maintenance child must not use shell`,
    );
    assert.equal(
      launch.childExitCode,
      0,
      `${label} [${side}]: maintenance child_exit failed (code=${String(launch.childExitCode)})`,
    );
    assert.ok(
      launch.childProcess !== undefined,
      `${label} [${side}]: maintenance child_start had no PID-correlated child process trace2 events (pid=${String(launch.childPid)})`,
    );
    assert.ok(
      stringArraysEqual(launch.childProcess.startArgv.slice(1), launch.argv.slice(1)),
      `${label} [${side}]: maintenance child start argv mismatch (${JSON.stringify(launch.childProcess.startArgv)} vs ${JSON.stringify(launch.argv)})`,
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
      stringArraysEqual(launch.childProcess.startArgv.slice(1), launch.argv.slice(1)) &&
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

async function readTerminalToEnd(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Buffer> {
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
  void outputPromise.catch(() => undefined);
  const outputFailure = outputPromise.then(
    () => new Promise<never>(() => {}),
    (error: unknown) => {
      throw error;
    },
  );
  void outputFailure.catch(() => undefined);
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
        reject(
          new Error(`Waffle PTY step timed out after ${STEP_TIMEOUT_MS}ms: git ${args.join(" ")}`),
        );
      }, STEP_TIMEOUT_MS + 5_000);
    });
    const run = await Promise.race([proc.result, timeoutError, outputFailure]);
    settled = true;
    clearTimeout(timer);
    if (run.stopRequested) {
      throw new Error(`Waffle PTY step stopped (${run.stopRequested}): git ${args.join(" ")}`);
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

function parsePackHash(stdout: Buffer, label: string): string {
  const hash = stdout.toString("utf8").trim();
  assert.match(
    hash,
    /^[0-9a-f]{40}$/,
    `${label}: expected 40-hex pack hash, got ${JSON.stringify(hash)}`,
  );
  return hash;
}

async function readWafflePackFiles(
  runtime: Runtime,
  prefix: string,
  stdout: Buffer,
  label: string,
): Promise<PackFiles> {
  const hash = parsePackHash(stdout, label);
  const packPath = `${prefix}-${hash}.pack`;
  const idxPath = `${prefix}-${hash}.idx`;
  const pack = await readOptionalWaffleBytes(runtime, packPath);
  const idx = await readOptionalWaffleBytes(runtime, idxPath);
  assert.ok(pack !== undefined, `${label}: waffle packfile missing at ${packPath}`);
  assert.ok(idx !== undefined, `${label}: waffle pack index missing at ${idxPath}`);
  return { pack, idx };
}

function readNativePackFiles(
  root: string,
  prefix: string,
  stdout: Buffer,
  label: string,
): PackFiles {
  const hash = parsePackHash(stdout, label);
  const packPath = `${root}${prefix}-${hash}.pack`;
  const idxPath = `${root}${prefix}-${hash}.idx`;
  assert.ok(existsSync(packPath), `${label}: native packfile missing at ${packPath}`);
  assert.ok(existsSync(idxPath), `${label}: native pack index missing at ${idxPath}`);
  return { pack: readFileSync(packPath), idx: readFileSync(idxPath) };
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
      throw new Error(`Waffle git step stopped (${run.stopRequested}): git ${step.args.join(" ")}`);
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
  const packFiles = step.verifyPackPrefix
    ? await readWafflePackFiles(
        runtime,
        step.verifyPackPrefix,
        output.stdout,
        `waffle git ${step.args.join(" ")}`,
      )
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
    packFiles,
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
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios, time

cols = int(sys.argv[1])
rows = int(sys.argv[2])
cwd = sys.argv[3]
timeout_s = int(sys.argv[4]) / 1000.0
max_bytes = int(sys.argv[5])
cmd = sys.argv[6:]

def group_alive(pgid):
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False

def signal_group(pgid, sig):
    try:
        os.killpg(pgid, sig)
    except ProcessLookupError:
        pass

def reap_or_sleep(proc):
    if proc.poll() is not None:
        time.sleep(0.02)
        return
    try:
        proc.wait(timeout=0.05)
    except subprocess.TimeoutExpired:
        pass

def retire_group(pgid, proc):
    signal_group(pgid, signal.SIGTERM)
    grace_deadline = time.monotonic() + 0.5
    while group_alive(pgid) and time.monotonic() < grace_deadline:
        reap_or_sleep(proc)
    if group_alive(pgid):
        signal_group(pgid, signal.SIGKILL)
    if proc.poll() is None:
        proc.wait()
    kill_deadline = time.monotonic() + 2.0
    while group_alive(pgid) and time.monotonic() < kill_deadline:
        time.sleep(0.02)

def close_fd(fd):
    try:
        os.close(fd)
    except OSError:
        pass

def read_pty_once(master, wait_s):
    ready, _, _ = select.select([master], [], [], wait_s)
    if not ready:
        return None
    try:
        return os.read(master, 65536)
    except OSError:
        return b""

def drain_pty(master, deadline, chunks, total, limit):
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return f"native PTY drain timed out after {int(timeout_s * 1000)}ms"
        data = read_pty_once(master, min(0.05, remaining))
        if not data:
            return None
        total += len(data)
        if total > limit:
            return f"native PTY output exceeded {limit} bytes"
        chunks.append(data)

def read_pty_until_exit(master, proc, deadline, chunks, limit):
    total = 0
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return f"native PTY step timed out after {int(timeout_s * 1000)}ms"
        data = read_pty_once(master, min(0.2, remaining))
        if data is None and proc.poll() is not None:
            return drain_pty(master, deadline, chunks, total, limit)
        if data is None:
            continue
        if data == b"":
            return None
        total += len(data)
        if total > limit:
            return f"native PTY output exceeded {limit} bytes"
        chunks.append(data)

master, slave = pty.openpty()
attrs = termios.tcgetattr(slave)
attrs[1] |= termios.OPOST | termios.ONLCR
termios.tcsetattr(slave, termios.TCSANOW, attrs)
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
proc = subprocess.Popen(
    cmd,
    stdin=slave,
    stdout=slave,
    stderr=slave,
    cwd=cwd,
    close_fds=True,
    start_new_session=True,
)
os.close(slave)
pgid = proc.pid

chunks = []
deadline = time.monotonic() + timeout_s

try:
    failure = read_pty_until_exit(master, proc, deadline, chunks, max_bytes)
    if failure is not None:
        retire_group(pgid, proc)
        sys.stderr.write(failure + "\\n")
        sys.exit(1)
    rc = proc.wait(timeout=max(0.05, deadline - time.monotonic()))
except subprocess.TimeoutExpired:
    retire_group(pgid, proc)
    sys.stderr.write(f"native PTY wait timed out after {int(timeout_s * 1000)}ms\\n")
    sys.exit(1)
finally:
    close_fd(master)
    if proc.poll() is None or group_alive(pgid):
        retire_group(pgid, proc)

if rc < 0:
    sys.stderr.write(f"native PTY git killed by signal {-rc}\\n")
    sys.exit(1)

sys.stdout.buffer.write(b"".join(chunks))
sys.exit(rc)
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

export function runNativePtyCommand(
  cmd: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number = STEP_TIMEOUT_MS,
): RawStepOutput {
  const run = spawnSync(
    "python3",
    [
      "-c",
      NATIVE_PTY_PYTHON,
      String(PTY_COLS),
      String(PTY_ROWS),
      cwd,
      String(timeoutMs),
      String(STDIO_LIMIT_BYTES),
    ].concat(cmd),
    {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: STDIO_LIMIT_BYTES,
      timeout: timeoutMs + OUTER_PTY_TIMEOUT_SLACK_MS,
    },
  );
  const exit = assertNativeSpawnSucceeded(run, `pty ${cmd.join(" ")}`);
  const helperStderr = Buffer.isBuffer(run.stderr) ? run.stderr : Buffer.alloc(0);
  if (helperStderr.length > 0) {
    throw new Error(`Native PTY helper failed: ${helperStderr.toString("utf8").trim()}`);
  }
  return {
    exit,
    stdout: Buffer.isBuffer(run.stdout) ? run.stdout : Buffer.alloc(0),
    stderr: Buffer.alloc(0),
  };
}

function runNativePtyStep(
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
): RawStepOutput {
  return runNativePtyCommand([nativeGitBinary].concat(args), cwd, env);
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
  const packFiles = step.verifyPackPrefix
    ? readNativePackFiles(root, step.verifyPackPrefix, mappedStdout, stepLabel)
    : undefined;
  const expectedCountObjectsSizeKiB = isCountObjectsStep(step.args)
    ? computeNativeLooseSizeKiB(join(root, "repo"))
    : undefined;

  return {
    args: step.args,
    exit: output.exit,
    stdout: mappedStdout,
    stderr: mappedStderr,
    markerBytes,
    packFiles,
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
  assertExactBytes(
    label,
    "count-objects stdout (before size:)",
    waffleParts.before,
    nativeParts.before,
  );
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
  assertExactBytes(
    label,
    "count-objects stdout (after size:)",
    waffleParts.after,
    nativeParts.after,
  );
}

function assertStepExpectations(label: string, spec: GitStep, waffleOutcome: StepOutcome): void {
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

  if (spec.verifyPackPrefix) {
    assert.ok(nativeOutcome.packFiles !== undefined, `${label}: native pack files missing`);
    assert.ok(waffleOutcome.packFiles !== undefined, `${label}: waffle pack files missing`);
    assert.ok(
      waffleOutcome.packFiles.pack.subarray(0, PACK_HEADER_V2.length).equals(PACK_HEADER_V2),
      `${label}: waffle packfile missing PACK v2 header`,
    );
    assert.ok(
      waffleOutcome.packFiles.idx.subarray(0, PACK_IDX_HEADER_V2.length).equals(PACK_IDX_HEADER_V2),
      `${label}: waffle pack index missing v2 header`,
    );
    assertExactBytes(
      label,
      "packfile (.pack)",
      waffleOutcome.packFiles.pack,
      nativeOutcome.packFiles.pack,
    );
    assertExactBytes(
      label,
      "pack index (.idx)",
      waffleOutcome.packFiles.idx,
      nativeOutcome.packFiles.idx,
    );
  }

  if (spec.requireTrace2Child) {
    assertRequiredTrace2Child(
      label,
      "native",
      nativeOutcome.trace2Launches,
      spec.requireTrace2Child,
    );
    assertRequiredTrace2Child(
      label,
      "waffle",
      waffleOutcome.trace2Launches,
      spec.requireTrace2Child,
    );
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
