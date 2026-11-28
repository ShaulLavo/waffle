import { defineProgramPackage } from "@waffle-os/runtime/programs/catalog";
import type { Runtime } from "@waffle-os/runtime";
import { FilesystemClient } from "@waffle-os/runtime/fs/client";
import { FilesystemError } from "@waffle-os/runtime/fs/protocol";

/** Bundler-visible URL for the prepared CLI script. */
export const GIT_CLI_URL = new URL("../dist/git-cli.js", import.meta.url);

export interface GitProgramOptions {
  /** The bundled `dist/git-cli.js` text. Callers fetch it from the package asset URL. */
  readonly source: string;
  /** A registered JavaScript interpreter on this Runtime, for example bun-wasm's `/bin/bun`. */
  readonly interpreter?: string;
  /** Absolute canonical program path. */
  readonly path?: string;
}

export interface GitProgramInstallation {
  readonly path: string;
  /** Remove the script only while it still holds the bytes this installation wrote. */
  dispose(): Promise<void>;
}

export class GitProgramConflictError extends Error {
  readonly code = "GIT_PROGRAM_CONFLICT";
  readonly path: string;
  constructor(path: string) {
    super(`Cannot install git: a different filesystem entry already exists at ${path}`);
    this.path = path;
    this.name = "GitProgramConflictError";
  }
}

const GIT_SCRIPT_MODE = 0o755;
const CHUNK_BYTES = 64 * 1024;
const MAX_ADOPT_RETRIES = 4;

const sameBytes = (left: Uint8Array | undefined, right: Uint8Array) =>
  left !== undefined &&
  left.length === right.length &&
  left.every((byte, index) => byte === right[index]);

/** Install `git` as an interpreter script on the Runtime's filesystem.
 * Waffle's shebang admission runs it with the caller's interpreter; no executable is registered here.
 */
export async function installGitProgram(
  runtime: Runtime,
  options: GitProgramOptions,
): Promise<GitProgramInstallation> {
  if (runtime.disposed) throw new Error("Runtime is disposed");
  const path = options.path ?? "/usr/bin/git";
  const interpreter = options.interpreter ?? "/bin/bun";
  for (const name of [path, interpreter]) {
    if (
      !name.startsWith("/") ||
      name
        .slice(1)
        .split("/")
        .some((part) => !part || part === "." || part === "..")
    )
      throw new TypeError(`Path must be absolute and canonical: ${name}`);
  }
  const bytes = new TextEncoder().encode(`#!${interpreter}\n${options.source}`);
  const slash = path.lastIndexOf("/");
  const parent = path.slice(0, slash) || "/";
  const name = path.slice(slash + 1);
  // Order after queued page writes, then use a private connection for atomic publish/adoption.
  await runtime.filesystem.resolvePath("/");
  const filesystem = new FilesystemClient(runtime.filesystem.fork());
  let owned: number | undefined;
  try {
    await filesystem.asyncCall("mkdirp", [parent]);
    const dir = (await filesystem.asyncCall("preopen", [parent])) as number;
    owned = await createOrAdoptScript(filesystem, dir, name, path, bytes);
  } finally {
    filesystem.dispose();
  }
  let disposal: Promise<void> | undefined;
  return {
    path,
    dispose() {
      disposal ??=
        owned === undefined ? Promise.resolve() : removeOwned(runtime, path, owned, bytes);
      return disposal;
    },
  };
}

interface ResolvedEntryRef {
  readonly parent?: number;
  readonly node?: number;
  readonly name: string;
  readonly trailingSlash?: boolean;
  readonly terminalDot?: boolean;
}

interface FileStatInfo {
  readonly kind: string;
  readonly ino: number;
  readonly size: number;
  readonly mode?: number;
}

interface FileIdentityInfo {
  readonly id: bigint;
  readonly version: bigint;
}

async function resolveChild(
  filesystem: FilesystemClient,
  dir: number,
  name: string,
): Promise<ResolvedEntryRef | undefined> {
  const resolved = (await filesystem.asyncCall("resolve", [dir, name, false])) as
    | ResolvedEntryRef
    | number;
  return typeof resolved === "number" ? undefined : resolved;
}

async function createOrAdoptScript(
  filesystem: FilesystemClient,
  dir: number,
  name: string,
  path: string,
  bytes: Uint8Array,
): Promise<number | undefined> {
  const existing = await resolveChild(filesystem, dir, name);
  if (existing?.node !== undefined) return adoptExistingScript(filesystem, dir, name, path, bytes);
  const created = await stageAndLinkScript(filesystem, dir, name, bytes);
  if (created !== undefined) return created;
  return adoptExistingScript(filesystem, dir, name, path, bytes);
}

/** Stage bytes and mode 0755 on a private handle first, then atomically hardlink into place.
 * Never re-resolves the target path for chmod or ownership. */
async function stageAndLinkScript(
  filesystem: FilesystemClient,
  dir: number,
  name: string,
  bytes: Uint8Array,
): Promise<number | undefined> {
  const stageName = `.git-install-${crypto.randomUUID()}`;
  const stageSlot = await resolveChild(filesystem, dir, stageName);
  if (!stageSlot || stageSlot.node !== undefined)
    throw new FilesystemError(20, `staging path already exists: ${stageName}`);
  const created = (await filesystem.asyncCall("create", [stageSlot, "file", true])) as
    | number
    | { error: number };
  if (typeof created !== "number") throw new FilesystemError(created.error);
  const stageHandle = created;
  try {
    await writePinnedFile(filesystem, stageHandle, bytes);
    const modeErrno = (await filesystem.asyncCall("setMode", [
      stageHandle,
      GIT_SCRIPT_MODE,
    ])) as number;
    if (modeErrno) throw new FilesystemError(modeErrno, `setMode failed: errno ${modeErrno}`);
    const stat = (await filesystem.asyncCall("stat", [stageHandle])) as FileStatInfo;
    const stageRef = await resolveChild(filesystem, dir, stageName);
    const targetRef = await resolveChild(filesystem, dir, name);
    if (!stageRef || stageRef.node !== stageHandle)
      throw new FilesystemError(44, `staged script disappeared: ${stageName}`);
    if (!targetRef) throw new FilesystemError(44, `target directory unavailable for ${name}`);
    if (targetRef.node !== undefined) return undefined;
    let linkErrno: number;
    try {
      linkErrno = (await filesystem.asyncCall("link", [stageRef, targetRef])) as number;
    } catch (error) {
      if (error instanceof FilesystemError && error.errno === 20) return undefined;
      throw error;
    }
    if (linkErrno === 20) return undefined;
    if (linkErrno) throw new FilesystemError(linkErrno, `link failed: errno ${linkErrno}`);
    return stat.ino;
  } finally {
    const stageRef = await resolveChild(filesystem, dir, stageName).catch(() => undefined);
    if (stageRef?.node === stageHandle) {
      await filesystem.asyncCall("removePath", [stageRef, false]).catch(() => undefined);
    }
  }
}

/** Adopt an identical existing script without taking deletion ownership.
 * Any pre-K1 mode upgrade is conditioned on the exact verified inode content revision. */
async function adoptExistingScript(
  filesystem: FilesystemClient,
  dir: number,
  name: string,
  path: string,
  bytes: Uint8Array,
): Promise<undefined> {
  for (let attempt = 0; attempt < MAX_ADOPT_RETRIES; attempt++) {
    const target = await resolveChild(filesystem, dir, name);
    if (target?.node === undefined) throw new GitProgramConflictError(path);
    const handle = target.node;
    const stat = (await filesystem.asyncCall("stat", [handle])) as FileStatInfo;
    if (stat.kind !== "file" || stat.size !== bytes.byteLength)
      throw new GitProgramConflictError(path);
    const before = (await filesystem.asyncCall("fileIdentity", [handle])) as FileIdentityInfo;
    const content = await readPinnedFile(filesystem, handle, stat.size);
    if (!sameBytes(content, bytes)) throw new GitProgramConflictError(path);
    const after = (await filesystem.asyncCall("fileIdentity", [handle])) as FileIdentityInfo;
    if (after.id !== before.id || after.version !== before.version) continue;
    if (stat.mode !== undefined && (stat.mode & 0o100) !== 0) return undefined;
    const nextMode = ((stat.mode ?? 0o600) | 0o100) & 0o777;
    const upgraded = await setExecutableModeIfVersion(filesystem, handle, nextMode, before.version);
    if (upgraded) return undefined;
  }
  throw new GitProgramConflictError(path);
}

async function writePinnedFile(
  filesystem: FilesystemClient,
  handle: number,
  bytes: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + CHUNK_BYTES));
    const written = (await filesystem.asyncCall("write", [handle, offset], slice)) as number;
    if (written <= 0) throw new FilesystemError(29, "short write while staging git script");
    offset += written;
  }
}

async function readPinnedFile(
  filesystem: FilesystemClient,
  handle: number,
  size: number,
): Promise<Uint8Array> {
  const output = new Uint8Array(size);
  let offset = 0;
  while (offset < size) {
    const length = Math.min(CHUNK_BYTES, size - offset);
    const chunk = (await filesystem.asyncCall("read", [handle, length, offset])) as Uint8Array;
    if (!chunk.byteLength) break;
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return offset === size ? output : output.subarray(0, offset);
}

async function setExecutableModeIfVersion(
  filesystem: FilesystemClient,
  handle: number,
  mode: number,
  expectedVersion: bigint,
): Promise<boolean> {
  try {
    const errno = (await filesystem.asyncCall("setModeIfVersion", [
      handle,
      mode,
      expectedVersion,
    ])) as number;
    if (errno === 6) return false;
    if (errno) throw new FilesystemError(errno, `setModeIfVersion failed: errno ${errno}`);
    return true;
  } catch (error) {
    if (error instanceof FilesystemError && error.errno === 6) return false;
    throw error;
  }
}

/** Lookup does not follow a final symlink: only the created regular file, unchanged, is removed.
 * Replacement symlinks, directories and files (even with identical bytes) are the caller's. */
async function removeOwned(runtime: Runtime, path: string, ino: number, bytes: Uint8Array) {
  if (runtime.disposed) return;
  const entry = await runtime.filesystem.lookup(path);
  if (entry?.kind !== "file" || entry.ino !== ino) return;
  await runtime.filesystem.remove(path, { ifContent: bytes });
}

/** A script package borrows an explicitly registered interpreter. It never installs one. */
export function createGitPackage(options: {
  readonly interpreter: string;
  readonly source?: () => Promise<string>;
}) {
  return defineProgramPackage({
    name: "git",
    programs: [
      {
        path: "/usr/bin/git",
        aliases: ["/bin/git"],
        script: { interpreter: options.interpreter, source: options.source ?? gitSource },
      },
    ],
  });
}

async function gitSource(): Promise<string> {
  const response = await fetch(GIT_CLI_URL);
  if (!response.ok) throw new Error(`Git script fetch failed: ${response.status}`);
  return response.text();
}
