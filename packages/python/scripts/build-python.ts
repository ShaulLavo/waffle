import { programCOptimizationFlags } from "../../../tools/program-optimize.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build, type BuildOptions } from "esbuild";
import { gzipSync } from "node:zlib";
import { auditWaffleSource } from "./waffle-source.ts";
import {
  preparePythonSource,
  pythonNotices,
  pythonSource,
  regularFiles,
  sha256,
  type PythonPayloadFile,
  type PythonPayloadManifest,
} from "./python-source.ts";
import {
  hasSysrootOutputs,
  stageProgram,
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  type WasiBuildRecipe,
  type WasiGuestVerification,
} from "../../../tools/program-build-tools.ts";
import { verifyLinkedInventoryArtifacts } from "../../../tools/wasi-command-startup-inventory.ts";
import { wasiLibcNotices } from "../../../tools/program-notices.ts";
import { wafflifyPreparation } from "../../../tools/program-wafflify.ts";

const root = resolve(import.meta.dirname, "..");
export const repositoryRoot = resolve(root, "../..");
export const familyTargetRoot = resolve(root, ".build/python");
const waffleSourceRoot = resolve(repositoryRoot, "packages/waffle");
export const pythonStartupRouteId = "python-cpython-c" as const;
export const commandHarness = resolve(repositoryRoot, "tools/program-wasi-command.ts");
export const nodeWorkerHost = resolve(root, "test/node-worker-host.ts");
export const familyRecipe: WasiBuildRecipe = {
  root: repositoryRoot,
  waffle: waffleSourceRoot,
};
const buildPrefix = "cross-build/wasm32-wasip1";
/**
 * The interpreter links shared command-cwd startup and Waffle's sockets object, whose musl
 * resolver and `runtime_net` sockets replace libc.a's failing socket and netdb stubs.
 */
const pythonLinkOptions = { commandCwd: true, sockets: true } as const;
/** Only `waffle-sockets.o` imports `runtime_net`; a link that fell back to the stubs has none. */
const pythonRequiredImports = ["runtime_net.socket", "runtime_net.sendto"] as const;

export function pythonHostRunnerTemplate(
  nodeExecutable = process.execPath,
  harness = commandHarness,
): string {
  return `${nodeExecutable} --disable-warning=ExperimentalWarning ${harness} --cwd / --argv0 {ARGV0} --dir /={CHECKOUT} --`;
}

/** The shared recipe's C toolchain: the sysroot and its compile and link flags. */
interface PythonToolchain {
  readonly sdk: string;
  readonly sysroot: string;
  readonly cFlags: readonly string[];
  readonly cLinkFlags: readonly string[];
}

function pythonBuildRecipe(
  { sdk, sysroot, cFlags, cLinkFlags }: PythonToolchain,
  env: NodeJS.ProcessEnv = process.env,
) {
  const nativeEnv: NodeJS.ProcessEnv = {
    ...env,
    WASI_SDK_PATH: sdk,
    SOURCE_DATE_EPOCH: "1792947471",
  };
  delete nativeEnv.CFLAGS;
  delete nativeEnv.CPPFLAGS;
  delete nativeEnv.LDFLAGS;
  const flags = `--target=wasm32-wasip1 --sysroot=${sysroot}`;
  const hostEnv: NodeJS.ProcessEnv = {
    ...nativeEnv,
    CFLAGS: [flags].concat(programCOptimizationFlags, cFlags).join(" "),
    CPPFLAGS: flags,
    LDFLAGS: [flags]
      .concat(programCOptimizationFlags, ["-Wl,--max-memory=268435456"], cLinkFlags)
      .join(" "),
  };
  return [
    { args: ["configure-build-python", "--", "--config-cache"], env: nativeEnv },
    { args: ["make-build-python"], env: nativeEnv },
    { args: ["pythoninfo-build"], env: nativeEnv },
    {
      args: [
        "configure-host",
        "--host-runner",
        pythonHostRunnerTemplate(),
        "--",
        "--config-cache",
        // configure turns IPv6 off for every WASI host unless asked; Waffle has AF_INET6.
        "--enable-ipv6",
      ],
      env: hostEnv,
    },
    { args: ["make-host"], env: nativeEnv },
    { args: ["pythoninfo-host"], env: nativeEnv },
  ];
}

function payloadEntry(path: string, bytes: Uint8Array): PythonPayloadFile {
  return {
    path: `/${path}`,
    url: `python-files/${path}`,
    bytes: bytes.byteLength,
    sha256: sha256(bytes),
  };
}

export function stagePythonPayload(
  initialLib: string,
  host: string,
  output: string,
): PythonPayloadManifest {
  const marker = readFileSync(resolve(host, "pybuilddir.txt"), "utf8");
  assert.equal(marker.trim(), "build/lib.wasi-wasm32-3.15", "Unexpected pybuilddir.txt");
  const generated = resolve(host, marker.trim());
  const generatedFiles = regularFiles(generated);
  assert.ok(
    generatedFiles.some((name) => /^_sysconfigdata_.*\.py$/.test(name)),
    "Missing generated sysconfig module",
  );
  assert.ok(
    generatedFiles.some((name) => /^_sysconfig_vars_.*\.json$/.test(name)),
    "Missing generated sysconfig JSON",
  );
  const files: PythonPayloadFile[] = [];
  const trees = [
    { source: initialLib, target: "Lib" },
    { source: generated, target: `${buildPrefix}/${marker.trim()}` },
  ];
  for (const tree of trees) {
    for (const name of regularFiles(tree.source)) {
      const path = `${tree.target}/${name}`;
      const destination = resolve(output, "python-files", path);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(resolve(tree.source, name), destination);
      files.push(payloadEntry(path, readFileSync(destination)));
    }
  }
  const markerPath = `${buildPrefix}/pybuilddir.txt`;
  const markerDestination = resolve(output, "python-files", markerPath);
  mkdirSync(dirname(markerDestination), { recursive: true });
  copyFileSync(resolve(host, "pybuilddir.txt"), markerDestination);
  files.push(payloadEntry(markerPath, readFileSync(markerDestination)));
  files.sort((a, b) => a.path.localeCompare(b.path, "en"));
  assert.ok(
    files.some((file) => file.path === "/Lib/os.py"),
    "Missing source stdlib",
  );
  const manifest: PythonPayloadManifest = {
    format: 1,
    cpython: pythonSource.revision,
    argv0: pythonSource.argv0,
    files,
  };
  writeFileSync(resolve(output, "python-stdlib.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function object(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Expected an object");
  return Object.fromEntries(Object.entries(value));
}

export function validatePythonPayload(directory: string): PythonPayloadManifest {
  const manifest = object(
    JSON.parse(readFileSync(resolve(directory, "python-stdlib.json"), "utf8")),
  );
  assert.equal(manifest.format, 1);
  assert.equal(manifest.cpython, pythonSource.revision);
  assert.equal(manifest.argv0, pythonSource.argv0);
  assert.ok(Array.isArray(manifest.files));
  const files = manifest.files.map((value: unknown): PythonPayloadFile => {
    const file = object(value);
    assert.equal(typeof file.path, "string");
    assert.ok(
      typeof file.path === "string" &&
        /^\/(Lib\/|cross-build\/wasm32-wasip1\/(pybuilddir\.txt$|build\/lib\.wasi-wasm32-3\.15\/))/.test(
          file.path,
        ),
    );
    assert.ok(
      file.path
        .split("/")
        .every((part, index) => index === 0 || (part !== "" && part !== "." && part !== "..")),
    );
    assert.ok(!/[\\\0?#%]/.test(file.path), "Payload paths must be URL-safe");
    assert.equal(file.url, `python-files${file.path}`);
    assert.ok(
      typeof file.bytes === "number" && Number.isSafeInteger(file.bytes) && file.bytes >= 0,
    );
    assert.ok(typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256));
    const bytes = readFileSync(resolve(directory, `python-files${file.path}`));
    assert.equal(bytes.length, file.bytes, file.path);
    assert.equal(sha256(bytes), file.sha256, file.path);
    return {
      path: file.path,
      url: `python-files${file.path}`,
      bytes: file.bytes,
      sha256: file.sha256,
    };
  });
  assert.equal(
    new Set(files.map((file) => file.path)).size,
    files.length,
    "Duplicate payload paths",
  );
  const actual = regularFiles(resolve(directory, "python-files")).map((name) => `/${name}`);
  assert.deepEqual(
    actual,
    files.map((file) => file.path).sort(),
    "Payload tree differs from manifest",
  );
  assert.ok(actual.includes("/Lib/os.py"));
  const marker = readFileSync(
    resolve(directory, `python-files/${buildPrefix}/pybuilddir.txt`),
    "utf8",
  ).trim();
  assert.equal(marker, "build/lib.wasi-wasm32-3.15");
  assert.ok(
    actual.some(
      (name) =>
        name.startsWith(`/${buildPrefix}/${marker}/_sysconfigdata_`) && name.endsWith(".py"),
    ),
  );
  assert.ok(
    actual.some(
      (name) =>
        name.startsWith(`/${buildPrefix}/${marker}/_sysconfig_vars_`) && name.endsWith(".json"),
    ),
  );
  return { format: 1, cpython: pythonSource.revision, argv0: pythonSource.argv0, files };
}

function assertPythonProducerReceipt(receipt: Record<string, unknown>) {
  assert.equal(receipt.cpython, pythonSource.revision);
  assert.equal(receipt.startupRouteId, pythonStartupRouteId, "Python startup route identity");
  assert.equal(receipt.commandCwd, "shared", "Python shared command-cwd startup provenance");
  assert.deepEqual(receipt.appliedPatches, [], "Python upstream source patch provenance");
  assert.equal(receipt.sourcePatch, undefined, "Legacy Python PWD startup patch must be absent");
}

/**
 * The checks every interpreter passes, whether freshly linked or staged from an accepted producer.
 * The required imports reject an interpreter linked against the libc socket stubs.
 */
export function pythonGuestVerification(sdk?: string): WasiGuestVerification {
  const checks = { commandCwd: "shared", requiredImports: pythonRequiredImports } as const;
  return sdk === undefined ? checks : { sdk, ...checks };
}

export function stagePythonArtifact(source: string, output: string, sdk?: string) {
  const manifest = validatePythonPayload(source);
  const wasmPath = resolve(source, "python.wasm");
  const verification = pythonGuestVerification(sdk);
  verifyWasiGuest(wasmPath, verification);
  verifyLinkedInventoryArtifacts([{ routeId: pythonStartupRouteId, wasmPath }], sdk ? { sdk } : {});
  const receipt = object(JSON.parse(readFileSync(resolve(source, "python-build.json"), "utf8")));
  assertPythonProducerReceipt(receipt);
  const assets = object(receipt.assets);
  assert.deepEqual(Object.keys(assets).sort(), [
    "python-licenses.json",
    "python-stdlib.json",
    "python.NOTICES.txt",
    "python.wasm",
  ]);
  for (const [name, expected] of Object.entries(assets)) {
    assert.equal(sha256(readFileSync(resolve(source, name))), expected, name);
  }
  assert.notEqual(resolve(source), resolve(output), "Stage source and output must differ");
  const tree = resolve(output, "python-files");
  assert.ok(!existsSync(tree), `Refusing to replace an existing payload tree: ${tree}`);
  mkdirSync(output, { recursive: true });
  for (const name of Object.keys(assets)
    .filter((name) => name !== "python.wasm")
    .concat(["python-build.json"]))
    copyFileSync(resolve(source, name), resolve(output, name));
  stageProgram(
    wasmPath,
    resolve(output, "python.wasm"),
    verification,
    resolve(source, "python-build.json"),
    { prepare: wafflifyPreparation },
  );
  cpSync(resolve(source, "python-files"), tree, {
    recursive: true,
    force: false,
    errorOnExist: true,
  });
  // The producer's python.NOTICES.txt covers CPython and its payload; the libc it links is ours.
  writeFileSync(resolve(output, "wasi-libc.NOTICES.txt"), wasiLibcNotices());
  return manifest;
}

export interface PythonAuditBundle {
  readonly api: string;
  readonly filesystemWorker: string;
}

export function pythonAuditScript(
  bundle: PythonAuditBundle,
  runtimeIdentity: ReturnType<typeof auditWaffleSource>,
) {
  return `
import assert from "node:assert/strict";
import {resolve} from "node:path";
import {readFileSync} from "node:fs";
import {Wasi,installLibcProfile,SharedFilesystem,VfsRuntimeClient} from ${JSON.stringify(pathToFileURL(bundle.api).href)};
import {installNodeWorkers,liveNodeWorkers,stopNodeWorkers} from ${JSON.stringify(pathToFileURL(nodeWorkerHost).href)};
import {commandProcessImports,stockRuntimeNet} from ${JSON.stringify(pathToFileURL(commandHarness).href)};
const output=process.argv[1];
const module=new WebAssembly.Module(readFileSync(resolve(output,"python.wasm")));
installNodeWorkers();
const host=new SharedFilesystem({storage:"memory",worker:new URL(${JSON.stringify(pathToFileURL(bundle.filesystemWorker).href)})});
let fs;
try {
await host.ready();
for(const file of JSON.parse(readFileSync(resolve(output,"python-stdlib.json"))).files) {
  await host.writeFile(file.path,readFileSync(resolve(output,file.url)));
}
for(const [path,text] of Object.entries(${JSON.stringify(pythonGuestFiles)})) {
  await host.writeFile(path,text);
}
fs=new VfsRuntimeClient(host.fork());
function run(fixture) {
  const out=[],err=[];
  let input=Buffer.from(fixture.input??"");
  let memory;
  const cwd=fixture.cwd??"/";
  const env={PYTHONDONTWRITEBYTECODE:"1",...(fixture.env??{})};
  // The kernel cwd feeds both runtime_proc.cwd and libc's runtime_fs cwd calls.
  assert.equal(fs.chdir(cwd),0,cwd);
  const wasi=new Wasi({args:[${JSON.stringify(pythonSource.argv0)}].concat(fixture.args),env,fs,preopens:{"/":"/"},namespaces:{runtime_proc:commandProcessImports(()=>{if(!memory)throw new Error("Python memory is required before runtime_proc");return memory;},cwd),runtime_net:stockRuntimeNet},stdout:bytes=>out.push(Buffer.from(bytes)),stderr:bytes=>err.push(Buffer.from(bytes)),stdin:cap=>{const chunk=input.subarray(0,cap);input=input.subarray(chunk.length);return chunk;},sleep(){throw Error("Unexpected blocking Python call");}});
  try {
    if(wasi.needsFilesystemExtension(module))installLibcProfile(wasi);
    const imports=wasi.imports(module);
    for(const entry of WebAssembly.Module.imports(module)) {
      assert.equal(entry.kind,"function");
      assert.ok(["wasi_snapshot_preview1","runtime_proc","runtime_fs","runtime_net"].includes(entry.module),entry.module+"."+entry.name);
      assert.equal(typeof imports[entry.module]?.[entry.name],"function",entry.module+"."+entry.name);
    }
    const instance=new WebAssembly.Instance(module,imports);
    assert.ok(instance.exports.memory instanceof WebAssembly.Memory);
    memory=instance.exports.memory;
    const initialMemoryBytes=memory.buffer.byteLength;
    const status=wasi.start(instance);
    const stdout=Buffer.concat(out).toString(),stderr=Buffer.concat(err).toString();
    assert.equal(status,fixture.status,stderr);
    assert.equal(stdout,fixture.stdout);
    assert.equal(stderr,fixture.stderr??"");
    return {argv:fixture.args,cwd,env,status,stdout,stderr,initialMemoryBytes,finalMemoryBytes:memory.buffer.byteLength};
  } finally {wasi.descriptors.dispose();}
}
const qualification=${JSON.stringify(pythonUsageCases())}.map(run);
assert.equal(new TextDecoder().decode(await host.readFile("/home/guest/result.txt")),"PAYLOAD INPUT\\n");
console.log(JSON.stringify({imports:WebAssembly.Module.imports(module),exports:WebAssembly.Module.exports(module),nameSectionBytes:WebAssembly.Module.customSections(module,"name").map(section=>section.byteLength),preopens:{"/":"/"},waffle:${JSON.stringify(runtimeIdentity)},qualification}));
} finally {
  fs?.dispose();
  await host.dispose();
  await stopNodeWorkers();
}
assert.equal(liveNodeWorkers(),0);
`;
}

/** Bundles the Waffle source the audit runs: `Wasi` over the real VFS kernel worker. */
export async function bundlePythonAudit(work: string): Promise<PythonAuditBundle> {
  const bundle = {
    api: resolve(work, "waffle-api.mjs"),
    filesystemWorker: resolve(work, "waffle-fs-worker.mjs"),
  };
  const options: BuildOptions = {
    absWorkingDir: root,
    bundle: true,
    format: "esm",
    platform: "neutral",
    conditions: ["browser"],
  };
  await build({
    ...options,
    stdin: {
      contents: [
        `export { Wasi } from ${JSON.stringify(resolve(waffleSourceRoot, "core/wasi.ts"))};`,
        `export { installLibcProfile } from ${JSON.stringify(resolve(waffleSourceRoot, "core/wasi/libc-profile.ts"))};`,
        `export { SharedFilesystem } from ${JSON.stringify(resolve(waffleSourceRoot, "browser/shared-fs.ts"))};`,
        `export { VfsRuntimeClient } from ${JSON.stringify(resolve(waffleSourceRoot, "vfs/runtime-bridge.ts"))};`,
      ].join("\n"),
      resolveDir: root,
    },
    outfile: bundle.api,
  });
  await build({
    ...options,
    entryPoints: [resolve(waffleSourceRoot, "browser/fs-worker.ts")],
    outfile: bundle.filesystemWorker,
  });
  return bundle;
}

async function auditWaffle(work: string, output: string) {
  const runtimeIdentity = auditWaffleSource(repositoryRoot);
  const script = pythonAuditScript(await bundlePythonAudit(work), runtimeIdentity);
  return object(
    JSON.parse(
      execFileSync(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script, output],
        {
          encoding: "utf8",
        },
      ),
    ),
  );
}

interface PythonUsageCase {
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
  readonly status: number;
  readonly stdout: string;
  readonly stderr?: string;
}

const pythonGuestFiles = {
  "/input.txt": "wrong root decoy\n",
  "/home/guest/input.txt": "payload input\n",
  "/home/guest/python-case.py":
    'import pathlib,sys\nprint(sys.argv)\ndata=pathlib.Path("/home/guest/input.txt").read_text()\nprint(data,end="")\npathlib.Path("/home/guest/result.txt").write_text(data.upper())\nprint("script-stderr",file=sys.stderr)\nsys.exit(7)\n',
  "/home/guest/資料 cwd/input file.txt": "utf8 payload\n",
  "/home/guest/資料 cwd/資料 dir/relative-case.py":
    'import os,pathlib\nprint(os.getcwd())\nprint(os.environ.get("PWD"))\nprint(pathlib.Path("input file.txt").read_text(),end="")\n',
};

function pythonUsageCases(): readonly PythonUsageCase[] {
  return [
    { args: ["--version"], status: 0, stdout: "Python 3.15.2\n" },
    {
      args: [
        "-c",
        'import json,os,sys,sysconfig; print(sys.version.split()[0]); print(json.dumps({"ok":True})); print(os.getcwd()); print(os.environ.get("PWD")); print(sysconfig.get_python_version()); print(sysconfig.get_config_var("HOST_GNU_TYPE")); print(sysconfig.get_config_var("MACHDEP")); print(sys.executable); print(sys.argv)',
        "alpha",
      ],
      status: 0,
      stdout: `3.15.2\n{"ok": true}\n/\nNone\n3.15\nwasm32-unknown-wasip1\nwasi\n${pythonSource.argv0}\n['-c', 'alpha']\n`,
    },
    {
      args: [
        "-c",
        'import sys; print(sys.stdin.read().upper(),end=""); print("python-stderr",file=sys.stderr); sys.exit(7)',
      ],
      input: "from stdin\n",
      status: 7,
      stdout: "FROM STDIN\n",
      stderr: "python-stderr\n",
    },
    {
      args: ["/home/guest/python-case.py", "alpha"],
      status: 7,
      stdout: "['/home/guest/python-case.py', 'alpha']\npayload input\n",
      stderr: "script-stderr\n",
    },
    {
      // A host without Waffle's kernel sockets reports ENOSYS from every runtime_net import.
      args: [
        "-c",
        "import errno,select,socket\ntry: socket.socket(socket.AF_INET6)\nexcept OSError as e: print(errno.errorcode[e.errno], socket.has_ipv6)",
      ],
      status: 0,
      stdout: "ENOSYS True\n",
    },
    {
      cwd: "/home/guest",
      args: [
        "-c",
        'import os,pathlib; print(os.getcwd()); print(os.environ.get("PWD")); print(pathlib.Path("input.txt").read_text(),end="")',
      ],
      status: 0,
      stdout: "/home/guest\nNone\npayload input\n",
    },
    {
      cwd: "/home/guest/資料 cwd",
      env: { PWD: "/stale-directory" },
      args: ["資料 dir/relative-case.py"],
      status: 0,
      stdout: "/home/guest/資料 cwd\n/stale-directory\nutf8 payload\n",
    },
  ];
}

function qualifyPythonCommand(output: string) {
  const scratchParent = resolve(root, ".build");
  mkdirSync(scratchParent, { recursive: true });
  const scratch = mkdtempSync(resolve(scratchParent, "python-qualification-"));
  try {
    cpSync(resolve(output, "python-files"), scratch, { recursive: true });
    for (const [path, text] of Object.entries(pythonGuestFiles)) {
      const destination = resolve(scratch, `.${path}`);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, text);
    }
    const results = pythonUsageCases().map((fixture) => {
      const cwd = fixture.cwd ?? "/";
      const env = { PYTHONDONTWRITEBYTECODE: "1", ...(fixture.env ?? {}) };
      const envArgs = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
      const args = [
        "--disable-warning=ExperimentalWarning",
        commandHarness,
        "--cwd",
        cwd,
        "--argv0",
        pythonSource.argv0,
        "--dir",
        `/=${scratch}`,
      ].concat(envArgs, ["--", resolve(output, "python.wasm")], fixture.args);
      const result = spawnSync(process.execPath, args, {
        input: fixture.input,
        encoding: "utf8",
      });
      if (result.error) throw result.error;
      assert.equal(result.status, fixture.status, result.stderr);
      assert.equal(result.stdout, fixture.stdout);
      assert.equal(result.stderr, fixture.stderr ?? "");
      return {
        argv: fixture.args,
        cwd,
        env,
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    });
    assert.equal(
      readFileSync(resolve(scratch, "home/guest/result.txt"), "utf8"),
      "PAYLOAD INPUT\n",
    );
    return results;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function qualifyNativePython(source: string, work: string) {
  const builds = readdirSync(resolve(source, "cross-build")).filter(
    (name) => name !== "wasm32-wasip1",
  );
  assert.equal(builds.length, 1, "Expected one upstream build interpreter");
  const build = builds[0];
  assert.ok(build !== undefined, "Expected one upstream build interpreter");
  const python = resolve(source, "cross-build", build, "python");
  const args = [
    "-c",
    'import json,sys,sysconfig; print(sys.version.split()[0]); print(json.dumps({"ok":True})); print(sysconfig.get_python_version()); print(sys.stdin.read().upper(),end=""); print("oracle-stderr",file=sys.stderr); sys.exit(7)',
  ];
  const result = spawnSync(python, args, { input: "payload input\n", encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 7, result.stderr);
  assert.equal(result.stdout, '3.15.2\n{"ok": true}\n3.15\nPAYLOAD INPUT\n');
  assert.equal(result.stderr, "oracle-stderr\n");
  const evidence = {
    executableSha256: sha256(readFileSync(python)),
    argv: args,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
  writeFileSync(resolve(work, "native-oracle.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  return evidence;
}

export async function withPythonWorkspace<T>(
  parent: string,
  run: (work: string) => Promise<T>,
): Promise<T> {
  mkdirSync(parent, { recursive: true });
  const work = mkdtempSync(resolve(parent, "run-"));
  try {
    return await run(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function buildPython(output: string, parent: string) {
  return withPythonWorkspace(parent, (work) => runPythonBuild(output, work));
}

export type PythonExecute = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; stdio: "inherit" },
) => unknown;

export interface PythonCompileOptions {
  readonly recipe?: WasiBuildRecipe;
  readonly prepare?: (
    work: string,
  ) => Promise<{ readonly source: string; readonly initialLib: string }>;
  readonly execute?: PythonExecute;
  readonly verifier?: typeof verifyWasiGuest;
  readonly verifyInventory?: typeof verifyLinkedInventoryArtifacts;
}

export async function compilePythonWasi(work: string, options: PythonCompileOptions = {}) {
  const recipe = options.recipe ?? familyRecipe;
  const execute = options.execute ?? execFileSync;
  const verifier = options.verifier ?? verifyWasiGuest;
  const verifyInventory = options.verifyInventory ?? verifyLinkedInventoryArtifacts;
  const tmpDir = resolve(work, "tmp");
  mkdirSync(tmpDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...(recipe.env ?? process.env),
    WASI_LIBC_SCRATCH_ROOT: work,
    TMPDIR: tmpDir,
    GIT_CEILING_DIRECTORIES: work,
  };
  execute(
    "python3",
    [
      "-X",
      "cpu_count=2",
      "-c",
      'import os; assert os.cpu_count() == 2, "Python 3.13+ with -X cpu_count support is required"',
    ],
    { env, stdio: "inherit" },
  );
  const { source, initialLib } = options.prepare
    ? await options.prepare(work)
    : await preparePythonSource(root, work);
  const [command, args] = wasiSysrootCommand(recipe);
  execute(command, args, { cwd: recipe.root, env, stdio: "inherit" });
  const config = wasiBuildConfiguration({ ...recipe, env }, pythonLinkOptions);
  assert.ok(hasSysrootOutputs(config.sysroot), `Incomplete Waffle sysroot: ${config.sysroot}`);
  const steps = pythonBuildRecipe(config, env);
  for (const step of steps) {
    execute("python3", ["-X", "cpu_count=2", "Platforms/WASI"].concat(step.args), {
      cwd: source,
      env: step.env,
      stdio: "inherit",
    });
  }
  const host = resolve(source, buildPrefix);
  const guest = resolve(host, "python.wasm");
  verifier(guest, pythonGuestVerification(config.sdk));
  verifyInventory([{ routeId: pythonStartupRouteId, wasmPath: guest }], {
    sdk: config.sdk,
  });
  return { source, initialLib, host, guest };
}

async function runPythonBuild(output: string, work: string) {
  auditWaffleSource(repositoryRoot);
  assert.ok(
    !existsSync(resolve(output, "python-stdlib.json")),
    "Use a fresh output directory or --stage an artifact",
  );
  const { source, initialLib, host, guest } = await compilePythonWasi(work);
  mkdirSync(output, { recursive: true });
  copyFileSync(guest, resolve(output, "python.wasm"));
  stagePythonPayload(initialLib, host, output);
  pythonNotices(source, output);
  const nativeOracle = qualifyNativePython(source, work);
  const receipt = await qualifyPythonArtifact(output, work, nativeOracle);
  writeFileSync(resolve(output, "python-build.json"), `${JSON.stringify(receipt, null, 2)}\n`);
}

async function qualifyPythonArtifact(output: string, work: string, nativeOracle: unknown = null) {
  auditWaffleSource(repositoryRoot);
  const config = wasiBuildConfiguration(familyRecipe, pythonLinkOptions);
  const recipe = pythonBuildRecipe(config, process.env);
  const wasmPath = resolve(output, "python.wasm");
  verifyWasiGuest(wasmPath, pythonGuestVerification(config.sdk));
  verifyLinkedInventoryArtifacts([{ routeId: pythonStartupRouteId, wasmPath }], {
    sdk: config.sdk,
  });
  const manifest = validatePythonPayload(output);
  const audit = await auditWaffle(work, output);
  const qualification = qualifyPythonCommand(output);
  const assets = Object.fromEntries(
    ["python.wasm", "python-stdlib.json", "python.NOTICES.txt", "python-licenses.json"].map(
      (name) => [name, sha256(readFileSync(resolve(output, name)))],
    ),
  );
  const receipt = {
    cpython: pythonSource.revision,
    source: pythonSource,
    appliedPatches: [],
    startupRouteId: pythonStartupRouteId,
    commandCwd: "shared",
    waffle: audit.waffle,
    sdk: readFileSync(resolve(config.sdk, "VERSION"), "utf8"),
    sysrootRecipe: config.identity,
    recipe: recipe.map((step) => ({
      args: step.args,
      CFLAGS: step.env.CFLAGS,
      CPPFLAGS: step.env.CPPFLAGS,
      LDFLAGS: step.env.LDFLAGS,
    })),
    assets,
    interpreterBytes: readFileSync(resolve(output, "python.wasm")).length,
    payloadFiles: manifest.files.length,
    payloadBytes: manifest.files.reduce((sum, file) => sum + file.bytes, 0),
    audit,
    qualification,
    memoryMaximumBytes: 268435456,
    nativeOracle,
    qualificationTools: {
      node: process.version,
      commandHarness: "tools/program-wasi-command.ts",
      buildDriverPython: execFileSync("python3", ["--version"], { encoding: "utf8" }).trim(),
    },
    transfer: {
      encoding:
        "gzip, one independent response per manifest entry; illustrative compression only, not a server configuration",
      interpreterGzipBytes: gzipSync(readFileSync(resolve(output, "python.wasm"))).length,
      manifestBytes: readFileSync(resolve(output, "python-stdlib.json")).length,
      manifestGzipBytes: gzipSync(readFileSync(resolve(output, "python-stdlib.json"))).length,
      payloadGzipBytes: manifest.files.reduce(
        (sum, file) => sum + gzipSync(readFileSync(resolve(output, file.url))).length,
        0,
      ),
    },
  };
  validatePythonPayload(output);
  console.log(`Qualified CPython artifact: ${output}`);
  return receipt;
}

export async function qualifyExistingPythonArtifact(options: {
  artifact: string;
  work: string;
  evidence: string;
  nativeOracle?: unknown;
}) {
  const original = readFileSync(resolve(options.artifact, "python-build.json"));
  const producer = object(JSON.parse(original.toString()));
  assertPythonProducerReceipt(producer);
  for (const [name, hash] of Object.entries(object(producer.assets)))
    assert.equal(sha256(readFileSync(resolve(options.artifact, name))), hash, name);
  const qualification = await qualifyPythonArtifact(
    options.artifact,
    options.work,
    options.nativeOracle ?? producer.nativeOracle,
  );
  const evidence = {
    producerReceiptSha256: sha256(original),
    producer,
    runtime: qualification.waffle,
    assets: qualification.assets,
    audit: qualification.audit,
    qualification: qualification.qualification,
    qualificationTools: qualification.qualificationTools,
    transfer: qualification.transfer,
  };
  writeFileSync(options.evidence, `${JSON.stringify(evidence, null, 2)}\n`, { flag: "wx" });
  assert.deepEqual(readFileSync(resolve(options.artifact, "python-build.json")), original);
}

function cli() {
  const args = process.argv.slice(2);
  let output = resolve(root, "dist");
  let stage: string | undefined;
  let qualify: string | undefined;
  let work = familyTargetRoot;
  while (args.length) {
    const option = args.shift();
    const value = args.shift();
    assert.ok(value, `Missing value for ${option}`);
    if (option === "--output") output = resolve(value);
    else if (option === "--stage") stage = resolve(value);
    else if (option === "--qualify") qualify = resolve(value);
    else if (option === "--work") work = resolve(value);
    else throw new Error(`Unknown option: ${option}`);
  }
  assert.ok(!(stage && qualify), "Choose either --stage or --qualify");
  if (stage) return stagePythonArtifact(stage, output);
  if (qualify)
    return withPythonWorkspace(work, (scratch) =>
      qualifyExistingPythonArtifact({ artifact: qualify, work: scratch, evidence: output }),
    );
  return buildPython(output, work);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await cli();
