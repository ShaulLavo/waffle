import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { wasiBuildConfiguration, wasiSysrootCommand } from "../../../tools/program-build-tools.ts";
import {
  hasSysrootOutputs,
  readWasiLibcPin,
  type WasiTarget,
} from "../../../tools/wasi-libc-install.ts";
import { startOwned } from "./owned-command.ts";

const root = resolve(import.meta.dir, "../../..");
const packageRoot = resolve(import.meta.dir, "..");

export type FileDigest = Readonly<{ path: string; sha256: string }>;

/** Where a fixture's sysroot came from: the pinned release asset or a local development tree. */
export const SYSROOT_SOURCE = { release: "release", local: "local" } as const;

/** The release asset a fixture links, as the pin names it. */
export type ReleaseSysrootIdentity = Readonly<{
  source: typeof SYSROOT_SOURCE.release;
  repository: string;
  tag: string;
  commit: string;
  target: WasiTarget;
  asset: string;
  sha256: string;
}>;

/** A local development sysroot: never cached or published, recorded by its resolved path. */
export type LocalSysrootIdentity = Readonly<{
  source: typeof SYSROOT_SOURCE.local;
  target: WasiTarget;
  path: string;
}>;

export type SysrootIdentity = ReleaseSysrootIdentity | LocalSysrootIdentity;

export type FixtureSysroot = Readonly<{ path: string; identity: SysrootIdentity }>;

export const digest = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex");

export function pinnedSysrootIdentity(
  target: WasiTarget,
  waffleRoot: string = packageRoot,
): ReleaseSysrootIdentity {
  const pin = readWasiLibcPin(waffleRoot);
  const { asset, sha256 } = pin.sysroots[target];
  const { repository, tag, commit } = pin;
  return { source: SYSROOT_SOURCE.release, repository, tag, commit, target, asset, sha256 };
}

export function localSysrootIdentity(target: WasiTarget, path: string): LocalSysrootIdentity {
  return { source: SYSROOT_SOURCE.local, target, path: realpathSync(path) };
}

/** A local development sysroot for `target`, checked against the target's required outputs. */
export function localFixtureSysroot(target: WasiTarget, path: string): FixtureSysroot {
  const identity = localSysrootIdentity(target, path);
  if (!hasSysrootOutputs(identity.path, target))
    throw new Error(`local sysroot ${path} is missing required ${target} outputs`);
  return { path: identity.path, identity };
}

/**
 * Installs (or reuses) the pinned Waffle sysroot for `target` in the shared program-build
 * cache, which verifies the release asset's SHA-256 and its output contract.
 */
export async function pinnedFixtureSysroot(
  target: WasiTarget,
  signal: AbortSignal | undefined,
): Promise<FixtureSysroot> {
  const recipe = { root, waffle: packageRoot, env: process.env, target };
  const [command, args] = wasiSysrootCommand(recipe);
  const child = await startOwned([command].concat(args), {
    cwd: root,
    env: process.env,
    output: "pipe",
    signal,
    timeoutMs: 600_000,
  }).result;
  if (child.stopped || child.exitCode !== 0)
    throw new Error(`installing the pinned ${target} sysroot failed\n${child.stderr}`);
  return {
    path: realpathSync(wasiBuildConfiguration(recipe).sysroot),
    identity: pinnedSysrootIdentity(target),
  };
}

/** Digests of the files a link read under one owner root, as root-relative sorted paths. */
export function rootInventory(owner: string, paths: readonly string[]): FileDigest[] {
  const boundary = realpathSync(owner);
  const seen = new Set<string>();
  const files: FileDigest[] = [];
  for (const path of paths) {
    const actual = realpathSync(path);
    if (!statSync(actual).isFile()) throw new Error(`fixture input is not a file: ${path}`);
    if (!actual.startsWith(`${boundary}/`))
      throw new Error(`fixture input outside ${boundary}: ${path}`);
    if (seen.has(actual)) continue;
    seen.add(actual);
    files.push({ path: relative(boundary, actual), sha256: digest(readFileSync(actual)) });
  }
  files.sort((left, right) => left.path.localeCompare(right.path, "en"));
  return files;
}

/** The function and memory imports of a linked module, in declaration order. */
function moduleImports(bytes: Uint8Array<ArrayBuffer>): string[] {
  return Array.from(
    WebAssembly.Module.imports(new WebAssembly.Module(bytes)),
    (entry) => `${entry.module}.${entry.name}:${entry.kind}`,
  );
}

/** Fails when a linked fixture's imports differ from its expected list in any way. */
export function assertExactImports(
  label: string,
  bytes: Uint8Array<ArrayBuffer>,
  expected: readonly string[],
): void {
  const actual = moduleImports(bytes);
  if (JSON.stringify(actual) === JSON.stringify(expected)) return;
  throw new Error(
    `${label} imports differ from the expected list\nexpected: ${expected.join(", ")}\nactual: ${actual.join(", ")}`,
  );
}
