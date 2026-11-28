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
const READ_CHUNK_BYTES = 64 * 1024;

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
  // Order after queued page writes, then use a private connection for exclusive creation.
  await runtime.filesystem.resolvePath("/");
  const filesystem = new FilesystemClient(runtime.filesystem.fork());
  let owned: number | undefined;
  try {
    await filesystem.asyncCall("mkdirp", [path.slice(0, path.lastIndexOf("/")) || "/"]);
    owned = await createOrAdoptScript(filesystem, path, bytes);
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

async function createOrAdoptScript(
  filesystem: FilesystemClient,
  path: string,
  bytes: Uint8Array,
): Promise<number | undefined> {
  try {
    await filesystem.asyncCall("writeFile", [path, false, true], bytes);
    const created = await resolveDirectFile(filesystem, path);
    if (!created) throw new GitProgramConflictError(path);
    await setExecutableMode(filesystem, created.handle, GIT_SCRIPT_MODE);
    return created.ino;
  } catch (error) {
    if (!(error instanceof FilesystemError) || error.errno !== 20) throw error;
    // An identical script from an earlier install may be reused, but is not owned for deletion.
    // Pre-K1 installs wrote mode 0600; grant execute permission on the verified identical inode.
    const existing = await resolveDirectFile(filesystem, path);
    if (!existing || existing.size !== bytes.byteLength) throw new GitProgramConflictError(path);
    const content = await readPinnedFile(filesystem, existing.handle, existing.size);
    if (!sameBytes(content, bytes)) throw new GitProgramConflictError(path);
    if (existing.mode !== undefined && (existing.mode & 0o100) === 0)
      await setExecutableMode(filesystem, existing.handle, (existing.mode | 0o100) & 0o777);
    return undefined;
  }
}

async function resolveDirectFile(
  filesystem: FilesystemClient,
  path: string,
): Promise<{ readonly handle: number; readonly ino: number; readonly size: number; readonly mode?: number } | undefined> {
  const root = (await filesystem.asyncCall("preopen", ["/"])) as number;
  const resolved = (await filesystem.asyncCall("resolve", [root, path.slice(1), false])) as
    | { node?: number }
    | number;
  if (typeof resolved === "number" || resolved.node === undefined) return undefined;
  const stat = (await filesystem.asyncCall("stat", [resolved.node])) as {
    kind: string;
    ino: number;
    size: number;
    mode?: number;
  };
  if (stat.kind !== "file") return undefined;
  return { handle: resolved.node, ino: stat.ino, size: stat.size, mode: stat.mode };
}

async function readPinnedFile(
  filesystem: FilesystemClient,
  handle: number,
  size: number,
): Promise<Uint8Array> {
  const output = new Uint8Array(size);
  let offset = 0;
  while (offset < size) {
    const length = Math.min(READ_CHUNK_BYTES, size - offset);
    const chunk = (await filesystem.asyncCall("read", [handle, length, offset])) as Uint8Array;
    if (!chunk.byteLength) break;
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return offset === size ? output : output.subarray(0, offset);
}

async function setExecutableMode(
  filesystem: FilesystemClient,
  handle: number,
  mode: number,
): Promise<void> {
  const errno = (await filesystem.asyncCall("setMode", [handle, mode])) as number;
  if (errno) throw new FilesystemError(errno, `setMode failed: errno ${errno}`);
}

/** Lookup does not follow a final symlink: only the created regular file, unchanged, is removed.
 * Replacement symlinks, directories and files (even with identical bytes) are the caller's. */
async function removeOwned(runtime: Runtime, path: string, ino: number, bytes: Uint8Array) {
  if (runtime.disposed) return;
  const entry = await runtime.filesystem.lookup(path);
  if (entry?.kind !== "file" || entry.ino !== ino) return;
  if (!sameBytes(await runtime.filesystem.readFile(path), bytes)) return;
  await runtime.filesystem.remove(path);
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
