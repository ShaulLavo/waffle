import { GitIndexManager } from "isomorphic-git/managers";
import { FileSystem } from "isomorphic-git/models";
import { exists, GitFailure, type GitContext } from "./git-context";

/** Read upstream's parsed conflict stages rather than infer them from worktree text. */
export async function conflictStatus(context: Pick<GitContext, "fs" | "dir" | "cache">) {
  const result = new Map<string, string>();
  await GitIndexManager.acquire(
    { fs: new FileSystem(context.fs), gitdir: `${context.dir}/.git`, cache: context.cache },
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
 * The metadata directory upstream writes the index in: `.git`, or the directory a `.git` file
 * names, read as upstream's `discoverGitdir` reads it, so the lock sits beside that index.
 */
export async function indexGitdir(context: Pick<GitContext, "fs" | "dir">): Promise<string> {
  const dotgit = `${context.dir}/.git`;
  const stats = await context.fs.promises.stat(dotgit).catch(() => undefined);
  if (!stats?.isFile()) return dotgit;
  const contents = await context.fs.promises.readFile(dotgit, "utf8");
  const text = typeof contents === "string" ? contents : new TextDecoder().decode(contents);
  const path = text.trimEnd().slice("gitdir: ".length);
  return path.startsWith("/") ? path : `${context.dir}/${path}`;
}

/**
 * The lock and temporary files this process has created and not yet renamed into place or
 * removed. Like native `tempfile.c`, the CLI removes them when a signal ends the process, so an
 * interrupted command does not leave `index.lock` blocking every later one.
 */
export const heldFiles = new Set<string>();

/**
 * Take `index.lock` as native Git does before a command reads the index it will write
 * (lockfile.c, `hold_lock_file_for_update`), run the command, and give the lock up when it ends,
 * however it ends. Every index write in between keeps the lock (see `writeIndexLocked` in
 * `scripts/patch-git-source.ts`), so no other Git command writes the index meanwhile. Another
 * Git command's lock fails this one before it changes anything.
 */
export async function withIndexLock<T>(context: GitContext, run: () => Promise<T>): Promise<T> {
  const lock = `${await indexGitdir(context)}/index.lock`;
  await createLock(context, lock);
  context.cache.heldFiles?.add(lock);
  const hold = { held: true };
  context.cache.indexLock = hold;
  try {
    return await run();
  } finally {
    hold.held = false;
    // As native rollback does, a lock that is already gone is not an error.
    await context.fs.promises.unlink(lock).catch(ignoreMissing);
    context.cache.heldFiles?.delete(lock);
  }
}

function ignoreMissing(error: unknown) {
  if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT")
    throw error;
}

/**
 * Put `bytes` in place as the index, or remove the index when there are none, under the
 * command's lock: through a temporary file renamed over the index, which keeps the lock held.
 */
export async function replaceIndex(context: GitContext, bytes: Uint8Array | string | undefined) {
  if (!context.cache.indexLock?.held) throw new Error("replaceIndex needs the command's index lock");
  const index = `${await indexGitdir(context)}/index`;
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
    { fs: new FileSystem(context.fs), gitdir: await indexGitdir(context), cache: context.cache },
    (index) => {
      for (const entry of index.entriesFlat) if (paths.has(entry.path)) entry.size = 0;
      index._dirty = true;
    },
  );
}
