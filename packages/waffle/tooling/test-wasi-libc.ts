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
  wasiSjljCompileFlags,
  wasiSjljLinkFlags,
} from "../../../tools/program-build-tools.ts";
import { optimizeProgram } from "../../../tools/program-optimize.ts";
import {
  verifyLinkedInventoryArtifacts,
  verifyWasiCommandStartupInventory,
} from "../../../tools/wasi-command-startup-inventory.ts";
import { rewriteInterrupts } from "../interrupt/rewriter.ts";
import { TestVfs as MemFS } from "../tests/vfs-test-fs.ts";
import { addStartSection } from "../tests/fixtures/wasm-start-section.ts";
import { GuestIO, guestFixture } from "./vfs-guest.ts";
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
// Built by proveSplitLtoSjlj from one -flto object, then compared with native like the rest.
const sjljFixture = "libc-sjlj";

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
  await buildProcessFixtures(sysroot);
  await proveCommandStaging(sysroot, commandCwdObject);
  await buildNativeComparedFixtures(sysroot, commandCwdObject);
  await proveSplitLtoSjlj(sysroot);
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

/** The POSIX process fixture for Waffle and natively, plus the stock-WASI control. */
async function buildProcessFixtures(sysroot: string): Promise<void> {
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
      "-D_WASI_EMULATED_SIGNAL",
      join(repo, "tests/fixtures/libc-process.c"),
      processObject,
      locksObject,
      "-o",
      join(root, "libc-process.wasm"),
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

/** Reads an unsigned LEB128 at `offset`; returns the value and the offset after it. */
function readLeb(bytes: Uint8Array, offset: number): [number, number] {
  let value = 0;
  let shift = 0;
  for (let cursor = offset; cursor < bytes.length; cursor++) {
    const byte = bytes[cursor];
    if (byte === undefined) break;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [value, cursor + 1];
    shift += 7;
  }
  throw new Error(`Truncated LEB128 at offset ${offset}`);
}

/** Whether a module defines tags (section 13) or imports one: exnref setjmp throws a tag. */
function hasExceptionTag(bytes: Uint8Array<ArrayBuffer>): boolean {
  const imported = WebAssembly.Module.imports(new WebAssembly.Module(bytes)).some(
    (entry) => String(entry.kind) === "tag",
  );
  if (imported) return true;
  let offset = 8;
  while (offset < bytes.length) {
    const id = bytes[offset];
    if (id === 13) return true;
    const [size, body] = readLeb(bytes, offset + 1);
    offset = body + size;
  }
  return false;
}

/**
 * Compiles setjmp code as one -flto object and links it with the shared recipe's flags, so the
 * longjmp code is generated at link time. Waffle's rewriter refuses legacy exception handling,
 * and the control link without the link-time exnref option proves that this check notices.
 */
async function proveSplitLtoSjlj(sysroot: string): Promise<void> {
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

  const guest = join(root, `${sjljFixture}.wasm`);
  await link(wasiSjljLinkFlags, guest);
  const bytes = readFileSync(guest);
  assert.ok(hasExceptionTag(bytes), "the -flto setjmp guest has no exception tag");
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

  const legacy = join(root, `${sjljFixture}-legacy.wasm`);
  const withoutExnref = wasiSjljLinkFlags.filter(
    (flag) => flag !== "-Wl,-mllvm,-wasm-use-legacy-eh=false",
  );
  assert.equal(withoutExnref.length, wasiSjljLinkFlags.length - 1);
  await link(withoutExnref, legacy);
  assert.throws(() => rewriteInterrupts(readFileSync(legacy)), /legacy EH/);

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
  "libc-process.wasm",
  "libc-process-native",
  "libc-cloexec-stock.wasm",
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
    ],
    { sdk },
  );
  await runVfsStockRouteProof(join(root, "vfs-guest.wasm"));
  await run(["bun", "test", "./tests/wasi-libc.test.ts", "./tests/preview1-socket-libc.test.ts"], {
    ...process.env,
    WAFFLE_LIBC_FIXTURES: fixtures,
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
