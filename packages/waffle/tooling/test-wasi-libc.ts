import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  stageProgram,
  verifyWasiGuest,
  waffleLibcProfileImports,
  wasiBuildConfiguration,
  wasiSjljCompileFlags,
  wasiSjljLinkFlags,
  wasiSysrootCommand,
} from "../../../tools/program-build-tools.ts";
import { optimizeProgram } from "../../../tools/program-optimize.ts";
import {
  verifyLinkedInventoryArtifacts,
  verifyWasiCommandStartupInventory,
} from "../../../tools/wasi-command-startup-inventory.ts";
import { rewriteInterrupts } from "../interrupt/rewriter.ts";
import { Wasi } from "../core/wasi.ts";
import { installLibcProfile } from "../core/wasi/libc-profile.ts";
import { ExecutableFormatError } from "../proc/start-failure.ts";
import { createRuntime } from "../runtime.ts";
import { TestVfs as MemFS } from "../tests/vfs-test-fs.ts";
import { addStartSection } from "../tests/fixtures/wasm-start-section.ts";
import { GuestIO, guestFixture } from "./vfs-guest.ts";
import { signalCases } from "../tests/signal-libc-runtime.ts";
import {
  CommandCleanupError,
  confirmsRetirement,
  type OwnedResult,
  runOwned,
  startOwned,
} from "../scripts/owned-command.ts";

const selfPath = fileURLToPath(import.meta.url);
const repo = dirname(dirname(selfPath));
const monorepoRoot = resolve(repo, "../..");
const sdk = process.env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-34.0-x86_64-linux";
const defaultWasmOpt = resolve(monorepoRoot, ".build/binaryen-version_133/bin/wasm-opt");
const wasmOptExecutable =
  process.env.WASM_OPT ??
  (existsSync(defaultWasmOpt) ? defaultWasmOpt : "/work/cache/wasm-tools/binaryen/bin/wasm-opt");
const scratch = process.env.WASI_LIBC_SCRATCH_ROOT ?? "/work/tmp";
let root = "";
let temporary = "";
let fixtures = "";
const controller = new AbortController();
let safeToRemove = confirmsRetirement();

interface BoundedState {
  readonly tasks: readonly (() => Promise<void>)[];
  readonly signal: AbortSignal;
  readonly onFailure?: (error: unknown) => void;
  next: number;
  failed: boolean;
}

async function runBoundedWorker(state: BoundedState): Promise<void> {
  while (!state.failed && !state.signal.aborted && state.next < state.tasks.length) {
    const task = state.tasks[state.next++]!;
    try {
      await task();
    } catch (error) {
      state.failed = true;
      state.onFailure?.(error);
      throw error;
    }
  }
}

export async function runBounded(
  tasks: readonly (() => Promise<void>)[],
  concurrency: number,
  signal: AbortSignal = controller.signal,
  onFailure: (error: unknown) => void = () => controller.abort(),
): Promise<void> {
  signal.throwIfAborted();
  if (tasks.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, tasks.length));
  const state: BoundedState = { tasks, signal, onFailure, next: 0, failed: false };
  const settled = await Promise.allSettled(
    Array.from({ length: limit }, () => runBoundedWorker(state)),
  );
  let cleanupError: CommandCleanupError | undefined;
  let firstError: unknown;
  let hasError = false;
  for (const item of settled) {
    if (item.status === "fulfilled") continue;
    if (item.reason instanceof CommandCleanupError) cleanupError ??= item.reason;
    if (!hasError) {
      hasError = true;
      firstError = item.reason;
    }
  }
  if (cleanupError) throw cleanupError;
  if (hasError) throw firstError;
  signal.throwIfAborted();
}

export async function runLibcPhases(options: {
  readonly signal: AbortSignal;
  readonly setup: () => Promise<void>;
  readonly verify: () => Promise<void>;
  readonly publishCache: () => Promise<void>;
}): Promise<void> {
  options.signal.throwIfAborted();
  await options.setup();
  options.signal.throwIfAborted();
  await options.verify();
  options.signal.throwIfAborted();
  await options.publishCache();
  options.signal.throwIfAborted();
}

export async function publishFixtureCacheStaged(options: {
  readonly sourceDir: string;
  readonly cacheDir: string;
  readonly files: readonly string[];
  readonly signal: AbortSignal;
  readonly copyEntry?: (src: string, dst: string) => Promise<void>;
}): Promise<void> {
  options.signal.throwIfAborted();
  const staging = `${options.cacheDir}.staging.${process.pid}`;
  const copyFn = options.copyEntry ?? copyFile;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  try {
    for (const name of options.files) {
      options.signal.throwIfAborted();
      await copyFn(join(options.sourceDir, name), join(staging, name));
    }
    // Yield once so a queued SIGTERM/SIGINT delivered during the last copy is observed before rename.
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    options.signal.throwIfAborted();
    await rename(staging, options.cacheDir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

type ToolOp =
  | {
      readonly kind: "optimize-command-cwd";
      readonly source: string;
      readonly destination: string;
      readonly sdk: string;
      readonly executable: string;
    }
  | {
      readonly kind: "verify-posix-modes";
      readonly root: string;
      readonly sdk: string;
    }
  | {
      readonly kind: "stage-command-cwd";
      readonly early: string;
      readonly invalid: string;
      readonly plain: string;
      readonly staged: string;
      readonly sdk: string;
      readonly executable: string;
    }
  | {
      readonly kind: "verify-inventory";
      readonly artifacts: readonly { readonly routeId: string; readonly wasmPath: string }[];
      readonly sdk: string;
    };

function runToolOp(op: ToolOp): void {
  if (op.kind === "optimize-command-cwd") {
    optimizeProgram(
      {
        source: op.source,
        destination: op.destination,
        verify: (path) => verifyWasiGuest(path, { sdk: op.sdk, commandCwd: "shared" }),
      },
      { executable: op.executable },
    );
    return;
  }
  if (op.kind === "verify-posix-modes") {
    const posixModesImports = Array.from(waffleLibcProfileImports, (name) => `runtime_fs.${name}`);
    const posixModesContract = {
      sdk: op.sdk,
      commandCwd: "shared",
      requiredImports: posixModesImports,
    } as const;
    verifyWasiGuest(join(op.root, "posix-modes.wasm"), posixModesContract);
    verifyWasiGuest(join(op.root, "posix-modes-plain.wasm"), { sdk: op.sdk, commandCwd: "none" });
    assert.throws(
      () => verifyWasiGuest(join(op.root, "posix-modes.wasm"), { sdk: op.sdk, commandCwd: "none" }),
      /must not import runtime_(proc|fs)\./,
    );
    const renamed = join(op.root, "posix-modes-renamed-import.wasm");
    writeFileSync(
      renamed,
      renameImport(readFileSync(join(op.root, "posix-modes.wasm")), "runtime_fs", "umask", "umasq"),
    );
    try {
      assert.throws(
        () => verifyWasiGuest(renamed, posixModesContract),
        /missing required import runtime_fs\.umask/,
      );
    } finally {
      rmSync(renamed, { force: true });
    }
    return;
  }
  if (op.kind === "stage-command-cwd") {
    const verification = { sdk: op.sdk, commandCwd: "shared" } as const;
    const options = { optimizerExecutable: op.executable };
    assert.throws(
      () => stageProgram(op.early, op.invalid, verification, undefined, options),
      /must run before __main_void/,
    );
    assert.ok(!existsSync(op.invalid), "invalid command startup was published");
    stageProgram(op.plain, op.staged, verification, undefined, options);
    return;
  }
  verifyLinkedInventoryArtifacts(op.artifacts, { sdk: op.sdk });
}

async function runOwnedToolOp(op: ToolOp): Promise<void> {
  const result = await capture(
    [process.execPath, selfPath, "--tool-op", JSON.stringify(op)],
    repo,
    120_000,
  );
  assertCompleted(result);
}

async function run(command: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    await runOwned(command, {
      cwd: repo,
      signal: controller.signal,
      env: { ...env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    });
  } catch (error) {
    if (error instanceof CommandCleanupError) safeToRemove = false;
    throw error;
  }
}
/** Captured output under the same ownership: abort and deadline retire the command's whole
 * process tree, and unconfirmed retirement keeps scratch. */
async function capture(command: string[], cwd = repo, timeoutMs = 60_000): Promise<OwnedResult> {
  try {
    return await startOwned(command, {
      cwd,
      signal: controller.signal,
      output: "pipe",
      timeoutMs,
      env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    }).result;
  } catch (error) {
    if (error instanceof CommandCleanupError) safeToRemove = false;
    throw error;
  }
}
function assertCompleted(result: OwnedResult): void {
  assert.equal(result.stopped, false, `stopped before completion\n${result.stderr}`);
  assert.equal(result.exitCode, 0, result.stderr);
}
// C fixtures built natively and as Waffle commands; both must print fixtures/<name>.expected.
const nativeComparedFixtures = ["libc-posix-wiring"] as const;
// Built by buildSplitLtoSjljFixtures from one -flto object, then verified on cold and warm runs.
const sjljFixture = "libc-sjlj";
const sjljLegacyArtifact = `${sjljFixture}-legacy.wasm`;

const preopenVariants = [
  ["patched", false],
  ["patched", true],
  ["stock", false],
  ["stock", true],
] as const;

async function resolveSysroot(): Promise<string> {
  const override = process.env.WASI_LIBC_SYSROOT_CACHE;
  const recipe = override
    ? { root: monorepoRoot, waffle: repo, sysroot: override, env: process.env }
    : { root: monorepoRoot, waffle: repo, env: process.env };
  const [command, args] = wasiSysrootCommand(recipe);
  await run([command].concat(args));
  return wasiBuildConfiguration(recipe).sysroot;
}

async function buildFixtures(): Promise<void> {
  const sysroot = await resolveSysroot();
  const commandCwdObject = join(sysroot, "lib/wasm32-wasip1/waffle-command-cwd.o");
  assert.ok(
    existsSync(commandCwdObject),
    `Missing shared command-cwd startup object: ${commandCwdObject}`,
  );
  const posixModes = join(repo, "tests/fixtures/posix-modes-guest.c");
  const preopenTasks: (() => Promise<void>)[] = preopenVariants.map(
    ([flavor, start]) =>
      async () => {
        const file = join(root, `${flavor}${start ? "-start" : ""}.wasm`);
        const args = [
          join(sdk, "bin/clang"),
          "--target=wasm32-wasip1",
          "-O2",
          "-Wl,--initial-memory=262144",
          "-Wl,--max-memory=16777216",
          "-Wl,--export-memory",
        ];
        if (flavor === "patched") args.push(`--sysroot=${sysroot}`);
        if (start) args.push("-Wl,--import-memory");
        await run(args.concat([join(repo, "tests/fixtures/preopen-guest.c"), "-o", file]));
        if (start) {
          writeFileSync(
            file,
            addStartSection(new Uint8Array(await Bun.file(file).arrayBuffer()), "early_preopens"),
          );
        }
      },
  );
  const compileTasks: (() => Promise<void>)[] = [
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wl,--max-memory=268435456",
        join(repo, "tests/fixtures/preview1-socket.c"),
        "-o",
        join(root, "socket.wasm"),
      ]),
    ...preopenTasks,
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        "-O2",
        join(repo, "tests/fixtures/wasi-command-guest.c"),
        "-o",
        join(root, "wasi-command-guest.wasm"),
      ]),
    async () => {
      await run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wl,--max-memory=268435456",
        join(repo, "tests/fixtures/command-cwd-guest.c"),
        commandCwdObject,
        "-o",
        join(root, "command-cwd-c.wasm"),
      ]);
      await runOwnedToolOp({
        kind: "optimize-command-cwd",
        source: join(root, "command-cwd-c.wasm"),
        destination: join(root, "command-cwd-c-opt.wasm"),
        sdk,
        executable: wasmOptExecutable,
      });
    },
    async () => {
      await run([
        process.env.RUSTC ?? "rustc",
        "--edition=2024",
        "--target=wasm32-wasip1",
        "-O",
        "-C",
        "link-self-contained=no",
        "-C",
        "linker-flavor=gcc",
        "-C",
        `linker=${join(sdk, "bin/clang")}`,
        "-C",
        "link-arg=--target=wasm32-wasip1",
        "-C",
        `link-arg=--sysroot=${sysroot}`,
        "-C",
        "link-arg=-Wl,--max-memory=268435456",
        "-C",
        `link-arg=${commandCwdObject}`,
        join(repo, "tests/fixtures/command-cwd-rust.rs"),
        "-o",
        join(root, "command-cwd-rust.wasm"),
      ]);
      await runOwnedToolOp({
        kind: "optimize-command-cwd",
        source: join(root, "command-cwd-rust.wasm"),
        destination: join(root, "command-cwd-rust-opt.wasm"),
        sdk,
        executable: wasmOptExecutable,
      });
    },
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wall",
        "-Werror",
        "-Wl,--max-memory=268435456",
        posixModes,
        commandCwdObject,
        "-o",
        join(root, "posix-modes.wasm"),
      ]),
    () =>
      run([
        process.env.CC ?? "cc",
        "-O2",
        "-Wall",
        "-Werror",
        posixModes,
        "-o",
        join(root, "posix-modes-native"),
      ]),
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        `--sysroot=${sysroot}`,
        "-O2",
        "-Wall",
        "-Werror",
        "-DPOSIX_MODES_PLAIN",
        "-Wl,--max-memory=268435456",
        posixModes,
        "-o",
        join(root, "posix-modes-plain.wasm"),
      ]),
    () =>
      run([
        join(sdk, "bin/clang"),
        "--target=wasm32-wasip1",
        `--sysroot=${sysroot}`,
        "-mexec-model=reactor",
        "-O2",
        "-Wl,--max-memory=268435456",
        join(repo, "tests/fixtures/reactor-cwd-guest.c"),
        "-o",
        join(root, "reactor-cwd.wasm"),
      ]),
    () => buildProcessFixtures(sysroot, commandCwdObject),
    () => proveCommandStaging(sysroot, commandCwdObject),
    () => buildNativeComparedFixtures(sysroot, commandCwdObject),
    () => buildSplitLtoSjljFixtures(sysroot),
    () => buildSignalFixtures(sysroot, commandCwdObject),
  ];
  await runBounded(compileTasks, 6);
  // The program calls every profile hook, so its link must keep every profile import.
  await runOwnedToolOp({ kind: "verify-posix-modes", root, sdk });
}

/** A copy of BYTES whose one `module.name` import is renamed to a name of the same length. */
function renameImport(
  bytes: Uint8Array,
  module: string,
  name: string,
  renamed: string,
): Uint8Array {
  assert.equal(renamed.length, name.length);
  const encode = (text: string) => [text.length].concat(Array.from(Buffer.from(text)));
  const needle = Buffer.from(encode(module).concat(encode(name)));
  const at = Buffer.from(bytes).indexOf(needle);
  assert.ok(at >= 0, `missing import ${module}.${name}`);
  assert.equal(
    Buffer.from(bytes).indexOf(needle, at + 1),
    -1,
    `ambiguous import ${module}.${name}`,
  );
  const copy = Uint8Array.from(bytes);
  copy.set(Buffer.from(renamed), at + needle.length - name.length);
  return copy;
}

/** The POSIX process fixture for Waffle and natively, plus the stock-WASI control. */
async function buildProcessFixtures(sysroot: string, commandCwdObject: string): Promise<void> {
  const processObject = join(sysroot, "lib/wasm32-wasip1/waffle-process.o");
  const locksObject = join(sysroot, "lib/wasm32-wasip1/waffle-locks.o");
  assert.ok(existsSync(processObject), `Missing process surface object: ${processObject}`);
  assert.ok(existsSync(locksObject), `Missing advisory lock object: ${locksObject}`);
  const wasm = [
    join(sdk, "bin/clang"),
    "--target=wasm32-wasip1",
    `--sysroot=${sysroot}`,
    "-O2",
    "-Wall",
    "-Werror",
    "-Wl,--max-memory=268435456",
  ];
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-process.c"),
      processObject,
      locksObject,
      "-o",
      join(root, "libc-process.wasm"),
    ]),
  );
  await run(
    wasm.concat([
      "-D_GNU_SOURCE",
      join(repo, "tests/fixtures/process-groups-guest.c"),
      processObject,
      "-o",
      join(root, "process-groups.wasm"),
    ]),
  );
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-posix-spawn-exec.c"),
      commandCwdObject,
      processObject,
      locksObject,
      "-o",
      join(root, "libc-posix-spawn-exec.wasm"),
    ]),
  );
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-spawn-startup-obs.c"),
      commandCwdObject,
      processObject,
      "-o",
      join(root, "libc-spawn-startup-obs.wasm"),
    ]),
  );
  const buildersStock = join(root, "spawn-builders-stock.c");
  writeFileSync(
    buildersStock,
    [
      "#define _GNU_SOURCE",
      "#include <fcntl.h>",
      "#include <signal.h>",
      "#include <spawn.h>",
      "#include <stdio.h>",
      "int main(void) {",
      "  posix_spawnattr_t attr;",
      "  posix_spawn_file_actions_t fa;",
      "  sigset_t mask;",
      "  short flags = 0;",
      "  if (posix_spawnattr_init(&attr) != 0) return 1;",
      "  sigemptyset(&mask);",
      "  sigaddset(&mask, SIGUSR1);",
      "  if (posix_spawnattr_setsigmask(&attr, &mask) != 0) return 2;",
      "  if (posix_spawnattr_setsigdefault(&attr, &mask) != 0) return 3;",
      "  if (posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF) != 0) return 4;",
      "  if (posix_spawnattr_getflags(&attr, &flags) != 0 || flags != (POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF)) return 5;",
      "  if (posix_spawnattr_destroy(&attr) != 0) return 6;",
      "  if (posix_spawn_file_actions_init(&fa) != 0) return 7;",
      '  if (posix_spawn_file_actions_addopen(&fa, 5, "/tmp/x", O_RDONLY, 0) != 0) return 8;',
      "  if (posix_spawn_file_actions_adddup2(&fa, 5, 1) != 0) return 9;",
      "  if (posix_spawn_file_actions_addclose(&fa, 5) != 0) return 10;",
      '  if (posix_spawn_file_actions_addchdir_np(&fa, "/tmp") != 0) return 11;',
      "  if (posix_spawn_file_actions_addfchdir_np(&fa, 3) != 0) return 12;",
      "  if (posix_spawn_file_actions_addclosefrom_np(&fa, 8) != 0) return 13;",
      "  if (posix_spawn_file_actions_destroy(&fa) != 0) return 14;",
      '  printf("builders: ok\\n");',
      "  return 0;",
      "}",
      "",
    ].join("\n"),
  );
  await run(wasm.concat([buildersStock, "-o", join(root, "spawn-builders-stock.wasm")]));
  await run(
    wasm.concat([
      join(repo, "tests/fixtures/libc-cloexec-stock.c"),
      "-o",
      join(root, "libc-cloexec-stock.wasm"),
    ]),
  );
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    join(repo, "tests/fixtures/libc-process.c"),
    "-o",
    join(root, "libc-process-native"),
  ]);
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    join(repo, "tests/fixtures/libc-posix-spawn-exec.c"),
    "-o",
    join(root, "libc-posix-spawn-exec-native"),
  ]);
  await verifySysWaitHeaderAndKillLinks(sysroot, processObject, commandCwdObject);
}

/**
 * Verifies `<sys/wait.h>` exposes `<signal.h>` without `-D_WASI_EMULATED_SIGNAL` (while keeping
 * `waitid` guarded), and proves `kill()` links with `waffle-process.o` regardless of link order
 * or `waffle-command-cwd.o` even when the caller references no signal setup function.
 */
async function verifySysWaitHeaderAndKillLinks(
  sysroot: string,
  processObject: string,
  commandCwdObject: string,
): Promise<void> {
  const clang = join(sdk, "bin/clang");
  const base = ["--target=wasm32-wasip1", `--sysroot=${sysroot}`, "-O2", "-Wall", "-Werror"];
  const waitOk = join(root, "sys-wait-signal-ok.c");
  writeFileSync(
    waitOk,
    [
      "#include <sys/wait.h>",
      "int check_wait_signal(int status) {",
      "  sigset_t set;",
      "  struct sigaction sa;",
      "  int (*kill_fn)(pid_t, int) = kill;",
      "  (void)sa;",
      "  (void)kill_fn;",
      "  return sigemptyset(&set) + (SIGKILL > 0) + WIFEXITED(status);",
      "}",
      "",
    ].join("\n"),
  );
  await run(
    [clang].concat(base, ["-D_POSIX_C_SOURCE=200809L", "-c", waitOk, "-o", join(root, "wait.o")]),
  );

  const waitIdDenied = join(root, "sys-wait-waitid-denied.c");
  writeFileSync(
    waitIdDenied,
    [
      "#include <sys/wait.h>",
      "int call_waitid(void) { return waitid(P_PID, 1, 0, WEXITED); }",
      "",
    ].join("\n"),
  );
  const waitIdResult = await capture(
    [clang].concat(base, [
      "-D_POSIX_C_SOURCE=200809L",
      "-c",
      waitIdDenied,
      "-o",
      join(root, "waitid.o"),
    ]),
  );
  assert.notEqual(waitIdResult.exitCode, 0, "waitid must stay guarded in <sys/wait.h>");

  const killOnly = join(root, "kill-only.c");
  writeFileSync(
    killOnly,
    [
      "#define _POSIX_C_SOURCE 200809L",
      "#include <stdio.h>",
      "#include <sys/wait.h>",
      "#include <unistd.h>",
      "int main(void) {",
      '  printf("probe %d\\n", kill(getpid(), 0));',
      "  fflush(stdout);",
      "  kill(getpid(), SIGTERM);",
      "  return 99;",
      "}",
      "",
    ].join("\n"),
  );
  const linkBase = [clang].concat(base, ["-Wl,--max-memory=268435456"]);
  await run(linkBase.concat([killOnly, processObject, "-o", join(root, "kill-only.wasm")]));
  await run(
    linkBase.concat([processObject, killOnly, "-o", join(root, "kill-only-reordered.wasm")]),
  );
  await run(
    linkBase.concat([
      killOnly,
      processObject,
      commandCwdObject,
      "-o",
      join(root, "kill-only-cwd.wasm"),
    ]),
  );
}

interface ScriptedProcHooks {
  spawn(json: string): number;
  startStatus?(pid: number): number;
  wait?(pid: number, writeResult: (kind: number, code: number) => void): number;
  poll?(subKind: number, subId: number): number;
  accessStart?(path: string, cwd: string): number;
  accessTake?(req: number): number;
  accessCancel?(req: number): number;
  pendingSignals?: number[];
}

function runScriptedStartupObs(
  module: WebAssembly.Module,
  mode: string,
  hooks: ScriptedProcHooks,
): { readonly stdout: string; readonly stderr: string; readonly code: number } {
  const fs = new MemFS();
  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  const wasi = new Wasi({
    fs,
    args: ["obs", mode],
    env: {},
    preopens: { "/": "/" },
    stdout: (chunk) => stdoutChunks.push(Uint8Array.from(chunk)),
    stderr: (chunk) => stderrChunks.push(Uint8Array.from(chunk)),
  });
  installLibcProfile(wasi);
  let memory!: WebAssembly.Memory;
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const dispositions = new Map<number, number>();
  const pending = hooks.pendingSignals ?? [];
  const readStr = (ptr: number, len: number) =>
    dec.decode(new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0));

  const runtimeProc: Record<string, (...args: number[]) => number> = {
    getpid: () => 10,
    process_id: () => 10,
    parent_process_id: () => 1,
    job_of: () => 1,
    cwd: (ptr, cap) => {
      const bytes = enc.encode("/");
      if ((cap >>> 0) >= bytes.length) new Uint8Array(memory.buffer, ptr >>> 0, bytes.length).set(bytes);
      return bytes.length;
    },
    spawn: (ptr, len) => hooks.spawn(readStr(ptr!, len!)),
    exec: () => -38,
    start_status: (pid) => hooks.startStatus?.(pid!) ?? 0,
    wait: (pid, ptr) => {
      const writeResult = (kind: number, code: number) => {
        const view = new DataView(memory.buffer, ptr! >>> 0, 8);
        view.setUint32(0, kind, true);
        view.setInt32(4, code, true);
      };
      return hooks.wait?.(pid!, writeResult) ?? -12;
    },
    poll: (subPtr, _count, _timeout, evPtr) => {
      const subView = new DataView(memory.buffer, subPtr! >>> 0, 16);
      const subKind = subView.getUint32(0, true);
      const subId = subView.getUint32(4, true);
      const userdata = subView.getBigUint64(8, true);
      const res = hooks.poll?.(subKind, subId) ?? 1;
      if (res > 0) {
        const evView = new DataView(memory.buffer, evPtr! >>> 0, 16);
        evView.setBigUint64(0, userdata, true);
        evView.setUint32(8, subKind, true);
        evView.setUint32(12, 1, true);
      }
      return res;
    },
    access_start: (pPtr, pLen, cPtr, cLen) =>
      hooks.accessStart?.(readStr(pPtr!, pLen!), readStr(cPtr!, cLen!)) ?? -38,
    access_take: (req) => hooks.accessTake?.(req!) ?? -38,
    access_cancel: (req) => hooks.accessCancel?.(req!) ?? 0,
    signal: (sig, modeArg) => {
      if (sig === 0 && modeArg === 0) return pending.shift() ?? 0;
      if (sig === 0 && modeArg === 4) return 0;
      if (modeArg === 5) return dispositions.get(sig!) ?? 0;
      dispositions.set(sig!, modeArg!);
      return 0;
    },
    signal_mask: () => 0,
    signal_pending: () => 0,
    kill: () => 0,
    kill_job: () => 0,
    probe_process: () => 0,
    pipe: () => -38,
    pipe2: () => -38,
    dup: () => -38,
    fd_dup: () => -38,
    fd_cloexec: () => -38,
    fd_kind: () => -8,
    fd_reopen: () => 38,
    default_signal: () => 0,
    interrupted: () => 0,
    read: () => -38,
    write: () => -38,
    wait_job: () => -38,
    pty_open: () => -38,
    pty_resize: () => -38,
    pty_size: () => -38,
    spawn_error: () => 0,
  };
  const instance = new WebAssembly.Instance(module, {
    wasi_snapshot_preview1: wasi.imports,
    runtime_fs: wasi.filesystem,
    runtime_proc: runtimeProc,
  });
  memory = instance.exports.memory as WebAssembly.Memory;
  const code = wasi.start(instance);
  const concat = (parts: Uint8Array[]) => dec.decode(Buffer.concat(parts));
  return { stdout: concat(stdoutChunks), stderr: concat(stderrChunks), code };
}

async function verifyScriptedStartupObservation(module: WebAssembly.Module): Promise<void> {
  // 1. -EAGAIN + handled signal + -EINTR in BOTH CHILD_START and reap_failed_spawn POLL_CHILD loops.
  const pending1: number[] = [];
  let startStep = 0;
  let waitStep = 0;
  let reaped = false;
  let childStartPolls = 0;
  let childExitPolls = 0;
  const run1 = runScriptedStartupObs(module, "start-fail-eintr", {
    pendingSignals: pending1,
    spawn: () => 50,
    startStatus: (pid) => {
      assert.equal(pid, 50);
      startStep++;
      if (startStep <= 2) return -6; // -EAGAIN
      return 45; // positive ENOEXEC START_FAILED
    },
    wait: (pid, writeResult) => {
      assert.equal(pid, 50);
      if (reaped) return -12; // ECHILD
      waitStep++;
      if (waitStep === 1) return -6; // -EAGAIN -> enters RP_POLL_CHILD
      if (waitStep === 2) return -27; // direct -EINTR -> must loop, not abandon reap!
      if (waitStep === 3) return -6; // -EAGAIN -> RP_POLL_CHILD returns -EINTR
      reaped = true;
      writeResult(2, 45);
      return 0;
    },
    poll: (kind, id) => {
      assert.equal(id, 50);
      if (kind === 6) {
        childStartPolls++;
        if (childStartPolls === 1) {
          pending1.push(10); // SIGUSR1 delivered during CHILD_START poll
          return 0;
        }
        return -27; // -EINTR
      }
      assert.equal(kind, 2); // RP_POLL_CHILD in reap_failed_spawn
      childExitPolls++;
      if (childExitPolls === 1) {
        pending1.push(10); // SIGUSR1 delivered during reap_failed_spawn poll
        return 0;
      }
      return -27; // -EINTR -> must retry wait, not bail out!
    },
  });
  assert.equal(run1.code, 0, run1.stderr);
  assert.equal(run1.stdout, "start-fail-eintr: rc=45 handled=2\n");
  assert.equal(reaped, true);
  assert.equal(childStartPolls, 2);
  assert.equal(childExitPolls, 2);

  // 2. -ECANCELED (signal/exit before _start) returns 0 with *pid set and real wait status reapable.
  let cancelStartStep = 0;
  const run2 = runScriptedStartupObs(module, "canceled-before-start", {
    spawn: () => 51,
    startStatus: (pid) => {
      assert.equal(pid, 51);
      cancelStartStep++;
      return cancelStartStep === 1 ? -6 : -11; // -EAGAIN then -ECANCELED
    },
    poll: (kind, id) => {
      assert.equal(kind, 6);
      assert.equal(id, 51);
      return 1;
    },
    wait: (pid, writeResult) => {
      assert.equal(pid, 51);
      writeResult(1, 9); // signaled SIGKILL
      return 0;
    },
  });
  assert.equal(run2.code, 0, run2.stderr);
  assert.equal(run2.stdout, "canceled-before-start: pid=51 sig=9\n");

  // 3. PATH search: handled signal / -EINTR retries without access_cancel; aborting poll calls access_cancel.
  const pending3: number[] = [];
  let nextReq = 1;
  let okTakeStep = 0;
  let okPollStep = 0;
  const canceledReqs: number[] = [];
  const reqPaths = new Map<number, string>();
  const run3 = runScriptedStartupObs(module, "path-access", {
    pendingSignals: pending3,
    spawn: () => 52,
    startStatus: () => 0,
    accessStart: (path) => {
      const id = nextReq++;
      reqPaths.set(id, path);
      return id;
    },
    accessTake: (req) => {
      if (reqPaths.get(req) === "/p1/eintr_ok") {
        okTakeStep++;
        return okTakeStep <= 2 ? -6 : 0; // -EAGAIN twice then 0
      }
      return -6; // /p1/poll_abort stays -EAGAIN until poll aborts
    },
    poll: (kind, id) => {
      assert.equal(kind, 5); // RP_POLL_ACCESS
      if (reqPaths.get(id) === "/p1/eintr_ok") {
        okPollStep++;
        if (okPollStep === 1) {
          pending3.push(10); // SIGUSR1 handled during PATH poll
          return 0;
        }
        return -27; // -EINTR must NOT call access_cancel
      }
      return -29; // -EIO aborting poll -> MUST call access_cancel!
    },
    accessCancel: (req) => {
      canceledReqs.push(req);
      return 0;
    },
  });
  assert.equal(run3.code, 0, run3.stderr);
  assert.equal(run3.stdout, "path-access: ok=0 abort=29 handled=1\n");
  assert.deepEqual(canceledReqs, [2]);
}

async function verifyBarrierPinnedRuntimeStartup(source: Uint8Array): Promise<void> {
  let watchKilledChild: ((pid: number, parentPid: number) => void) | undefined;
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
    onProcessAdmission: (event) => {
      if (event.stage === "starting") {
        watchKilledChild?.(event.pid, event.parentPid);
      }
    },
  });
  try {
    const preview1 = new URL("../browser/preview1-worker.ts", import.meta.url).href;
    runtime.registerAdapter("startup-obs", (context, service) =>
      service.launchWorker(context, {
        worker: preview1,
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
        },
      }),
    );
    await runtime.filesystem.writeFile("/bin/obs", source, { mode: 0o755 });
    await runtime.filesystem.writeFile("/bin/barrier-fail", source, { mode: 0o755 });
    await runtime.filesystem.writeFile("/bin/barrier-killed", source, { mode: 0o755 });
    runtime.registerProgram("/bin/obs", { adapter: "startup-obs", source });
    const supervisor = await (await runtime.processes()).ready();

    // Barrier 1: pin startup of /bin/barrier-fail, deliver SIGUSR1 to parent, wait for handler ack,
    // then fail startup with ENOEXEC and verify full reap + untouched pid.
    const failLoaderEntered = Promise.withResolvers<void>();
    const releaseFailLoader = Promise.withResolvers<Uint8Array>();
    const signalHandled = Promise.withResolvers<void>();
    runtime.registerProgram("/bin/barrier-fail", {
      adapter: "startup-obs",
      source: () => {
        failLoaderEntered.resolve();
        return releaseFailLoader.promise;
      },
    });
    const failHandle = runtime.spawn("/bin/obs", ["barrier-start-fail"], {
      deadlineMs: 30_000,
      stdout: {
        onChunk: (bytes) => {
          if (new TextDecoder().decode(bytes).includes("H")) signalHandled.resolve();
          return undefined;
        },
      },
    });
    await failLoaderEntered.promise;
    await failHandle.signal(10);
    await signalHandled.promise;
    releaseFailLoader.reject(new ExecutableFormatError("barrier-pinned bad executable"));
    const failResult = await failHandle.result;
    assert.deepEqual(failResult.exit, { kind: "exited", code: 0, status: 0 });
    assert.equal(new TextDecoder().decode(failResult.stderr.bytes), "");
    assert.equal(
      new TextDecoder().decode(failResult.stdout.bytes),
      "Hbarrier-start-fail: rc=45 handled=1\n",
    );

    // Barrier 2: pin startup of /bin/barrier-killed, SIGKILL child before _start -> -ECANCELED ->
    // posix_spawn returns 0 with *pid set and parent reaps WIFSIGNALED/SIGKILL.
    const killLoaderEntered = Promise.withResolvers<void>();
    const releaseKillLoader = Promise.withResolvers<Uint8Array>();
    const childStarted = Promise.withResolvers<number>();
    let parentPid = 0;
    watchKilledChild = (pid, eventParentPid) => {
      if (parentPid === 0) {
        parentPid = pid;
        return;
      }
      if (eventParentPid === parentPid) childStarted.resolve(pid);
    };
    runtime.registerProgram("/bin/barrier-killed", {
      adapter: "startup-obs",
      source: () => {
        killLoaderEntered.resolve();
        return releaseKillLoader.promise;
      },
    });
    const killHandle = runtime.spawn("/bin/obs", ["barrier-killed"], { deadlineMs: 30_000 });
    const [childPid] = await Promise.all([childStarted.promise, killLoaderEntered.promise]);
    watchKilledChild = undefined;
    supervisor.kill(childPid, 9);
    releaseKillLoader.resolve(source);
    const killResult = await killHandle.result;
    assert.deepEqual(killResult.exit, { kind: "exited", code: 0, status: 0 });
    assert.equal(new TextDecoder().decode(killResult.stderr.bytes), "");
    assert.equal(new TextDecoder().decode(killResult.stdout.bytes), "barrier-killed: sig=9\n");
  } finally {
    await runtime.dispose();
  }
}

async function verifySpawnStartupObservation(source: Uint8Array): Promise<void> {
  await verifyScriptedStartupObservation(new WebAssembly.Module(source));
  await verifyBarrierPinnedRuntimeStartup(source);
}

/** Native Linux is the oracle: the Waffle runs must print exactly what it prints. */
async function runProcessFixtures(): Promise<void> {
  const expected = readFileSync(join(repo, "tests/fixtures/libc-process.expected"), "utf8");
  // The fixture forks children and a grandchild, so the owner must retire all of them.
  const native = await capture([join(fixtures, "libc-process-native")]);
  assertCompleted(native);
  assert.equal(native.stdout, expected);
  const spawnExpected = readFileSync(
    join(repo, "tests/fixtures/libc-posix-spawn-exec.expected"),
    "utf8",
  );
  const spawnNative = await capture([join(fixtures, "libc-posix-spawn-exec-native")]);
  assertCompleted(spawnNative);
  assert.equal(spawnNative.stderr, "");
  assert.equal(spawnNative.stdout, spawnExpected);
  const stock = new WebAssembly.Module(readFileSync(join(fixtures, "libc-cloexec-stock.wasm")));
  assert.deepEqual(
    WebAssembly.Module.imports(stock).filter(
      (entry) => entry.module === "runtime_proc" || entry.module === "runtime_fs",
    ),
    [],
  );
  const buildersStock = new WebAssembly.Module(
    readFileSync(join(fixtures, "spawn-builders-stock.wasm")),
  );
  assert.deepEqual(
    WebAssembly.Module.imports(buildersStock).filter(
      (entry) => entry.module === "runtime_proc" || entry.module === "runtime_fs",
    ),
    [],
  );
  const buildersRun = await capture([
    process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime",
    "run",
    join(fixtures, "spawn-builders-stock.wasm"),
  ]);
  assertCompleted(buildersRun);
  assert.equal(buildersRun.stdout, "builders: ok\n");
  await verifySpawnStartupObservation(
    new Uint8Array(readFileSync(join(fixtures, "libc-spawn-startup-obs.wasm"))),
  );
  const control = await capture([
    process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime",
    "run",
    "--dir",
    `${root}::/`,
    join(fixtures, "libc-cloexec-stock.wasm"),
  ]);
  assertCompleted(control);
  assert.equal(
    control.stdout,
    "open: 1\nF_GETFD: 1\nF_SETFD: 0\nF_DUPFD: -1 EINVAL\nF_SETLK: -1 ENOTSUP\nflock: -1 ENOTSUP\n",
  );
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
  });
  try {
    const preview1 = new URL("../browser/preview1-worker.ts", import.meta.url).href;
    runtime.registerAdapter("kill-only", (context, service) =>
      service.launchWorker(context, {
        worker: preview1,
        request: { module: context.module, args: context.request.argv, env: context.request.env },
      }),
    );
    for (const name of ["kill-only.wasm", "kill-only-reordered.wasm", "kill-only-cwd.wasm"]) {
      const source = new Uint8Array(readFileSync(join(fixtures, name)));
      const imported = WebAssembly.Module.imports(new WebAssembly.Module(source));
      assert.ok(
        imported.some((entry) => entry.module === "runtime_proc" && entry.name === "signal_mask"),
        `${name}: kill-only guest must retain runtime_proc.signal_mask through the strong dispatcher reference`,
      );
      const path = `/bin/${name}`;
      runtime.registerProgram(path, { adapter: "kill-only", source });
      await runtime.filesystem.writeFile(path, source, { mode: 0o755 });
      const runResult = await runtime.run(path, [], { deadlineMs: 30_000 });
      assert.equal(new TextDecoder().decode(runResult.stdout.bytes), "probe 0\n", name);
      assert.deepEqual(runResult.exit, { kind: "signaled", code: 15, status: 143 }, name);
    }
  } finally {
    await runtime.dispose();
  }
}

async function buildNativeComparedFixtures(sysroot: string, commandCwdObject: string) {
  for (const name of nativeComparedFixtures) {
    const source = join(repo, `tests/fixtures/${name}.c`);
    await run([
      join(sdk, "bin/clang"),
      "--target=wasm32-wasip1",
      `--sysroot=${sysroot}`,
      "-O2",
      "-Wall",
      "-Werror",
      "-Wl,--max-memory=268435456",
      source,
      commandCwdObject,
      "-o",
      join(root, `${name}.wasm`),
    ]);
    await run([
      process.env.CC ?? "cc",
      "-O2",
      "-Wall",
      "-Werror",
      source,
      "-o",
      join(root, `${name}-native`),
    ]);
  }
}

/** Whether a module defines a Wasm TAG section or imports a tag: exnref setjmp throws a tag. */
async function hasExceptionTag(path: string, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const imported = WebAssembly.Module.imports(new WebAssembly.Module(bytes)).some(
    (entry) => String(entry.kind) === "tag",
  );
  if (imported) return true;
  const headers = await capture([join(sdk, "bin/llvm-objdump"), "--section-headers", path]);
  assertCompleted(headers);
  return /^\s*\d+\s+TAG\s+[0-9a-f]+/m.test(headers.stdout);
}

/**
 * Compiles setjmp code as one -flto object and links both the exnref guest (with the shared
 * recipe's flags) and the legacy-EH negative control (without `-wasm-use-legacy-eh=false`),
 * plus the native oracle binary.
 */
async function buildSplitLtoSjljFixtures(sysroot: string): Promise<void> {
  const clang = join(sdk, "bin/clang");
  const target = ["--target=wasm32-wasip1", `--sysroot=${sysroot}`, "-O2", "-flto"];
  const source = join(repo, `tests/fixtures/${sjljFixture}.c`);
  const object = join(root, `${sjljFixture}.o`);
  await run(
    [clang].concat(target, ["-Wall", "-Werror", "-c"], wasiSjljCompileFlags, [
      source,
      "-o",
      object,
    ]),
  );
  const link = (flags: readonly string[], output: string) =>
    run([clang].concat(target, ["-Wl,--max-memory=268435456", object], flags, ["-o", output]));

  await link(wasiSjljLinkFlags, join(root, `${sjljFixture}.wasm`));
  const withoutExnref = wasiSjljLinkFlags.filter(
    (flag) => flag !== "-Wl,-mllvm,-wasm-use-legacy-eh=false",
  );
  assert.equal(withoutExnref.length, wasiSjljLinkFlags.length - 1);
  await link(withoutExnref, join(root, sjljLegacyArtifact));

  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    source,
    "-o",
    join(root, `${sjljFixture}-native`),
  ]);
}

/**
 * Runs on both cold builds and warm fixture cache hits: verifies the exception tag, modern
 * exnref acceptance by Waffle's interrupt rewriter, Wasmtime output parity, and rejection of
 * the cached legacy-EH negative control.
 */
async function verifySplitLtoSjljFixtures(): Promise<void> {
  const guest = join(fixtures, `${sjljFixture}.wasm`);
  const bytes = readFileSync(guest);
  assert.ok(await hasExceptionTag(guest, bytes), "the -flto setjmp guest has no exception tag");
  rewriteInterrupts(bytes);
  // A second engine runs the exnref longjmp round trip before the browser runs.
  const wasmtime = await capture([
    process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime",
    "run",
    "-W",
    "exceptions=y",
    guest,
  ]);
  assertCompleted(wasmtime);
  assert.equal(
    wasmtime.stdout,
    readFileSync(join(repo, `tests/fixtures/${sjljFixture}.expected`), "utf8"),
  );

  const legacy = join(fixtures, sjljLegacyArtifact);
  assert.throws(() => rewriteInterrupts(readFileSync(legacy)), /legacy EH/);
}

/** Native Linux is the oracle: real Waffle Workers in every engine must print the same bytes.
 * The process fixture's native run is checked by runProcessFixtures, which retires its forks. */
async function runNativeComparedOracles(): Promise<void> {
  const compared = (nativeComparedFixtures as readonly string[]).concat([sjljFixture]);
  for (const name of compared) {
    const expected = readFileSync(join(repo, `tests/fixtures/${name}.expected`), "utf8");
    const cwd = mkdtempSync(join(root, `${name}-native-`));
    const native = await capture([join(fixtures, `${name}-native`)], cwd);
    assertCompleted(native);
    assert.equal(native.stderr, "");
    assert.equal(native.stdout, expected);
  }
}

async function runLibcFixtureBrowserRunner(): Promise<void> {
  const compared = (nativeComparedFixtures as readonly string[]).concat([sjljFixture]);
  await run(
    ["bun", join(repo, "tests/libc-fixture-browser-runner.ts")].concat(
      ["--fixture", "libc-process", "--fixture", "libc-posix-spawn-exec"],
      compared.flatMap((name) => ["--fixture", name]),
      ["chromium", "firefox", "webkit"],
    ),
    { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, WASI_LIBC_SCRATCH_ROOT: scratch },
  );
}

// The signal guest links libc's signal calls; the abort guest calls abort alone, once as a
// stock link and once as a Waffle command. A guest still built for the old emulation, with
// `-D_WASI_EMULATED_SIGNAL -lwasi-emulated-signal`, links the same libc.a implementations: the
// define changes nothing and the archive is empty.
async function buildSignalFixtures(sysroot: string, commandCwdObject: string): Promise<void> {
  const clang = [
    join(sdk, "bin/clang"),
    "--target=wasm32-wasip1",
    `--sysroot=${sysroot}`,
    "-O2",
    "-Wl,--max-memory=268435456",
  ];
  const source = join(repo, "tests/fixtures/signal-guest.c");
  // Same basename: the linker records the output's name in the name section.
  const emulated = join(root, "emulated/signal-guest.wasm");
  mkdirSync(join(root, "emulated"));
  await run(clang.concat([source, "-o", join(root, "signal-guest.wasm")]));
  await run(
    clang.concat(["-D_WASI_EMULATED_SIGNAL", source, "-lwasi-emulated-signal", "-o", emulated]),
  );
  assert.deepEqual(
    readFileSync(emulated),
    readFileSync(join(root, "signal-guest.wasm")),
    "-D_WASI_EMULATED_SIGNAL -lwasi-emulated-signal changed the signal guest",
  );
  const archive = join(sysroot, "lib/wasm32-wasip1/libwasi-emulated-signal.a");
  const symbols = await capture([join(sdk, "bin/llvm-nm"), "--format=just-symbols", archive]);
  assertCompleted(symbols);
  const defined = symbols.stdout.split("\n").filter((line) => line && !line.endsWith(":"));
  assert.deepEqual(defined, [], `${archive} must stay empty`);
  await run(
    clang.concat([
      join(repo, "tests/fixtures/abort-guest.c"),
      "-o",
      join(root, "abort-guest.wasm"),
    ]),
  );
  await run(
    clang.concat([
      join(repo, "tests/fixtures/abort-guest.c"),
      commandCwdObject,
      "-o",
      join(root, "abort-command.wasm"),
    ]),
  );
}

// The same source natively on Linux states the semantics the Waffle runs must match. The spawn
// and exec cases start further processes, so each case runs under the owned command runner.
async function runNativeSignalCases(): Promise<void> {
  const native = join(root, "signal-guest-native");
  const source = join(repo, "tests/fixtures/signal-guest.c");
  await run([process.env.CC ?? "cc", "-O2", "-Wall", "-Werror", source, "-o", native]);
  for (const { name, stdout, end } of signalCases) {
    const result = await capture([native, name]);
    assert.equal(result.stopped, false, `${name} stopped before completion\n${result.stderr}`);
    // A process a signal ended reports 128 + signal; no case exits with a status above 128.
    const ended = result.exitCode > 128 ? 128 - result.exitCode : result.exitCode;
    assert.deepEqual({ name, stdout: result.stdout, end: ended }, { name, stdout, end });
  }
}

// A second SIGUSR1 sent between libc's dequeue and its SA_RESETHAND handler waits for the
// handler's mask: the handler runs, then restoring the mask ends the process.
async function runSteppedResetHandler(path: string): Promise<void> {
  const host = join(repo, "tests/fixtures/signal-step-host.ts");
  const result = await capture(["node", "--disable-warning=ExperimentalWarning", host, path]);
  assert.equal(result.stopped, false, `stepped reset stopped before completion\n${result.stderr}`);
  assert.deepEqual(
    { stdout: result.stdout, status: result.exitCode },
    { stdout: "handler\n", status: 128 + 10 },
    result.stderr,
  );
}

// Linked without waffle-command-cwd.o or a signal call, abort stays a trap on a stock WASI host.
async function runAbortGuest(path: string): Promise<void> {
  const result = await capture([
    process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime",
    "run",
    path,
  ]);
  assert.equal(result.stopped, false, `abort guest stopped before completion\n${result.stderr}`);
  assert.notEqual(result.exitCode, 0, "abort returned");
  assert.match(result.stderr, /unreachable/, "abort did not trap");
}

async function proveCommandStaging(sysroot: string, commandCwdObject: string) {
  const common = [
    join(sdk, "bin/clang"),
    "--target=wasm32-wasip1",
    `--sysroot=${sysroot}`,
    "--no-wasm-opt",
    "-O2",
    "-Wl,--max-memory=268435456",
    join(repo, "tests/fixtures/command-cwd-guest.c"),
    commandCwdObject,
  ];
  const early = join(root, "command-cwd-early-main.wasm");
  const invalid = join(root, "command-cwd-early-main-staged.wasm");
  await run(common.concat(["-nostartfiles", "-DWAFFLE_TEST_EARLY_MAIN", "-o", early]));
  const plain = join(root, "command-cwd-plain-main.wasm");
  const staged = join(root, "command-cwd-plain-main-staged.wasm");
  await run(common.concat(["-DWAFFLE_TEST_PLAIN_MAIN", "-o", plain]));
  await runOwnedToolOp({
    kind: "stage-command-cwd",
    early,
    invalid,
    plain,
    staged,
    sdk,
    executable: wasmOptExecutable,
  });
  const runner = resolve(monorepoRoot, "tools/program-wasi-command.ts");
  const result = await capture(["node", runner, "--cwd", "/next", "--", staged]);
  assertCompleted(result);
  assert.equal(result.stdout, "/next\n");
}

async function runVfsStockRouteProof(vfsWasmPath: string): Promise<void> {
  const bytes = guestFixture();
  writeFileSync(vfsWasmPath, bytes);
  await runOwnedToolOp({
    kind: "verify-inventory",
    artifacts: [{ routeId: "waffle-vfs-benchmark-guest", wasmPath: vfsWasmPath }],
    sdk,
  });
  const io = new GuestIO(new MemFS(), new WebAssembly.Module(bytes));
  try {
    await io.mkdir("/bench");
    await io.write("/bench/item.txt", new TextEncoder().encode("stock-vfs"));
    assert.equal((await io.stat("/bench/item.txt")).size, 9);
    assert.equal(new TextDecoder().decode(await io.read("/bench/item.txt")), "stock-vfs");
    assert.deepEqual(await io.readdir("/bench"), ["item.txt"]);
    await io.rename("/bench/item.txt", "/bench/moved.txt");
    await io.remove("/bench");
  } finally {
    io.dispose();
  }
}

async function runCommandHarnessProof(
  wasmPath: string,
  preopenRoot: string,
  cwd: string,
  pwd?: string,
): Promise<void> {
  const runner = resolve(monorepoRoot, "tools/program-wasi-command.ts");
  const args = [
    "node",
    "--disable-warning=ExperimentalWarning",
    runner,
    "--cwd",
    cwd,
    "--dir",
    `/=${preopenRoot}`,
  ];
  if (pwd !== undefined) args.push("--env", `PWD=${pwd}`);
  args.push("--", wasmPath);
  const result = await capture(args);
  assertCompleted(result);
  const expectedPwd = pwd ?? "<unset>";
  assert.equal(
    result.stdout,
    `ctor_cwd=${cwd}\nctor_rel=deep-node\nmain_cwd=${cwd}\nmain_rel=deep-node\npwd=${expectedPwd}\n`,
  );
}

const commandCwdGuests = [
  "command-cwd-c.wasm",
  "command-cwd-c-opt.wasm",
  "command-cwd-rust.wasm",
  "command-cwd-rust-opt.wasm",
] as const;

async function verifyCommandHarnessGuests(): Promise<void> {
  for (const guest of commandCwdGuests) {
    await runCommandHarnessProof(join(fixtures, guest), root, "/workspace/深", undefined);
    await runCommandHarnessProof(join(fixtures, guest), root, "/workspace/深", "/forged");
  }
}

async function runHostVerification(): Promise<void> {
  await runVfsStockRouteProof(join(root, "vfs-guest.wasm"));
  const tasks: (() => Promise<void>)[] = [
    () =>
      run(
        [
          "bun",
          "test",
          "./tests/wasi-libc.test.ts",
          "./tests/preview1-socket-libc.test.ts",
          "./tests/signal-libc.test.ts",
          "./tests/posix-modes-libc.test.ts",
          "./tests/process-groups-libc.test.ts",
        ],
        { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, WASI_LIBC_SCRATCH_ROOT: scratch },
      ),
    () => runNativeSignalCases(),
    () => runSteppedResetHandler(join(fixtures, "signal-guest.wasm")),
    () => runAbortGuest(join(fixtures, "abort-guest.wasm")),
    () =>
      run([
        process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime",
        "run",
        "--dir",
        `${root}::/`,
        join(fixtures, "patched.wasm"),
      ]),
    () =>
      // A second stock host proves that the patch adds no Waffle-only import requirement.
      run([
        "node",
        "--disable-warning=ExperimentalWarning",
        join(repo, "tests/fixtures/preopen-node-host.ts"),
        join(fixtures, "patched.wasm"),
        root,
      ]),
    () =>
      run([
        "node",
        "--disable-warning=ExperimentalWarning",
        join(repo, "tests/fixtures/wasi-command-host.ts"),
        join(fixtures, "wasi-command-guest.wasm"),
        root,
      ]),
    () => runProcessFixtures(),
    () => verifySplitLtoSjljFixtures(),
    () => runNativeComparedOracles(),
    verifyCommandHarnessGuests,
  ];
  await runBounded(tasks, 4);
}

async function runVerificationPhase(): Promise<void> {
  await runBounded(
    [
      runHostVerification,
      () =>
        run(["bun", "tests/signal-libc-browser-runner.ts", "chromium", "firefox", "webkit"], {
          ...process.env,
          WAFFLE_LIBC_FIXTURES: fixtures,
          WASI_LIBC_SCRATCH_ROOT: scratch,
        }),
      () =>
        run(
          [
            "bun",
            join(repo, "tests/posix-modes-browser-runner.ts"),
            "chromium",
            "firefox",
            "webkit",
          ],
          { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, STORAGE_SCRATCH_ROOT: scratch },
        ),
      runLibcFixtureBrowserRunner,
    ],
    4,
  );
}

async function runSetupPhase(): Promise<void> {
  verifyWasiCommandStartupInventory(monorepoRoot);
  if (fixtures === root) await buildFixtures();
  else console.log(`Using cached wasi-libc fixtures: ${fixtures}`);
  await runOwnedToolOp({
    kind: "verify-inventory",
    artifacts: [
      { routeId: "waffle-proof-c-command-cwd", wasmPath: join(fixtures, "command-cwd-c.wasm") },
      { routeId: "waffle-proof-c-command-cwd", wasmPath: join(fixtures, "command-cwd-c-opt.wasm") },
      {
        routeId: "waffle-proof-rust-command-cwd",
        wasmPath: join(fixtures, "command-cwd-rust.wasm"),
      },
      {
        routeId: "waffle-proof-rust-command-cwd",
        wasmPath: join(fixtures, "command-cwd-rust-opt.wasm"),
      },
      { routeId: "waffle-reactor-cwd-control", wasmPath: join(fixtures, "reactor-cwd.wasm") },
      { routeId: "waffle-proof-c-posix-modes", wasmPath: join(fixtures, "posix-modes.wasm") },
      {
        routeId: "waffle-libc-posix-wiring-fixture",
        wasmPath: join(fixtures, "libc-posix-wiring.wasm"),
      },
      { routeId: "waffle-preview1-socket-guest", wasmPath: join(fixtures, "socket.wasm") },
      {
        routeId: "waffle-libc-cloexec-stock-control",
        wasmPath: join(fixtures, "libc-cloexec-stock.wasm"),
      },
      { routeId: "waffle-preopen-guest", wasmPath: join(fixtures, "patched.wasm") },
      { routeId: "waffle-preopen-guest", wasmPath: join(fixtures, "stock.wasm") },
      { routeId: "waffle-command-abi-probe", wasmPath: join(fixtures, "wasi-command-guest.wasm") },
      { routeId: "waffle-signal-guest", wasmPath: join(fixtures, "signal-guest.wasm") },
      { routeId: "waffle-abort-guest", wasmPath: join(fixtures, "abort-guest.wasm") },
      { routeId: "waffle-abort-command", wasmPath: join(fixtures, "abort-command.wasm") },
    ],
    sdk,
  });
  // Populate shared scratch fixture files before starting parallel verification readers.
  writeFileSync(join(root, "fixture"), "fixture");
  writeFileSync(join(root, "rel.txt"), "root-decoy");
  mkdirSync(join(root, "forged"), { recursive: true });
  writeFileSync(join(root, "forged/rel.txt"), "forged-decoy");
  mkdirSync(join(root, "workspace/深"), { recursive: true });
  writeFileSync(join(root, "workspace/深/rel.txt"), "deep-node");
}

async function runMain(): Promise<void> {
  root = mkdtempSync(join(scratch, "waffle-preopen-test-"));
  temporary = join(root, "tmp");
  mkdirSync(temporary);
  const interrupt = () => {
    controller.abort(new Error("wasi-libc run interrupted"));
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);

  const cache = process.env.WASI_LIBC_FIXTURE_CACHE;
  fixtures = cache && existsSync(cache) ? cache : root;
  const fixtureNames = [
    "patched.wasm",
    "patched-start.wasm",
    "stock.wasm",
    "stock-start.wasm",
    "socket.wasm",
    "wasi-command-guest.wasm",
    "command-cwd-c.wasm",
    "command-cwd-c-opt.wasm",
    "command-cwd-rust.wasm",
    "command-cwd-rust-opt.wasm",
    "reactor-cwd.wasm",
    "posix-modes.wasm",
    "posix-modes-native",
    "posix-modes-plain.wasm",
    "signal-guest.wasm",
    "abort-guest.wasm",
    "abort-command.wasm",
    "libc-process.wasm",
    "libc-process-native",
    "process-groups.wasm",
    "libc-posix-spawn-exec.wasm",
    "libc-posix-spawn-exec-native",
    "libc-spawn-startup-obs.wasm",
    "spawn-builders-stock.wasm",
    "libc-cloexec-stock.wasm",
    "kill-only.wasm",
    "kill-only-reordered.wasm",
    "kill-only-cwd.wasm",
    sjljLegacyArtifact,
  ].concat(
    (nativeComparedFixtures as readonly string[])
      .concat([sjljFixture])
      .flatMap((name) => [`${name}.wasm`, `${name}-native`]),
  );
  try {
    await runLibcPhases({
      signal: controller.signal,
      setup: runSetupPhase,
      verify: runVerificationPhase,
      publishCache: async () => {
        if (!cache || fixtures !== root) return;
        await publishFixtureCacheStaged({
          sourceDir: root,
          cacheDir: cache,
          files: fixtureNames,
          signal: controller.signal,
        });
      },
    });
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    if (safeToRemove) rmSync(root, { recursive: true, force: true });
    else console.error(`Cleanup did not finish; retained scratch: ${root}`);
  }
}

if (import.meta.main) {
  if (process.argv[2] === "--tool-op") {
    runToolOp(JSON.parse(process.argv[3]!) as ToolOp);
  } else {
    await runMain();
  }
}
