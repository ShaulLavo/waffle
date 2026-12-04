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
 * Take `.git/index.lock` as native Git does before a command reads the index it will write
 * (lockfile.c, `hold_lock_file_for_update`), run the command, and give the lock up unless a write
 * already renamed it over the index. Another Git command's lock fails this one before it changes
 * anything.
 */
export async function withIndexLock<T>(context: GitContext, run: () => Promise<T>): Promise<T> {
  const lock = `${context.dir}/.git/index.lock`;
  await createLock(context, lock, new Uint8Array());
  const hold = { held: true };
  context.cache.indexLock = hold;
  try {
    return await run();
  } finally {
    if (hold.held) {
      hold.held = false;
      await context.fs.promises.unlink(lock);
    }
  }
}

/**
 * Put `bytes` in place as the index, or remove the index when there are none, through
 * `index.lock`: the command's own hold when it still has one, else a lock taken now.
 */
export async function replaceIndex(context: GitContext, bytes: Uint8Array | string | undefined) {
  const index = `${context.dir}/.git/index`;
  const lock = `${index}.lock`;
  const { promises } = context.fs;
  const hold = context.cache.indexLock;
  if (hold?.held) {
    hold.held = false;
    await promises.writeFile(lock, bytes ?? new Uint8Array());
  } else await createLock(context, lock, bytes ?? new Uint8Array());
  if (bytes !== undefined) return promises.rename(lock, index);
  if (await exists(context.fs, index)) await promises.unlink(index);
  await promises.unlink(lock);
}

async function createLock(context: GitContext, lock: string, bytes: Uint8Array | string) {
  try {
    await context.fs.promises.writeFile(lock, bytes, { flag: "wx" });
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST")
      throw error;
    throw new GitFailure(
      `Unable to create '${lock}': File exists. Another git process seems to be running in this repository; if not, remove the file and try again.`,
    );
  }
}
