import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  verifyLinkedInventoryArtifacts,
  verifyWasiCommandStartupInventory,
} from "../../../tools/wasi-command-startup-inventory.ts";
import { addStartSection } from "../tests/fixtures/wasm-start-section.ts";
import { CommandCleanupError, runOwned } from "./owned-command.ts";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const monorepoRoot = resolve(repo, "../..");
const sdk = process.env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-34.0-x86_64-linux";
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
  for (const flavor of ["patched", "stock"]) {
    for (const start of [false, true]) {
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
  "command-cwd-rust.wasm",
  "reactor-cwd.wasm",
];
try {
  verifyWasiCommandStartupInventory(monorepoRoot);
  if (fixtures === root) await buildFixtures();
  else console.log(`Using cached wasi-libc fixtures: ${fixtures}`);
  verifyLinkedInventoryArtifacts(
    [
      { routeId: "waffle-proof-c-command-cwd", wasmPath: join(fixtures, "command-cwd-c.wasm") },
      {
        routeId: "waffle-proof-rust-command-cwd",
        wasmPath: join(fixtures, "command-cwd-rust.wasm"),
      },
      { routeId: "waffle-reactor-cwd-control", wasmPath: join(fixtures, "reactor-cwd.wasm") },
      { routeId: "waffle-preview1-socket-guest", wasmPath: join(fixtures, "socket.wasm") },
    ],
    { sdk },
  );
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
  for (const guest of ["command-cwd-c.wasm", "command-cwd-rust.wasm"]) {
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
