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
import { constants } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageProgram, verifyWasiGuest } from "../../../tools/program-build-tools.ts";
import { optimizeProgram } from "../../../tools/program-optimize.ts";
import {
  verifyLinkedInventoryArtifacts,
  verifyWasiCommandStartupInventory,
} from "../../../tools/wasi-command-startup-inventory.ts";
import { TestVfs as MemFS } from "../tests/vfs-test-fs.ts";
import { addStartSection } from "../tests/fixtures/wasm-start-section.ts";
import { GuestIO, guestFixture } from "./vfs-guest.ts";
import { signalCases } from "../tests/signal-libc-runtime.ts";
import { CommandCleanupError, runOwned } from "../scripts/owned-command.ts";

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
  await proveCommandStaging(sysroot, commandCwdObject);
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

// The same source natively on Linux states the semantics the Waffle runs must match.
function runNativeSignalCases(): void {
  const native = join(root, "signal-guest-native");
  const compiled = spawnSync(
    process.env.CC ?? "cc",
    ["-O2", "-Wall", "-Werror", join(repo, "tests/fixtures/signal-guest.c"), "-o", native],
    { encoding: "utf8" },
  );
  assert.equal(compiled.status, 0, compiled.stderr);
  for (const { name, stdout, end } of signalCases) {
    const result = spawnSync(native, [name], { encoding: "utf8", timeout: 10_000 });
    assert.ifError(result.error);
    const ended = result.signal ? -constants.signals[result.signal] : result.status;
    assert.deepEqual({ name, stdout: result.stdout, end: ended }, { name, stdout, end });
  }
}

// Linked without waffle-command-cwd.o or a signal call, abort stays a trap on a stock WASI host.
function runAbortGuest(path: string): void {
  const result = spawnSync(
    process.env.WASMTIME ?? "/work/cache/wasm-tools/wasmtime/wasmtime",
    ["run", path],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, "abort returned");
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
  "signal-guest.wasm",
  "abort-guest.wasm",
  "abort-command.wasm",
];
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
      { routeId: "waffle-preview1-socket-guest", wasmPath: join(fixtures, "socket.wasm") },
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
    ],
    { ...process.env, WAFFLE_LIBC_FIXTURES: fixtures },
  );
  runNativeSignalCases();
  runAbortGuest(join(fixtures, "abort-guest.wasm"));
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
  for (const guest of [
    "command-cwd-c.wasm",
    "command-cwd-c-opt.wasm",
    "command-cwd-rust.wasm",
    "command-cwd-rust-opt.wasm",
  ]) {
    runCommandHarnessProof(join(fixtures, guest), root, "/workspace/深", undefined);
    runCommandHarnessProof(join(fixtures, guest), root, "/workspace/深", "/forged");
  }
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
