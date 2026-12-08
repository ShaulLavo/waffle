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
import { dirname, join, resolve } from "node:path";
import { createRuntime, type Runtime } from "@waffle-os/runtime";
import { defineProgramPackage } from "@waffle-os/runtime/programs";
import { gitWasi } from "../src/index.ts";
import { nativeGitBinary } from "../scripts/build-git-wasi.ts";
import { FixtureName, type BuiltFixtures } from "./fixtures.ts";
import type { GitScenario, ScenarioStep } from "./scenarios.ts";

export const MaintenanceMode = {
  FOREGROUND: "foreground",
  DISABLED: "disabled",
} as const;

export type MaintenanceModeValue = (typeof MaintenanceMode)[keyof typeof MaintenanceMode];

export interface StepOutcome {
  readonly args: readonly string[];
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly markerText?: string;
  readonly expectedCountObjectsSizeKiB?: number;
  readonly trace2Children: readonly (readonly string[])[];
}

interface RawStepOutput {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

type GitStep = Extract<ScenarioStep, { kind: "git" }>;
type NonGitStep = Exclude<ScenarioStep, GitStep>;

const decoder = new TextDecoder();
const STEP_TIMEOUT_MS = 60_000;
const STDIO_LIMIT_BYTES = 1 << 20;
const PTY_COLS = 80;
const PTY_ROWS = 24;
const SIGNAL_EXIT_BASE = 128;
const SIGKILL_NUMBER = 9;
const UNKNOWN_EXIT_CODE = -1;
const SECTOR_SIZE_BYTES = 512;
const KIB_BYTES = 1024;
const PAGE_SIZE_BYTES = 4096;
const SECTORS_PER_PAGE = PAGE_SIZE_BYTES / SECTOR_SIZE_BYTES;
const FILE_MODE = 0o644;
const EXEC_MODE = 0o755;
const TRACE2_CHILD_START_EVENT = "child_start";
const PAGER_ACTIVE_HEADER = "PAGER-ACTIVE\n";

const ExitKind = {
  EXITED: "exited",
  SIGNALED: "signaled",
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

function parseTrace2Children(jsonl: string): string[][] {
  const children: string[][] = [];
  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const event = JSON.parse(trimmed) as { event?: unknown; argv?: unknown };
    if (event.event !== TRACE2_CHILD_START_EVENT || !Array.isArray(event.argv)) continue;
    children.push(event.argv.map(String));
  }
  return children;
}

function launchedMaintenance(children: readonly (readonly string[])[]): boolean {
  return children.some((argv) => argv.includes("maintenance") && argv.includes("--auto"));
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
): Promise<string> {
  const chunks: Uint8Array[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
  }
  return decoder.decode(Buffer.concat(chunks));
}

async function readOptionalWaffleFile(runtime: Runtime, path: string): Promise<string | undefined> {
  const lookup = await runtime.filesystem.lookup(path);
  if (lookup?.kind !== "file") return undefined;
  return decoder.decode(await runtime.filesystem.readFile(path));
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
  try {
    const proc = runtime.spawn("/usr/bin/git", Array.from(args), {
      cwd,
      env,
      terminal,
    });
    const run = await proc.result;
    terminal.close();
    const rawOutput = await outputPromise;
    // Normalize PTY ONLCR (\r\n -> \n) for comparison across Linux and Waffle PTY line disciplines.
    return { exit: exitCodeOf(run.exit), stdout: rawOutput.replaceAll("\r\n", "\n"), stderr: "" };
  } finally {
    terminal.close();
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
    output = {
      exit: exitCodeOf(run.exit),
      stdout: decoder.decode(run.stdout.bytes),
      stderr: decoder.decode(run.stderr.bytes),
    };
  }

  const traceContent = captureTrace2 ? await readOptionalWaffleFile(runtime, tracePath) : undefined;
  const trace2Children = traceContent ? parseTrace2Children(traceContent) : [];
  const markerText = step.markerFile
    ? await readOptionalWaffleFile(runtime, step.markerFile)
    : undefined;
  const expectedCountObjectsSizeKiB = isCountObjectsStep(step.args)
    ? await computeWaffleLooseSizeKiB(runtime)
    : undefined;

  return {
    args: step.args,
    exit: output.exit,
    stdout: output.stdout,
    stderr: output.stderr,
    markerText,
    expectedCountObjectsSizeKiB,
    trace2Children,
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
      encoding: "utf8",
      timeout: STEP_TIMEOUT_MS,
    },
  );
  return {
    exit: run.status ?? SIGNAL_EXIT_BASE + SIGKILL_NUMBER,
    stdout: (run.stdout ?? "").replaceAll("\r\n", "\n"),
    stderr: "",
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

function normalizeNativeText(text: string, root: string, nativeBinDir: string): string {
  return text
    .split(join(nativeBinDir, FixtureName.NOEXEC))
    .join(`/usr/bin/${FixtureName.NOEXEC}`)
    .split(root)
    .join("");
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
    const ptyRes = runNativePtyStep(argv, cwd, env);
    output = {
      exit: ptyRes.exit,
      stdout: normalizeNativeText(ptyRes.stdout, root, fixtures.nativeBinDir),
      stderr: "",
    };
  } else {
    const run = spawnSync(nativeGitBinary, argv, {
      cwd,
      env,
      encoding: "utf8",
      timeout: STEP_TIMEOUT_MS,
    });
    output = {
      exit: run.status ?? SIGNAL_EXIT_BASE + SIGKILL_NUMBER,
      stdout: normalizeNativeText(run.stdout ?? "", root, fixtures.nativeBinDir),
      stderr: normalizeNativeText(run.stderr ?? "", root, fixtures.nativeBinDir),
    };
  }

  const trace2Children =
    captureTrace2 && existsSync(tracePath)
      ? parseTrace2Children(readFileSync(tracePath, "utf8"))
      : [];
  const markerText =
    markerPath && existsSync(markerPath)
      ? normalizeNativeText(readFileSync(markerPath, "utf8"), root, fixtures.nativeBinDir)
      : undefined;
  const expectedCountObjectsSizeKiB = isCountObjectsStep(step.args)
    ? computeNativeLooseSizeKiB(join(root, "repo"))
    : undefined;

  return {
    args: step.args,
    exit: output.exit,
    stdout: output.stdout,
    stderr: output.stderr,
    markerText,
    expectedCountObjectsSizeKiB,
    trace2Children,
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
      outcomes.push(runNativeGitStep(root, step, fixtures, mode, traceIndex++));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return outcomes;
}

function checkCountObjectsStdout(
  label: string,
  nativeOut: string,
  waffleOut: string,
  expectedNativeSize: number,
  expectedWaffleSize: number,
): void {
  const nativeLines = nativeOut.split("\n");
  const waffleLines = waffleOut.split("\n");
  assert.equal(nativeLines.length, waffleLines.length, `${label}: count-objects line count`);
  for (let i = 0; i < nativeLines.length; i++) {
    const nLine = nativeLines[i]!;
    const wLine = waffleLines[i]!;
    if (nLine.startsWith("size: ") && wLine.startsWith("size: ")) {
      assert.equal(
        nLine,
        `size: ${expectedNativeSize}`,
        `${label}: native count-objects loose size mismatch`,
      );
      assert.equal(
        wLine,
        `size: ${expectedWaffleSize}`,
        `${label}: waffle count-objects loose size mismatch`,
      );
      continue;
    }
    assert.equal(wLine, nLine, `${label}: count-objects line ${i} mismatch`);
  }
}

function assertStepOutcome(
  label: string,
  spec: GitStep,
  nativeOutcome: StepOutcome,
  waffleOutcome: StepOutcome,
  mode: MaintenanceModeValue,
): boolean {
  assert.equal(
    waffleOutcome.exit,
    nativeOutcome.exit,
    `${label}: exit code mismatch (stderr=${JSON.stringify(waffleOutcome.stderr)})`,
  );
  if (isCountObjectsStep(nativeOutcome.args)) {
    checkCountObjectsStdout(
      label,
      nativeOutcome.stdout,
      waffleOutcome.stdout,
      nativeOutcome.expectedCountObjectsSizeKiB!,
      waffleOutcome.expectedCountObjectsSizeKiB!,
    );
  } else {
    assert.equal(waffleOutcome.stdout, nativeOutcome.stdout, `${label}: stdout mismatch`);
  }
  assert.equal(waffleOutcome.stderr, nativeOutcome.stderr, `${label}: stderr mismatch`);

  if (spec.markerFile) {
    assert.ok(nativeOutcome.markerText !== undefined, `${label}: native pager marker missing`);
    assert.ok(waffleOutcome.markerText !== undefined, `${label}: waffle pager marker missing`);
    assert.ok(
      waffleOutcome.markerText.startsWith(PAGER_ACTIVE_HEADER),
      `${label}: missing PAGER-ACTIVE header`,
    );
    assert.equal(waffleOutcome.markerText, nativeOutcome.markerText, `${label}: pager marker mismatch`);
  }

  if (spec.requireTrace2Child) {
    const expected = spec.requireTrace2Child;
    const waffleSawChild = waffleOutcome.trace2Children.some((argv) =>
      argv.some((token) => token === expected || token.endsWith(`/${expected}`)),
    );
    assert.ok(waffleSawChild, `${label}: trace2 did not record child_start for ${expected}`);
  }

  if (mode !== MaintenanceMode.FOREGROUND) return false;
  const nativeLaunched = launchedMaintenance(nativeOutcome.trace2Children);
  const waffleLaunched = launchedMaintenance(waffleOutcome.trace2Children);
  assert.equal(
    waffleLaunched,
    nativeLaunched,
    `${label}: foreground auto-maintenance launch mismatch (native=${nativeLaunched}, waffle=${waffleLaunched})`,
  );
  return waffleLaunched;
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
    if (assertStepOutcome(label, gitSteps[i]!, native[i]!, waffle[i]!, mode)) {
      maintenanceLaunches++;
    }
  }

  return { steps: native.length, maintenanceLaunches };
}
