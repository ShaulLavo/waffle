import * as git from "#isomorphic-git";
import { GitIndexManager } from "#isomorphic-git/managers";
import { FileSystem } from "#isomorphic-git/models";
import { GitFailure, output, type GitContext } from "./git-context";
import { nestedHead } from "./git-nested";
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

/** The index's gitlinks: the directories that are submodules' work trees. */
export async function indexGitlinks(context: Pick<GitContext, "fs" | "gitdir" | "cache">) {
  const gitlinks = new Set<string>();
  await GitIndexManager.acquire(
    { fs: new FileSystem(context.fs), gitdir: context.gitdir, cache: context.cache },
    (index) => {
      for (const entry of index.entriesFlat) if (entry.mode === 0o160000) gitlinks.add(entry.path);
    },
  );
  return gitlinks;
}

/**
 * Refuse an index with unmerged entries, as native `refresh_index` does for checkout and stash:
 * each unmerged path is named on stdout (`<path>: needs merge`), then the command fails.
 */
export async function requireMergedIndex(context: GitContext, message: string, status: number) {
  const paths = Array.from((await conflictStatus(context)).keys());
  if (!paths.length) return;
  await output(context, paths.map((path) => `${path}: needs merge\n`).join(""));
  throw new GitFailure(`error: ${message}\n`, status, true);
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
 * handlers meanwhile. A lock another command holds fails before `run` starts. The lock is given
 * up before it is removed, so a signal in between never removes another command's new lock.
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
    context.cache.heldFiles?.delete(lock);
    await releaseLock(context, lock);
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
 * Create `path` empty and exclusively, and hold it in the turn the create returns, with nothing
 * awaited in between, as native's tempfile becomes active once `open` returns. Only a file this
 * process created is ever held, so a signal never removes another command's file of the same
 * name. A signal that ends the process between the create and the hold leaves the file behind,
 * as it can in native.
 */
export async function createHeld(context: GitContext, path: string) {
  await context.fs.promises.writeFile(path, new Uint8Array(), { flag: "wx" });
  context.cache.heldFiles?.add(path);
}

/** Create the empty lock exclusively. A failed create is never ours to remove. */
export async function createLock(context: GitContext, lock: string) {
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

/**
 * How many files `stagePaths` holds between the start of their read and their blob write: up to
 * `STAGE_FILES` files whose sizes sum to at most `STAGE_BYTES`, and a larger file alone. Storing
 * a file holds several copies of its bytes (read, framed, hashed and compressed), so the bound is
 * on bytes; many small files still overlap their filesystem waits. The sizes are the ones `lstat`
 * reported before each read, so the bound is an estimate: a file that grows before it is read
 * can take the total past it. It bounds blob staging only: the status scan before it reads files
 * with upstream's own concurrency.
 */
const STAGE_FILES = 16;
const STAGE_BYTES = 4 << 20;

/**
 * Stage `tracked`, then `created`, from the work tree and remove `removed` from the index in one
 * index write, as native `add` does: every file is read and stored before the index changes, and
 * the tracked files before `add_files` reports anything, so a file that
 * cannot be read fails the command with the index unchanged. Upstream's `add` and `remove`
 * each read and rewrite the whole index, and its `add` reads every file at once. A removal
 * deletes only that exact entry: upstream's `delete` of a path with no entry removes every
 * entry below it, which unstaged a directory that replaced a deleted file.
 */
export async function stagePaths(
  context: GitContext,
  { tracked, created, removed }: StagedPaths,
  /**
   * Runs once the tracked files are stored, before any new file is read, and gives the gitlinks
   * of the new paths that are embedded repositories (`sub/`).
   */
  beforeCreated: () => Promise<readonly StoredBlob[]>,
) {
  if (!tracked.length && !created.length && !removed.length) {
    await beforeCreated();
    return;
  }
  const files = new FileSystem(context.fs);
  const autocrlf = await git.getConfig({ ...context, path: "core.autocrlf" });
  const createdFiles = created.filter((path) => !path.endsWith("/"));
  await GitIndexManager.acquire(
    { fs: files, gitdir: context.gitdir, cache: context.cache },
    async (index) => {
      const stored = await storeBlobs(context, files, tracked, autocrlf);
      const gitlinks = await beforeCreated();
      const blobs = await storeBlobs(context, files, createdFiles, autocrlf);
      // A file a repository replaced is removed, and its gitlink then takes the same name.
      for (const filepath of removed) if (index.has({ filepath })) index.delete({ filepath });
      for (const blob of stored.concat(blobs, gitlinks)) {
        // Native `add_to_index` passes `ADD_CACHE_OK_TO_REPLACE`: the entry replaces the
        // same-stage entries it conflicts with as a file or a directory. Upstream's declared
        // `insert` type predates the patched `replace` option.
        const entry = { ...blob, replace: true };
        index.insert(entry);
      }
    },
  );
}

/**
 * What `add` stages: changed tracked files, then new ones, and the paths it removes. A new path
 * ending in `/` is an embedded repository, which `beforeCreated` stages as a gitlink.
 */
interface StagedPaths {
  readonly tracked: readonly string[];
  readonly created: readonly string[];
  readonly removed: readonly string[];
}

/**
 * Native `index_path` for an embedded repository (object-file.c): the gitlink entry for `path`,
 * without its trailing `/`, naming the commit its HEAD resolves to (`nestedHead`), with the
 * directory's own stats, as native `fill_stat_cache_info` records them. None without a commit.
 */
export async function gitlink(context: GitContext, path: string): Promise<StoredBlob | undefined> {
  const dir = `${context.dir}/${path}`;
  const oid = await nestedHead(context.fs, dir);
  if (oid === undefined) return undefined;
  const stats = await new FileSystem(context.fs).lstat(dir);
  const entry: GitStat = Object.assign(Object.create(stats) as GitStat, { mode: 0o160000 });
  return { filepath: path, stats: entry, oid };
}

export interface StoredBlob {
  readonly filepath: string;
  readonly stats: GitStat;
  readonly oid: string;
}

/**
 * Store every path within the `STAGE_FILES` and `STAGE_BYTES` bound. Files are read
 * concurrently, but their blobs are written one at a time in staging order, as native `add`
 * writes them, so a failure leaves no blob of a later path and one command writes each object
 * once: a later file with the same content finds it written. The first failure in staging order,
 * of a `lstat`, a read or a blob write, stops new work and is thrown once the work already
 * started settles, so no blob is written after the command gives up its lock.
 */
async function storeBlobs(
  context: GitContext,
  files: FileSystem,
  paths: readonly string[],
  autocrlf: unknown,
) {
  const stored: StoredBlob[] = [];
  const running = new Set<Promise<void>>();
  let bytes = 0;
  let failure: { error: unknown; at: number } | undefined;
  const fail = (error: unknown, at: number) => {
    if (!failure || at < failure.at) failure = { error, at };
  };
  let written: Promise<void> = Promise.resolve();
  for (const [at, filepath] of paths.entries()) {
    const stats = await workTreeStats(context, files, filepath).catch((error: unknown) => fail(error, at));
    if (!stats) break;
    while (running.size >= STAGE_FILES || (running.size && bytes + stats.size > STAGE_BYTES))
      await Promise.race(running);
    if (failure) break;
    bytes += stats.size;
    const read = readBlob(context, files, filepath, stats, autocrlf);
    const previous = written;
    const write = async () => {
      const blob = await read;
      await previous;
      // A failure earlier in staging order means native never reaches this file.
      if (failure && failure.at < at) return;
      stored.push({ filepath, stats, oid: await git.writeBlob({ ...context, blob }) });
    };
    const job: Promise<void> = write()
      .catch((error: unknown) => fail(error, at))
      .finally(() => {
        bytes -= stats.size;
        running.delete(job);
      });
    written = job;
    running.add(job);
  }
  await Promise.all(running);
  if (failure) throw failure.error;
  return stored;
}

async function workTreeStats(context: GitContext, files: FileSystem, filepath: string) {
  const stats = await files.lstat(`${context.dir}/${filepath}`);
  if (!stats) throw new git.Errors.NotFoundError(filepath);
  return stats;
}

/**
 * The bytes of one work-tree file, or a symbolic link's target, as upstream `addToIndex`
 * (isomorphic-git 1.44.5, `src/commands/add.js`) reads them for its blob: through
 * `FileSystem#read` with `core.autocrlf`, or `readlink`.
 */
async function readBlob(
  context: GitContext,
  files: FileSystem,
  filepath: string,
  stats: GitStat,
  autocrlf: unknown,
) {
  const path = `${context.dir}/${filepath}`;
  // Stored, so `core.safecrlf` refuses what it would; `add` already printed the warnings.
  const blob = stats.isSymbolicLink()
    ? await files.readlink(path)
    : await files.read(path, { autocrlf, waffleWrite: "checked" });
  // Read without an encoding, the file comes back as bytes.
  if (!blob || typeof blob === "string") throw new git.Errors.NotFoundError(filepath);
  return blob;
}
