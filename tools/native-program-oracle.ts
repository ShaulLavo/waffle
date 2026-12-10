import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * Native oracles for Rust programs whose WASI guests this repository builds. The oracle is the
 * same patched source built for the host with the pinned toolchain, so a recording differs from
 * the guest only where the platform does. Recordings are frozen JSON; tests never run the oracle.
 */

const workspaceRoot = resolve(import.meta.dirname, "..");
const toolchainFile = resolve(workspaceRoot, "rust-toolchain.toml");
const RECORDING_SCHEMA = 1;
const RECORDING_INDENT = 2;
const NATIVE_TIMEOUT_MS = 120_000;
const NATIVE_OUTPUT_LIMIT = 256 * 1024 * 1024;
/** The locale and search path every oracle run sees, independent of the recording host. */
export const nativeOracleEnvironment = { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" } as const;

export const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

export const fileSha256 = (path: string) => sha256(readFileSync(path));

/** The channel `rust-toolchain.toml` pins for both the guest and its native oracle. */
export function pinnedRustToolchain(): string {
  const channel = /^channel = "([^"]+)"$/m.exec(readFileSync(toolchainFile, "utf8"))?.[1];
  assert.ok(channel, "rust-toolchain.toml names no channel");
  return channel;
}

export interface NativeProgramBuild {
  /** Directory cargo runs in; its `rust-toolchain.toml` selects the pinned toolchain. */
  readonly cwd: string;
  readonly cargoArgs: readonly string[];
  readonly targetDirectory: string;
  readonly binary: string;
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * Cargo and rustup locations survive; the WASI linker, compiler and flag variables a guest build
 * sets do not, so the host build links natively.
 */
function hostCargoEnvironment(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const kept = ["PATH", "HOME", "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN"] as const;
  const inherited = Object.fromEntries(
    kept.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  return { ...inherited, ...extra };
}

/** Builds the host program and returns the path of its release binary. */
export function buildNativeProgram(build: NativeProgramBuild): string {
  const args = ["build", "--locked", "--release", "--target-dir", build.targetDirectory];
  execFileSync("cargo", args.concat(build.cargoArgs), {
    cwd: build.cwd,
    env: hostCargoEnvironment(build.env),
    stdio: "inherit",
  });
  return resolve(build.targetDirectory, "release", build.binary);
}

export interface NativeRun {
  readonly status: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export function runNative(
  binary: string,
  args: readonly string[],
  cwd: string,
  input: Uint8Array = new Uint8Array(),
): NativeRun {
  const result = spawnSync(binary, args, {
    cwd,
    env: nativeOracleEnvironment,
    input,
    maxBuffer: NATIVE_OUTPUT_LIMIT,
    timeout: NATIVE_TIMEOUT_MS,
  });
  assert.equal(result.error, undefined, `${binary} failed to run`);
  assert.equal(result.signal, null, `${binary} ended by ${result.signal}`);
  assert.ok(result.status !== null);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Writes a fixture tree, given as relative path to content, under `root`. */
export function materializeTree(
  root: string,
  files: Readonly<Record<string, string | Uint8Array>>,
) {
  for (const [path, content] of Object.entries(files)) {
    const full = resolve(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

export interface OracleCase {
  readonly name: string;
  readonly args: readonly string[];
}

export interface NativeRecording<Identity, Observation, Case extends OracleCase = OracleCase> {
  readonly schema: typeof RECORDING_SCHEMA;
  readonly identity: Identity;
  readonly cases: readonly (Case & Observation)[];
}

export function nativeRecording<Identity, Observation, Case extends OracleCase>(
  identity: Identity,
  cases: readonly (Case & Observation)[],
): NativeRecording<Identity, Observation, Case> {
  return { schema: RECORDING_SCHEMA, identity, cases };
}

export function writeNativeRecording(
  path: string,
  recording: NativeRecording<unknown, unknown, OracleCase>,
) {
  writeFileSync(path, JSON.stringify(recording, null, RECORDING_INDENT) + "\n");
}

/** The fields of `recorded` that a case definition names. */
function definition(recorded: object, keys: readonly string[]) {
  const fields = new Map(Object.entries(recorded));
  return Object.fromEntries(keys.map((key) => [key, fields.get(key)]));
}

/**
 * Refuses a recording made from other sources or for another case matrix. Re-record with the
 * program's recorder script after changing either.
 */
export function checkNativeRecording<Identity, Observation, Case extends OracleCase>(
  recording: NativeRecording<Identity, Observation, Case>,
  identity: Identity,
  cases: readonly Case[],
): NativeRecording<Identity, Observation, Case> {
  assert.equal(recording.schema, RECORDING_SCHEMA, "Unknown native recording schema");
  assert.deepEqual(recording.identity, identity, "Native oracle source or toolchain changed");
  const keys = [...new Set(cases.flatMap((entry) => Object.keys(entry)))];
  assert.deepEqual(
    recording.cases.map((recorded) => definition(recorded, keys)),
    cases.map((entry) => definition(entry, keys)),
    "Native recording must match the complete ordered case matrix",
  );
  return recording;
}
