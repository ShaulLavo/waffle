import * as git from "#isomorphic-git";
import { GitIndexManager } from "#isomorphic-git/managers";
import { FileSystem } from "#isomorphic-git/models";
import { exists, GitFailure, type GitContext } from "./git-context";
import type { GitStat } from "./git-types";

/** Read upstream's parsed conflict stages rather than infer them from worktree text. */
export async function conflictStatus(context: Pick<GitContext, "fs" | "gitdir" | "cache">) {
  const result = new Map<string, string>();
  await GitIndexManager.acquire(
    { fs: new FileSystem(context.fs), gitdir: context.gitdir, cache: context.cache },
    (index) => {
      for (const entry of index.entries) addConflict(result, entry);
    },
  );
  return result;
}

function addConflict(result: Map<string, string>, entry: unknown) {
  if (!entry || typeof entry !== "object" || !("path" in entry) || !("stages" in entry))
    throw new Error("Invalid upstream index entry");
  if (typeof entry.path !== "string" || !Array.isArray(entry.stages))
    throw new Error("Invalid upstream index stages");
  const stages = entry.stages;
  if (stages[0]) return;
  const mask = (stages[1] ? 1 : 0) | (stages[2] ? 2 : 0) | (stages[3] ? 4 : 0);
  const status = ["", "DD", "AU", "UD", "UA", "DU", "AA", "UU"][mask];
  if (!status) throw new Error("Invalid upstream conflict stages");
  result.set(entry.path, status);
}

/**
 * The lock and temporary files this process has created and not yet renamed into place or
 * removed. Like native `tempfile.c`, the CLI removes them when a signal ends the process, so an
 * interrupted command does not leave `index.lock` blocking every later one.
 */
export const heldFiles = new (class HeldFiles extends Set<string> {
  /** Runs once, before the first file is held: the CLI installs its signal handlers here. */
  firstHold?: () => void;

  override add(path: string) {
    const first = this.firstHold;
    this.firstHold = undefined;
    first?.();
    return super.add(path);
  }
})();

/**
 * Take `index.lock` as native Git does before a command reads the index it will write
 * (lockfile.c, `hold_lock_file_for_update`), run the command, and give the lock up when it ends,
 * however it ends. Every index write in between keeps the lock (see `writeIndexLocked` in
 * `scripts/patch-git-source.ts`), so no other Git command writes the index meanwhile. Another
 * Git command's lock fails this one before it changes anything.
 */
export async function withIndexLock<T>(context: GitContext, run: () => Promise<T>): Promise<T> {
  const lock = `${context.gitdir}/index.lock`;
  await createLock(context, lock);
  context.cache.heldFiles?.add(lock);
  const hold = { held: true };
  context.cache.indexLock = hold;
  try {
    return await run();
  } finally {
    hold.held = false;
    await releaseLock(context, lock);
    context.cache.heldFiles?.delete(lock);
  }
}

/**
 * Remove the command's lock as native `rollback_lock_file` does through `unlink_or_warn`: a lock
 * that is already gone is not an error, and any other failure only warns, so it never replaces
 * the result of a command whose index write already landed.
 */
async function releaseLock(context: GitContext, lock: string) {
  try {
    await context.fs.promises.unlink(lock);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
    const reason = error instanceof Error ? error.message : String(error);
    await warn(context, `warning: unable to unlink '${lock}': ${reason}\n`);
  }
}

/** A warning that cannot be written is dropped; it never changes the command's result. */
async function warn(context: GitContext, text: string) {
  try {
    await context.invocation.stderr(new TextEncoder().encode(text));
  } catch {
    // Native `warning()` ignores a failed write to stderr too.
  }
}

/**
 * Put `bytes` in place as the index, or remove the index when there are none, under the
 * command's lock: through a temporary file renamed over the index, which keeps the lock held.
 */
export async function replaceIndex(context: GitContext, bytes: Uint8Array | string | undefined) {
  if (!context.cache.indexLock?.held) throw new Error("replaceIndex needs the command's index lock");
  const index = `${context.gitdir}/index`;
  const { promises } = context.fs;
  if (bytes === undefined) {
    if (await exists(context.fs, index)) await promises.unlink(index);
    return;
  }
  const temporary = `${index}.waffle-new`;
  context.cache.heldFiles?.add(temporary);
  let renamed = false;
  try {
    await promises.writeFile(temporary, bytes);
    await promises.rename(temporary, index);
    renamed = true;
  } finally {
    if (!renamed) await promises.unlink(temporary).catch(() => undefined);
    context.cache.heldFiles?.delete(temporary);
  }
}

/** Create the empty lock exclusively. A failed create is never ours to remove. */
async function createLock(context: GitContext, lock: string) {
  try {
    await context.fs.promises.writeFile(lock, new Uint8Array(), { flag: "wx" });
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST")
      throw error;
    throw new GitFailure(
      `Unable to create '${lock}': File exists. Another git process seems to be running in this repository; if not, remove the file and try again.`,
    );
  }
}

/**
 * Record size 0 for `paths` in the index, as native Git smudges an entry it cannot vouch for:
 * the next reader compares those files by content instead of trusting their stats.
 */
export async function smudgeEntries(
  context: GitContext,
  paths: ReadonlySet<string>,
) {
  if (!paths.size) return;
  await GitIndexManager.acquire(
    { fs: new FileSystem(context.fs), gitdir: context.gitdir, cache: context.cache },
    (index) => {
      for (const entry of index.entriesFlat) if (paths.has(entry.path)) entry.size = 0;
      index._dirty = true;
    },
  );
}

/**
 * How much `stagePaths` reads and stores at once: up to `STAGE_FILES` files whose sizes sum to at
 * most `STAGE_BYTES`, and a larger file alone. Storing a file holds several copies of its bytes
 * (read, framed, hashed and compressed), so the bound is on bytes; many small files still
 * overlap their filesystem waits.
 */
const STAGE_FILES = 16;
const STAGE_BYTES = 4 << 20;

/**
 * Stage `added` from the work tree and remove `removed` from the index in one index write, as
 * native `add` does: every file is read and stored before the index changes, so a file that
 * cannot be read fails the command with the index unchanged. Upstream's `add` and `remove`
 * each read and rewrite the whole index, and its `add` reads every file at once. A removal
 * deletes only that exact entry: upstream's `delete` of a path with no entry removes every
 * entry below it, which unstaged a directory that replaced a deleted file.
 */
export async function stagePaths(
  context: GitContext,
  added: readonly string[],
  removed: readonly string[],
) {
  const files = new FileSystem(context.fs);
  const autocrlf = await git.getConfig({ ...context, path: "core.autocrlf" });
  await GitIndexManager.acquire(
    { fs: files, gitdir: context.gitdir, cache: context.cache },
    async (index) => {
      for (const blob of await storeBlobs(context, files, added, autocrlf)) index.insert(blob);
      for (const filepath of removed) if (index.has({ filepath })) index.delete({ filepath });
    },
  );
}

interface StoredBlob {
  readonly filepath: string;
  readonly stats: GitStat;
  readonly oid: string;
}

/** Store every path within the `STAGE_FILES` and `STAGE_BYTES` bound. The first failure stops
 * new work and is thrown once the work already started settles. */
async function storeBlobs(
  context: GitContext,
  files: FileSystem,
  paths: readonly string[],
  autocrlf: unknown,
) {
  const stored: StoredBlob[] = [];
  const running = new Set<Promise<void>>();
  let bytes = 0;
  let failure: { error: unknown } | undefined;
  for (const filepath of paths) {
    const path = `${context.dir}/${filepath}`;
    const stats = await files.lstat(path);
    if (!stats) throw new git.Errors.NotFoundError(filepath);
    while (running.size >= STAGE_FILES || (running.size && bytes + stats.size > STAGE_BYTES))
      await Promise.race(running);
    if (failure) break;
    bytes += stats.size;
    const job: Promise<void> = storeBlob(context, files, filepath, stats, autocrlf)
      .then((blob) => void stored.push(blob))
      .catch((error: unknown) => void (failure ??= { error }))
      .finally(() => {
        bytes -= stats.size;
        running.delete(job);
      });
    running.add(job);
  }
  await Promise.all(running);
  if (failure) throw failure.error;
  return stored;
}

/** Store one work-tree file or symbolic link as a blob, with the stats the index records. */
async function storeBlob(
  context: GitContext,
  files: FileSystem,
  filepath: string,
  stats: GitStat,
  autocrlf: unknown,
): Promise<StoredBlob> {
  const path = `${context.dir}/${filepath}`;
  const blob = stats.isSymbolicLink() ? await files.readlink(path) : await files.read(path, { autocrlf });
  // Read without an encoding, the file comes back as bytes.
  if (!blob || typeof blob === "string") throw new git.Errors.NotFoundError(filepath);
  return { filepath, stats, oid: await git.writeBlob({ ...context, blob }) };
}
