import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  assertExactImports,
  digest,
  pinnedFixtureSysroot,
  pinnedSysrootIdentity,
  rootInventory,
  type FileDigest,
  SYSROOT_SOURCE,
  type FixtureSysroot,
  type ReleaseSysrootIdentity,
} from "./fixture-sysroot.ts";
import { CommandCleanupError, startOwned } from "./owned-command.ts";

const root = resolve(import.meta.dir, "../../..");
const packageRoot = resolve(import.meta.dir, "..");
const sourcePath = "packages/waffle/tests/fixtures/threads-c.c";
const source = resolve(root, sourcePath);
const sourceArgument = relative(packageRoot, source);
const target = "wasm32-wasip1-threads";
const sdkVersion = "34.0";
const sdkLibcRevision = "2e6fb9d8ee0c";
const initialPages = 17;
const maximumPages = 16384;
export const C_THREAD_FIXTURE_WASM = "c-threads.wasm";
export const C_THREAD_FIXTURE_RECEIPT = "c-threads.receipt.json";
/**
 * The same source linked with the sysroot's Waffle command startup object. It is a link probe
 * only: the current threaded route serves Preview 1 and `thread-spawn`, not the `runtime_proc`
 * imports the startup object adds, so `c-threads.wasm` stays the runnable control until a
 * thread route serves them.
 */
export const C_THREAD_CWD_PROBE_WASM = "c-threads-cwd.wasm";
const sysrootPlaceholder = "$SYSROOT";
const sysrootFlag = `--sysroot=${sysrootPlaceholder}`;
const compileFlags = ["--target=wasm32-wasip1-threads", sysrootFlag, "-pthread", "-O2", "-g0"];
const startupObject = `${sysrootPlaceholder}/lib/${target}/waffle-command-cwd.o`;
/**
 * The exact final imports of the runnable control, including what the Waffle threads sysroot's
 * `crt1-command.o` startup pulls in (arguments, `proc_exit`).
 */
export const C_THREAD_FIXTURE_IMPORTS = [
  "env.memory:memory",
  "wasi_snapshot_preview1.args_get:function",
  "wasi_snapshot_preview1.args_sizes_get:function",
  "wasi_snapshot_preview1.clock_time_get:function",
  "wasi_snapshot_preview1.fd_close:function",
  "wasi_snapshot_preview1.fd_fdstat_get:function",
  "wasi_snapshot_preview1.fd_seek:function",
  "wasi_snapshot_preview1.fd_write:function",
  "wasi_snapshot_preview1.proc_exit:function",
  "wasi_snapshot_preview1.sched_yield:function",
  "wasi.thread-spawn:function",
] as const;
/**
 * The probe's exact final imports: the control's, plus the startup object's `runtime_proc.cwd`,
 * the preopen scan it runs and the signal-mask calls its startup makes.
 */
export const C_THREAD_CWD_PROBE_IMPORTS = [
  "env.memory:memory",
  "runtime_proc.cwd:function",
  "wasi_snapshot_preview1.args_get:function",
  "wasi_snapshot_preview1.args_sizes_get:function",
  "wasi_snapshot_preview1.clock_time_get:function",
  "wasi_snapshot_preview1.fd_close:function",
  "wasi_snapshot_preview1.fd_fdstat_get:function",
  "wasi_snapshot_preview1.fd_prestat_get:function",
  "wasi_snapshot_preview1.fd_prestat_dir_name:function",
  "wasi_snapshot_preview1.fd_seek:function",
  "wasi_snapshot_preview1.fd_write:function",
  "wasi_snapshot_preview1.proc_exit:function",
  "wasi_snapshot_preview1.sched_yield:function",
  "wasi.thread-spawn:function",
  "runtime_proc.signal:function",
  "runtime_proc.signal_mask:function",
] as const;
const linkFlags = [
  "-Wl,--import-memory",
  "-Wl,--shared-memory",
  `-Wl,--initial-memory=${initialPages * 65536}`,
  `-Wl,--max-memory=${maximumPages * 65536}`,
];

type Hash = string;
type ReceiptInput = FileDigest;
type CompilerFile = FileDigest;
const RECEIPT_SCHEMA = 3 as const;

type FixtureReceipt = Readonly<{
  schema: typeof RECEIPT_SCHEMA;
  contract: Readonly<{
    source: ReceiptInput;
    builder: ReceiptInput;
    target: string;
    sdkVersion: string;
    sdkLibcRevision: string;
    sysroot: ReleaseSysrootIdentity;
    compileFlags: readonly string[];
    linkFlags: readonly string[];
    imports: readonly string[];
    probe: Readonly<{ linkObjects: readonly string[]; imports: readonly string[] }>;
  }>;
  /** wasi-sdk files the build read, relative to `WASI_SDK_PATH`. */
  compiler: Readonly<{
    clangVersion: string;
    linkerVersion: string;
    files: readonly CompilerFile[];
    dependencies: readonly CompilerFile[];
  }>;
  /** Pinned Waffle threads sysroot files the build read, relative to the sysroot. */
  sysroot: Readonly<{ files: readonly CompilerFile[]; dependencies: readonly CompilerFile[] }>;
  artifact: ArtifactRecord;
  probe: ArtifactRecord;
  sha256: Hash;
}>;

type ArtifactRecord = Readonly<{ path: string; size: number; sha256: Hash }>;

type Inventories = Pick<FixtureReceipt, "compiler" | "sysroot">;

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object`);
  return Object.fromEntries(Object.entries(value));
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return value;
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return Array.from(value, (entry) => stringValue(entry, label));
}

function sysrootIdentityValue(value: unknown, label: string): ReleaseSysrootIdentity {
  const entry = record(value, label);
  const target = stringValue(entry.target, `${label}.target`);
  if (target !== "wasm32-wasip1-threads") throw new Error(`${label}.target must be ${target}`);
  if (entry.source !== SYSROOT_SOURCE.release)
    throw new Error(`${label}.source must be ${SYSROOT_SOURCE.release}`);
  return {
    source: SYSROOT_SOURCE.release,
    repository: stringValue(entry.repository, `${label}.repository`),
    tag: stringValue(entry.tag, `${label}.tag`),
    commit: stringValue(entry.commit, `${label}.commit`),
    target,
    asset: stringValue(entry.asset, `${label}.asset`),
    sha256: stringValue(entry.sha256, `${label}.sha256`),
  };
}

function inputValue(value: unknown, label: string): ReceiptInput {
  const entry = record(value, label);
  return {
    path: stringValue(entry.path, `${label}.path`),
    sha256: stringValue(entry.sha256, `${label}.sha256`),
  };
}

function fileArray(value: unknown, label: string): CompilerFile[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return Array.from(value, (entry) => inputValue(entry, label));
}

/** Each compiler launch is owned: its deadline stops and retires the driver's whole group. */
async function owned(command: readonly string[], signal: AbortSignal | undefined) {
  const child = await startOwned(command, {
    cwd: packageRoot,
    env: cThreadCompilerEnvironment(process.env),
    output: "pipe",
    signal,
    timeoutMs: 120_000,
  }).result;
  if (child.stopped) throw new Error(`${command.join(" ")} stopped before it finished`);
  return child;
}

async function run(command: readonly string[], signal: AbortSignal | undefined): Promise<string> {
  const child = await owned(command, signal);
  if (child.exitCode !== 0) throw new Error(`${command.join(" ")} failed\n${child.stderr}`);
  return child.stdout.trim();
}

function sdkPath(): string {
  const value = process.env.WASI_SDK_PATH;
  if (!value) throw new Error("WASI_SDK_PATH must name wasi-sdk 34.0");
  const path = realpathSync(value);
  if (!statSync(path).isDirectory()) throw new Error("WASI_SDK_PATH must be a directory");
  return path;
}

function sdkVersionText(sdk: string): string {
  const version = readFileSync(join(sdk, "VERSION"), "utf8").trim();
  if (!version.includes(`\n${sdkVersion}\n`) && !version.startsWith(`${sdkVersion}\n`))
    throw new Error(`WASI_SDK_PATH must contain wasi-sdk ${sdkVersion}`);
  if (!version.includes(`wasi-libc: ${sdkLibcRevision}`))
    throw new Error(`WASI_SDK_PATH must contain wasi-libc ${sdkLibcRevision}`);
  return version;
}

function contract(): FixtureReceipt["contract"] {
  return {
    source: { path: sourcePath, sha256: digest(readFileSync(source)) },
    builder: {
      path: "packages/waffle/scripts/build-c-thread-fixture.ts",
      sha256: digest(readFileSync(import.meta.path)),
    },
    target,
    sdkVersion,
    sdkLibcRevision,
    sysroot: pinnedSysrootIdentity(target),
    compileFlags,
    linkFlags,
    imports: C_THREAD_FIXTURE_IMPORTS,
    probe: { linkObjects: [startupObject], imports: C_THREAD_CWD_PROBE_IMPORTS },
  };
}

/** Flags with the receipt's `$SYSROOT` placeholder bound to the installed path. */
function bindSysroot(flags: readonly string[], sysroot: FixtureSysroot): string[] {
  return flags.map((flag) => flag.replaceAll(sysrootPlaceholder, sysroot.path));
}

function boundCompileFlags(sysroot: FixtureSysroot): string[] {
  return bindSysroot(compileFlags, sysroot);
}

function compilerPath(sdk: string, name: string): string {
  const path = join(sdk, "bin", name);
  if (!existsSync(path)) throw new Error(`missing wasi-sdk tool ${name}`);
  return path;
}

export function cThreadCompilerEnvironment(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { RUSTUP_AUTO_INSTALL: "0", LANG: "C", LC_ALL: "C" };
  for (const key of ["PATH", "TMPDIR", "TMP", "TEMP", "SystemRoot", "SYSTEMROOT"]) {
    const value = input[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function dependencyBody(text: string): string {
  let escaped = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (!escaped && char === ":" && /\s/.test(text[at + 1] ?? " ")) return text.slice(at + 1);
    escaped = char === "\\" ? !escaped : false;
  }
  throw new Error("missing compiler dependency target");
}

export function cThreadDependencyPaths(text: string, cwd: string): string[] {
  const body = dependencyBody(text.replaceAll(/\\\r?\n/g, ""));
  const tokens: string[] = [];
  let token = "";
  for (let at = 0; at < body.length; at++) {
    const char = body[at]!;
    if (char === "\\") {
      const next = body[++at];
      if (next === undefined) throw new Error("truncated compiler dependency escape");
      token += next;
      continue;
    }
    if (char === "$" && body[at + 1] === "$") {
      token += "$";
      at++;
      continue;
    }
    if (/\s/.test(char) && token) {
      tokens.push(resolve(cwd, token));
      token = "";
      continue;
    }
    if (!/\s/.test(char)) token += char;
  }
  if (token) tokens.push(resolve(cwd, token));
  return tokens;
}

/** Splits the traced build inputs between the wasi-sdk and the pinned sysroot that own them. */
export function cThreadInputInventory(
  sdk: string,
  sysroot: string,
  paths: readonly string[],
): { readonly compiler: CompilerFile[]; readonly sysroot: CompilerFile[] } {
  const sysrootBoundary = `${realpathSync(sysroot)}/`;
  const actual = Array.from(new Set(paths), (path) => realpathSync(path));
  const fromSysroot = actual.filter((path) => path.startsWith(sysrootBoundary));
  const fromSdk = actual.filter((path) => !path.startsWith(sysrootBoundary));
  return { compiler: rootInventory(sdk, fromSdk), sysroot: rootInventory(sysroot, fromSysroot) };
}

function tracedCompilerInputs(paths: readonly string[], output: string, depfile: string): string[] {
  const produced = new Set([output, depfile]);
  for (let index = 1; index < paths.length; index++)
    if (["-o", "-dumpdir", "-dependency-file", "-MT"].includes(paths[index - 1]!))
      produced.add(paths[index]!);
  return paths.filter((path) => {
    if (!isAbsolute(path) || produced.has(path) || path === source) return false;
    if (!existsSync(path)) throw new Error(`missing compiler input: ${path}`);
    return statSync(path).isFile();
  });
}

function tracedLibraries(args: readonly string[]): string[] {
  const directories = args.filter((arg) => arg.startsWith("-L")).map((arg) => arg.slice(2));
  return args
    .filter((arg) => arg.startsWith("-l"))
    .map((arg) => {
      const name = arg.slice(2);
      const candidates = directories.map((directory) => join(directory, `lib${name}.a`));
      const found = candidates.find((path) => existsSync(path));
      if (!found) throw new Error(`missing compiler library: ${arg}`);
      return found;
    });
}

async function inventories(
  sdk: string,
  sysroot: FixtureSysroot,
  scratch: string,
  signal: AbortSignal | undefined,
): Promise<Inventories> {
  const clang = compilerPath(sdk, "clang");
  const linker = compilerPath(sdk, "wasm-ld");
  const version = sdkVersionText(sdk);
  const flags = boundCompileFlags(sysroot);
  const output = join(scratch, "probe.wasm");
  const depfile = join(scratch, "dependencies.d");
  if (!existsSync(depfile))
    await run(
      [clang].concat(flags, ["-MD", "-MF", depfile, "-fsyntax-only", sourceArgument]),
      signal,
    );
  const command = [clang].concat(flags, ["-MD", "-MF", depfile], linkFlags, [
    sourceArgument,
    "-o",
    output,
  ]);
  const trace = await owned(command.concat("-###"), signal);
  if (trace.exitCode !== 0) throw new Error(`failed to inspect clang command\n${trace.stderr}`);
  const tracedPaths = Array.from(trace.stderr.matchAll(/"([^"]+)"/g), (match) => match[1]).filter(
    (path): path is string => path !== undefined,
  );
  const sysrootLib = join(sysroot.path, "lib", target);
  const linked = [
    join(sdk, "VERSION"),
    join(sdk, "bin", "clang.cfg"),
    join(sysrootLib, "crt1-command.o"),
    join(sysrootLib, "waffle-command-cwd.o"),
    join(sysrootLib, "libpthread.a"),
    join(sysrootLib, "libc.a"),
    clang,
    linker,
  ].concat(tracedCompilerInputs(tracedPaths, output, depfile), tracedLibraries(tracedPaths));
  const linkedInputs = cThreadInputInventory(sdk, sysroot.path, linked);
  const depPaths = cThreadDependencyPaths(readFileSync(depfile, "utf8"), packageRoot).filter(
    (path) => path !== source,
  );
  const dependencies = cThreadInputInventory(sdk, sysroot.path, depPaths);
  const clangVersion = (await run([clang, "--version"], signal)).replaceAll(
    `${sdk}/`,
    "$WASI_SDK_PATH/",
  );
  const linkerVersion = await run([linker, "--version"], signal);
  return {
    compiler: {
      clangVersion: `${version}\n${clangVersion}`,
      linkerVersion,
      files: linkedInputs.compiler,
      dependencies: dependencies.compiler,
    },
    sysroot: { files: linkedInputs.sysroot, dependencies: dependencies.sysroot },
  };
}

async function ensureExternalOutput(
  directory: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (!isAbsolute(directory)) throw new Error("C_THREAD_FIXTURE_DIR must be absolute");
  const path = resolve(directory);
  if (existsSync(path)) throw new Error("C_THREAD_FIXTURE_DIR must not already exist");
  mkdirSync(dirname(path), { recursive: true });
  const parent = realpathSync(dirname(path));
  if (!relative(realpathSync(root), parent).startsWith("../"))
    throw new Error("C_THREAD_FIXTURE_DIR must be outside Git");
  const git = await owned(["git", "-C", parent, "rev-parse", "--is-inside-work-tree"], signal);
  if (git.exitCode === 0 && git.stdout.trim() === "true")
    throw new Error("C_THREAD_FIXTURE_DIR must be outside every Git worktree");
  return path;
}

function existingOutput(directory: string): string {
  const path = resolve(directory);
  if (!isAbsolute(directory) || !existsSync(path) || !statSync(path).isDirectory())
    throw new Error("C_THREAD_FIXTURE_DIR must name an existing artifact directory");
  return path;
}

export async function buildCThreadFixtureForTest(
  directory: string,
  signal?: AbortSignal,
): Promise<FixtureReceipt> {
  const output = await ensureExternalOutput(directory, signal);
  const sdk = sdkPath();
  const sysroot = await pinnedFixtureSysroot(target, signal);
  const staged = mkdtempSync(join(dirname(output), ".c-threads-fixture-"));
  try {
    const depfile = join(staged, "dependencies.d");
    const wasmPath = join(staged, C_THREAD_FIXTURE_WASM);
    const command = [compilerPath(sdk, "clang")].concat(
      boundCompileFlags(sysroot),
      ["-MD", "-MF", depfile],
      linkFlags,
      [sourceArgument, "-o", wasmPath],
    );
    await run(command, signal);
    const wasm = new Uint8Array(readFileSync(wasmPath));
    assertExactImports("C thread fixture", wasm, C_THREAD_FIXTURE_IMPORTS);
    const probePath = join(staged, C_THREAD_CWD_PROBE_WASM);
    const probeCommand = [compilerPath(sdk, "clang")].concat(
      boundCompileFlags(sysroot),
      linkFlags,
      [sourceArgument],
      bindSysroot([startupObject], sysroot),
      ["-o", probePath],
    );
    await run(probeCommand, signal);
    const probe = new Uint8Array(readFileSync(probePath));
    assertExactImports("C thread cwd probe", probe, C_THREAD_CWD_PROBE_IMPORTS);
    const inputs = await inventories(sdk, sysroot, staged, signal);
    const receiptPayload = {
      schema: RECEIPT_SCHEMA,
      contract: contract(),
      ...inputs,
      artifact: { path: C_THREAD_FIXTURE_WASM, size: wasm.length, sha256: digest(wasm) },
      probe: { path: C_THREAD_CWD_PROBE_WASM, size: probe.length, sha256: digest(probe) },
    };
    const receipt: FixtureReceipt = { ...receiptPayload, sha256: digest(json(receiptPayload)) };
    writeFileSync(join(staged, C_THREAD_FIXTURE_RECEIPT), json(receipt));
    rmSync(depfile, { force: true });
    renameSync(staged, output);
    return receipt;
  } catch (error) {
    // A compiler group that could not be retired may still be writing here.
    if (!(error instanceof CommandCleanupError)) rmSync(staged, { recursive: true, force: true });
    throw error;
  }
}

function readReceipt(directory: string): FixtureReceipt {
  const value = record(
    JSON.parse(readFileSync(join(directory, C_THREAD_FIXTURE_RECEIPT), "utf8")),
    "C thread fixture receipt",
  );
  const { sha256, ...payload } = value;
  if (
    value.schema !== RECEIPT_SCHEMA ||
    typeof sha256 !== "string" ||
    sha256 !== digest(json(payload))
  )
    throw new Error("C thread fixture receipt digest does not match");
  const contractValue = record(value.contract, "C thread fixture contract");
  const compilerValue = record(value.compiler, "C thread fixture compiler");
  const sysrootValue = record(value.sysroot, "C thread fixture sysroot");
  const probeValue = record(contractValue.probe, "C thread fixture contract.probe");
  return {
    schema: RECEIPT_SCHEMA,
    contract: {
      source: inputValue(contractValue.source, "C thread fixture contract.source"),
      builder: inputValue(contractValue.builder, "C thread fixture contract.builder"),
      target: stringValue(contractValue.target, "C thread fixture contract.target"),
      sdkVersion: stringValue(contractValue.sdkVersion, "C thread fixture contract.sdkVersion"),
      sdkLibcRevision: stringValue(
        contractValue.sdkLibcRevision,
        "C thread fixture contract.sdkLibcRevision",
      ),
      sysroot: sysrootIdentityValue(contractValue.sysroot, "C thread fixture contract.sysroot"),
      compileFlags: stringArray(
        contractValue.compileFlags,
        "C thread fixture contract.compileFlags",
      ),
      linkFlags: stringArray(contractValue.linkFlags, "C thread fixture contract.linkFlags"),
      imports: stringArray(contractValue.imports, "C thread fixture contract.imports"),
      probe: {
        linkObjects: stringArray(
          probeValue.linkObjects,
          "C thread fixture contract.probe.linkObjects",
        ),
        imports: stringArray(probeValue.imports, "C thread fixture contract.probe.imports"),
      },
    },
    compiler: {
      clangVersion: stringValue(
        compilerValue.clangVersion,
        "C thread fixture compiler.clangVersion",
      ),
      linkerVersion: stringValue(
        compilerValue.linkerVersion,
        "C thread fixture compiler.linkerVersion",
      ),
      files: fileArray(compilerValue.files, "C thread fixture compiler.files"),
      dependencies: fileArray(compilerValue.dependencies, "C thread fixture compiler.dependencies"),
    },
    sysroot: {
      files: fileArray(sysrootValue.files, "C thread fixture sysroot.files"),
      dependencies: fileArray(sysrootValue.dependencies, "C thread fixture sysroot.dependencies"),
    },
    artifact: artifactValue(value.artifact, C_THREAD_FIXTURE_WASM, "C thread fixture artifact"),
    probe: artifactValue(value.probe, C_THREAD_CWD_PROBE_WASM, "C thread fixture probe"),
    sha256,
  };
}

function artifactValue(value: unknown, path: string, label: string): ArtifactRecord {
  const entry = record(value, label);
  const size = entry.size;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 0)
    throw new Error(`invalid ${label} size`);
  if (entry.path !== path) throw new Error(`invalid ${label} path`);
  return { path, size, sha256: stringValue(entry.sha256, `${label}.sha256`) };
}

function verifiedArtifact(
  output: string,
  artifact: ArtifactRecord,
  imports: readonly string[],
  label: string,
): Uint8Array<ArrayBuffer> {
  const path = join(output, artifact.path);
  if (!existsSync(path)) throw new Error(`${label} output is missing`);
  const wasm = new Uint8Array(readFileSync(path));
  if (artifact.size !== wasm.length || artifact.sha256 !== digest(wasm))
    throw new Error(`${label} output changed or is missing`);
  assertExactImports(label, wasm, imports);
  return wasm;
}

/** The runnable control's verified bytes, after checking the whole receipted bundle. */
export function verifiedCThreadFixture(directory: string): Uint8Array<ArrayBuffer> {
  return verifiedCThreadBundle(directory).control;
}

function verifiedCThreadBundle(directory: string) {
  const output = existingOutput(directory);
  const receipt = readReceipt(output);
  const expectedContract = contract();
  if (json(receipt.contract) !== json(expectedContract))
    throw new Error("C thread fixture inputs changed; rebuild explicitly");
  return {
    control: verifiedArtifact(
      output,
      receipt.artifact,
      C_THREAD_FIXTURE_IMPORTS,
      "C thread fixture",
    ),
    probe: verifiedArtifact(
      output,
      receipt.probe,
      C_THREAD_CWD_PROBE_IMPORTS,
      "C thread cwd probe",
    ),
  };
}

export async function verifyCThreadCompiler(
  directory: string,
  signal?: AbortSignal,
): Promise<void> {
  const output = existingOutput(directory);
  const receipt = readReceipt(output);
  const sysroot = await pinnedFixtureSysroot(target, signal);
  const scratch = mkdtempSync(join(dirname(output), ".c-threads-verify-"));
  let actual: Inventories;
  try {
    actual = await inventories(sdkPath(), sysroot, scratch, signal);
  } catch (error) {
    if (!(error instanceof CommandCleanupError)) rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
  rmSync(scratch, { recursive: true, force: true });
  if (json(receipt.compiler) !== json(actual.compiler))
    throw new Error("C thread fixture compiler inputs changed or are missing");
  if (json(receipt.sysroot) !== json(actual.sysroot))
    throw new Error("C thread fixture sysroot inputs changed or are missing");
}

if (import.meta.main) {
  const directory = process.argv[2];
  const flag = process.argv[3];
  if (!directory)
    throw new Error("usage: build-c-thread-fixture.ts OUTDIR [--verify | --verify-toolchain]");
  if (!flag) console.log(json(await buildCThreadFixtureForTest(directory)));
  else if (flag === "--verify") {
    const { control, probe } = verifiedCThreadBundle(directory);
    console.log(json({ verified: true, size: control.length, probeSize: probe.length }));
  } else if (flag === "--verify-toolchain") {
    await verifyCThreadCompiler(directory);
    console.log(json({ verifiedToolchain: true }));
  } else throw new Error("usage: build-c-thread-fixture.ts OUTDIR [--verify | --verify-toolchain]");
}
