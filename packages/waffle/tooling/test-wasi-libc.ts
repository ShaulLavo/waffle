import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  stageProgram,
  verifyWasiGuest,
  waffleLibcProfileImports,
  wasiSjljCompileFlags,
  wasiSjljLinkFlags,
} from "../../../tools/program-build-tools.ts";
import { optimizeProgram } from "../../../tools/program-optimize.ts";
import {
  verifyLinkedInventoryArtifacts,
  verifyWasiCommandStartupInventory,
} from "../../../tools/wasi-command-startup-inventory.ts";
import { rewriteInterrupts } from "../interrupt/rewriter.ts";
import { createRuntime } from "../runtime.ts";
import { TestVfs as MemFS } from "../tests/vfs-test-fs.ts";
import { addStartSection } from "../tests/fixtures/wasm-start-section.ts";
import { GuestIO, guestFixture } from "./vfs-guest.ts";
import { signalCases } from "../tests/signal-libc-runtime.ts";
import {
  CommandCleanupError,
  type OwnedResult,
  runOwned,
  startOwned,
} from "../scripts/owned-command.ts";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const monorepoRoot = resolve(repo, "../..");
const sdk = process.env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-34.0-x86_64-linux";
const defaultWasmOpt = resolve(monorepoRoot, ".build/binaryen-version_133/bin/wasm-opt");
const wasmOptExecutable =
  process.env.WASM_OPT ??
  (existsSync(defaultWasmOpt) ? defaultWasmOpt : "/work/cache/wasm-tools/binaryen/bin/wasm-opt");
const scratch = process.env.WASI_LIBC_SCRATCH_ROOT ?? "/work/tmp";
const root = mkdtempSync(join(scratch, "waffle-preopen-test-"));
const temporary = join(root, "tmp");
mkdirSync(temporary);
const controller = new AbortController();
let safeToRemove = true;
const interrupt = () => {
  controller.abort();
};
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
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
async function capture(command: string[]): Promise<OwnedResult> {
  try {
    return await startOwned(command, {
      cwd: repo,
      signal: controller.signal,
      output: "pipe",
      timeoutMs: 60_000,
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

async function buildFixtures(): Promise<void> {
  const sysroot = process.env.WASI_LIBC_SYSROOT_CACHE ?? join(root, "sysroot");
  if (!existsSync(sysroot)) await run(["bash", join(repo, "scripts/build-wasi-libc.sh"), sysroot]);
  const commandCwdObject = join(sysroot, "lib/wasm32-wasip1/waffle-command-cwd.o");
  assert.ok(
    existsSync(commandCwdObject),
    `Missing shared command-cwd startup object: ${commandCwdObject}`,
  );
  await run([
    join(sdk, "bin/clang"),
    "--target=wasm32-wasip1",
    `--sysroot=${sysroot}`,
    "-O2",
    "-Wl,--max-memory=268435456",
    join(repo, "tests/fixtures/preview1-socket.c"),
    "-o",
    join(root, "socket.wasm"),
  ]);
  for (const [flavor, start] of preopenVariants) {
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
    if (start)
      writeFileSync(
        file,
        addStartSection(new Uint8Array(await Bun.file(file).arrayBuffer()), "early_preopens"),
      );
  }
  await run([
    join(sdk, "bin/clang"),
    "--target=wasm32-wasip1",
    "-O2",
    join(repo, "tests/fixtures/wasi-command-guest.c"),
    "-o",
    join(root, "wasi-command-guest.wasm"),
  ]);
  // Final-link C and Rust command proofs opting into Waffle's shared CRT startup.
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
  // File modes, umask, identity and mkstemp: the same C source for Waffle and for Linux.
  const posixModes = join(repo, "tests/fixtures/posix-modes-guest.c");
  await run([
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
  ]);
  await run([
    process.env.CC ?? "cc",
    "-O2",
    "-Wall",
    "-Werror",
    posixModes,
    "-o",
    join(root, "posix-modes-native"),
  ]);
  // The same source linked without the Waffle profile stays stock Preview 1.
  await run([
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
  ]);
  // The program calls every profile hook, so its link must keep every profile import.
  const posixModesImports = Array.from(waffleLibcProfileImports, (name) => `runtime_fs.${name}`);
  const posixModesContract = {
    sdk,
    commandCwd: "shared",
    requiredImports: posixModesImports,
  } as const;
  verifyWasiGuest(join(root, "posix-modes.wasm"), posixModesContract);
  verifyWasiGuest(join(root, "posix-modes-plain.wasm"), { sdk, commandCwd: "none" });
  assert.throws(
    () => verifyWasiGuest(join(root, "posix-modes.wasm"), { sdk, commandCwd: "none" }),
    /must not import runtime_(proc|fs)\./,
  );
  const renamed = join(root, "posix-modes-renamed-import.wasm");
  writeFileSync(
    renamed,
    renameImport(readFileSync(join(root, "posix-modes.wasm")), "runtime_fs", "umask", "umasq"),
  );
  assert.throws(
    () => verifyWasiGuest(renamed, posixModesContract),
    /missing required import runtime_fs\.umask/,
  );
  rmSync(renamed);
  await buildProcessFixtures(sysroot, commandCwdObject);
  await proveCommandStaging(sysroot, commandCwdObject);
  await buildNativeComparedFixtures(sysroot, commandCwdObject);
  await buildSplitLtoSjljFixtures(sysroot);
  // Reactor control linked against the same patched sysroot must not pull runtime_proc.cwd.
  await run([
    join(sdk, "bin/clang"),
    "--target=wasm32-wasip1",
    `--sysroot=${sysroot}`,
    "-mexec-model=reactor",
    "-O2",
    "-Wl,--max-memory=268435456",
    join(repo, "tests/fixtures/reactor-cwd-guest.c"),
    "-o",
    join(root, "reactor-cwd.wasm"),
  ]);
  await buildSignalFixtures(sysroot, commandCwdObject);
  for (const name of ["command-cwd-c", "command-cwd-rust"]) {
    optimizeProgram(
      {
        source: join(root, `${name}.wasm`),
        destination: join(root, `${name}-opt.wasm`),
        verify: (path) => verifyWasiGuest(path, { sdk, commandCwd: "shared" }),
      },
      { executable: wasmOptExecutable },
    );
  }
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

/** Native Linux is the oracle: the Waffle runs must print exactly what it prints. */
async function runProcessFixtures(): Promise<void> {
  const expected = readFileSync(join(repo, "tests/fixtures/libc-process.expected"), "utf8");
  // The fixture forks children and a grandchild, so the owner must retire all of them.
  const native = await capture([join(fixtures, "libc-process-native")]);
  assertCompleted(native);
  assert.equal(native.stdout, expected);
  const stock = new WebAssembly.Module(readFileSync(join(fixtures, "libc-cloexec-stock.wasm")));
  assert.deepEqual(
    WebAssembly.Module.imports(stock).filter(
      (entry) => entry.module === "runtime_proc" || entry.module === "runtime_fs",
    ),
    [],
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
async function runNativeComparedFixtures(): Promise<void> {
  const compared = (nativeComparedFixtures as readonly string[]).concat([sjljFixture]);
  for (const name of compared) {
    const expected = readFileSync(join(repo, `tests/fixtures/${name}.expected`), "utf8");
    const cwd = mkdtempSync(join(root, `${name}-native-`));
    const native = spawnSync(join(fixtures, `${name}-native`), {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.ifError(native.error);
    assert.equal(native.status, 0, native.stderr);
    assert.equal(native.stderr, "");
    assert.equal(native.stdout, expected);
  }
  await run(
    ["bun", join(repo, "tests/libc-fixture-browser-runner.ts")].concat(
      ["--fixture", "libc-process"],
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
  const symbols = spawnSync(join(sdk, "bin/llvm-nm"), ["--format=just-symbols", archive], {
    encoding: "utf8",
  });
  assert.equal(symbols.status, 0, symbols.stderr);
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
function runSteppedResetHandler(path: string): void {
  const host = join(repo, "tests/fixtures/signal-step-host.ts");
  const result = spawnSync("node", ["--disable-warning=ExperimentalWarning", host, path], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  assert.deepEqual(
    { stdout: result.stdout, status: result.status },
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
  const verification = { sdk, commandCwd: "shared" } as const;
  const options = { optimizerExecutable: wasmOptExecutable };
  const early = join(root, "command-cwd-early-main.wasm");
  const invalid = join(root, "command-cwd-early-main-staged.wasm");
  await run(common.concat(["-nostartfiles", "-DWAFFLE_TEST_EARLY_MAIN", "-o", early]));
  assert.throws(
    () => stageProgram(early, invalid, verification, undefined, options),
    /must run before __main_void/,
  );
  assert.ok(!existsSync(invalid), "invalid command startup was published");

  const plain = join(root, "command-cwd-plain-main.wasm");
  const staged = join(root, "command-cwd-plain-main-staged.wasm");
  await run(common.concat(["-DWAFFLE_TEST_PLAIN_MAIN", "-o", plain]));
  stageProgram(plain, staged, verification, undefined, options);
  const runner = resolve(monorepoRoot, "tools/program-wasi-command.ts");
  const result = spawnSync("node", [runner, "--cwd", "/next", "--", staged], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "/next\n");
}

async function runVfsStockRouteProof(vfsWasmPath: string): Promise<void> {
  const bytes = guestFixture();
  writeFileSync(vfsWasmPath, bytes);
  verifyLinkedInventoryArtifacts(
    [{ routeId: "waffle-vfs-benchmark-guest", wasmPath: vfsWasmPath }],
    { sdk },
  );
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

function runCommandHarnessProof(wasmPath: string, preopenRoot: string, cwd: string, pwd?: string) {
  const runner = resolve(monorepoRoot, "tools/program-wasi-command.ts");
  const args = [
    "--disable-warning=ExperimentalWarning",
    runner,
    "--cwd",
    cwd,
    "--dir",
    `/=${preopenRoot}`,
  ];
  if (pwd !== undefined) args.push("--env", `PWD=${pwd}`);
  args.push("--", wasmPath);
  const result = spawnSync("node", args, { encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${wasmPath} failed: ${result.stderr}`);
  const expectedPwd = pwd ?? "<unset>";
  assert.equal(
    result.stdout,
    `ctor_cwd=${cwd}\nctor_rel=deep-node\nmain_cwd=${cwd}\nmain_rel=deep-node\npwd=${expectedPwd}\n`,
  );
}

const cache = process.env.WASI_LIBC_FIXTURE_CACHE;
const fixtures = cache && existsSync(cache) ? cache : root;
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
  verifyWasiCommandStartupInventory(monorepoRoot);
  if (fixtures === root) await buildFixtures();
  else console.log(`Using cached wasi-libc fixtures: ${fixtures}`);
  verifyLinkedInventoryArtifacts(
    [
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
    { sdk },
  );
  await runVfsStockRouteProof(join(root, "vfs-guest.wasm"));
  await run(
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
  );
  await runNativeSignalCases();
  runSteppedResetHandler(join(fixtures, "signal-guest.wasm"));
  await runAbortGuest(join(fixtures, "abort-guest.wasm"));
  await run(["bun", "tests/signal-libc-browser-runner.ts", "chromium", "firefox", "webkit"], {
    ...process.env,
    WAFFLE_LIBC_FIXTURES: fixtures,
    WASI_LIBC_SCRATCH_ROOT: scratch,
  });
  writeFileSync(join(root, "fixture"), "fixture");
  writeFileSync(join(root, "rel.txt"), "root-decoy");
  mkdirSync(join(root, "forged"), { recursive: true });
  writeFileSync(join(root, "forged/rel.txt"), "forged-decoy");
  mkdirSync(join(root, "workspace/深"), { recursive: true });
  writeFileSync(join(root, "workspace/深/rel.txt"), "deep-node");
  await run([
    process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime",
    "run",
    "--dir",
    `${root}::/`,
    join(fixtures, "patched.wasm"),
  ]);
  // A second stock host proves that the patch adds no Waffle-only import requirement.
  await run([
    "node",
    "--disable-warning=ExperimentalWarning",
    join(repo, "tests/fixtures/preopen-node-host.ts"),
    join(fixtures, "patched.wasm"),
    root,
  ]);
  await run([
    "node",
    "--disable-warning=ExperimentalWarning",
    join(repo, "tests/fixtures/wasi-command-host.ts"),
    join(fixtures, "wasi-command-guest.wasm"),
    root,
  ]);
  await runProcessFixtures();
  await run(
    ["bun", join(repo, "tests/posix-modes-browser-runner.ts"), "chromium", "firefox", "webkit"],
    { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures, STORAGE_SCRATCH_ROOT: scratch },
  );
  await verifySplitLtoSjljFixtures();
  for (const guest of [
    "command-cwd-c.wasm",
    "command-cwd-c-opt.wasm",
    "command-cwd-rust.wasm",
    "command-cwd-rust-opt.wasm",
  ]) {
    runCommandHarnessProof(join(fixtures, guest), root, "/workspace/深", undefined);
    runCommandHarnessProof(join(fixtures, guest), root, "/workspace/深", "/forged");
  }
  await runNativeComparedFixtures();
  if (cache && fixtures === root) {
    mkdirSync(cache);
    for (const name of fixtureNames) copyFileSync(join(root, name), join(cache, name));
  }
} finally {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
  if (safeToRemove) rmSync(root, { recursive: true, force: true });
  else console.error(`Cleanup did not finish; retained scratch: ${root}`);
}
