import * as git from "#isomorphic-git";
import { GitIndexManager } from "#isomorphic-git/managers";
import { FileSystem } from "#isomorphic-git/models";
import {
  arity,
  exists,
  GitFailure,
  identity,
  options,
  output,
  text,
  type GitContext,
} from "./git-context";
import { trustsExecutableBit } from "./git-convert";
import { requireMergedIndex, withIndexLock } from "./git-index";
import { removeBranchState } from "./git-merge";
import { requireNewPaths, requireSafeNames } from "./git-names";
import {
  deleteHeldRef,
  deleteRef,
  exactRef,
  lockRef,
  recordOrigHead,
  RefLockFailure,
  withRefLock,
} from "./git-refs";
import { checkoutWorktree, removeEmptiedDirectories } from "./git-worktree";

export async function gitStash(context: GitContext, args: readonly string[]) {
  const parsed = options(
    args,
    ["--index", "-u", "--include-untracked"],
    ["-m", "--message", "--format"],
  );
  const op = parsed.paths[0] ?? "push";
  if (parsed.flags.has("--index") && op !== "apply" && op !== "pop")
    throw new GitFailure("--index requires stash apply or pop", 129);
  if (parsed.named.has("--format") && op !== "list")
    throw new GitFailure("--format requires stash list", 129);
  if (
    (parsed.named.has("-m") ||
      parsed.named.has("--message") ||
      parsed.flags.has("-u") ||
      parsed.flags.has("--include-untracked")) &&
    op !== "push"
  )
    throw new GitFailure("message and untracked options require stash push", 129);
  if (op === "list") return list(context, parsed);
  if (!["push", "apply", "pop", "drop", "clear"].includes(op))
    throw new GitFailure(`unsupported stash operation '${op}'`, 129);
  arity(parsed.paths, 0, op === "push" || op === "clear" ? 1 : 2);
  // Native maps a failed subcommand to 128, but a push it assumed (`git stash`, `git stash -m x`)
  // to 1.
  const failure = parsed.paths[0] === undefined ? 1 : 128;
  if (op === "push") return withIndexLock(context, () => push(context, parsed, failure));
  if (op === "clear") return clearStash(context);
  const selected = selector(parsed.paths[1]);
  if (op === "drop") return dropStash(context, selected);
  return withIndexLock(context, async () => {
    const oid = (await stashEntries(context))[selected.index]?.oid;
    if (oid === undefined) throw noEntry();
    const applied = applyStash(context, oid, parsed.flags.has("--index"));
    if (op === "apply") return applied;
    // Native `pop` keeps the entry when the apply fails, and says so on stdout.
    await applied.catch(async (error: unknown) => {
      await output(context, "The stash entry is kept in case you need it again.\n");
      throw error;
    });
    await dropStash(context, selected, oid);
  });
}

/** A stash entry as the command named it: its position, and the revision native's messages
 * show, `refs/stash@{<n>}` unless the user wrote `stash@{<n>}`. */
interface Selected {
  readonly index: number;
  readonly revision: string;
}

function selector(value?: string): Selected {
  const index = stashIndex(value);
  return { index, revision: value?.startsWith("stash@") ? value : `refs/stash@{${index}}` };
}

function noEntry() {
  return new GitFailure("no stash entry found", 1);
}

function stashIndex(value?: string) {
  if (value === undefined) return 0;
  const match = /^(?:stash@\{(\d+)\}|(\d+))$/.exec(value);
  const index = match ? Number(match[1] ?? match[2]) : NaN;
  if (!Number.isSafeInteger(index)) throw new GitFailure("invalid stash reference", 129);
  return index;
}

async function list(context: GitContext, parsed: ReturnType<typeof options>) {
  arity(parsed.paths, 1);
  const format = parsed.named.get("--format");
  if (format && format !== "%gs") throw new GitFailure("only stash --format=%gs is supported", 129);
  const entries = await stashEntries(context);
  await output(
    context,
    entries
      .map(({ message }, index) => `${format ? "" : `stash@{${index}}: `}${message}\n`)
      .join(""),
  );
}

async function stashEntries(context: GitContext) {
  return (await stashLog(context)).toReversed().map((line) => {
    const oid = line.split(" ")[1];
    if (!/^[a-f0-9]{40}$/.test(oid) || !line.includes("\t"))
      throw new GitFailure("invalid stash reflog");
    return { oid, message: line.slice(line.indexOf("\t") + 1, -1) };
  });
}

const STASH_LOG = "logs/refs/stash";
const NULL_OID = "0".repeat(40);

/** The stash reflog's lines, oldest first, each with its line feed; none when it is missing or
 * an empty directory stands in its place. */
async function stashLog(context: GitContext) {
  const path = `${context.gitdir}/${STASH_LOG}`;
  const stats = await context.fs.promises.lstat(path).catch(() => undefined);
  if (!stats || stats.isDirectory()) return [];
  return Array.from((await text(context.fs, path)).matchAll(/[^\n]+\n?/gu), ([line]) =>
    line.endsWith("\n") ? line : `${line}\n`,
  );
}

async function push(context: GitContext, parsed: ReturnType<typeof options>, failure: number) {
  // Native refreshes the index first; with a resolved merge the stash is saved as usual.
  await requireMergedIndex(context, "could not write index", failure);
  await requireSafeNames(context);
  // Upstream's scan writes refreshed stats to the index; the push may still refuse a new path.
  const rows = await git.statusMatrix({ ...context, refresh: false });
  const includeUntracked = parsed.flags.has("-u") || parsed.flags.has("--include-untracked");
  const untracked = includeUntracked
    ? rows.filter(([, head, , stage]) => head === 0 && stage === 0).map(([path]) => path)
    : [];
  // Native `stash push -u` skips a reserved name and then deletes it with the other untracked
  // files, so the stash loses it. Refuse instead, before saving anything.
  requireNewPaths(context, untracked);
  const tracked = rows.filter(([, head, , stage]) => head !== 0 || stage !== 0);
  if (
    !untracked.length &&
    !tracked.some(([, head, work, stage]) => head !== work || head !== stage)
  )
    return;
  const head = await git.resolveRef({ ...context, ref: "HEAD" });
  const branch = (await git.currentBranch(context)) ?? "(no branch)";
  const message = parsed.named.get("-m") ?? parsed.named.get("--message");
  const subject = (await git.readCommit({ ...context, oid: head })).commit.message.split("\n")[0];
  const label = message
    ? `On ${branch}: ${message}`
    : `WIP on ${branch}: ${head.slice(0, 7)} ${subject}`;
  // The snapshot only reads `.git/index`, so a failed push leaves it, and every entry's racy
  // window, exactly as it was.
  const oid = await snapshot(context, head, tracked, includeUntracked ? untracked : undefined, label);
  try {
    await saveStash(context, oid, label);
  } catch {
    // Native `do_store_stash` reports its own error quietly; the push says only this.
    throw new GitFailure("Cannot save the current status\n", failure, true);
  }
  await checkoutWorktree(context, { ref: head, noUpdateHead: true, force: true });
  for (const path of untracked) await context.fs.promises.unlink(`${context.dir}/${path}`);
  await removeEmptiedDirectories(context, untracked);
  // Native resets with `git reset --hard`, which records where HEAD was and ends any merge,
  // cherry-pick or revert.
  await recordOrigHead(context, head);
  await removeBranchState(context, false);
}

/**
 * Write the stash commits as native `git stash` does with a temporary index file
 * (`GIT_INDEX_FILE`): the index commit holds the index's tree, the work-tree commit that tree
 * with each tracked path's work-tree file, and the untracked commit only the untracked files.
 * The trees are built from the index entries and new blobs, so `.git/index` is never written:
 * another Git command, or a push that stops partway, never sees it emptied or rewritten.
 */
async function snapshot(
  context: GitContext,
  head: string,
  tracked: git.StatusRow[],
  /** The untracked files to save, with `-u`; even none give the stash its third parent. */
  untracked: readonly string[] | undefined,
  message: string,
) {
  const author = await identity(context, "AUTHOR");
  const committer = await identity(context, "COMMITTER");
  const commit = (parent: string[], tree: string, message: string) =>
    git.commit({ ...context, parent, tree, message, author, committer, noUpdateBranch: true });
  const staged = await indexEntries(context);
  const index = await commit([head], await writeTree(context, staged), "index on stash base");
  const work = new Map(staged);
  for (const [filepath, inHead, status, stage] of tracked) {
    // Native lists the work tree's changes with `diff-index HEAD` and stores only those
    // (builtin/stash.c stash_working_tree), so a file the index and work tree keep as HEAD has
    // it keeps its staged blob and is not converted again. `diff-index` also skips a path missing
    // from both HEAD and the work tree, so a staged new file deleted since keeps its staged blob.
    if (status === 0 && inHead !== 0) work.delete(filepath);
    else if (status !== 0 && !(await untouched(context, filepath, [inHead, status, stage], staged)))
      work.set(filepath, await worktreeBlob(context, filepath, staged.get(filepath)));
  }
  const parent = [head, index];
  if (untracked) {
    const files = new Map<string, TreeFile>();
    for (const filepath of untracked)
      files.set(filepath, await worktreeBlob(context, filepath, undefined));
    parent.push(await commit([], await writeTree(context, files), "untracked files on stash base"));
  }
  return commit(parent, await writeTree(context, work), message);
}

interface TreeFile {
  readonly mode: number;
  readonly oid: string;
}

/** The index's entries. The push refused unmerged ones, holding the index lock. */
async function indexEntries(context: GitContext) {
  const entries = new Map<string, TreeFile>();
  await GitIndexManager.acquire(
    { fs: new FileSystem(context.fs), gitdir: context.gitdir, cache: context.cache },
    (index) => {
      for (const entry of index.entriesFlat)
        entries.set(entry.path, { mode: entry.mode, oid: entry.oid });
    },
  );
  return entries;
}

/** Whether the index and the work tree both hold HEAD's content and mode for a path. */
async function untouched(
  context: GitContext,
  filepath: string,
  [head, work, stage]: readonly number[],
  staged: ReadonlyMap<string, TreeFile>,
) {
  if (head !== 1 || work !== 1 || stage !== 1) return false;
  const stats = await context.fs.promises.lstat(`${context.dir}/${filepath}`);
  const entry = staged.get(filepath);
  return entry?.mode === worktreeMode(context, stats, entry);
}

/**
 * A work-tree entry's index mode, as native `ce_mode_from_stat` gives it: a link, or a file
 * executable when its owner may execute it (`ce_permissions`). With `core.fileMode` false, a
 * file keeps the mode of the regular file it replaces in the index, else it is 100644, so a
 * chmod alone is no change.
 */
function worktreeMode(
  context: GitContext,
  stats: { isSymbolicLink(): boolean; mode: number },
  staged: TreeFile | undefined,
) {
  if (stats.isSymbolicLink()) return 0o120000;
  if (!trustsExecutableBit(context.fs)) return regular(staged) ? staged.mode : 0o100644;
  return stats.mode & 0o100 ? 0o100755 : 0o100644;
}

function regular(file: TreeFile | undefined): file is TreeFile {
  return file?.mode === 0o100644 || file?.mode === 0o100755;
}

/** Store a work-tree file as native `git add` would: its converted bytes and its index mode (see
 * `worktreeMode`), or a symbolic link's target. */
async function worktreeBlob(
  context: GitContext,
  filepath: string,
  staged: TreeFile | undefined,
) {
  const path = `${context.dir}/${filepath}`;
  const stats = await context.fs.promises.lstat(path);
  const files = new FileSystem(context.fs);
  if (stats.isSymbolicLink()) {
    // The target's bytes, as native stores them: a target that is not valid UTF-8 must not be
    // decoded, and a backslash is part of a POSIX target, not a separator to rewrite.
    const blob = await files.readlink(path);
    if (!blob) throw new git.Errors.NotFoundError(filepath);
    return { mode: 0o120000, oid: await git.writeBlob({ ...context, blob }) };
  }
  // The `autocrlf` key marks a work-tree read, which the command's filesystem converts. The blob
  // is stored, so `core.safecrlf` applies, as for native stash's `update-index`.
  const blob = await files.read(path, { autocrlf: undefined, waffleWrite: true });
  if (!(blob instanceof Uint8Array)) throw new git.Errors.NotFoundError(filepath);
  const mode = worktreeMode(context, stats, staged);
  return { mode, oid: await git.writeBlob({ ...context, blob }) };
}

/** Write the nested trees for flat paths, as `git.commit` writes them from an index. */
async function writeTree(context: GitContext, files: ReadonlyMap<string, TreeFile>) {
  const entries: git.TreeEntry[] = [];
  const directories = new Map<string, Map<string, TreeFile>>();
  for (const [filepath, file] of files) {
    const slash = filepath.indexOf("/");
    if (slash < 0) {
      entries.push(treeEntry(filepath, file));
      continue;
    }
    const name = filepath.slice(0, slash);
    const children = directories.get(name) ?? new Map<string, TreeFile>();
    children.set(filepath.slice(slash + 1), file);
    directories.set(name, children);
  }
  for (const [name, children] of directories)
    entries.push({ mode: "040000", path: name, oid: await writeTree(context, children), type: "tree" });
  return git.writeTree({ ...context, tree: entries });
}

function treeEntry(path: string, { mode, oid }: TreeFile): git.TreeEntry {
  const type = mode === 0o160000 ? "commit" : "blob";
  return { mode: mode.toString(8), path, oid, type };
}

/** A path's entry in each of the stash's base, work-tree and index commits. */
interface StashChange {
  readonly path: string;
  readonly base?: TreeFile;
  readonly work?: TreeFile;
  readonly index?: TreeFile;
}

/**
 * The paths the stash changes: where its base, work-tree and index commits do not all hold the
 * same file, by mode as well as blob, so a mode change is one. A subtree all three share is
 * skipped whole. Applied onto its base, the stash touches only these.
 */
async function stashChanges(context: GitContext, commits: readonly string[]) {
  const changes: StashChange[] = await git.walk({
    ...context,
    trees: commits.map((ref) => git.TREE({ ref })),
    map: async (path, entries) => {
      if (path !== "." && (await sharedTree(entries))) return null;
      const [base, work, index] = await Promise.all(entries.map(treeFile));
      if (sameFile(base, work) && sameFile(base, index)) return undefined;
      return { path, base, work, index };
    },
  });
  return changes;
}

async function sharedTree(entries: readonly (git.WalkerEntry | null)[]) {
  const oids = await Promise.all(
    entries.map(async (entry) => (entry && (await entry.type()) === "tree" ? entry.oid() : null)),
  );
  return oids[0] !== null && oids.every((oid) => oid === oids[0]);
}

async function treeFile(entry: git.WalkerEntry | null): Promise<TreeFile | undefined> {
  if (!entry || (await entry.type()) === "tree") return undefined;
  return { mode: await entry.mode(), oid: await entry.oid() };
}

function sameFile(a?: TreeFile, b?: TreeFile) {
  return a?.mode === b?.mode && a?.oid === b?.oid;
}

/**
 * Native `stash apply` merges the stash into the work tree, so a local change elsewhere stays
 * and only a change, or an untracked file, at a path the stash changes refuses it. Waffle
 * applies the stash onto its own base, where that merge is the stash itself.
 */
function requireUntouched(rows: readonly git.StatusRow[], changed: readonly string[]) {
  const paths = new Set(changed);
  const touched = rows.filter(
    ([path, head, work, stage]) => paths.has(path) && (head !== work || head !== stage),
  );
  if (touched.length) throw new GitFailure("local changes would be overwritten", 1);
}

/**
 * Native `stash apply --index` restores a stash's own index by resetting the index to HEAD
 * first, so its merge then refuses every staged path. Waffle refuses with native's message and
 * exit status before it changes anything, where native has already unstaged those paths.
 */
function requireUnstaged(rows: readonly git.StatusRow[]) {
  const staged = rows.filter(([, head, , stage]) => head !== stage).map(([path]) => path);
  if (!staged.length) return;
  throw new GitFailure(
    `error: Your local changes to the following files would be overwritten by merge:\n  ${staged.join(" ")}\nIndex was not unstashed.\n`,
    128,
    true,
  );
}

async function treeOf(context: GitContext, commit: string) {
  return (await git.readCommit({ ...context, oid: commit })).commit.tree;
}

/** Native's error for a stash reflog it cannot rewrite, which `drop` and `pop` print last. */
function notDropped(revision: string, error: unknown) {
  if (!(error instanceof RefLockFailure)) return error;
  return new GitFailure(
    `error: ${error.text}\nerror: ${revision}: Could not drop stash entry\n`,
    128,
    true,
  );
}

/**
 * Native `do_store_stash`: push `oid` onto `refs/stash` with `message` in its reflog, as one
 * ref update under `refs/stash.lock`, which `drop` and `clear` take too. Under the lock, a
 * directory of empty directories in the ref's place is removed, as native `lock_raw_ref` does,
 * the previous value is read, and the reflog is rewritten with the new line through its own
 * lock file, so a failed write leaves it whole. The ref is renamed into place last. The reflog
 * records the committer, as every native reflog does.
 */
export async function saveStash(context: GitContext, oid: string, message: string) {
  const committer = await identity(context, "COMMITTER");
  const timestamp = committer.timestamp ?? Math.floor(Date.now() / 1000);
  const offset = committer.timezoneOffset ?? new Date().getTimezoneOffset();
  const zone = `${offset > 0 ? "-" : "+"}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}${String(Math.abs(offset) % 60).padStart(2, "0")}`;
  const who = `${committer.name} <${committer.email}> ${timestamp} ${zone}`;
  await withRefLock(context, "refs/stash", async (lock) => {
    await clearRefDirectory(context, `${context.gitdir}/refs/stash`);
    const old = (await exactRef(context, "refs/stash")) ?? NULL_OID;
    // Native writes the ref's lock before it touches the reflog, so a failed write publishes
    // neither.
    await lock.write(`${oid}\n`);
    const log = await stashLog(context);
    await writeStashLog(context, log.concat(`${old} ${oid} ${who}\t${message}\n`));
    await lock.rename();
  });
}

/**
 * Native `lock_raw_ref` replaces a directory in a ref's place when it holds only empty
 * directories, and refuses one that holds anything else.
 */
async function clearRefDirectory(context: GitContext, path: string) {
  const stats = await context.fs.promises.lstat(path).catch(() => undefined);
  if (!stats?.isDirectory()) return;
  if (await removeEmptyTree(context, path)) return;
  throw new GitFailure(
    `there is a non-empty directory '${path}' blocking reference 'refs/stash'`,
  );
}

/** Remove a tree of empty directories; whether it was one. */
async function removeEmptyTree(context: GitContext, path: string): Promise<boolean> {
  for (const name of await context.fs.promises.readdir(path)) {
    const child = `${path}/${name}`;
    if (!(await context.fs.promises.lstat(child)).isDirectory()) return false;
    if (!(await removeEmptyTree(context, child))) return false;
  }
  await context.fs.promises.rmdir(path);
  return true;
}

/**
 * Replace the stash reflog with `lines`, written in full to `logs/refs/stash.lock` and renamed
 * over it, as native's reflog expiry writes it. Native `log_ref_setup` replaces an empty
 * directory there.
 */
async function writeStashLog(context: GitContext, lines: readonly string[]) {
  const path = `${context.gitdir}/${STASH_LOG}`;
  const stats = await context.fs.promises.lstat(path).catch(() => undefined);
  if (stats?.isDirectory()) await context.fs.promises.rmdir(path);
  await new FileSystem(context.fs).mkdir(`${context.gitdir}/logs/refs`);
  await withRefLock(context, STASH_LOG, (lock) => lock.commit(lines.join("")), path);
}

/**
 * Native `stash drop`, which `reflog_delete` runs under `refs/stash.lock`: the entry is chosen
 * and checked under the lock, so it is the one another command's stash left in place, and
 * `pop` drops only the entry it applied. The remaining lines are chained as native's
 * `EXPIRE_REFLOGS_REWRITE` chains them, each line's old value the new value before it, and
 * `refs/stash` moves to the newest, its lock written before the reflog. Dropping the last entry
 * deletes the ref and its reflog in the same hold of the lock, so a stash another command saves
 * once the lock is free is never deleted with it.
 */
async function dropStash(context: GitContext, selected: Selected, applied?: string) {
  await withRefLock(context, "refs/stash", async (lock) => {
    const lines = await stashLog(context);
    const at = lines.length - 1 - selected.index;
    const dropped = lines[at];
    if (dropped === undefined) throw noEntry();
    if (applied !== undefined && dropped.split(" ")[1] !== applied)
      throw new GitFailure(`error: ${selected.revision}: Could not drop stash entry\n`, 128, true);
    const kept = lines.filter((_, line) => line !== at);
    const newest = kept.at(-1)?.split(" ")[1];
    if (newest === undefined) return deleteHeldRef(context, "refs/stash");
    const chained = kept.map(
      (line, index) => `${index ? kept[index - 1]!.split(" ")[1] : NULL_OID}${line.slice(40)}`,
    );
    await lock.write(`${newest}\n`);
    await writeStashLog(context, chained);
    await lock.rename();
  }).catch((error: unknown) => {
    throw notDropped(selected.revision, error);
  });
}

/** Native `stash clear`: delete `refs/stash` and its reflog under `refs/stash.lock`. */
function clearStash(context: GitContext) {
  return deleteRef(context, "refs/stash");
}

/**
 * Apply the stash `oid` onto its own base. Only the paths the stash changes are written, so the
 * rest of the index and work tree, staged work included, stay as they were. Each of those
 * paths is staged as native `unstage_changes_unless_new` leaves it: as its base had it, or, new
 * in the stash, added; with `--index`, as the stash's index had it.
 */
export async function applyStash(context: GitContext, oid: string, restoreIndex: boolean) {
  const { commit } = await git.readCommit({ ...context, oid });
  const [base, index, untracked] = commit.parent;
  if (!base || !index || commit.parent.length > 3) throw new GitFailure("invalid stash commit");
  await requireSafeNames(context, [oid].concat(commit.parent));
  await requireMergedIndex(context, "could not write index", 128);
  if ((await git.resolveRef({ ...context, ref: "HEAD" })) !== base)
    throw new GitFailure("stash apply currently requires its original HEAD", 1);
  const changes = await stashChanges(context, [base, oid, index]);
  const filepaths = changes.map(({ path }) => path);
  const rows = await git.statusMatrix({ ...context, refresh: false });
  requireUntouched(rows, filepaths);
  const ownIndex = restoreIndex && (await treeOf(context, index)) !== (await treeOf(context, base));
  if (ownIndex) requireUnstaged(rows);
  const loose = untracked ? await git.listFiles({ ...context, ref: untracked }) : [];
  for (const path of loose) {
    if (await exists(context.fs, `${context.dir}/${path}`))
      throw new GitFailure(`untracked file '${path}' would be overwritten`, 1);
  }
  const restoreUntracked = async () => {
    for (const filepath of loose) {
      const { blob } = await git.readBlob({ ...context, oid: untracked, filepath });
      await new FileSystem(context.fs).write(`${context.dir}/${filepath}`, blob);
    }
  };
  // Native's merge records its result as `AUTO_MERGE`, and a lock it cannot take fails the
  // apply before the index is written. Waffle takes the lock before its first index write.
  // Restoring a stash's own index, native first resets the index to HEAD, and that reset's
  // `remove_branch_state` reports the lock twice: once for `remove_merge_branch_state` and once
  // for `sequencer_post_commit_cleanup`.
  const autoMerge = await lockRef(context, "AUTO_MERGE").catch(async (error: unknown) => {
    if (!(error instanceof RefLockFailure)) throw error;
    await unlockedApply(context, changes, restoreUntracked);
    const reset = ownIndex ? `error: ${error.text}\n`.repeat(2) : "";
    const note = restoreIndex ? "Index was not unstashed.\n" : "";
    const message = `${reset}error: update_ref failed for ref 'AUTO_MERGE': ${error.text}\n${note}`;
    throw new GitFailure(message, 128, true);
  });
  try {
    // The checkout analyzes every path before it writes one, and refuses a conflict first.
    if (filepaths.length)
      await checkoutWorktree(context, { ref: oid, noUpdateHead: true, filepaths });
    const merged = await restage(context, changes, restoreIndex);
    await restoreUntracked();
    // The index the apply started from, with the stash's work tree at each path it changes.
    await autoMerge.update(await writeTree(context, merged));
  } finally {
    await autoMerge.release();
  }
}

/**
 * What native's `stash apply` leaves when its merge cannot record `AUTO_MERGE`: the merge
 * result in the work tree, the index lock rolled back, and the untracked files restored. Each
 * path the stash changes gets the stash's work-tree file, or is removed; the index stays.
 */
async function unlockedApply(
  context: GitContext,
  changes: readonly StashChange[],
  restoreUntracked: () => Promise<void>,
) {
  const files = new FileSystem(context.fs);
  for (const { path, work } of changes) {
    const file = `${context.dir}/${path}`;
    await files.rm(file);
    if (!work || work.mode === 0o160000) continue;
    const { blob } = await git.readBlob({ ...context, oid: work.oid });
    if (work.mode === 0o120000)
      await context.fs.promises.symlink(new TextDecoder().decode(blob), file);
    else await files.write(file, blob, work.mode === 0o100755 ? { mode: 0o777 } : {});
  }
  const removed = changes.filter(({ work }) => !work).map(({ path }) => path);
  await removeEmptiedDirectories(context, removed);
  await restoreUntracked();
}

/** An index entry's stats when the work tree does not hold its file: status hashes the file. */
const NO_STATS = {
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  uid: 0,
  gid: 0,
  size: 0,
};

/**
 * The checkout staged each changed path's work-tree file; stage what native leaves instead.
 * Returns the entries as the checkout left them, which are native's merge result.
 */
async function restage(
  context: GitContext,
  changes: readonly StashChange[],
  restoreIndex: boolean,
) {
  const files = new FileSystem(context.fs);
  const merged = new Map<string, TreeFile>();
  await GitIndexManager.acquire(
    { fs: files, gitdir: context.gitdir, cache: context.cache },
    (staged) => {
      for (const { path, mode, oid } of staged.entriesFlat) merged.set(path, { mode, oid });
      for (const { path, base, work, index } of changes) {
        const entry = restoreIndex ? index : (base ?? work);
        if (sameFile(entry, work)) continue;
        staged.delete({ filepath: path });
        if (!entry) continue;
        staged.insert({ filepath: path, oid: entry.oid, stats: { ...NO_STATS, mode: entry.mode } });
      }
    },
  );
  return merged;
}
