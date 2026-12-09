import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { WasiTarget } from "../../../tools/wasi-libc-install.ts";
import {
  assertExactImports,
  digest,
  pinnedFixtureSysroot,
  pinnedSysrootIdentity,
  rootInventory,
  type FileDigest,
  type FixtureSysroot,
  type SysrootIdentity,
} from "./fixture-sysroot.ts";
import { CommandCleanupError, startOwned } from "./owned-command.ts";

/**
 * Pinned Rust 1.98.1 fixtures linked against the Waffle sysroots instead of Rust's bundled
 * wasi-libc (`-Clink-self-contained=no` plus the sysroot's `crt1-command.o` and
 * `waffle-command-cwd.o`), so Rust std's libc path calls take Waffle's cwd route.
 */
const root = resolve(import.meta.dir, "../../..");
const packageRoot = resolve(import.meta.dir, "..");
const builderPath = "packages/waffle/scripts/build-rust-sysroot-fixtures.ts";
const toolchain = "1.98.1";
const remapPrefix = "/waffle-rust-sysroot-fixtures";
const sysrootPlaceholder = "$SYSROOT";
const RUST_SYSROOT_FIXTURE_RECEIPT = "rust-sysroot-fixtures.receipt.json";
export const RUST_CWD_COMMAND_WASM = "command-cwd-rust.wasm";
const RUST_THREADS_WASM = "threads-waffle.wasm";

type FixtureName = typeof RUST_CWD_COMMAND_WASM | typeof RUST_THREADS_WASM;

type FixtureSpec = Readonly<{
  path: FixtureName;
  source: string;
  target: WasiTarget;
  flags: readonly string[];
  imports: readonly string[];
}>;

const commonFlags = [
  "--crate-type=bin",
  "-Copt-level=2",
  "-Cdebuginfo=0",
  "-Cstrip=debuginfo",
  "-Ccodegen-units=1",
  "-Cpanic=abort",
  "-Clink-self-contained=no",
];

function sysrootLinkFlags(target: WasiTarget): string[] {
  const lib = `${sysrootPlaceholder}/lib/${target}`;
  return [
    `-Clink-arg=-L${lib}`,
    `-Clink-arg=${lib}/crt1-command.o`,
    `-Clink-arg=${lib}/waffle-command-cwd.o`,
  ];
}

/** The I9 single-threaded command: the Rust twin of `command-cwd-guest.c`. */
const cwdCommand: FixtureSpec = {
  path: RUST_CWD_COMMAND_WASM,
  source: "packages/waffle/tests/fixtures/command-cwd-rust.rs",
  target: "wasm32-wasip1",
  flags: ["--edition=2024", "--crate-name=command_cwd_rust", "--target=wasm32-wasip1"].concat(
    commonFlags,
    sysrootLinkFlags("wasm32-wasip1"),
    "-Clink-arg=--max-memory=268435456",
  ),
  imports: [
    "wasi_snapshot_preview1.args_sizes_get:function",
    "wasi_snapshot_preview1.args_get:function",
    "wasi_snapshot_preview1.environ_get:function",
    "wasi_snapshot_preview1.environ_sizes_get:function",
    "wasi_snapshot_preview1.clock_time_get:function",
    "wasi_snapshot_preview1.fd_close:function",
    "wasi_snapshot_preview1.fd_fdstat_get:function",
    "wasi_snapshot_preview1.fd_fdstat_set_flags:function",
    "wasi_snapshot_preview1.fd_filestat_get:function",
    "wasi_snapshot_preview1.fd_prestat_get:function",
    "wasi_snapshot_preview1.fd_prestat_dir_name:function",
    "wasi_snapshot_preview1.fd_read:function",
    "wasi_snapshot_preview1.fd_seek:function",
    "wasi_snapshot_preview1.fd_write:function",
    "wasi_snapshot_preview1.path_open:function",
    "wasi_snapshot_preview1.path_rename:function",
    "wasi_snapshot_preview1.proc_exit:function",
    "runtime_proc.cwd:function",
    "runtime_fs.path_open_mode:function",
    "runtime_fs.fd_filestat_ext:function",
    "runtime_fs.getcwd:function",
    "runtime_proc.signal:function",
    "runtime_proc.signal_mask:function",
  ],
};

/** The `std::thread` fixture on the Waffle threads sysroot, for the front-end thread route. */
const threadsFixture: FixtureSpec = {
  path: RUST_THREADS_WASM,
  source: "packages/waffle/tests/fixtures/threads.rs",
  target: "wasm32-wasip1-threads",
  flags: ["--edition=2021", "--crate-name=waffle_threads", "--target=wasm32-wasip1-threads"].concat(
    commonFlags,
    sysrootLinkFlags("wasm32-wasip1-threads"),
  ),
  imports: [
    "env.memory:memory",
    "wasi_snapshot_preview1.args_sizes_get:function",
    "wasi_snapshot_preview1.args_get:function",
    "wasi_snapshot_preview1.environ_get:function",
    "wasi_snapshot_preview1.environ_sizes_get:function",
    "wasi_snapshot_preview1.clock_time_get:function",
    "wasi_snapshot_preview1.fd_write:function",
    "wasi_snapshot_preview1.proc_exit:function",
    "wasi_snapshot_preview1.sched_yield:function",
    "wasi.thread-spawn:function",
    "runtime_proc.cwd:function",
    "runtime_fs.getcwd:function",
    "runtime_proc.signal:function",
    "runtime_proc.signal_mask:function",
  ],
};

const fixtures: readonly FixtureSpec[] = [cwdCommand, threadsFixture];
const toolchainInputs = [
  "rust-toolchain.toml",
  "packages/waffle/rust-toolchain.toml",
  builderPath,
] as const;

type ArtifactContract = FixtureSpec & Readonly<{ sysroot: SysrootIdentity }>;

type Receipt = Readonly<{
  schema: 1;
  contract: Readonly<{
    toolchain: string;
    remap: string;
    inputs: readonly FileDigest[];
    artifacts: readonly ArtifactContract[];
  }>;
  /** rustc, rust-lld and the target standard libraries, relative to the toolchain sysroot. */
  compiler: Readonly<{ version: string; files: readonly FileDigest[] }>;
  /** The Waffle sysroot files each link read, relative to that sysroot. */
  sysroots: Readonly<Partial<Record<WasiTarget, readonly FileDigest[]>>>;
  artifacts: readonly Readonly<{ path: FixtureName; size: number; sha256: string }>[];
  sha256: string;
}>;

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object`);
  return Object.fromEntries(Object.entries(value));
}

async function owned(command: readonly string[], signal: AbortSignal | undefined) {
  const env: NodeJS.ProcessEnv = { RUSTUP_AUTO_INSTALL: "0", LANG: "C", LC_ALL: "C" };
  for (const key of ["PATH", "HOME", "RUSTUP_HOME", "CARGO_HOME", "TMPDIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const child = await startOwned(command, {
    cwd: packageRoot,
    env,
    output: "pipe",
    signal,
    timeoutMs: 300_000,
  }).result;
  if (child.stopped) throw new Error(`${command.join(" ")} stopped before it finished`);
  if (child.exitCode !== 0) throw new Error(`${command.join(" ")} failed\n${child.stderr}`);
  return child.stdout.trim();
}

function contract(): Receipt["contract"] {
  for (const name of toolchainInputs.filter((path) => path.endsWith("rust-toolchain.toml"))) {
    const pin = record(Bun.TOML.parse(readFileSync(join(root, name), "utf8")), name);
    if (record(pin.toolchain, name).channel !== toolchain)
      throw new Error(`${name} must pin ${toolchain}`);
  }
  const paths = Array.from(fixtures, (fixture) => fixture.source).concat(toolchainInputs);
  return {
    toolchain,
    remap: `$WORKTREE=${remapPrefix}`,
    inputs: Array.from(paths, (path) => ({ path, sha256: digest(readFileSync(join(root, path))) })),
    artifacts: Array.from(fixtures, (fixture) => ({
      ...fixture,
      sysroot: pinnedSysrootIdentity(fixture.target),
    })),
  };
}

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

async function compilerInventory(signal: AbortSignal | undefined) {
  const rustc = await owned(["rustup", "which", "--toolchain", toolchain, "rustc"], signal);
  const version = await owned([rustc, "-Vv"], signal);
  if (!version.startsWith(`rustc ${toolchain} `)) throw new Error("unexpected rustc version");
  const sysroot = await owned([rustc, "--print", "sysroot"], signal);
  const host = version.match(/^host: (.+)$/m)?.[1];
  if (!host) throw new Error("rustc did not identify its host");
  const targets = Array.from(new Set(Array.from(fixtures, (fixture) => fixture.target)));
  const libdirs = await Promise.all(
    targets.map((target) => owned([rustc, "--print", "target-libdir", "--target", target], signal)),
  );
  for (const [index, libdir] of libdirs.entries())
    if (!existsSync(libdir))
      throw new Error(`install ${targets[index]} for ${toolchain} before building`);
  const libraries = readdirSync(join(sysroot, "lib"), { withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(sysroot, "lib", entry.name));
  const linker = join(sysroot, "lib/rustlib", host, "bin/rust-lld");
  const inputs = [rustc, linker].concat(libraries, libdirs.flatMap(files));
  return { rustc, compiler: { version, files: rootInventory(sysroot, inputs) } };
}

/** The quoted linker arguments `rustc --print link-args` reports. */
export function linkArguments(text: string): string[] {
  return Array.from(text.matchAll(/"((?:[^"\\]|\\.)*)"/g), (match) =>
    (match[1] ?? "").replaceAll(/\\(.)/g, "$1"),
  );
}

/** The sysroot objects and `-l` archives one link read, resolved through its `-L` paths. */
export function sysrootLinkInputs(args: readonly string[], sysroot: string): string[] {
  const inside = (path: string) => path.startsWith(`${sysroot}/`);
  const directories = args.filter((arg) => arg.startsWith("-L")).map((arg) => arg.slice(2));
  const names = args.flatMap((arg, index) => {
    if (arg === "-l") return [args[index + 1] ?? ""];
    return arg.startsWith("-l") ? [arg.slice(2)] : [];
  });
  const libraries = names.map((name) => {
    const found = directories
      .filter(inside)
      .map((directory) => join(directory, `lib${name}.a`))
      .find((path) => existsSync(path));
    if (!found) throw new Error(`-l${name} does not resolve inside the Waffle sysroot`);
    return found;
  });
  return args.filter((arg) => isAbsolute(arg) && inside(arg)).concat(libraries);
}

function bindSysroot(flags: readonly string[], sysroot: FixtureSysroot): string[] {
  return flags.map((flag) => flag.replaceAll(sysrootPlaceholder, sysroot.path));
}

async function link(
  rustc: string,
  fixture: FixtureSpec,
  sysroot: FixtureSysroot,
  output: string,
  signal: AbortSignal | undefined,
): Promise<FileDigest[]> {
  const printed = await owned(
    [rustc].concat(bindSysroot(fixture.flags, sysroot), [
      `--remap-path-prefix=${root}=${remapPrefix}`,
      "--print",
      "link-args",
      join(root, fixture.source),
      "-o",
      output,
    ]),
    signal,
  );
  const bytes = new Uint8Array(readFileSync(output));
  assertExactImports(fixture.path, bytes, fixture.imports);
  return rootInventory(sysroot.path, sysrootLinkInputs(linkArguments(printed), sysroot.path));
}

async function build(directory: string, signal: AbortSignal | undefined): Promise<Receipt> {
  const configuration = contract();
  const { rustc, compiler } = await compilerInventory(signal);
  const sysroots: Partial<Record<WasiTarget, readonly FileDigest[]>> = {};
  const artifacts: Receipt["artifacts"][number][] = [];
  for (const fixture of fixtures) {
    const sysroot = await pinnedFixtureSysroot(fixture.target, signal);
    const output = join(directory, fixture.path);
    sysroots[fixture.target] = await link(rustc, fixture, sysroot, output, signal);
    const wasm = readFileSync(output);
    artifacts.push({ path: fixture.path, size: wasm.length, sha256: digest(wasm) });
  }
  const payload = { schema: 1 as const, contract: configuration, compiler, sysroots, artifacts };
  const receipt: Receipt = { ...payload, sha256: digest(json(payload)) };
  writeFileSync(join(directory, RUST_SYSROOT_FIXTURE_RECEIPT), json(receipt));
  return receipt;
}

async function newExternalOutput(directory: string, signal?: AbortSignal): Promise<string> {
  if (!isAbsolute(directory)) throw new Error("the Rust fixture directory must be absolute");
  const path = resolve(directory);
  if (existsSync(path)) throw new Error("the Rust fixture directory must not already exist");
  mkdirSync(dirname(path), { recursive: true });
  const parent = realpathSync(dirname(path));
  if (!relative(realpathSync(root), parent).startsWith("../"))
    throw new Error("the Rust fixture directory must be outside Git");
  const git = await startOwned(["git", "-C", parent, "rev-parse", "--is-inside-work-tree"], {
    cwd: parent,
    env: { PATH: process.env.PATH },
    output: "pipe",
    signal,
    timeoutMs: 30_000,
  }).result;
  if (git.exitCode === 0 && git.stdout.trim() === "true")
    throw new Error("the Rust fixture directory must be outside every Git worktree");
  return path;
}

async function staged<T>(
  output: string,
  prefix: string,
  work: (directory: string) => Promise<T>,
): Promise<{ directory: string; value: T }> {
  const directory = mkdtempSync(join(dirname(output), prefix));
  try {
    return { directory, value: await work(directory) };
  } catch (error) {
    // A compiler group that could not be retired may still be writing here.
    if (!(error instanceof CommandCleanupError))
      rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

/** Builds both fixtures and their receipt into a new directory outside Git. */
export async function buildRustSysrootFixtures(
  directory: string,
  signal?: AbortSignal,
): Promise<Receipt> {
  const output = await newExternalOutput(directory, signal);
  const built = await staged(output, ".rust-sysroot-fixtures-", (scratch) =>
    build(scratch, signal),
  );
  renameSync(built.directory, output);
  return built.value;
}

function readReceipt(directory: string): Receipt {
  const value = record(
    JSON.parse(readFileSync(join(directory, RUST_SYSROOT_FIXTURE_RECEIPT), "utf8")),
    "Rust sysroot fixture receipt",
  );
  const { sha256, ...payload } = value;
  if (value.schema !== 1 || typeof sha256 !== "string" || sha256 !== digest(json(payload)))
    throw new Error("Rust sysroot fixture receipt digest does not match");
  return value as Receipt;
}

/** The verified bytes of one fixture: receipt, inputs, digest and exact imports all match. */
function verifiedRustSysrootFixture(directory: string, name: FixtureName): Uint8Array<ArrayBuffer> {
  if (!isAbsolute(directory) || !statSync(directory).isDirectory())
    throw new Error("the Rust fixture directory must name an existing artifact directory");
  const receipt = readReceipt(directory);
  if (json(receipt.contract) !== json(contract()))
    throw new Error("Rust sysroot fixture inputs changed; rebuild explicitly");
  const fixture = fixtures.find((entry) => entry.path === name);
  const artifact = receipt.artifacts.find((entry) => entry.path === name);
  if (!fixture || !artifact) throw new Error(`unknown Rust sysroot fixture: ${name}`);
  const wasm = new Uint8Array(readFileSync(join(directory, name)));
  if (artifact.size !== wasm.length || artifact.sha256 !== digest(wasm))
    throw new Error(`Rust sysroot fixture ${name} changed or is missing`);
  assertExactImports(name, wasm, fixture.imports);
  return wasm;
}

/** Rebuilds beside the artifact and requires a byte-identical receipt: toolchain, sysroots, bytes. */
async function verifyRustSysrootToolchain(directory: string, signal?: AbortSignal): Promise<void> {
  for (const fixture of fixtures) verifiedRustSysrootFixture(directory, fixture.path);
  const expected = readFileSync(join(directory, RUST_SYSROOT_FIXTURE_RECEIPT), "utf8");
  const rebuilt = await staged(resolve(directory), ".rust-sysroot-verify-", (scratch) =>
    build(scratch, signal),
  );
  const actual = readFileSync(join(rebuilt.directory, RUST_SYSROOT_FIXTURE_RECEIPT), "utf8");
  rmSync(rebuilt.directory, { recursive: true, force: true });
  if (actual !== expected)
    throw new Error("Rust sysroot fixture toolchain, sysroot or output does not reproduce");
}

if (import.meta.main) {
  const usage = "usage: build-rust-sysroot-fixtures.ts OUTDIR [--verify | --verify-toolchain]";
  const [directory, flag, extra] = process.argv.slice(2);
  if (!directory || extra !== undefined) throw new Error(usage);
  if (flag === undefined) console.log(json(await buildRustSysrootFixtures(directory)));
  else if (flag === "--verify") {
    const sizes = Array.from(fixtures, (fixture) => ({
      path: fixture.path,
      size: verifiedRustSysrootFixture(directory, fixture.path).length,
    }));
    console.log(json({ verified: true, artifacts: sizes }));
  } else if (flag === "--verify-toolchain") {
    await verifyRustSysrootToolchain(directory);
    console.log(json({ verifiedToolchain: true }));
  } else throw new Error(usage);
}
