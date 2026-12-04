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
import { createLock, requireMergedIndex, withIndexLock } from "./git-index";
import { removeBranchState } from "./git-merge";
import { requireNewPaths, requireSafeNames } from "./git-names";
import { exactRef, writePseudoref } from "./git-refs";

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
  // Native maps a failed subcommand to 128, but a push it assumed (`git stash`, `git stash -m x`)
  // to 1.
  const failure = parsed.paths[0] === undefined ? 1 : 128;
  if (op === "push") return withIndexLock(context, () => push(context, parsed, failure));
  if (op === "clear" || op === "drop") {
    await git.stash({ ...context, op, refIdx });
    return;
  }
  return withIndexLock(context, async () => {
    const applied = applyStash(context, entries[refIdx].oid, parsed.flags.has("--index"));
    if (op === "apply") return applied;
    // Native `pop` keeps the entry when the apply fails, and says so on stdout.
    await applied.catch(async (error: unknown) => {
      await output(context, "The stash entry is kept in case you need it again.\n");
      throw error;
    });
    await git.stash({ ...context, op: "drop", refIdx });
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

async function push(context: GitContext, parsed: ReturnType<typeof options>, failure: number) {
  // Native refreshes the index first; with a resolved merge the stash is saved as usual.
  await requireMergedIndex(context, "could not write index", failure);
  await requireSafeNames(context);
  // Upstream's scan writes refreshed stats to the index; the push may still refuse a new path.
  const rows = await git.statusMatrix({ ...context, refresh: false });
  const untracked =
    parsed.flags.has("-u") || parsed.flags.has("--include-untracked")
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
  const oid = await snapshot(context, head, tracked, untracked, label);
  await saveStash(context, oid, label);
  await git.checkout({ ...context, ref: head, noUpdateHead: true, force: true });
  for (const path of untracked) await context.fs.promises.unlink(`${context.dir}/${path}`);
  // Native resets with `git reset --hard`, which records where HEAD was and ends any merge,
  // cherry-pick or revert.
  await writePseudoref(context, "ORIG_HEAD", head);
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
  untracked: string[],
  message: string,
) {
  const author = await identity(context, "AUTHOR");
  const committer = await identity(context, "COMMITTER");
  const commit = (parent: string[], tree: string, message: string) =>
    git.commit({ ...context, parent, tree, message, author, committer, noUpdateBranch: true });
  const staged = await indexEntries(context);
  const index = await commit([head], await writeTree(context, staged), "index on stash base");
  const autocrlf = await git.getConfig({ ...context, path: "core.autocrlf" });
  const work = new Map(staged);
  for (const [filepath, , status] of tracked) {
    if (status === 0) work.delete(filepath);
    else work.set(filepath, await worktreeBlob(context, filepath, autocrlf));
  }
  const parent = [head, index];
  if (untracked.length) {
    const files = new Map<string, TreeFile>();
    for (const filepath of untracked)
      files.set(filepath, await worktreeBlob(context, filepath, autocrlf));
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

/** Store a work-tree file as native `git add` would: its bytes with `core.autocrlf` applied,
 * and the mode upstream's `normalizeMode` gives its stats, or a symbolic link's target. */
async function worktreeBlob(context: GitContext, filepath: string, autocrlf: unknown) {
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
  const blob = await files.read(path, { autocrlf });
  if (!(blob instanceof Uint8Array)) throw new git.Errors.NotFoundError(filepath);
  const mode = stats.mode & 0o111 ? 0o100755 : 0o100644;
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

/**
 * The paths the stash changes: where its base, work-tree and index commits do not all hold the
 * same blob. Applied onto its base, the stash touches only these.
 */
async function stashPaths(context: GitContext, commits: readonly string[]) {
  const paths: string[] = await git.walk({
    ...context,
    trees: commits.map((ref) => git.TREE({ ref })),
    map: async (filepath, entries) => {
      const oids = await Promise.all(entries.map((entry) => blobOid(entry)));
      return oids.every((oid) => oid === oids[0]) ? undefined : filepath;
    },
  });
  return paths;
}

async function blobOid(entry: git.WalkerEntry | null) {
  if (!entry || (await entry.type()) === "tree") return undefined;
  return entry.oid();
}

/**
 * Native `stash apply` merges the stash into the work tree, so a local change elsewhere stays
 * and only a change, or an untracked file, at a path the stash changes refuses it. Waffle
 * applies the stash onto its own base, where that merge is the stash itself.
 */
async function requireUntouched(context: GitContext, changed: readonly string[]) {
  const paths = new Set(changed);
  const rows = await git.statusMatrix({ ...context, refresh: false });
  const touched = rows.filter(
    ([path, head, work, stage]) => paths.has(path) && (head !== work || head !== stage),
  );
  if (touched.length) throw new GitFailure("local changes would be overwritten", 1);
}

/**
 * Native `do_store_stash`: push `oid` onto `refs/stash` with `message` in its reflog, as one
 * ref update under `refs/stash.lock`. The previous value is read under the lock, so another
 * command's stash is never dropped from the reflog, and another command's lock fails this one.
 * The reflog records the committer, as every native reflog does.
 */
export async function saveStash(context: GitContext, oid: string, message: string) {
  const committer = await identity(context, "COMMITTER");
  const timestamp = committer.timestamp ?? Math.floor(Date.now() / 1000);
  const offset = committer.timezoneOffset ?? new Date().getTimezoneOffset();
  const zone = `${offset > 0 ? "-" : "+"}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}${String(Math.abs(offset) % 60).padStart(2, "0")}`;
  const ref = `${context.gitdir}/refs/stash`;
  const lock = `${ref}.lock`;
  await createLock(context, lock);
  let renamed = false;
  try {
    const old = (await exactRef(context, "refs/stash")) ?? "0".repeat(40);
    await context.fs.promises.writeFile(lock, `${oid}\n`);
    const who = `${committer.name} <${committer.email}> ${timestamp} ${zone}`;
    await appendStashLog(context, `${old} ${oid} ${who}\t${message}\n`);
    await context.fs.promises.rename(lock, ref);
    renamed = true;
  } finally {
    context.cache.heldFiles?.delete(lock);
    if (!renamed) await context.fs.promises.unlink(lock).catch(() => undefined);
  }
}

/** Append to the stash's reflog. Native `log_ref_setup` replaces an empty directory there. */
async function appendStashLog(context: GitContext, line: string) {
  const path = `${context.gitdir}/logs/refs/stash`;
  const stats = await context.fs.promises.lstat(path).catch(() => undefined);
  if (stats?.isDirectory()) await context.fs.promises.rmdir(path);
  const log = stats && !stats.isDirectory() ? await text(context.fs, path) : "";
  await new FileSystem(context.fs).mkdir(`${context.gitdir}/logs/refs`);
  await context.fs.promises.writeFile(path, `${log}${line}`);
}

export async function applyStash(context: GitContext, oid: string, restoreIndex: boolean) {
  const { commit } = await git.readCommit({ ...context, oid });
  const [base, index, untracked] = commit.parent;
  if (!base || !index || commit.parent.length > 3) throw new GitFailure("invalid stash commit");
  await requireSafeNames(context, [oid].concat(commit.parent));
  await requireMergedIndex(context, "could not write index", 128);
  if ((await git.resolveRef({ ...context, ref: "HEAD" })) !== base)
    throw new GitFailure("stash apply currently requires its original HEAD", 1);
  const changed = await stashPaths(context, [base, oid, index]);
  await requireUntouched(context, changed);
  const loose = untracked ? await git.listFiles({ ...context, ref: untracked }) : [];
  for (const path of loose) {
    if (await exists(context.fs, `${context.dir}/${path}`))
      throw new GitFailure(`untracked file '${path}' would be overwritten`, 1);
  }
  await git.checkout({ ...context, ref: oid, noUpdateHead: true, dryRun: true });
  await git.checkout({ ...context, ref: oid, noUpdateHead: true });
  const ref = restoreIndex ? index : base;
  for (const filepath of changed) await git.resetIndex({ ...context, filepath, ref });
  for (const filepath of loose) {
    const { blob } = await git.readBlob({ ...context, oid: untracked, filepath });
    await new FileSystem(context.fs).write(`${context.dir}/${filepath}`, blob);
  }
  // Native's merge records its result as `AUTO_MERGE`. Applied onto its own base, the stash's
  // work-tree commit is that result.
  await writePseudoref(context, "AUTO_MERGE", commit.tree);
}
