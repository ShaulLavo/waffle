import { validateProgramDerivation } from "../../../tools/program-derivation.ts";
import type { WasiGuestVerification } from "../../../tools/program-build-tools.ts";
import {
  createReceiptedWasiRecipe,
  expectedSjljCompileFlags,
  expectedSjljLinkFlags,
} from "../../../tools/wasi-sjlj-flags-fixture.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  commandHarness,
  compilePythonWasi,
  familyRecipe,
  familyTargetRoot,
  pythonAuditScript,
  pythonGuestVerification,
  pythonHostRunnerTemplate,
  pythonStartupRouteId,
  repositoryRoot,
  withPythonWorkspace,
  stagePythonArtifact,
  stagePythonPayload,
  validatePythonPayload,
} from "./build-python.ts";
import { pythonSource, regularFiles, sha256, verifyPythonSource } from "./python-source.ts";
import { auditWaffleSource } from "./waffle-source.ts";
import { cappedWasiFixture } from "./wasi-artifact-fixture.ts";
import { wafflifyPreparation } from "../../../tools/program-wafflify.ts";

function wasmInteger(value: number): number[] {
  const bytes: number[] = [];
  do {
    const part = value & 127;
    value >>>= 7;
    bytes.push(part | (value ? 128 : 0));
  } while (value);
  return bytes;
}

function wasmText(value: string): number[] {
  const encoded = Array.from(new TextEncoder().encode(value));
  return wasmInteger(encoded.length).concat(encoded);
}

function wasmSection(kind: number, body: readonly number[]): number[] {
  return [kind].concat(wasmInteger(body.length), body);
}

function wasmFunctionBody(instructions: readonly number[]): number[] {
  const body = [0].concat(instructions, [0x0b]);
  return wasmInteger(body.length).concat(body);
}

/**
 * A minimal interpreter with Waffle's shared command-cwd startup. `networkImports` adds
 * `runtime_net` function imports after `runtime_proc.cwd`, the way waffle-sockets.o links them.
 */
function sharedCommandCwdFixture(networkImports: readonly string[] = []): Buffer {
  // Defined functions follow the imports, so their indices shift by the network import count.
  const at = (index: number) => index + networkImports.length;
  const types = [2, 0x60, 0, 0, 0x60, 2, 0x7f, 0x7f, 1, 0x7f];
  const network = networkImports.flatMap((name) =>
    wasmText("runtime_net").concat(wasmText(name), [0, 1]),
  );
  const imports = [1 + networkImports.length].concat(
    wasmText("runtime_proc"),
    wasmText("cwd"),
    [0, 1],
    network,
  );
  const functions = [5, 0, 0, 0, 0, 0];
  const memory = [1, 1, 1].concat(wasmInteger(4096));
  const exports = [2].concat(wasmText("_start"), [0, at(1)], wasmText("memory"), [2, 0]);
  const store = (offset: number, value: number) => [0x41, offset, 0x41, value, 0x36, 0x02, 0x00];
  const code = [5].concat(
    // 1: _start -> __waffle_init_command_cwd, __wasm_call_ctors, __main_void
    wasmFunctionBody([0x10, at(2), 0x10, at(3), 0x10, at(5)]),
    // 2: __waffle_init_command_cwd -> runtime_proc.cwd(0, 0), __wasilibc_set_initial_cwd
    wasmFunctionBody([0x41, 0, 0x41, 0, 0x10, 0, 0x1a, 0x10, at(4)]),
    // 3: __wasm_call_ctors
    wasmFunctionBody(store(4, 1)),
    // 4: __wasilibc_set_initial_cwd
    wasmFunctionBody(store(8, 2)),
    // 5: __main_void
    wasmFunctionBody(store(12, 3)),
  );
  const names = [5].concat(
    [at(1)],
    wasmText("_start"),
    [at(2)],
    wasmText("__waffle_init_command_cwd"),
    [at(3)],
    wasmText("__wasm_call_ctors"),
    [at(4)],
    wasmText("__wasilibc_set_initial_cwd"),
    [at(5)],
    wasmText("__main_void"),
  );
  return Buffer.from(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      wasmSection(1, types),
      wasmSection(2, imports),
      wasmSection(3, functions),
      wasmSection(5, memory),
      wasmSection(7, exports),
      wasmSection(10, code),
      wasmSection(0, wasmText("name").concat(wasmSection(1, names))),
    ),
  );
}

function fixture(context: TestContext) {
  const parent = resolve(import.meta.dirname, "../.build");
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(resolve(parent, "python-build-test-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const put = (name: string, bytes: string | Uint8Array) => {
    const path = resolve(directory, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  };
  put("initial-Lib/os.py", "# source os\n");
  put("initial-Lib/empty.py", "");
  put("initial-Lib/ensurepip/_bundled/example.whl", "unpruned wheel bytes");
  put("host/pybuilddir.txt", "build/lib.wasi-wasm32-3.15");
  put(
    "host/build/lib.wasi-wasm32-3.15/_sysconfigdata__wasi_wasm32.py",
    "build_time_vars = {'MACHDEP': 'wasi'}\n",
  );
  put("host/build/lib.wasi-wasm32-3.15/_sysconfig_vars__wasi_wasm32.json", '{"MACHDEP":"wasi"}');
  put("host/build/lib.wasi-wasm32-3.15/build-details.json", '{"source":"actual-generated-file"}');
  const output = resolve(directory, "artifact");
  stagePythonPayload(resolve(directory, "initial-Lib"), resolve(directory, "host"), output);
  return { directory, output, put };
}

test("CPython uses the singular helper with explicit monorepo and family roots", () => {
  assert.equal(familyRecipe.root, repositoryRoot);
  assert.equal(familyRecipe.waffle, resolve(repositoryRoot, "packages/waffle"));
  assert.equal(familyTargetRoot, resolve(import.meta.dirname, "../.build/python"));
  const source = readFileSync(new URL("./build-python.ts", import.meta.url), "utf8");
  assert.match(source, /wasiSysrootCommand\(recipe\)/);
  assert.match(source, /wasiBuildConfiguration\(\{ \.\.\.recipe, env \}, pythonLinkOptions\)/);
  assert.match(source, /const pythonLinkOptions = \{ commandCwd: true, sockets: true \} as const;/);
  assert.match(source, /verifyLinkedInventoryArtifacts/);
  assert.doesNotMatch(source, /\.\/wasi-build\.ts|\.\/verify-wasi-guests\.ts/);
});

test("official build stages link shared waffle-command-cwd.o and waffle-sockets.o, use the Node WASI command runner, and cap memory", async (context) => {
  const wasiFixture = createReceiptedWasiRecipe({
    env: {
      PATH: "/tools",
      CFLAGS: "foreign flags",
      LDFLAGS: "foreign link flags",
    },
    extraLibraries: [
      "libwasi-emulated-signal.a",
      "libwasi-emulated-getpid.a",
      "libwasi-emulated-process-clocks.a",
    ],
  });
  context.after(wasiFixture.cleanup);
  const calls: Array<{
    command: string;
    args: readonly string[];
    cwd: string | undefined;
    env: NodeJS.ProcessEnv;
  }> = [];
  const verified: Array<{ path: string; options: WasiGuestVerification | undefined }> = [];
  const inventoryChecks: Array<{
    artifacts: ReadonlyArray<{ readonly routeId: string; readonly wasmPath: string }>;
    options: { readonly sdk?: string } | undefined;
  }> = [];
  const work = resolve(wasiFixture.root, "work");
  const result = await compilePythonWasi(work, {
    recipe: wasiFixture.recipe,
    prepare: async () => ({ source: "/src", initialLib: "/src/Lib" }),
    execute(command, args, options) {
      calls.push({ command, args, cwd: options.cwd, env: options.env });
    },
    verifier(path, options) {
      verified.push({ path, options });
    },
    verifyInventory(artifacts, options) {
      inventoryChecks.push({ artifacts, options });
    },
  });
  assert.equal(result.guest, "/src/cross-build/wasm32-wasip1/python.wasm");
  assert.equal(calls.length, 8);
  assert.equal(calls[0]?.command, "python3");
  assert.equal(calls[1]?.command, "flock");
  const steps = calls.slice(2);
  assert.deepEqual(
    steps.map((step) => step.args[3]),
    [
      "configure-build-python",
      "make-build-python",
      "pythoninfo-build",
      "configure-host",
      "make-host",
      "pythoninfo-host",
    ],
  );
  for (const step of steps) {
    assert.equal(step.command, "python3");
    assert.equal(step.cwd, "/src");
    assert.deepEqual(step.args.slice(0, 3), ["-X", "cpu_count=2", "Platforms/WASI"]);
    const stageArgs = step.args.slice(3);
    assert.equal(step.env.WASI_SDK_PATH, wasiFixture.sdk);
    assert.equal(step.env.PATH, "/tools");
    assert.doesNotMatch(stageArgs.join(" "), /pthread|emscripten|import-memory|--wasi-sdk/);
    if (stageArgs[0] !== "configure-host") {
      assert.equal(step.env.CFLAGS, undefined);
      assert.equal(step.env.CPPFLAGS, undefined);
      assert.equal(step.env.LDFLAGS, undefined);
      continue;
    }
    assert.deepEqual(stageArgs, [
      "configure-host",
      "--host-runner",
      pythonHostRunnerTemplate(),
      "--",
      "--config-cache",
      "--enable-ipv6",
    ]);
    assert.ok(stageArgs[2]?.includes(commandHarness));
    const optimized = `--target=wasm32-wasip1 --sysroot=${wasiFixture.config.sysroot} -Oz -flto`;
    assert.equal(step.env.CFLAGS, `${optimized} ${expectedSjljCompileFlags.join(" ")}`);
    assert.equal(
      step.env.CPPFLAGS,
      `--target=wasm32-wasip1 --sysroot=${wasiFixture.config.sysroot}`,
    );
    // LTO generates code at the final link, so the link carries the backend SjLj flags.
    assert.equal(
      step.env.LDFLAGS,
      `${optimized} -Wl,--max-memory=268435456 ${[wasiFixture.config.commandCwdObject, wasiFixture.config.socketsObject].concat(expectedSjljLinkFlags).join(" ")}`,
    );
  }
  assert.deepEqual(verified, [
    { path: result.guest, options: pythonGuestVerification(wasiFixture.sdk) },
  ]);
  assert.deepEqual(pythonGuestVerification(wasiFixture.sdk).requiredImports, [
    "runtime_net.socket",
    "runtime_net.sendto",
  ]);
  assert.deepEqual(inventoryChecks, [
    {
      artifacts: [{ routeId: pythonStartupRouteId, wasmPath: result.guest }],
      options: { sdk: wasiFixture.sdk },
    },
  ]);
});

test("full initial Lib and actual generated tree are staged with relocatable URLs and byte hashes", (context) => {
  const { directory, output } = fixture(context);
  const manifest = validatePythonPayload(output);
  assert.equal(manifest.cpython, pythonSource.revision);
  assert.equal(manifest.argv0, pythonSource.argv0);
  assert.equal(manifest.files.length, 7);
  const empty = manifest.files.find((file) => file.path === "/Lib/empty.py");
  assert.deepEqual(empty, {
    path: "/Lib/empty.py",
    url: "python-files/Lib/empty.py",
    bytes: 0,
    sha256: sha256(""),
  });
  for (const file of manifest.files) {
    const bytes = readFileSync(resolve(output, file.url));
    assert.equal(file.bytes, bytes.length);
    assert.equal(file.sha256, sha256(bytes));
  }
  assert.equal(
    readFileSync(resolve(output, "python-files/cross-build/wasm32-wasip1/pybuilddir.txt"), "utf8"),
    readFileSync(resolve(directory, "host/pybuilddir.txt"), "utf8"),
  );
});

test("missing or redirected generated sysconfig files fail before a manifest can be published", (context) => {
  const { directory, put } = fixture(context);
  put("host/pybuilddir.txt", "../../outside");
  assert.throws(
    () =>
      stagePythonPayload(
        resolve(directory, "initial-Lib"),
        resolve(directory, "host"),
        resolve(directory, "bad"),
      ),
    /pybuilddir/,
  );
  put("host/pybuilddir.txt", "build/lib.wasi-wasm32-3.15");
  rmSync(resolve(directory, "host/build/lib.wasi-wasm32-3.15/_sysconfig_vars__wasi_wasm32.json"));
  assert.throws(
    () =>
      stagePythonPayload(
        resolve(directory, "initial-Lib"),
        resolve(directory, "host"),
        resolve(directory, "missing"),
      ),
    /sysconfig JSON/,
  );
});

test("payload validation rejects changed bytes, extra files, traversal and symbolic links", (context) => {
  const { directory, output, put } = fixture(context);
  put("artifact/python-files/Lib/os.py", "foreign bytes");
  assert.throws(() => validatePythonPayload(output), /\/Lib\/os.py/);
  put("artifact/python-files/Lib/os.py", "# source os\n");
  put("artifact/python-files/Lib/extra.py", "unexpected");
  assert.throws(() => validatePythonPayload(output), /tree differs/);
  rmSync(resolve(output, "python-files/Lib/extra.py"));
  symlinkSync(
    resolve(directory, "initial-Lib/os.py"),
    resolve(output, "python-files/Lib/linked.py"),
  );
  assert.throws(() => validatePythonPayload(output), /Not a regular file/);
  rmSync(resolve(output, "python-files/Lib/linked.py"));
  const manifest = validatePythonPayload(output);
  put(
    "artifact/python-stdlib.json",
    JSON.stringify({
      ...manifest,
      files: manifest.files.concat([
        {
          path: "/Lib/../outside",
          url: "python-files/Lib/../outside",
          bytes: 0,
          sha256: sha256(""),
        },
      ]),
    }),
  );
  assert.throws(() => validatePythonPayload(output));
});

function createDisassemblerStub(context: TestContext): string {
  const parent = resolve(import.meta.dirname, "../.build");
  mkdirSync(parent, { recursive: true });
  const sdk = mkdtempSync(resolve(parent, "python-build-sdk-"));
  context.after(() => rmSync(sdk, { recursive: true, force: true }));
  mkdirSync(resolve(sdk, "bin"), { recursive: true });
  const objdump = resolve(sdk, "bin/llvm-objdump");
  // The calls sharedCommandCwdFixture's bodies make. Its defined functions follow every import,
  // so their indices move with the runtime_net imports the fixture carries.
  writeFileSync(
    objdump,
    `#!/usr/bin/env node
const { readFileSync } = process.getBuiltinModule("node:fs");
const [flag, path] = process.argv.slice(2);
const module = new WebAssembly.Module(readFileSync(path));
const imports = WebAssembly.Module.imports(module).filter((entry) => entry.kind === "function");
const at = (index) => index + imports.length - 1;
const calls = {
  "--disassemble-symbols=_start": [at(2), at(3), at(5)],
  "--disassemble-symbols=__waffle_init_command_cwd": [0, at(4)],
}[flag] ?? [];
for (const index of calls) console.log(\`  call \${index}\`);
`,
  );
  chmodSync(objdump, 0o755);
  return sdk;
}

function resolveTestSdk(context: TestContext): string {
  const current = process.env.WASI_SDK_PATH ?? "/work/cache/wasi-sdk-34.0-x86_64-linux";
  if (existsSync(resolve(current, "bin/llvm-objdump"))) return current;
  return createDisassemblerStub(context);
}

test("a validated artifact stages without building and rejects legacy or altered interpreters", (context) => {
  const { directory, output, put } = fixture(context);
  const sdk = resolveTestSdk(context);
  const required = pythonGuestVerification().requiredImports ?? [];
  const interpreter = sharedCommandCwdFixture(
    required.map((name) => name.slice("runtime_net.".length)),
  );
  put("artifact/python.wasm", interpreter);
  put("artifact/python.NOTICES.txt", "license text");
  put("artifact/python-licenses.json", "{}");
  const assets = Object.fromEntries(
    ["python.wasm", "python-stdlib.json", "python.NOTICES.txt", "python-licenses.json"].map(
      (name) => [name, sha256(readFileSync(resolve(output, name)))],
    ),
  );
  const receipt = {
    cpython: pythonSource.revision,
    waffle: "d0c5f8a1a9a6723c2f9fccf5df8544b8aad84a00",
    appliedPatches: [],
    startupRouteId: pythonStartupRouteId,
    commandCwd: "shared",
    assets,
  };
  put("artifact/python-build.json", JSON.stringify(receipt));
  const staged = resolve(directory, "staged");
  stagePythonArtifact(output, staged, sdk);
  assert.deepEqual(
    regularFiles(staged),
    regularFiles(output)
      .concat(["python-program.json", "python.wasm.gz", "python.wasm.br", "wasi-libc.NOTICES.txt"])
      .sort(),
  );
  const finalBytes = readFileSync(resolve(staged, "python.wasm"));
  assert.ok(WebAssembly.validate(finalBytes));
  assert.ok(gunzipSync(readFileSync(resolve(staged, "python.wasm.gz"))).equals(finalBytes));
  assert.ok(
    brotliDecompressSync(readFileSync(resolve(staged, "python.wasm.br"))).equals(finalBytes),
  );
  assert.equal(
    WebAssembly.Module.customSections(new WebAssembly.Module(finalBytes), "name").length,
    0,
  );
  assert.deepEqual(readFileSync(resolve(output, "python.wasm")), interpreter);
  validateProgramDerivation(
    JSON.parse(readFileSync(resolve(staged, "python-program.json"), "utf8")),
    finalBytes,
    readFileSync(resolve(output, "python-build.json")),
    undefined,
    wafflifyPreparation,
  );
  for (const path of regularFiles(output).filter((name) => name !== "python.wasm"))
    assert.deepEqual(
      readFileSync(resolve(staged, path)),
      readFileSync(resolve(output, path)),
      path,
    );
  // A producer from before the sockets link: same CPython and startup route, an authentic
  // receipt, but its interpreter still binds the libc socket stubs that return ENOSYS.
  const preNetwork = sharedCommandCwdFixture();
  put("artifact/python.wasm", preNetwork);
  put(
    "artifact/python-build.json",
    JSON.stringify({ ...receipt, assets: { ...assets, "python.wasm": sha256(preNetwork) } }),
  );
  assert.throws(
    () => stagePythonArtifact(output, resolve(directory, "pre-network"), sdk),
    /missing required import runtime_net\.socket/,
  );
  put("artifact/python.wasm", interpreter);
  put(
    "artifact/python-build.json",
    JSON.stringify({
      ...receipt,
      sourcePatch: { path: "patches/cpython-wasi-cwd.patch", sha256: "0".repeat(64) },
    }),
  );
  assert.throws(
    () => stagePythonArtifact(output, resolve(directory, "stale-startup"), sdk),
    /Legacy Python PWD startup patch/,
  );
  put("artifact/python.wasm", cappedWasiFixture);
  assert.throws(
    () => stagePythonArtifact(output, resolve(directory, "missing-shared-cwd"), sdk),
    /missing runtime_proc\.cwd import/,
  );
  put("artifact/python.wasm", Uint8Array.from(interpreter).slice(0, -1));
  assert.throws(() => stagePythonArtifact(output, resolve(directory, "altered"), sdk));
});

test("source correspondence checks reject a changed pinned input", (context) => {
  const { directory, put } = fixture(context);
  put("source/Include/patchlevel.h", '#define PY_VERSION "3.15.2"\n');
  put("source/Platforms/WASI/config.toml", 'host-triple = "wasm32-wasip1"\n');
  put(
    "third-party/cpython/provenance.json",
    JSON.stringify({
      appliedPatches: [],
      sourceCorrespondence: {
        "Platforms/WASI/config.toml": sha256('host-triple = "wasm32-wasip1"\n'),
      },
    }),
  );
  verifyPythonSource(directory, resolve(directory, "source"));
  put("source/Platforms/WASI/config.toml", "changed upstream source");
  assert.throws(
    () => verifyPythonSource(directory, resolve(directory, "source")),
    /Platforms\/WASI\/config.toml/,
  );
});

test("owned compiler scratch is removed after failure while caller data survives", async (context) => {
  const { directory, put } = fixture(context);
  put("scratch/caller.txt", "preserve");
  let created = "";
  await assert.rejects(
    withPythonWorkspace(resolve(directory, "scratch"), async (work) => {
      created = work;
      writeFileSync(resolve(work, "compiler-output"), "disposable");
      throw new Error("build failure");
    }),
    /build failure/,
  );
  assert.equal(readFileSync(resolve(directory, "scratch/caller.txt"), "utf8"), "preserve");
  assert.throws(() => readFileSync(resolve(created, "compiler-output")), /ENOENT/);
});

test("generated Python audit imports resolve in Node from the package directory", (context) => {
  const { directory, put } = fixture(context);
  put(
    "audit-api.mjs",
    "export class Wasi {}\nexport function installLibcProfile() {}\nexport class SharedFilesystem {}\nexport class VfsRuntimeClient {}\n",
  );
  const script = pythonAuditScript(
    {
      api: resolve(directory, "audit-api.mjs"),
      filesystemWorker: resolve(directory, "audit-fs-worker.mjs"),
    },
    auditWaffleSource(repositoryRoot),
  );
  const body = script.indexOf("const output=");
  assert.ok(body > 0);
  execFileSync("node", ["--input-type=module", "-e", script.slice(0, body)], {
    cwd: resolve(repositoryRoot, "packages/python"),
    stdio: "pipe",
  });
});
