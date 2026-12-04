import { GitIndexManager } from "#isomorphic-git/managers";
import { FileSystem } from "#isomorphic-git/models";
import { GitFailure, type GitContext } from "./git-context";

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
  return withLockFile(context, `${context.gitdir}/index.lock`, async () => {
    const hold = { held: true };
    context.cache.indexLock = hold;
    try {
      return await run();
    } finally {
      hold.held = false;
    }
  });
}

/**
 * Hold one lock file, as native `hold_lock_file_for_update` and `rollback_lock_file` do: created
 * exclusively before `run`, removed after it however it ends, and removed by the CLI's signal
 * handlers meanwhile. A lock another command holds fails before `run` starts.
 */
export async function withLockFile<T>(
  context: GitContext,
  lock: string,
  run: () => Promise<T>,
): Promise<T> {
  await createLock(context, lock);
  try {
    return await run();
  } finally {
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
export async function warn(context: GitContext, text: string) {
  try {
    await context.invocation.stderr(new TextEncoder().encode(text));
  } catch {
    // Native `warning()` ignores a failed write to stderr too.
  }
}

/**
 * Create `path` empty and exclusively, held from before the create, so a signal that arrives
 * while the create is still finishing removes it. Native's tempfile is active as soon as `open`
 * returns; a filesystem adapter may do more work before its promise settles. A file already
 * there belongs to another command, so it is refused before it is ever held; only a create that
 * loses a race with a new holder is refused while held, and it is dropped at once.
 */
export async function createHeld(context: GitContext, path: string) {
  if (await present(context, path))
    throw Object.assign(new Error(`EEXIST: file already exists, open '${path}'`), { code: "EEXIST" });
  const held = context.cache.heldFiles;
  held?.add(path);
  try {
    await context.fs.promises.writeFile(path, new Uint8Array(), { flag: "wx" });
  } catch (error) {
    held?.delete(path);
    throw error;
  }
}

/** Whether `path` exists as `lstat` sees it, as `O_EXCL` does: a dangling link counts. */
async function present(context: GitContext, path: string) {
  try {
    await context.fs.promises.lstat(path);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}

/** Create the empty lock exclusively. A failed create is never ours to remove. */
async function createLock(context: GitContext, lock: string) {
  try {
    await createHeld(context, lock);
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST")
      throw error;
    throw new GitFailure(
      `Unable to create '${lock}': File exists. Another git process seems to be running in this repository; if not, remove the file and try again.`,
    );
  }
}
