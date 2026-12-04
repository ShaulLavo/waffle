import * as git from "#isomorphic-git";
import { GitIndexManager } from "#isomorphic-git/managers";
import { FileSystem } from "#isomorphic-git/models";
import type { GitContext } from "./git-context";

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
 * Record size 0 for `paths` in the index, as native Git smudges an entry it cannot vouch for:
 * the next reader compares those files by content instead of trusting their stats.
 */
export async function smudgeEntries(
  context: Pick<GitContext, "fs" | "gitdir" | "cache">,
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

/** How many files `stagePaths` reads and stores at once: enough to overlap filesystem waits,
 * few enough that the bytes in flight stay small. */
const STAGE_READS = 16;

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
      const blobs = await mapBounded(added, STAGE_READS, (filepath) =>
        storeBlob(context, files, filepath, autocrlf),
      );
      for (const blob of blobs) index.insert(blob);
      for (const filepath of removed) if (index.has({ filepath })) index.delete({ filepath });
    },
  );
}

/** Store one work-tree file or symbolic link as a blob, with the stats the index records. */
async function storeBlob(context: GitContext, files: FileSystem, filepath: string, autocrlf: unknown) {
  const path = `${context.dir}/${filepath}`;
  const stats = await files.lstat(path);
  if (!stats) throw new git.Errors.NotFoundError(filepath);
  const blob = stats.isSymbolicLink() ? await files.readlink(path) : await files.read(path, { autocrlf });
  // Read without an encoding, the file comes back as bytes.
  if (!blob || typeof blob === "string") throw new git.Errors.NotFoundError(filepath);
  return { filepath, stats, oid: await git.writeBlob({ ...context, blob }) };
}

/** `work` over `items`, at most `limit` at once, in order. The first failure stops new work and
 * is thrown once the work already started settles. */
async function mapBounded<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>) {
  const results: R[] = [];
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await work(items[index]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  const rejected = (await Promise.allSettled(workers)).find((result) => result.status === "rejected");
  if (rejected) throw rejected.reason;
  return results;
}
