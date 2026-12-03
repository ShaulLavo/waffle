import { createHash } from "node:crypto";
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
const compileFlags = ["--target=wasm32-wasip1-threads", "-pthread", "-O2", "-g0"];
const linkFlags = [
  "-Wl,--import-memory",
  "-Wl,--shared-memory",
  `-Wl,--initial-memory=${initialPages * 65536}`,
  `-Wl,--max-memory=${maximumPages * 65536}`,
];

type Hash = string;
type ReceiptInput = Readonly<{ path: string; sha256: Hash }>;
type CompilerFile = Readonly<{ path: string; sha256: Hash }>;

type FixtureReceipt = Readonly<{
  schema: 1;
  contract: Readonly<{
    source: ReceiptInput;
    builder: ReceiptInput;
    target: string;
    sdkVersion: string;
    sdkLibcRevision: string;
    compileFlags: readonly string[];
    linkFlags: readonly string[];
  }>;
  compiler: Readonly<{
    clangVersion: string;
    linkerVersion: string;
    files: readonly CompilerFile[];
    dependencies: readonly CompilerFile[];
  }>;
  artifact: Readonly<{ path: string; size: number; sha256: Hash }>;
  sha256: Hash;
}>;

const digest = (bytes: Uint8Array | string): Hash =>
  createHash("sha256").update(bytes).digest("hex");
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
    compileFlags,
    linkFlags,
  };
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

export function cThreadCompilerInventory(sdk: string, paths: readonly string[]): CompilerFile[] {
  const boundary = realpathSync(sdk);
  const unique = new Set<string>();
  const files: CompilerFile[] = [];
  for (const path of paths) {
    const actual = realpathSync(path);
    if (!statSync(actual).isFile()) throw new Error(`compiler input is not a file: ${path}`);
    if (!actual.startsWith(`${boundary}/`))
      throw new Error(`compiler input outside wasi-sdk: ${path}`);
    if (unique.has(actual)) continue;
    unique.add(actual);
    files.push({ path: relative(boundary, actual), sha256: digest(readFileSync(actual)) });
  }
  files.sort((left, right) => left.path.localeCompare(right.path, "en"));
  return files;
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

async function compiler(
  sdk: string,
  scratch: string,
  signal: AbortSignal | undefined,
): Promise<FixtureReceipt["compiler"]> {
  const clang = compilerPath(sdk, "clang");
  const linker = compilerPath(sdk, "wasm-ld");
  const version = sdkVersionText(sdk);
  const output = join(scratch, "probe.wasm");
  const depfile = join(scratch, "dependencies.d");
  if (!existsSync(depfile))
    await run(
      [clang].concat(compileFlags, ["-MD", "-MF", depfile, "-fsyntax-only", sourceArgument]),
      signal,
    );
  const command = [clang].concat(compileFlags, ["-MD", "-MF", depfile], linkFlags, [
    sourceArgument,
    "-o",
    output,
  ]);
  const trace = await owned(command.concat("-###"), signal);
  if (trace.exitCode !== 0) throw new Error(`failed to inspect clang command\n${trace.stderr}`);
  const tracedPaths = Array.from(trace.stderr.matchAll(/"([^"]+)"/g), (match) => match[1]).filter(
    (path): path is string => path !== undefined,
  );
  const sysrootLib = join(sdk, "share/wasi-sysroot/lib/wasm32-wasip1-threads");
  const sdkFiles = [
    join(sdk, "VERSION"),
    join(sdk, "bin", "clang.cfg"),
    join(sysrootLib, "crt1-command.o"),
    join(sysrootLib, "libpthread.a"),
    join(sysrootLib, "libc.a"),
    clang,
    linker,
  ].concat(tracedCompilerInputs(tracedPaths, output, depfile), tracedLibraries(tracedPaths));
  const clangVersion = (await run([clang, "--version"], signal)).replaceAll(
    `${sdk}/`,
    "$WASI_SDK_PATH/",
  );
  const linkerVersion = await run([linker, "--version"], signal);
  const depPaths = cThreadDependencyPaths(readFileSync(depfile, "utf8"), packageRoot).filter(
    (path) => path !== source,
  );
  return {
    clangVersion: `${version}\n${clangVersion}`,
    linkerVersion,
    files: cThreadCompilerInventory(sdk, sdkFiles),
    dependencies: cThreadCompilerInventory(sdk, depPaths),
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
  const staged = mkdtempSync(join(dirname(output), ".c-threads-fixture-"));
  try {
    const depfile = join(staged, "dependencies.d");
    const wasmPath = join(staged, C_THREAD_FIXTURE_WASM);
    const command = [compilerPath(sdk, "clang")].concat(
      compileFlags,
      ["-MD", "-MF", depfile],
      linkFlags,
      [sourceArgument, "-o", wasmPath],
    );
    await run(command, signal);
    const wasm = readFileSync(wasmPath);
    const compilerInfo = await compiler(sdk, staged, signal);
    const receiptPayload = {
      schema: 1 as const,
      contract: contract(),
      compiler: compilerInfo,
      artifact: { path: C_THREAD_FIXTURE_WASM, size: wasm.length, sha256: digest(wasm) },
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
  if (value.schema !== 1 || typeof sha256 !== "string" || sha256 !== digest(json(payload)))
    throw new Error("C thread fixture receipt digest does not match");
  const contractValue = record(value.contract, "C thread fixture contract");
  const compilerValue = record(value.compiler, "C thread fixture compiler");
  const artifactValue = record(value.artifact, "C thread fixture artifact");
  const artifactSize = artifactValue.size;
  if (typeof artifactSize !== "number" || !Number.isInteger(artifactSize) || artifactSize < 0)
    throw new Error("invalid C thread fixture artifact size");
  if (artifactValue.path !== C_THREAD_FIXTURE_WASM)
    throw new Error("invalid C thread fixture artifact path");
  return {
    schema: 1,
    contract: {
      source: inputValue(contractValue.source, "C thread fixture contract.source"),
      builder: inputValue(contractValue.builder, "C thread fixture contract.builder"),
      target: stringValue(contractValue.target, "C thread fixture contract.target"),
      sdkVersion: stringValue(contractValue.sdkVersion, "C thread fixture contract.sdkVersion"),
      sdkLibcRevision: stringValue(
        contractValue.sdkLibcRevision,
        "C thread fixture contract.sdkLibcRevision",
      ),
      compileFlags: stringArray(
        contractValue.compileFlags,
        "C thread fixture contract.compileFlags",
      ),
      linkFlags: stringArray(contractValue.linkFlags, "C thread fixture contract.linkFlags"),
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
    artifact: {
      path: C_THREAD_FIXTURE_WASM,
      size: artifactSize,
      sha256: stringValue(artifactValue.sha256, "C thread fixture artifact.sha256"),
    },
    sha256,
  };
}

export function verifiedCThreadFixture(directory: string): Uint8Array<ArrayBuffer> {
  const output = existingOutput(directory);
  const receipt = readReceipt(output);
  const expectedContract = contract();
  if (json(receipt.contract) !== json(expectedContract))
    throw new Error("C thread fixture inputs changed; rebuild explicitly");
  const wasm = readFileSync(join(output, C_THREAD_FIXTURE_WASM));
  if (
    receipt.artifact.path !== C_THREAD_FIXTURE_WASM ||
    receipt.artifact.size !== wasm.length ||
    receipt.artifact.sha256 !== digest(wasm)
  )
    throw new Error("C thread fixture output changed or is missing");
  return new Uint8Array(wasm);
}

export async function verifyCThreadCompiler(
  directory: string,
  signal?: AbortSignal,
): Promise<void> {
  const output = existingOutput(directory);
  const receipt = readReceipt(output);
  const scratch = mkdtempSync(join(dirname(output), ".c-threads-verify-"));
  let actual: FixtureReceipt["compiler"];
  try {
    actual = await compiler(sdkPath(), scratch, signal);
  } catch (error) {
    if (!(error instanceof CommandCleanupError)) rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
  rmSync(scratch, { recursive: true, force: true });
  if (json(receipt.compiler) !== json(actual))
    throw new Error("C thread fixture compiler inputs changed or are missing");
}

if (import.meta.main) {
  const directory = process.argv[2];
  const flag = process.argv[3];
  if (!directory)
    throw new Error("usage: build-c-thread-fixture.ts OUTDIR [--verify | --verify-toolchain]");
  if (!flag) console.log(json(await buildCThreadFixtureForTest(directory)));
  else if (flag === "--verify")
    console.log(json({ verified: true, size: verifiedCThreadFixture(directory).length }));
  else if (flag === "--verify-toolchain") {
    await verifyCThreadCompiler(directory);
    console.log(json({ verifiedToolchain: true }));
  } else throw new Error("usage: build-c-thread-fixture.ts OUTDIR [--verify | --verify-toolchain]");
}
