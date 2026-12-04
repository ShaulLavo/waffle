import * as git from "#isomorphic-git";
import { GitIndexManager } from "#isomorphic-git/managers";
import { FileSystem } from "#isomorphic-git/models";
import {
  arity,
  clean,
  exists,
  GitFailure,
  identity,
  options,
  output,
  text,
  type GitContext,
} from "./git-context";
import { trustsExecutableBit } from "./git-convert";
import { withIndexLock } from "./git-index";
import { requireNewPaths, requireSafeNames } from "./git-names";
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
  const entries = await stashEntries(context);
  const refIdx = stashIndex(parsed.paths[1]);
  if (op !== "push" && op !== "clear" && refIdx >= entries.length)
    throw new GitFailure("no stash entry found", 1);
  if (op === "push") return withIndexLock(context, () => push(context, parsed));
  if (op === "clear" || op === "drop") {
    await git.stash({ ...context, op, refIdx });
    return;
  }
  return withIndexLock(context, async () => {
    await apply(context, entries[refIdx].oid, parsed.flags.has("--index"));
    if (op === "pop") await git.stash({ ...context, op: "drop", refIdx });
  });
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
  const path = `${context.gitdir}/logs/refs/stash`;
  if (!(await exists(context.fs, path))) return [];
  return (await text(context.fs, path))
    .split("\n")
    .reverse()
    .filter(Boolean)
    .map((line) => {
      const oid = line.split(" ")[1];
      if (!/^[a-f0-9]{40}$/.test(oid) || !line.includes("\t"))
        throw new GitFailure("invalid stash reflog");
      return { oid, message: line.slice(line.indexOf("\t") + 1) };
    });
}

async function push(context: GitContext, parsed: ReturnType<typeof options>) {
  if (await exists(context.fs, `${context.gitdir}/MERGE_HEAD`))
    throw new GitFailure("finish or abort the current merge first", 1);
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
  await saveEntry(context, oid, label);
  await checkoutWorktree(context, { ref: head, noUpdateHead: true, force: true });
  for (const path of untracked) await context.fs.promises.unlink(`${context.dir}/${path}`);
  await removeEmptiedDirectories(context, untracked);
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

/** The index's stage-0 entries. Like `git.commit` from the index, refuse unmerged paths. */
async function indexEntries(context: GitContext) {
  const entries = new Map<string, TreeFile>();
  const unmerged: string[] = [];
  await GitIndexManager.acquire(
    { fs: new FileSystem(context.fs), gitdir: context.gitdir, cache: context.cache },
    (index) => {
      for (const entry of index.entriesFlat) {
        if (entry.flags.stage) unmerged.push(entry.path);
        else entries.set(entry.path, { mode: entry.mode, oid: entry.oid });
      }
    },
  );
  if (unmerged.length) throw new git.Errors.UnmergedPathsError(unmerged);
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

async function saveEntry(context: GitContext, oid: string, message: string) {
  const author = await identity(context, "AUTHOR");
  const timestamp = author.timestamp ?? Math.floor(Date.now() / 1000);
  const offset = author.timezoneOffset ?? new Date().getTimezoneOffset();
  const zone = `${offset > 0 ? "-" : "+"}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}${String(Math.abs(offset) % 60).padStart(2, "0")}`;
  const old = (await stashEntries(context))[0]?.oid ?? "0".repeat(40);
  const path = `${context.gitdir}/logs/refs/stash`;
  const log = (await exists(context.fs, path)) ? await text(context.fs, path) : "";
  await new FileSystem(context.fs).mkdir(`${context.gitdir}/logs/refs`);
  await context.fs.promises.writeFile(
    path,
    `${log}${old} ${oid} ${author.name} <${author.email}> ${timestamp} ${zone}\t${message}\n`,
  );
  await git.writeRef({ ...context, ref: "refs/stash", value: oid, force: true });
}

async function apply(context: GitContext, oid: string, restoreIndex: boolean) {
  const { commit } = await git.readCommit({ ...context, oid });
  const [base, index, untracked] = commit.parent;
  if (!base || !index || commit.parent.length > 3) throw new GitFailure("invalid stash commit");
  await requireSafeNames(context, [oid].concat(commit.parent));
  await clean(context);
  if ((await git.resolveRef({ ...context, ref: "HEAD" })) !== base)
    throw new GitFailure("stash apply currently requires its original HEAD", 1);
  const loose = untracked ? await git.listFiles({ ...context, ref: untracked }) : [];
  for (const path of loose) {
    if (await exists(context.fs, `${context.dir}/${path}`))
      throw new GitFailure(`untracked file '${path}' would be overwritten`, 1);
  }
  await git.checkout({ ...context, ref: oid, noUpdateHead: true, dryRun: true });
  await checkoutWorktree(context, { ref: oid, noUpdateHead: true });
  const ref = restoreIndex ? index : base;
  const paths = new Set(
    (await git.listFiles(context)).concat(await git.listFiles({ ...context, ref })),
  );
  for (const filepath of paths) await git.resetIndex({ ...context, filepath, ref });
  for (const filepath of loose) {
    const { blob } = await git.readBlob({ ...context, oid: untracked, filepath });
    await new FileSystem(context.fs).write(`${context.dir}/${filepath}`, blob);
  }
}
