import * as git from "#isomorphic-git";
import {
  arity,
  clean,
  configFlag,
  fatal,
  GitFailure,
  identity,
  options,
  text,
  type GitContext,
} from "./git-context";
import { conflictStatus, withIndexLock } from "./git-index";
import { requireSafeNames } from "./git-names";
import { applyStash, saveStash } from "./git-stash";
import { commitOf, exactRef, resolveRevision, shallowCommits, writePseudoref } from "./git-refs";

/**
 * Native `remove_merge_branch_state` (branch.c). `AUTO_MERGE` is a pseudoref, a file in the Git
 * directory. A `MERGE_AUTOSTASH` that `merge --autostash` left is saved to the stash list.
 */
export async function removeMergeState(context: GitContext, saveAutostash = true) {
  await removeFiles(context, ["MERGE_HEAD", "MERGE_RR", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE"]);
  if (saveAutostash) await autostash(context, false);
}

/**
 * Native `remove_branch_state` (branch.c), which a checkout that switched, `reset --hard` and
 * `reset --merge` run: end a cherry-pick or revert, then remove `SQUASH_MSG` and the merge state.
 */
export async function removeBranchState(
  context: GitContext,
  verbose: boolean,
  saveAutostash = true,
) {
  await sequencerCleanup(context, verbose);
  await removeFiles(context, ["SQUASH_MSG"]);
  await removeMergeState(context, saveAutostash);
}

/**
 * What native `commit` removes once HEAD moves (builtin/commit.c): the cherry-pick or revert it
 * concluded, the merge files except `MERGE_RR`, and `SQUASH_MSG`. It then applies the
 * merge's autostash.
 */
export async function removeCommitState(context: GitContext) {
  await sequencerCleanup(context, false);
  await removeFiles(context, ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "SQUASH_MSG"]);
  await autostash(context, true);
}

const SEQUENCER_HEADS = [
  ["CHERRY_PICK_HEAD", "cherry picking"],
  ["REVERT_HEAD", "revert"],
] as const;

/**
 * Native `sequencer_post_commit_cleanup`: remove a `CHERRY_PICK_HEAD` or `REVERT_HEAD` that
 * resolves, and `AUTO_MERGE`. When one was there and the sequencer's todo list is down to its
 * last line, the pick or revert just concluded was the last one, so `.git/sequencer` goes too.
 */
async function sequencerCleanup(context: GitContext, verbose: boolean) {
  let concluded = false;
  for (const [name, operation] of SEQUENCER_HEADS) {
    if ((await exactRef(context, name)) === undefined) continue;
    concluded = true;
    if ((await removeFile(context, name)) && verbose)
      await warn(context, `cancelling a ${operation} in progress`);
  }
  await removeFiles(context, ["AUTO_MERGE"]);
  if (concluded && (await lastPick(context)))
    await removeTree(context.fs, `${context.gitdir}/sequencer`);
}

/**
 * Native `have_finished_the_last_pick`: the todo list holds at most one line. A list it cannot
 * open is reported and read as not the last pick, so the commit or checkout that already
 * happened still succeeds.
 */
async function lastPick(context: GitContext) {
  const todo = await readTodo(context).catch(async (error: unknown) => {
    const path = shownPath(context, `${context.gitdir}/sequencer/todo`);
    await stderr(context, `error: unable to open '${path}': ${strerror(error)}\n`);
    return undefined;
  });
  if (todo === undefined) return false;
  const end = todo.indexOf("\n");
  return end === -1 || end === todo.length - 1;
}

/** `.git/sequencer/todo`, or undefined when there is none. */
export async function readTodo(context: GitContext) {
  try {
    return await text(context.fs, `${context.gitdir}/sequencer/todo`);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Native `remove_dir_recursively`. */
async function removeTree(fs: GitContext["fs"], path: string): Promise<void> {
  const stats = await fs.promises.lstat(path).catch(() => undefined);
  if (!stats) return;
  if (!stats.isDirectory()) return void (await fs.promises.unlink(path));
  for (const name of await fs.promises.readdir(path)) await removeTree(fs, `${path}/${name}`);
  await fs.promises.rmdir(path);
}

/**
 * Native `apply_save_autostash_ref` for `MERGE_AUTOSTASH`: apply the stash it names, or save it
 * to the stash list when `apply` is false or applying fails, then remove the ref.
 */
async function autostash(context: GitContext, apply: boolean) {
  const oid = await exactRef(context, AUTOSTASH);
  if (oid === undefined) return;
  await applyOrSave(context, oid, apply);
  await removeFiles(context, [AUTOSTASH]);
}

const AUTOSTASH = "MERGE_AUTOSTASH";

/** Native `apply_save_autostash_oid`. Its messages go to stderr; the stash's own output does not
 * reach the user. */
async function applyOrSave(context: GitContext, oid: string, apply: boolean) {
  if (apply && (await quietly(context, (quiet) => applyStash(quiet, oid, false)))) {
    await stderr(context, "Applied autostash.\n");
    return;
  }
  await saveStash(context, oid, "autostash");
  if (apply) {
    await stderr(context, "error: could not apply autostash; your changes are safe in the stash\n");
    return;
  }
  await stderr(
    context,
    'Autostash exists; creating a new stash entry.\nYour changes are safe in the stash.\nYou can run "git stash pop" or "git stash drop" at any time.\n',
  );
}

/** Run `step` with its output discarded, as native's `stash apply` child runs; whether it
 * succeeded. */
async function quietly(context: GitContext, step: (context: GitContext) => Promise<unknown>) {
  const discard = async () => undefined;
  const invocation = { ...context.invocation, stdout: discard, stderr: discard };
  // Like native, which only sees the child's exit status, any failure leaves the stash saved.
  return step({ ...context, invocation }).then(
    () => true,
    () => false,
  );
}

function stderr(context: GitContext, message: string) {
  return context.invocation.stderr(new TextEncoder().encode(message));
}

function warn(context: GitContext, message: string) {
  return stderr(context, `warning: ${message}\n`);
}

/** Native removes these with an unchecked `unlink`, so a file that cannot be removed stays. */
async function removeFiles(context: GitContext, names: readonly string[]) {
  for (const name of names) await removeFile(context, name);
}

/** Whether the unlink removed the file. */
function removeFile(context: GitContext, name: string) {
  return context.fs.promises.unlink(`${context.gitdir}/${name}`).then(
    () => true,
    () => false,
  );
}

/** A path as native's `git_path` prints it: from the working directory when it is below it. */
function shownPath(context: GitContext, path: string) {
  const cwd = context.invocation.cwd;
  return path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path;
}

const STRERROR = new Map([
  ["EACCES", "Permission denied"],
  ["EIO", "Input/output error"],
  ["EISDIR", "Is a directory"],
  ["ELOOP", "Too many levels of symbolic links"],
  ["ENOTDIR", "Not a directory"],
]);

/** C `strerror` for the errors a read of a Git file meets. */
function strerror(error: unknown) {
  const code = errorCode(error);
  const text = typeof code === "string" ? STRERROR.get(code) : undefined;
  return text ?? (error instanceof Error ? error.message : String(error));
}

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

const FAST_FORWARD = ["--ff", "--no-ff", "--ff-only"];

export async function gitMerge(context: GitContext, args: readonly string[]) {
  const parsed = options(args, FAST_FORWARD.concat("--abort", "--quit"), ["-m", "--message"]);
  // Native reads its config before it looks at any option, so a bad value stops every form.
  const advice = await resolveConflictAdvice(context);
  if (parsed.flags.has("--abort")) return abortMerge(context, args);
  // Native `--quit` forgets the merge and leaves the index and work tree alone.
  if (parsed.flags.has("--quit")) {
    arity(args, 1);
    return removeMergeState(context);
  }
  await requireNoMerge(context, advice);
  arity(parsed.paths, 1);
  await shallowCommits(context);
  const theirs = parsed.paths[0];
  // Resolve each side once and pass only these values on. Upstream's own lookup differs from
  // native Git's, and a tag named like the current branch would win over the branch.
  const target = await mergeTarget(context, theirs);
  const branch = await git.currentBranch(context);
  if (!branch) throw new GitFailure("merging in detached HEAD is unsupported", 129);
  const ours = `refs/heads/${branch}`;
  const head = await git.resolveRef({ ...context, ref: ours });
  const bases: string[] = await git.findMergeBase({ ...context, oids: [head, target.commit] });
  await requireSafeNames(context, [target.commit].concat(bases));
  // Like native, a merge that is already up to date leaves the index alone and needs no lock.
  if (bases.includes(target.commit)) return recordHead(context, head);
  const merge = { parsed, target, ours, head };
  return withIndexLock(context, () => mergeCommit(context, merge));
}

/**
 * Native merge records where HEAD was as `ORIG_HEAD` once it has the merge bases. Waffle writes
 * it after its own checks instead, so a merge Waffle refuses changes nothing.
 */
function recordHead(context: GitContext, head: string) {
  return writePseudoref(context, "ORIG_HEAD", head);
}

/** Native's `advice.resolveConflict`, which `merge`, `commit` and the checkouts read first. */
export function resolveConflictAdvice(context: GitContext) {
  return configFlag(context, "advice.resolveConflict", true);
}

interface Merge {
  readonly parsed: ReturnType<typeof options>;
  readonly target: { readonly ref: string; readonly commit: string };
  readonly ours: string;
  readonly head: string;
}

async function mergeCommit(context: GitContext, { parsed, target, ours, head }: Merge) {
  const theirs = parsed.paths[0];
  await clean(context);
  const author = await identity(context, "AUTHOR");
  const committer = await identity(context, "COMMITTER");
  const message = parsed.named.get("-m") ?? parsed.named.get("--message");
  // Native's `--ff`, `--no-ff` and `--ff-only` set one value, so the last one given wins.
  const fastForward = parsed.order.findLast((flag) => FAST_FORWARD.includes(flag));
  const merge = {
    ...context,
    ours,
    theirs: target.ref,
    author,
    committer,
    fastForward: fastForward !== "--no-ff",
    fastForwardOnly: fastForward === "--ff-only",
    message,
  };
  // The checkout preflight prevents an untracked file from being overwritten.
  await git.checkout({ ...context, ref: target.commit, dryRun: true, noUpdateHead: true });
  await recordHead(context, head);
  try {
    await git.merge({ ...merge, abortOnConflict: false });
    await git.checkout({ ...context, ref: ours });
  } catch (error) {
    if (error instanceof git.Errors.FastForwardError) throw await notFastForward(context);
    if (!(error instanceof git.Errors.MergeConflictError)) throw error;
    await writeMergeState(context, {
      commit: target.commit,
      message: message ?? `Merge branch '${theirs}'`,
      noFastForward: fastForward === "--no-ff",
      conflicts: error.data.filepaths,
      // The patched merge adds the result's tree; see scripts/patch-git-source.ts.
      tree: (error.data as typeof error.data & { readonly tree: string }).tree,
    });
    throw new GitFailure(error.message, 1);
  }
}

/** Native's refusal of `--ff-only` for diverged branches, with `advice.diverging`'s hint. */
async function notFastForward(context: GitContext) {
  const hint = (await configFlag(context, "advice.diverging", true))
    ? "hint: Diverging branches can't be fast-forwarded, you need to either:\nhint:\nhint: \tgit merge --no-ff\nhint:\nhint: or:\nhint:\nhint: \tgit rebase\nhint:\nhint: Disable this message with \"git config set advice.diverging false\"\n"
    : "";
  return new GitFailure(`${hint}fatal: Not possible to fast-forward, aborting.\n`, 128, true);
}

/**
 * Native `write_merge_state` and the `AUTO_MERGE` ref merge-ort writes: the other side, the
 * message with the conflicted paths listed as comments, `no-ff` when the merge must not
 * fast-forward, and the tree of the merge result with its conflict markers.
 */
async function writeMergeState(
  context: GitContext,
  state: {
    readonly commit: string;
    readonly message: string;
    readonly noFastForward: boolean;
    readonly conflicts: readonly string[];
    readonly tree: string;
  },
) {
  const write = (name: string, value: string) =>
    context.fs.promises.writeFile(`${context.gitdir}/${name}`, value);
  const listed = state.conflicts.toSorted(byteOrder).map((path) => commented(`\t${path}`));
  await writePseudoref(context, "AUTO_MERGE", state.tree);
  await write("MERGE_HEAD", `${state.commit}\n`);
  await write("MERGE_MODE", state.noFastForward ? "no-ff" : "");
  await write("MERGE_MSG", `${state.message}\n\n# Conflicts:\n${listed.join("")}`);
}

/**
 * Native `strbuf_add_commented_lines`: `#` before each line, and a space before a line that is
 * neither empty nor starts with a tab.
 */
function commented(text: string) {
  return text
    .split("\n")
    .map((line) => (line === "" || line.startsWith("\t") ? `#${line}\n` : `# ${line}\n`))
    .join("");
}

const encoder = new TextEncoder();

/** Compare two paths by their UTF-8 bytes, as the index orders them. */
function byteOrder(a: string, b: string) {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  const at = left.findIndex((byte, index) => byte !== right[index]);
  if (at >= 0 && at < right.length) return left[at]! - right[at]!;
  return left.length - right.length;
}

/**
 * Native `merge --abort`: take the autostash aside, `reset --merge`, which ends the merge and
 * any cherry-pick or revert and removes `SQUASH_MSG`, then apply the autostash. Native deletes
 * `MERGE_AUTOSTASH` first; Waffle keeps it until the stash is applied or saved, so a failure on
 * the way never leaves the autostash unreachable.
 */
async function abortMerge(context: GitContext, args: readonly string[]) {
  arity(args, 1);
  if (!(await present(context, "MERGE_HEAD")))
    throw fatal("There is no merge to abort (MERGE_HEAD missing).");
  return withIndexLock(context, async () => {
    await requireSafeNames(context);
    const stash = await exactRef(context, AUTOSTASH);
    await git.abortMerge(context);
    // `reset --merge` records where HEAD was, as every reset does.
    const head = await git.resolveRef({ ...context, ref: "HEAD" });
    await writePseudoref(context, "ORIG_HEAD", head);
    await removeBranchState(context, false, false);
    if (stash === undefined) return;
    await applyOrSave(context, stash, true);
    await removeFiles(context, [AUTOSTASH]);
  });
}

/**
 * Refuse to start a merge over an unfinished operation, as native `cmd_merge` does before it
 * reads the merge target, all with exit 128: unmerged index entries, then `MERGE_HEAD`, then a
 * `CHERRY_PICK_HEAD` that resolves. A revert in progress does not stop a merge.
 */
async function requireNoMerge(context: GitContext, advice: boolean) {
  if ((await conflictStatus(context)).size) throw unresolved("Merging", advice);
  const hint = advice ? "Please, commit your changes before you merge.\n" : "";
  if (await present(context, "MERGE_HEAD"))
    throw fatal(`You have not concluded your merge (MERGE_HEAD exists).\n${hint}`.trimEnd());
  if ((await exactRef(context, "CHERRY_PICK_HEAD")) !== undefined)
    throw fatal(`You have not concluded your cherry-pick (CHERRY_PICK_HEAD exists).\n${hint}`.trimEnd());
}

/** Native `die_resolve_conflict`: `Merging` or `Committing` is not possible, with its advice. */
export function unresolved(doing: "Merging" | "Committing", advice: boolean) {
  const hint = advice
    ? "hint: Fix them up in the work tree, and then use 'git add/rm <file>'\nhint: as appropriate to mark resolution and make a commit.\n"
    : "";
  return new GitFailure(
    `error: ${doing} is not possible because you have unmerged files.\n${hint}fatal: Exiting because of an unresolved conflict.\n`,
    128,
    true,
  );
}

/** Whether a name exists in the Git directory, as native `file_exists` (`lstat`) sees it: a
 * dangling symbolic link exists. */
async function present(context: GitContext, name: string) {
  try {
    await context.fs.promises.lstat(`${context.gitdir}/${name}`);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

/**
 * Resolve the merge target once, as native `get_merge_parent` does, and peel it to a commit.
 * Upstream merge gets the full ref when the name is one, so its labels stay the branch name,
 * and the commit otherwise (`HEAD~1`, an object ID or a prefix of one). The commit is what the
 * preflight, merge bases and dry run use.
 */
async function mergeTarget(context: GitContext, theirs: string) {
  const unknown = new GitFailure(`merge: ${theirs} - not something we can merge`, 1);
  const revision = await resolveRevision(context, theirs);
  if (revision === undefined) throw unknown;
  const commit = await commitOf(context, revision.oid);
  if (commit === undefined) throw unknown;
  return { ref: revision.ref ?? commit, commit };
}
