import * as git from "#isomorphic-git";
import { GitIndexManager } from "#isomorphic-git/managers";
import { FileSystem } from "#isomorphic-git/models";
import {
  arity,
  asciiLower,
  GitFailure,
  identity,
  options,
  output,
  text,
  type GitContext,
} from "./git-context";
import { ignoresCase, trustsExecutableBit, trustsSymlinks } from "./git-convert";
import { requireMergedIndex, warn, withIndexLock } from "./git-index";
import { byteOrder, errorCode, removeBranchState, strerror } from "./git-merge";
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
import type { GitStat } from "./git-types";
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
  // A work-tree mode that differs from the index lists the file as modified, from the same stats.
  const unreadable: Unreadable[] = [];
  const rows = await git.statusMatrix({
    ...context,
    refresh: false,
    modeChanges: true,
    nested: true,
    unreadable: (path, error) => void unreadable.push([path, error]),
  });
  const includeUntracked = parsed.flags.has("-u") || parsed.flags.has("--include-untracked");
  const untracked = includeUntracked
    ? rows.filter(([, head, , stage]) => head === 0 && stage === 0).map(([path]) => path)
    : [];
  // An embedded repository is listed as `sub/`; native's `update-index` ignores the name, so
  // the stash neither saves nor removes it, but it still counts as something to stash.
  const files = untracked.filter((path) => !path.endsWith("/"));
  // Native `stash push -u` skips a reserved name and then deletes it with the other untracked
  // files, so the stash loses it. Refuse instead, before saving anything.
  requireNewPaths(context, files);
  const tracked = rows.filter(([, head, , stage]) => head !== 0 || stage !== 0);
  const head = await git.resolveRef({ ...context, ref: "HEAD" });
  // Native checks the index against HEAD before the work tree, and only that check is quiet.
  if (unreadable.length && (await stagesChanges(context, head)))
    throw cannotProcess(unreadable, failure);
  await warnUnreadable(context, unreadable);
  if (!untracked.length && (await unchanged(context, head, tracked))) return;
  if (unreadable.length) {
    await warnUnreadable(context, unreadable);
    throw cannotProcess(unreadable, failure);
  }
  const saved = includeUntracked ? rows : tracked;
  await requireSameKindsInWorktree(context, saved.filter((row) => row.some((status) => status !== 1)));
  const branch = (await git.currentBranch(context)) ?? "(no branch)";
  const message = parsed.named.get("-m") ?? parsed.named.get("--message");
  const subject = (await git.readCommit({ ...context, oid: head })).commit.message.split("\n")[0];
  const label = message
    ? `On ${branch}: ${message}`
    : `WIP on ${branch}: ${head.slice(0, 7)} ${subject}`;
  // The snapshot only reads `.git/index`, so a failed push leaves it, and every entry's racy
  // window, exactly as it was.
  const savedUntracked = includeUntracked ? untracked : undefined;
  const listed = listedUnderOtherCase(rows);
  const oid = await snapshot(context, head, tracked, listed, savedUntracked, label, failure);
  try {
    await saveStash(context, oid, label);
  } catch {
    // Native `do_store_stash` reports its own error quietly; the push says only this.
    throw new GitFailure("Cannot save the current status\n", failure, true);
  }
  // Native runs `git clean` before `git reset --hard`. Removing the untracked files after the
  // reset would unlink a tracked file it had just restored wherever a case-insensitive
  // filesystem finds it under an untracked name.
  for (const path of files) await context.fs.promises.unlink(`${context.dir}/${path}`);
  await removeEmptiedDirectories(context, files);
  await checkoutWorktree(context, { ref: head, noUpdateHead: true, force: true });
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
  /** Whether the walk listed a path that may be this one under other case; see `foundByName`. */
  listed: (path: string) => boolean,
  /**
   * The untracked rows, with `-u`; even none give the stash its third parent. A repository's
   * row, `sub/`, is only reported, as native's `update-index` ignores it.
   */
  untracked: readonly string[] | undefined,
  message: string,
  /** The exit status of a refusal: 1 for bare `git stash`, 128 for `git stash push`. */
  failure: number,
) {
  const author = await identity(context, "AUTHOR");
  const committer = await identity(context, "COMMITTER");
  const commit = (parent: string[], tree: string, message: string) =>
    git.commit({ ...context, parent, tree, message, author, committer, noUpdateBranch: true });
  const staged = await indexEntries(context);
  const index = await commit([head], await writeTree(context, staged), "index on stash base");
  const parent = [head, index];
  // Native saves the untracked files first, then adds the tracked ones in index order. Its
  // `update-index` takes the untracked paths in order, so a refusal before `sub/` stops it
  // without the `Ignoring path` line, and a warning comes first.
  if (untracked) {
    const files = new Map<string, TreeFile>();
    for (const filepath of untracked.toSorted(byteOrder)) {
      if (filepath.endsWith("/")) {
        await warn(context, `Ignoring path ${filepath}\n`);
        continue;
      }
      const refused = "Cannot save the untracked files";
      files.set(filepath, await savedBlob(context, filepath, undefined, refused, failure));
    }
    parent.push(await commit([], await writeTree(context, files), "untracked files on stash base"));
  }
  const work: Map<string, TreeFile> = new Map(staged);
  let held: Set<string> | undefined;
  for (const [filepath, inHead, status, stage] of tracked.sort(([a], [b]) => byteOrder(a, b))) {
    // Native lists the work tree's changes with `diff-index HEAD` and stores only those
    // (builtin/stash.c stash_working_tree), so a file the index and work tree keep as HEAD has
    // it keeps its staged blob and is not converted again. `diff-index` also skips a path missing
    // from both HEAD and the work tree, so a staged new file deleted since keeps its staged blob.
    // Native's `update-index` reads each path by name, which a case-insensitive filesystem
    // finds under the name it stores, such as HEAD's `N` stored as an untracked `n`.
    const alias = inHead !== 0 && listed(filepath);
    const gone = status === 0 && !(alias && (await foundByName(context, filepath)));
    if (gone && inHead !== 0) work.delete(filepath);
    else if (!gone && !untouched([inHead, status, stage])) {
      // Native converts the file, which `core.safecrlf` may refuse or warn about, then adds it.
      const refused = "Cannot save the current worktree state";
      const blob = await savedBlob(context, filepath, staged.get(filepath), refused, failure);
      const holding = !work.has(filepath) && (held ??= directories(work.keys()));
      if (holding) requireNoClash(work, holding, filepath, failure);
      work.set(filepath, blob);
    }
  }
  return commit(parent, await writeTree(context, work), message);
}

interface TreeFile {
  readonly mode: number;
  readonly oid: string;
}

/** An index entry, with the size its cached stat data records (0 after `read-tree`). */
interface IndexFile extends TreeFile {
  readonly size: number;
}

/** The index's entries. The push refused unmerged ones, holding the index lock. */
async function indexEntries(context: GitContext) {
  const entries = new Map<string, IndexFile>();
  await GitIndexManager.acquire(
    { fs: new FileSystem(context.fs), gitdir: context.gitdir, cache: context.cache },
    (index) => {
      for (const entry of index.entriesFlat)
        entries.set(entry.path, { mode: entry.mode, oid: entry.oid, size: entry.size });
    },
  );
  return entries;
}

/** A tracked path that `lstat` failed on for another reason than its absence, with the error. */
type Unreadable = readonly [path: string, error: unknown];

/**
 * Native `stash push` reports tracked files that `lstat` failed on `perror` style while it
 * checks the work tree for changes (`check_changes_tracked_files`), which it skips when the index
 * differs from HEAD, and again while it saves the work tree.
 */
async function warnUnreadable(context: GitContext, unreadable: readonly Unreadable[]) {
  if (!unreadable.length) return;
  await warn(context, unreadable.map(([path, error]) => `${path}: ${strerror(error)}\n`).join(""));
}

/** Native's `update-index` failure on the first tracked file `lstat` failed on. */
function cannotProcess(unreadable: readonly Unreadable[], failure: number) {
  const [path, error] = unreadable[0]!;
  return new GitFailure(
    `error: lstat("${path}"): ${strerror(error)}\nfatal: Unable to process path ${path}\n` +
      "Cannot save the current worktree state\n",
    failure,
    true,
  );
}

/** Whether the index differs from HEAD's tree in any path, oid or mode. */
async function stagesChanges(context: GitContext, head: string) {
  const staged = await indexEntries(context);
  const committed = await treeFiles(context, head);
  if (staged.size !== committed.size) return true;
  return Array.from(staged).some(([path, { mode, oid }]) => {
    const file = committed.get(path);
    return file?.mode !== mode || file.oid !== oid;
  });
}

/**
 * Whether no tracked path has changed, its mode included: native `stash push` saves a stash for
 * a mode change alone, staged or not (`git diff-index HEAD`). With `core.fileMode` false a
 * work-tree chmod is no change, but a mode already staged still is.
 */
async function unchanged(context: GitContext, head: string, tracked: readonly git.StatusRow[]) {
  // A change of content or of work-tree mode settles it without reading HEAD's tree.
  if (tracked.some(([, ...status]) => !untouched(status))) return false;
  const staged = await indexEntries(context);
  const committed = await treeFiles(context, head);
  return tracked.every(([filepath]) => staged.get(filepath)?.mode === committed.get(filepath)?.mode);
}

/**
 * Refuse a stash push that replaces a file with a directory or a directory with a file. Native
 * saves it, but upstream's reset to HEAD cannot replace one with the other: it fails partway,
 * after the stash is saved. Only `changed` rows, the paths the stash saves and the reset
 * rewrites, can clash: a path that is a file in HEAD, the index or the saved untracked files
 * and a directory of another; a tracked path status lists as deleted because the work tree has
 * a directory there, even an empty one or one of ignored files; or a path HEAD has whose
 * directory is now a file or a link. Refused before anything is written.
 */
async function requireSameKindsInWorktree(context: GitContext, changed: readonly git.StatusRow[]) {
  const paths = changed.map(([path]) => path);
  const holding = directories(paths);
  const replaced = paths.find((path) => holding.has(path));
  if (replaced !== undefined) throw kindsChanged(replaced);
  const deleted = changed.filter(([, , work]) => work === 0);
  const stat = (path: string) =>
    context.fs.promises.lstat(`${context.dir}/${path}`).catch(() => undefined);
  for (const [path] of deleted) if ((await stat(path))?.isDirectory()) throw kindsChanged(path);
  // The reset writes HEAD's files again; a staged new file is only taken out of the index.
  const committed = deleted.filter(([, head]) => head === 1).map(([path]) => path);
  for (const path of directories(committed)) {
    const stats = await stat(path);
    if (stats && !stats.isDirectory()) throw kindsChanged(path);
  }
}

/**
 * Native builds the work-tree commit by adding each changed path to a copy of the index, which
 * refuses a path that is a file in one and a directory in the other (`add_index_entry_with_check`
 * in `read-cache.c`), such as HEAD's `sub/t` beside a staged gitlink `sub`. The push stops there,
 * with the index commit, and with `-u` the untracked commit, already written and unreachable, as
 * native's, but before it changes a ref, the index or the work tree. `held` holds every directory
 * of `work`. Bare `git stash` exits 1 and `git stash push` 128, as native's do.
 */
function requireNoClash(
  work: ReadonlyMap<string, TreeFile>,
  held: Set<string>,
  path: string,
  failure: number,
) {
  const leading = directories([path]);
  if (held.has(path) || Array.from(leading).some((dir) => work.has(dir)))
    throw new GitFailure(
      `error: '${path}' appears as both a file and as a directory\n` +
        `error: ${path}: cannot add to the index - missing --add option?\n` +
        `fatal: Unable to process path ${path}\nCannot save the current worktree state\n`,
      failure,
      true,
    );
  for (const dir of leading) held.add(dir);
}

function kindsChanged(path: string) {
  return new GitFailure(
    `stash cannot replace a file with a directory or a directory with a file: '${path}'`,
    1,
  );
}

/** Every directory that holds one of `paths`. */
function directories(paths: Iterable<string>) {
  const found = new Set<string>();
  for (const path of paths)
    for (let end = path.indexOf("/"); end > 0; end = path.indexOf("/", end + 1))
      found.add(path.slice(0, end));
  return found;
}

/**
 * Whether the index and the work tree both hold HEAD's content, and the work tree the index's
 * mode. `push` reads status with `modeChanges`, so a mode change lists the file as modified.
 */
function untouched([head, work, stage]: readonly number[]) {
  return head === 1 && work === 1 && stage === 1;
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
  // Native `ce_mode_from_stat`: with `core.symlinks` false a file where the index has a link is
  // that link.
  if (!trustsSymlinks(context.fs) && staged?.mode === 0o120000) return 0o120000;
  if (!trustsExecutableBit(context.fs)) return regular(staged) ? staged.mode : 0o100644;
  return stats.mode & 0o100 ? 0o100755 : 0o100644;
}

function regular(file: TreeFile | undefined): file is TreeFile {
  return file?.mode === 0o100644 || file?.mode === 0o100755;
}

/**
 * `worktreeBlob` for a stash commit, whose conversion native runs in `update-index`: its
 * refusal, such as `core.safecrlf`'s, dies there, and the push adds `refused`, its own line.
 */
async function savedBlob(
  context: GitContext,
  filepath: string,
  staged: TreeFile | undefined,
  refused: string,
  failure: number,
) {
  try {
    return await worktreeBlob(context, filepath, staged);
  } catch (error) {
    if (!(error instanceof GitFailure) || error.verbatim) throw error;
    throw new GitFailure(`fatal: ${error.message}\n${refused}\n`, failure, true);
  }
}

/** Store a work-tree file as native `git add` would: its converted bytes and its index mode (see
 * `worktreeMode`), or a symbolic link's target. */
async function worktreeBlob(
  context: GitContext,
  filepath: string,
  staged: TreeFile | undefined,
) {
  const { mode, blob } = await worktreeContent(context, filepath, staged, true);
  return { mode, oid: await git.writeBlob({ ...context, blob }) };
}

/**
 * The bytes and mode a work-tree file is stored as. The blob is to be stored when `stored` is
 * set, so `core.safecrlf` applies, as for native stash's `update-index`; a comparison, as
 * native's index refresh makes, checks nothing.
 */
async function worktreeContent(
  context: GitContext,
  filepath: string,
  staged: TreeFile | undefined,
  stored: boolean,
) {
  const path = `${context.dir}/${filepath}`;
  const stats = await context.fs.promises.lstat(path);
  const files = new FileSystem(context.fs);
  if (stats.isSymbolicLink()) {
    // The target's bytes, as native stores them: a target that is not valid UTF-8 must not be
    // decoded, and a backslash is part of a POSIX target, not a separator to rewrite.
    const blob = await files.readlink(path);
    if (!blob) throw new git.Errors.NotFoundError(filepath);
    return { mode: 0o120000, blob };
  }
  // The `autocrlf` key marks a work-tree read, which the command's filesystem converts.
  const read = stored ? { autocrlf: undefined, waffleWrite: true } : { autocrlf: undefined };
  const blob = await files.read(path, read);
  if (!(blob instanceof Uint8Array)) throw new git.Errors.NotFoundError(filepath);
  return { mode: worktreeMode(context, stats, staged), blob };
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
 * same file, by mode as well as blob, so a mode change is one; and the files of its untracked
 * commit, if any. A subtree the first three share and the untracked commit lacks is skipped
 * whole. Applied onto its base, the stash touches only these.
 *
 * A path that is a file in one of the commits and a directory in another is refused: native
 * replaces one with the other, which upstream's checkout cannot. It fails partway, before a
 * popped stash is dropped. Refused before anything is written.
 */
async function stashChanges(context: GitContext, commits: readonly string[]) {
  const loose: LooseFile[] = [];
  const changes: StashChange[] = await git.walk({
    ...context,
    trees: commits.map((ref) => git.TREE({ ref })),
    map: async (path, entries) => {
      const types = await Promise.all(entries.map((entry) => entry?.type()));
      if (types.includes("tree") && types.some((type) => type && type !== "tree"))
        throw kindsChanged(path);
      if (path !== "." && !entries[3] && (await sharedTree(entries))) return null;
      if (types[3] && types[3] !== "tree")
        loose.push({ path, mode: await entries[3]!.mode(), oid: await entries[3]!.oid() });
      const [base, work, index] = await Promise.all(entries.slice(0, 3).map(treeFile));
      if (sameFile(base, work) && sameFile(base, index)) return undefined;
      return { path, base, work, index };
    },
  });
  return { changes, loose };
}

async function sharedTree(entries: readonly (git.WalkerEntry | null)[]) {
  // The untracked commit has no entry here when this is called.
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
 * Native `stash apply` merges the stash into the index it starts from. Waffle applies it onto
 * its own base, so a path the stash changes that is staged differently would need a real merge:
 * that is refused instead, before anything is written.
 */
function requireBaseIndex(staged: readonly string[], changed: readonly StashChange[]) {
  const paths = changed.map(({ path }) => path);
  // So would an index entry inside a directory where the stash writes a file, or a file where it
  // writes inside a directory: native's merge records a file/directory conflict for either.
  const changing = new Set(paths.concat(Array.from(directories(paths))));
  const holding = directories(staged);
  const clashing = staged.filter((path) => changing.has(path)).concat(paths.filter((path) => holding.has(path)));
  if (clashing.length) throw overwritten(clashing);
}

function overwritten(paths: readonly string[]) {
  return new GitFailure(`local changes would be overwritten: ${paths.join(" ")}`, 1);
}

/**
 * The paths whose index entry differs from HEAD's, among those that can clash with `changed`.
 * Upstream's status lists no gitlink, so the index's gitlinks are compared with HEAD's entries
 * here, and so is each gitlink of the stash's base, which is HEAD, at a path the stash changes:
 * one the index no longer holds is a staged deletion, a conflict unless the stash deletes it too.
 */
async function stagedPaths(
  context: GitContext,
  head: string,
  rows: readonly git.StatusRow[],
  indexed: ReadonlyMap<string, TreeFile>,
  changed: readonly StashChange[],
) {
  const staged = rows.filter(([, inHead, , stage]) => inHead !== stage).map(([path]) => path);
  // A deletion the stash's work tree makes too is no conflict: `mergeModes` leaves it staged.
  const deleted = changed.filter(({ path, base, work }) => base?.mode === GITLINK && work && !indexed.has(path));
  const withDeleted = staged.concat(deleted.map(({ path }) => path));
  const links = Array.from(indexed).filter(([, { mode }]) => mode === GITLINK);
  if (!links.length) return withDeleted;
  const committed = await treeFiles(context, head, links.map(([path]) => path));
  const moved = links.filter(([path, entry]) => !sameFile(committed.get(path), entry));
  return withDeleted.concat(moved.map(([path]) => path));
}

/** A path whose index entry differs from HEAD's: either side is missing where it has none. */
interface Staged {
  readonly path: string;
  readonly head?: TreeFile;
  readonly index?: TreeFile;
}

/**
 * The index entries that differ from HEAD's, as native's diff of HEAD's tree with the index finds
 * them for `--index`'s reset: by mode as well as object, so a staged `chmod +x` is one, and a
 * gitlink is compared too. The index is read as it is, writing no tree object.
 */
async function stagedEntries(context: GitContext, head: string): Promise<Staged[]> {
  return git.walk({
    ...context,
    trees: [git.TREE({ ref: head }), git.STAGE()],
    map: async (path, entries) => {
      const [inHead, inIndex] = await Promise.all(entries.map(treeFile));
      if (path === "." || sameFile(inHead, inIndex)) return undefined;
      return { path, head: inHead, index: inIndex };
    },
  });
}

/**
 * Native `stash apply --index` first applies the stash's index changes with `git apply --cached`,
 * which fails with exit 128 before anything changes, the index included. `check_patch` reads each
 * path's index entry first and reports every refusal: a path the stash's index changes or deletes
 * must be in the index with the type its base had (`check_preimage`), and one it adds must not be
 * (`check_to_create`). A type change is a deletion then an addition, so only the first applies.
 * A mode that differs within the type is only warned of. Then the result cannot add a file where
 * the index has a directory, or the reverse, naming the first such file. Returns the warnings.
 */
function requireIndexApplies(indexed: ReadonlyMap<string, TreeFile>, changed: readonly StashChange[]) {
  // Native's patch lists the paths in the index's byte order, `d.b` before `d/a`.
  const patched = changed
    .filter(({ base, index }) => !sameFile(base, index))
    .sort((a, b) => byteOrder(a.path, b.path));
  const checks = patched.map((change) => cachedCheck(change, indexed.get(change.path)));
  const messages = checks.map(({ message }) => message).join("");
  if (checks.some(({ refused }) => refused))
    throw new GitFailure(`${messages}${INDEX_CONFLICTS}`, 128, true);
  const current = new Set(indexed.keys());
  const holding = directories(Array.from(current));
  const clashes = (path: string) =>
    holding.has(path) || Array.from(directories([path])).some((above) => current.has(above));
  const clash = patched.find(({ path, index }) => index && clashes(path))?.path;
  if (clash === undefined) return messages;
  throw new GitFailure(
    `${messages}error: '${clash}' appears as both a file and as a directory\nerror: unable to add cache entry for ${clash}\n${INDEX_CONFLICTS}`,
    128,
    true,
  );
}

const INDEX_CONFLICTS = "error: conflicts in index. Try without --index.\n";

/** Native `apply --cached`'s check of one path the stash's index changes against its index entry. */
function cachedCheck({ path, base }: StashChange, staged: TreeFile | undefined) {
  const refusal = (reason: string) => ({ refused: true, message: `error: ${path}: ${reason}\n` });
  if (!base) return staged ? refusal("already exists in index") : { refused: false, message: "" };
  if (!staged) return refusal("does not exist in index");
  if (kind(staged.mode) !== kind(base.mode)) return refusal("wrong type");
  const message =
    staged.mode === base.mode ? "" : `warning: ${path} has type ${octal(staged.mode)}, expected ${octal(base.mode)}\n`;
  return { refused: false, message };
}

function kind(mode: number) {
  return mode & 0o170000;
}

function octal(mode: number) {
  return mode.toString(8);
}

/**
 * What is in the way of the paths the merge writes. Native's merge refuses to overwrite local
 * work, as `unpack-trees.c` `verify_uptodate` and `verify_absent` check it, with exit 128: a
 * tracked file whose content or mode differs from the index, and an untracked file that is not
 * ignored. A missing tracked file is written again, and an ignored one is overwritten. `unsafe`
 * holds what Waffle refuses to remove where native would. The index matches HEAD at `writes`.
 */
async function classifyWrites(
  context: GitContext,
  rows: readonly git.StatusRow[],
  writes: readonly StashChange[],
) {
  const rowsByName = new Map(rows.map((row) => [row[0], row]));
  const status = (path: string) => rowsByName.get(path);
  // Native's merge refuses a directory holding a file status lists as untracked.
  const holding = directories(
    rows.filter(([, head, work, stage]) => head === 0 && stage === 0 && work !== 0).map(([path]) => path),
  );
  const staged = await indexEntries(context);
  const local = { context, status, staged };
  const found = {
    changed: [] as string[],
    untracked: [] as string[],
    lost: [] as string[],
    cwd: [] as string[],
    unsafe: [] as string[],
    aliased: [] as string[],
  };
  const here = once(() => worktreeCwd(context));
  const leading = leadingBlocks(local);
  for (const { path, work: stashed } of writes) {
    const [, head, work] = status(path) ?? [path, 0, 0, 0];
    const blocked = await leading(path);
    if (blocked?.found === "unsafe") found.unsafe.push(blocked.dir);
    else if (blocked) found.untracked.push(blocked.dir);
    else if (head === 0 && work !== 0) found.untracked.push(path);
    else if (work === 0) {
      const reason = await unlistedWrite(local, path, head !== 0, stashed, holding, here);
      if (reason) found[reason].push(path);
    } else if (work === 2 || (await modeChanged(context, path, staged.get(path))))
      found.changed.push(path);
  }
  return found;
}

/** `classifyWrites` for a path status does not list as present (see `unlisted`). */
async function unlistedWrite(
  local: LocalWork,
  path: string,
  tracked: boolean,
  stashed: TreeFile | undefined,
  holding: ReadonlySet<string>,
  here: () => Promise<string | undefined>,
) {
  const found = await unlisted(local, path, tracked);
  // Native's `verify_uptodate` finds a directory where a tracked file was changed, whatever it
  // holds and whatever `core.fileMode` says.
  if (found === "replaced") return stashed ? "changed" : replacedDeletion(local, path, holding, here);
  if (typeof found !== "object") return found;
  if (!stashed) return undefined;
  return directoryInTheWay(local.context, path, found, stashed, holding, here);
}

/**
 * A directory where a tracked file was, which the stash deletes. Native's `deleted_entry` checks
 * it with `verify_absent_if_directory` before `verify_uptodate`: a directory whose own name is
 * excluded goes on to the change; otherwise `verify_clean_subdirectory` refuses one holding
 * untracked files or a Git repository (`lost`), then the directory the command runs in when its
 * name is the index's (`cwd`).
 */
async function replacedDeletion(
  local: LocalWork,
  path: string,
  holding: ReadonlySet<string>,
  here: () => Promise<string | undefined>,
) {
  const { context } = local;
  // Tested as the directory it is, so a directory-only pattern such as `n/` matches.
  if (await git.isIgnored({ ...context, filepath: `${path}/` })) return "changed";
  const stored = await storedPath(context, path);
  if (holding.has(stored) || (await heldIn(context, stored)) === "repository") return "lost";
  // Native compares the index name with its working directory as stored, not folded.
  return (await here()) === path ? "cwd" : "changed";
}

/** What `classifyWrites` reads of the local work: the status rows, by exact name, and the index. */
interface LocalWork {
  readonly context: GitContext;
  readonly status: (path: string) => git.StatusRow | undefined;
  readonly staged: ReadonlyMap<string, IndexFile>;
}

/**
 * What native's merge makes of a path status does not list as present, from what `lstat` finds
 * there: native decides on that, so the filesystem's own lookup settles which names alias, on a
 * case-insensitive filesystem or in an ext4 directory with `+F`, in the path's last name or any
 * directory above it, whatever `core.ignoreCase` says. Status lists every other file, so what
 * `lstat` finds is ignored, a directory, or stored under another name (`N` for `n`, `D/n` for
 * `d/n`, `Ä` for `ä`).
 *
 * - Nothing: undefined, and the path is written.
 * - A directory: `replaced` where a tracked file was (status never lists a gitlink), else its
 *   stored name, for `directoryInTheWay`.
 * - A tracked path's file: `changed` unless it holds the index entry (`verify_uptodate` after
 *   native's refresh), else `aliased`, to be removed before the checkout writes the path, as
 *   `checkout_entry` unlinks what it finds.
 * - An untracked path's file: native's `check_ok_to_remove`. With `core.ignoreCase`, the file of
 *   an index entry named but for ASCII case that still holds that entry may go (`icase_exists`),
 *   and so may an ignored one; anything else is `untracked`.
 */
async function unlisted(local: LocalWork, path: string, tracked: boolean) {
  const { context, staged } = local;
  const stats = await lstatIfThere(context, path);
  if (!stats) return undefined;
  if (tracked && stats.isDirectory()) return "replaced";
  if (stats.isDirectory()) return { stored: await storedPath(context, path) };
  if (tracked) return (await holdsEntry(context, path, stats, staged.get(path))) ? "aliased" : "changed";
  if (ignoresCase(context.fs) && (await caseAliasOfIndex(local, path, stats))) return undefined;
  return (await git.isIgnored({ ...context, filepath: path })) ? undefined : "untracked";
}

/**
 * Whether `stats`, found at `path`, are the work-tree file of an index entry named as `path` but
 * for ASCII case, as native's `index_file_exists` with `icase` finds it, and the file still holds
 * that entry. Native compares the file with the one such entry its name hash yields first, the
 * last in index order; Waffle requires it to hold every entry `lstat` finds as the same file, so
 * it never removes a file another of them still differs from.
 */
async function caseAliasOfIndex(local: LocalWork, path: string, stats: GitStat) {
  const { context, staged } = local;
  const folded = asciiLower(path);
  const named = Array.from(staged.keys()).filter((name) => name !== path && asciiLower(name) === folded);
  let found = false;
  for (const name of named) {
    if (!sameInode(await lstatIfThere(context, name), stats)) continue;
    if (!(await holdsEntry(context, name, stats, staged.get(name)))) return false;
    found = true;
  }
  return found;
}

function sameInode(found: GitStat | undefined, stats: GitStat) {
  return found?.ino === stats.ino && found.dev === stats.dev;
}

/**
 * Whether the work-tree file `stats` describes, read as `path`, holds `entry`, as native's
 * `ie_modified` decides after its index refresh: a different type or mode is a change, and so is
 * a size other than the one the entry's stat data records (unless that is 0, as after
 * `read-tree`), whatever the converted content; only then are the converted bytes compared.
 */
async function holdsEntry(context: GitContext, path: string, stats: GitStat, entry: IndexFile | undefined) {
  if (!entry || worktreeMode(context, stats, entry) !== entry.mode) return false;
  if (entry.size !== 0 && stats.size !== entry.size) return false;
  const { blob } = await worktreeContent(context, path, entry, false);
  return (await git.hashBlob({ object: blob })).oid === entry.oid;
}

/**
 * The name the entry `lstat` finds at `path` is stored under, each directory and the last name
 * as the filesystem keeps it: on one that folds names, the entry of each directory that is the
 * same file as the name looked up.
 */
async function storedPath(context: GitContext, path: string) {
  let stored = "";
  for (const name of path.split("/")) {
    const names = await context.fs.promises.readdir(stored ? `${context.dir}/${stored}` : context.dir);
    const prefix = stored ? `${stored}/` : "";
    const stats = names.includes(name) ? undefined : await lstatIfThere(context, `${prefix}${name}`);
    const other = stats && (await sameFileIn(context, prefix, names, stats));
    stored = `${prefix}${other ?? name}`;
  }
  return stored;
}

/** The entry of `names`, below `prefix`, that is the file `stats` describe. */
async function sameFileIn(context: GitContext, prefix: string, names: readonly string[], stats: GitStat) {
  for (const name of names) if (sameInode(await lstatIfThere(context, `${prefix}${name}`), stats)) return name;
  return undefined;
}

type WriteObstacles = Awaited<ReturnType<typeof classifyWrites>>;

const listed = (paths: readonly string[]) =>
  Array.from(new Set(paths), (path) => `\t${path}\n`).join("");

/**
 * Waffle's own refusal of what only native's merge would remove (see `directoryInTheWay` and
 * `leadingBlocks`). It runs before the apply changes anything, the `--index` reset, `ORIG_HEAD`
 * and the untracked restore included, so the refused command leaves every file, the index, the
 * refs and the stash list as they were.
 */
function requireRemovable({ unsafe }: WriteObstacles) {
  if (!unsafe.length) return;
  throw new GitFailure(
    `error: Applying the stash would remove these paths or what they hold, which Waffle does not do:\n${listed(unsafe)}\nAborting\n`,
    128,
    true,
  );
}

/** Native's refusals of local work its merge would overwrite, with `Aborting`, or nothing. */
function overwriteRefusals({ changed, untracked, lost, cwd: here }: WriteObstacles) {
  const local = changed.length
    ? `error: Your local changes to the following files would be overwritten by merge:\n${listed(changed)}Please commit your changes or stash them before you merge.\n`
    : "";
  const kept = lost.length
    ? `error: Updating the following directories would lose untracked files in them:\n${listed(lost)}\n`
    : "";
  const cwd = here.length
    ? `error: Refusing to remove the current working directory:\n${listed(here)}\n`
    : "";
  const loose = untracked.length
    ? `error: The following untracked working tree files would be overwritten by merge:\n${listed(untracked)}Please move or remove them before you merge.\n`
    : "";
  const messages = `${local}${kept}${cwd}${loose}`;
  return messages ? `${messages}Aborting\n` : undefined;
}

/**
 * Native's checkout writes no path through a link or a file where one of its leading directories
 * should be (`has_symlink_leading_path`), but removes that link or file. An untracked one refuses
 * the merge as untracked work it would overwrite, named by its own path. Waffle refuses any other,
 * an ignored one included, where native removes it. Each leading directory is read once.
 */
function leadingBlocks(local: LocalWork) {
  const seen = new Map<string, Promise<Leading>>();
  const verdict = (dir: string) => {
    let known = seen.get(dir);
    if (!known) seen.set(dir, (known = leadingVerdict(local, dir)));
    return known;
  };
  return async (path: string) => {
    for (let end = path.indexOf("/"); end > 0; end = path.indexOf("/", end + 1)) {
      const dir = path.slice(0, end);
      const found = await verdict(dir);
      if (found === "absent") return undefined;
      if (found !== "directory") return { found, dir };
    }
    return undefined;
  };
}

type Leading = "absent" | "directory" | "untracked" | "unsafe";

/**
 * What is at a leading directory of a path the stash writes. A file status lists as untracked
 * there, or one `lstat` finds under another name that native's `check_ok_to_remove` keeps (see
 * `unlisted`), refuses the merge as untracked work; Waffle refuses to remove any other.
 */
async function leadingVerdict(local: LocalWork, dir: string): Promise<Leading> {
  const stats = await lstatIfThere(local.context, dir);
  if (!stats) return "absent";
  if (stats.isDirectory()) return "directory";
  const [, head, work] = local.status(dir) ?? [dir, 0, 0, 0];
  if (head === 0 && work !== 0) return "untracked";
  if (work !== 0) return "unsafe";
  return (await unlisted(local, dir, head !== 0)) === "untracked" ? "untracked" : "unsafe";
}

/**
 * Whether the walk listed a work-tree path other than `path` that matches it without case, the
 * only way `foundByName` can find a path the walk listed as gone. A deleted file costs no lstat.
 * The rows are folded once, when a deletion first asks.
 */
function listedUnderOtherCase(rows: readonly git.StatusRow[]) {
  let folded: Set<string> | undefined;
  const fold = (path: string) => path.toLowerCase();
  return (path: string) => {
    folded ??= new Set(rows.filter(([, , work]) => work !== 0).map(([listed]) => fold(listed)));
    return folded.has(fold(path));
  };
}

/**
 * Whether `lstat` finds `path` by its own name, as native's `update-index` looks for it, though
 * the work-tree walk listed it as gone: a case-insensitive filesystem finds HEAD's `N` stored
 * as `n`. Each leading directory is checked first, so the lookup never goes through a symbolic
 * link; native refuses a path beyond one.
 */
async function foundByName(context: GitContext, path: string) {
  for (let end = path.indexOf("/"); end > 0; end = path.indexOf("/", end + 1))
    if (!(await lstatIfThere(context, path.slice(0, end)))?.isDirectory()) return false;
  return (await lstatIfThere(context, path)) !== undefined;
}

/** The work-tree entry at `path`, not followed; only a missing one is undefined. */
async function lstatIfThere(context: GitContext, path: string) {
  try {
    return await context.fs.promises.lstat(`${context.dir}/${path}`);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return undefined;
    throw error;
  }
}

/**
 * Native `verify_clean_subdirectory` for a directory where the stash writes a file. It would lose
 * an untracked file in it, which status lists, or a Git repository at any depth, which status
 * skips (`read_directory` lists a nested repository as untracked); and it is never the
 * directory the command runs in.
 *
 * Native's merge removes any other directory with everything in it, and keeps the directory
 * where it writes a gitlink with everything in it. Waffle removes only a tree of empty
 * directories, and refuses one holding anything else, such as ignored files or links, or holding
 * the directory the command runs in.
 */
async function directoryInTheWay(
  context: GitContext,
  path: string,
  { stored }: { readonly stored: string },
  stashed: TreeFile,
  holding: ReadonlySet<string>,
  here: () => Promise<string | undefined>,
) {
  const gitlink = stashed.mode === GITLINK;
  if (holding.has(stored) && !gitlink) return "lost";
  const held = await heldIn(context, stored);
  if (held === "repository" && !gitlink) return "lost";
  const cwd = await here();
  if (cwd === stored && !gitlink) return "cwd";
  const inside = cwd === stored || cwd?.startsWith(`${stored}/`);
  return held === "empty" && !inside ? undefined : "unsafe";
}

const GITLINK = 0o160000;

/**
 * What the directory `path` holds at any depth: a `.git` entry, else any file or link, else
 * only directories.
 */
async function heldIn(context: GitContext, path: string): Promise<"repository" | "files" | "empty"> {
  let held: "files" | "empty" = "empty";
  for (const name of await context.fs.promises.readdir(`${context.dir}/${path}`)) {
    if (name === ".git") return "repository";
    const stats = await context.fs.promises.lstat(`${context.dir}/${path}/${name}`);
    const inner = stats.isDirectory() ? await heldIn(context, `${path}/${name}`) : "files";
    if (inner === "repository") return inner;
    if (inner === "files") held = "files";
  }
  return held;
}

/** The command's working directory within the work tree, as native's `original_cwd`. */
async function worktreeCwd(context: GitContext) {
  const cwd = await context.fs.promises.realpath(context.invocation.cwd).catch(() => undefined);
  const root = await context.fs.promises.realpath(context.dir);
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return cwd?.startsWith(prefix) ? cwd.slice(prefix.length) : undefined;
}

/** `make`, run at most once. */
function once<T>(make: () => Promise<T>) {
  let made: Promise<T> | undefined;
  return () => (made ??= make());
}

/** Whether a tracked file in the work tree has another mode than its index entry. */
async function modeChanged(context: GitContext, path: string, entry: TreeFile | undefined) {
  if (!entry) return false;
  const stats = await context.fs.promises.lstat(`${context.dir}/${path}`).catch(() => undefined);
  return stats !== undefined && worktreeMode(context, stats, entry) !== entry.mode;
}

/**
 * Native `stash apply --index` restores a stash's own index by resetting the index to HEAD
 * first, with `git reset`: the index is HEAD's again, `ORIG_HEAD` records HEAD, and
 * `remove_branch_state` ends a merge, cherry-pick or revert. Its merge then refuses every path
 * that was staged (`merge_start`), with exit 128. Returns that refusal, if any.
 */
async function resetToHead(context: GitContext, staged: readonly Staged[]) {
  const head = await git.resolveRef({ ...context, ref: "HEAD" });
  await GitIndexManager.acquire(
    { fs: new FileSystem(context.fs), gitdir: context.gitdir, cache: context.cache },
    (index) => {
      for (const { path, head: entry } of staged) {
        index.delete({ filepath: path });
        if (entry) index.insert({ filepath: path, oid: entry.oid, stats: { ...NO_STATS, mode: entry.mode } });
      }
    },
  );
  await recordOrigHead(context, head);
  await removeBranchState(context, false);
  if (!staged.length) return undefined;
  const paths = staged.map(({ path }) => path);
  return `error: Your local changes to the following files would be overwritten by merge:\n  ${paths.join(" ")}\n`;
}

/** The files `commit` has, by path: all of them, or only those at `paths`. */
async function treeFiles(context: GitContext, commit: string, paths?: readonly string[]) {
  const wanted = paths && new Set(paths);
  const holding = paths && directories(paths);
  const files = new Map<string, TreeFile>();
  await git.walk({
    ...context,
    trees: [git.TREE({ ref: commit })],
    map: async (path, [entry]) => {
      if (path === "." || !entry) return true;
      if ((await entry.type()) === "tree") return !holding || holding.has(path) ? true : null;
      if (!wanted || wanted.has(path))
        files.set(path, { mode: await entry.mode(), oid: await entry.oid() });
      return true;
    },
  });
  return files;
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
 * ref update under `refs/stash.lock`, which `drop` and `clear` take too. Taking the lock removes
 * a directory of empty directories in the ref's place (see `lockRef`); under it the previous
 * value is read, and the reflog is rewritten with the new line through its own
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
 * The stash's writes as native's merge makes them where the index changed only a path's mode
 * since the stash's base, as a staged `chmod +x` does. merge-ort merges the mode and the content
 * apart, so the path gets the stash's content with the index's mode, and a path the index already
 * holds as merged is not written at all. A mode both changed differently, or a path the stash
 * deletes, would need a real merge, which Waffle refuses. `remoded` holds the writes whose mode
 * the merge changes, which the checkout's write is redone for.
 */
function mergeModes(writes: readonly StashChange[], indexed: ReadonlyMap<string, TreeFile>) {
  const merged = writes.map((change) => mergeMode(change, indexed.get(change.path)));
  return {
    writes: merged.filter((change) => change !== undefined),
    remoded: merged.filter((change, at): change is StashChange => change !== undefined && change !== writes[at]),
  };
}

function mergeMode(change: StashChange, staged: TreeFile | undefined) {
  const { path, base, work } = change;
  // The index already holds the merge's result, as a staged copy of the stash's own mode change
  // or a deletion both made does: native's merge leaves the path alone.
  if (sameFile(staged, work)) return undefined;
  if (!base || !staged || staged.mode === base.mode) return change;
  const executable = regular(base) && regular(staged) && regular(work);
  if (!executable || (work.mode !== base.mode && work.mode !== staged.mode)) throw overwritten([path]);
  // The stash made the index's mode change itself, so the checkout writes it with the content.
  if (work.mode === staged.mode) return change;
  return { ...change, work: { oid: work.oid, mode: staged.mode } };
}

/**
 * Apply the stash `oid` onto its own base. Only the paths the stash changes are written, so the
 * rest of the index and work tree, staged work included, stay as they were. Each of those
 * paths is staged as native `unstage_changes_unless_new` leaves it: as the index had it before
 * the apply, or, new in the stash, added; with `--index`, as the stash's index had it.
 */
export async function applyStash(context: GitContext, oid: string, restoreIndex: boolean) {
  const { commit } = await git.readCommit({ ...context, oid });
  const [base, index, untracked] = commit.parent;
  if (!base || !index || commit.parent.length > 3) throw new GitFailure("invalid stash commit");
  await requireSafeNames(context, [oid].concat(commit.parent));
  await requireMergedIndex(context, "could not write index", 128);
  if ((await git.resolveRef({ ...context, ref: "HEAD" })) !== base)
    throw new GitFailure("stash apply currently requires its original HEAD", 1);
  const stashed = [base, oid, index].concat(untracked ? [untracked] : []);
  const { changes, loose } = await stashChanges(context, stashed);
  const rows = await git.statusMatrix({ ...context, refresh: false });
  // Native restores the untracked files after its merge, whether or not the merge failed.
  const restoreUntracked = () => restoreFiles(context, loose);
  // The merge writes only the paths whose work-tree file the stash changes.
  const writes = changes.filter(({ base: before, work }) => !sameFile(before, work));
  const note = restoreIndex ? "Index was not unstashed.\n" : "";
  const fail = async (message: string) =>
    new GitFailure(`${message}${note}${await restoreUntracked()}`, 128, true);
  const stashIndex = await treeOf(context, index);
  // Native restores the stash's own index only when it differs from its base and from the index
  // the apply starts from.
  const indexed = await indexEntries(context);
  const ownIndex =
    restoreIndex &&
    stashIndex !== (await treeOf(context, base)) &&
    stashIndex !== (await writeTree(context, indexed));
  const warnings = ownIndex ? requireIndexApplies(indexed, changes) : "";
  if (warnings) await warn(context, warnings);
  // A staged change of only a path's mode is no conflict: `mergeModes` merges it.
  if (!ownIndex) requireBaseIndex(await stagedPaths(context, base, rows, indexed, changes), changes);
  const merged = ownIndex ? { writes, remoded: [] } : mergeModes(writes, indexed);
  const obstacles = await classifyWrites(context, rows, merged.writes);
  requireRemovable(obstacles);
  const refused = ownIndex ? await resetToHead(context, await stagedEntries(context, base)) : undefined;
  if (refused) throw await fail(refused);
  // Native's `merge_ort_nonrecursive` stops when the stash's work-tree tree is its base's: it
  // prints "Already up to date." and neither records `AUTO_MERGE` nor writes a path. The trees
  // are compared by ID, so one that differs only by an empty subtree, which no path shows, still
  // goes through the merge.
  if ((await treeOf(context, oid)) === (await treeOf(context, base)))
    await output(context, "Already up to date.\n");
  else {
    // The reset changed the index, which the local-change check reads.
    const current = ownIndex ? await classifyWrites(context, rows, merged.writes) : obstacles;
    await mergeWorktree(context, rows, merged, current, fail);
  }
  await restage(context, changes, ownIndex ? undefined : indexed);
  const restored = await restoreUntracked();
  if (restored) throw new GitFailure(restored, 128, true);
}

/**
 * Native's merge of the stash's work tree at `writes`: refuse local work it would overwrite
 * (`obstacles`, with native's messages), record `AUTO_MERGE`, then write the paths. `fail`
 * restores the untracked files and returns the apply's error.
 */
async function mergeWorktree(
  context: GitContext,
  rows: readonly git.StatusRow[],
  { writes, remoded }: { readonly writes: readonly StashChange[]; readonly remoded: readonly StashChange[] },
  obstacles: WriteObstacles,
  fail: (message: string) => Promise<GitFailure>,
) {
  const overwritten = overwriteRefusals(obstacles);
  if (overwritten) throw await fail(overwritten);
  const { aliased } = obstacles;
  const result = await autoMergeTree(context, writes);
  // Native's merge records its result as `AUTO_MERGE` before the index is written, and a ref it
  // cannot update fails the apply with the index rolled back, the merged work tree kept.
  try {
    await withRefLock(context, "AUTO_MERGE", (lock) => lock.update(result));
  } catch (error) {
    if (!(error instanceof RefLockFailure)) throw error;
    await keepIndex(context, () => writeWorktree(context, result, writes, rows, aliased, remoded));
    throw await fail(`error: update_ref failed for ref 'AUTO_MERGE': ${error.text}\n`);
  }
  await writeWorktree(context, result, writes, rows, aliased, remoded);
}

/**
 * Restore the stash's untracked files as native does, with `checkout-index --all` from an index
 * of the untracked commit: in the index's byte order, and never through a link. A file whose
 * leading directory is a link or a file stops the restore, after the files before it; anything
 * already at a file's own path, a dangling link included, is left with `already exists, no
 * checkout`, and the rest are restored. Either fails the apply with exit 128. An error reading
 * or writing the work tree, such as EIO, stops the restore after the messages collected before
 * it. Each file keeps its mode: an executable stays executable and a link is a link, or with
 * `core.symlinks` false a regular file holding its target. Returns native's messages, or nothing
 * when every file was restored.
 */
async function restoreFiles(context: GitContext, loose: LooseFile[]) {
  const failed = "error: could not restore untracked files from stash\n";
  // Leading directories seen to be directories in this pass, each checked once.
  const directories = new Set<string>();
  let kept = "";
  for (const file of loose.sort((a, b) => byteOrder(a.path, b.path))) {
    const outcome = await restoreFile(context, file, directories).catch(stopped);
    if (outcome instanceof RestoreFailure) return `${kept}${outcome.message}${failed}`;
    if (outcome) kept += outcome;
  }
  return kept && `${kept}${failed}`;
}

/** A work-tree error that stops the untracked restore, with its message. */
class RestoreFailure extends Error {}

function stopped(error: unknown) {
  if (error instanceof RestoreFailure) return error;
  throw error;
}

/**
 * Restore one untracked file. Returns the line for a file already there; throws a
 * `RestoreFailure` for a blocked leading directory or a work-tree error.
 */
async function restoreFile(context: GitContext, file: LooseFile, directories: Set<string>) {
  const { path } = file;
  const blocked = await blockingDirectory(context, path, directories);
  if (blocked !== undefined)
    throw new RestoreFailure(`fatal: cannot create directory at '${blocked}': File exists\n`);
  if (await worktreeEntry(context, path)) return `${path} already exists, no checkout\n`;
  await createDirectories(context, path, directories);
  await createFile(context, file).catch((error: unknown) => {
    throw new RestoreFailure(`error: unable to create file ${path}: ${strerror(error)}\n`);
  });
  return "";
}

type LooseFile = TreeFile & { readonly path: string };

/**
 * Create a restored file exclusively, as native's `checkout-index` opens it, so a file that
 * appeared after the check, or one the check could not see, is never overwritten. It is written
 * as upstream's checkout writes it: a link as a link, its target's bytes kept, and an executable
 * with its executable bit, which the creating write sets. With `core.symlinks` false a link is a
 * regular file holding its target, as native's checkout writes it.
 */
async function createFile(context: GitContext, { path, mode, oid }: LooseFile) {
  const { blob } = await git.readBlob({ ...context, oid });
  const full = `${context.dir}/${path}`;
  if (mode === 0o120000 && trustsSymlinks(context.fs)) return context.fs.promises.symlink(blob, full);
  const exclusive = mode === 0o100755 ? { flag: "wx", mode: 0o777 } : { flag: "wx" };
  return new FileSystem(context.fs).write(full, blob, exclusive);
}

/**
 * Create the leading directories of `path` that `blockingDirectory` found missing, as native's
 * `create_directories` does: a directory it cannot create stops the restore with
 * `cannot create directory at '<dir>'` and the error. Each goes through upstream's `mkdir`, which
 * retries the transient ENOENT a backend may report just after the parent was created.
 */
async function createDirectories(context: GitContext, path: string, directories: Set<string>) {
  const files = new FileSystem(context.fs);
  for (const directory of leadingDirectories(path)) {
    if (directories.has(directory)) continue;
    await files.mkdir(`${context.dir}/${directory}`).catch((error: unknown) => {
      throw new RestoreFailure(`fatal: cannot create directory at '${directory}': ${strerror(error)}\n`);
    });
    directories.add(directory);
  }
}

/** The first leading directory of `path` that is a link or a file, skipping `directories`. */
async function blockingDirectory(context: GitContext, path: string, directories: Set<string>) {
  for (const directory of leadingDirectories(path)) {
    if (directories.has(directory)) continue;
    const stats = await worktreeEntry(context, directory);
    // A missing directory is created with the file, and so is everything below it.
    if (!stats) return undefined;
    if (!stats.isDirectory()) return directory;
    directories.add(directory);
  }
  return undefined;
}

function leadingDirectories(path: string) {
  const found: string[] = [];
  for (let end = path.indexOf("/"); end > 0; end = path.indexOf("/", end + 1)) found.push(path.slice(0, end));
  return found;
}

/**
 * The work tree's entry at `path`, not followed if it is a link, or nothing when it is missing.
 * A path below a directory that may not be searched (EACCES) is missing too, as native's check
 * finds it, so creating it reports the error. Another error, such as EIO, stops the restore.
 */
async function worktreeEntry(context: GitContext, path: string) {
  try {
    return await context.fs.promises.lstat(`${context.dir}/${path}`);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") return undefined;
    throw new RestoreFailure(`error: unable to stat '${path}': ${strerror(error)}\n`);
  }
}

/** The index the apply starts from with the stash's work tree at each path it writes. */
async function autoMergeTree(context: GitContext, writes: readonly StashChange[]) {
  const files: Map<string, TreeFile> = await indexEntries(context);
  for (const { path, work } of writes) {
    if (work) files.set(path, work);
    else files.delete(path);
  }
  return writeTree(context, files);
}

/**
 * Check the merged `tree` out at `writes`, as native's merge writes it. Native overwrites an
 * ignored file in the way and replaces a directory, which upstream's checkout refuses, so what
 * `classifyWrites` allowed there is removed first. So is the file of a path whose mode the merge
 * takes from the index, which upstream's checkout would otherwise write over in place with the
 * file's own mode: it is written once, created with the merged mode, as native's checkout
 * unlinks a file before it writes it.
 */
async function writeWorktree(
  context: GitContext,
  tree: string,
  writes: readonly StashChange[],
  rows: readonly git.StatusRow[],
  aliased: readonly string[],
  remoded: readonly StashChange[],
) {
  if (!writes.length) return;
  const listed = new Set(rows.map(([path]) => path));
  const files = new FileSystem(context.fs);
  for (const { path } of writes) if (!listed.has(path)) await clearPath(context, files, path);
  for (const path of aliased) await clearPath(context, files, path);
  const filepaths = writes.map(({ path }) => path);
  // The checkout analyzes every path before it writes one, and refuses a conflict first. With
  // HEAD left alone, it reads `tree` as it is, with no commit around it. A file is unlinked only
  // once the checkout is known to go ahead.
  const checkout = { ref: tree, noUpdateHead: true, filepaths };
  if (remoded.length) await checkoutWorktree(context, { ...checkout, dryRun: true });
  for (const { path } of remoded) await files.rm(`${context.dir}/${path}`);
  await checkoutWorktree(context, checkout);
}

/**
 * Remove what `classifyWrites` allowed where the stash writes `path`: an ignored file or link,
 * or a tree of empty directories, one level at a time with `rmdir`, which fails on anything else.
 * A tracked path's file `lstat` finds under another name (`aliased`, see `unlisted`) goes too,
 * as native's `checkout_entry` unlinks what it finds, so the new file has the stash's name.
 * Nothing is reached through a link: every leading directory must be a directory.
 */
async function clearPath(context: GitContext, files: FileSystem, path: string) {
  for (const dir of directories([path])) {
    const stats = await lstatIfThere(context, dir);
    if (!stats) return;
    if (!stats.isDirectory()) throw new GitFailure(`'${dir}' is no longer a directory`, 128);
  }
  const full = `${context.dir}/${path}`;
  const stats = await lstatIfThere(context, path);
  if (!stats) return;
  if (!stats.isDirectory()) return files.rm(full);
  await removeEmptyDirectories(context.fs, full);
}

/** Remove the directory `path` and the directories in it, each with `rmdir`. */
async function removeEmptyDirectories(fs: GitContext["fs"], path: string): Promise<void> {
  for (const name of await fs.promises.readdir(path)) {
    const inner = `${path}/${name}`;
    if ((await fs.promises.lstat(inner)).isDirectory()) await removeEmptyDirectories(fs, inner);
  }
  await fs.promises.rmdir(path);
}

/** Run `step`, then put back every index entry it changed, as native rolls back its lock. */
async function keepIndex(context: GitContext, step: () => Promise<void>) {
  const manager = { fs: new FileSystem(context.fs), gitdir: context.gitdir, cache: context.cache };
  let saved = new Map<string, IndexEntry>();
  await GitIndexManager.acquire(manager, (index) => {
    saved = new Map(index.entriesFlat.map((entry: IndexEntry) => [entry.path, { ...entry }]));
  });
  try {
    await step();
  } finally {
    await GitIndexManager.acquire(manager, (index) => putBack(index, saved));
  }
}

/** Replace the index's entries with `saved`, each with its own stats and mode. */
function putBack(index: GitIndex, saved: ReadonlyMap<string, IndexEntry>) {
  for (const { path } of index.entriesFlat) if (!saved.has(path)) index.delete({ filepath: path });
  for (const [path, entry] of saved) {
    index.delete({ filepath: path });
    index.insert({ filepath: path, oid: entry.oid, stats: entry });
    index.entriesMap.get(path)!.mode = entry.mode;
  }
}

type GitIndex = Parameters<Parameters<typeof GitIndexManager.acquire>[1]>[0];

type IndexEntry = { path: string; oid: string; mode: number } & typeof NO_STATS;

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
 * What native leaves staged at a path the stash changes: with `--index` and the stash's own
 * index, that index's entry; otherwise, as `unstage_changes_unless_new` resets it, the entry the
 * apply started from (`before`), which keeps a staged mode, or the stash's file where the path is
 * new.
 */
function restaged({ path, base, work, index }: StashChange, before?: ReadonlyMap<string, TreeFile>) {
  if (!before) return index;
  // A path the index no longer held, such as a gitlink whose deletion is staged, stays deleted.
  return base ? before.get(path) : work;
}

/**
 * The checkout staged each changed path's work-tree file; stage what native leaves instead (see
 * `restaged`). Returns the entries as the checkout left them, which are native's merge result.
 */
async function restage(
  context: GitContext,
  changes: readonly StashChange[],
  before: ReadonlyMap<string, TreeFile> | undefined,
) {
  const files = new FileSystem(context.fs);
  const merged = new Map<string, TreeFile>();
  await GitIndexManager.acquire(
    { fs: files, gitdir: context.gitdir, cache: context.cache },
    (staged) => {
      for (const { path, mode, oid } of staged.entriesFlat) merged.set(path, { mode, oid });
      for (const change of changes) {
        const { path, work } = change;
        const entry = restaged(change, before);
        if (sameFile(entry, work)) continue;
        staged.delete({ filepath: path });
        if (!entry) continue;
        staged.insert({ filepath: path, oid: entry.oid, stats: { ...NO_STATS, mode: entry.mode } });
      }
    },
  );
  return merged;
}
