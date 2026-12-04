import * as git from "#isomorphic-git";
import {
  arity,
  clean,
  configFlag,
  GitFailure,
  identity,
  options,
  type GitContext,
} from "./git-context";
import { conflictStatus, withIndexLock } from "./git-index";
import { requireSafeNames } from "./git-names";
import { commitOf, exactRef, resolveRevision, shallowCommits } from "./git-refs";

/** Native `remove_merge_branch_state`. `AUTO_MERGE` is a pseudoref, a file in the Git directory. */
export function removeMergeState(context: GitContext) {
  return removeFiles(context, ["MERGE_HEAD", "MERGE_RR", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE"]);
}

const SEQUENCER_HEADS = [
  ["CHERRY_PICK_HEAD", "cherry picking"],
  ["REVERT_HEAD", "revert"],
] as const;

/**
 * Native `remove_branch_state`, which a checkout that switched and `reset --hard` run: cancel a
 * cherry-pick or revert in progress (`sequencer_post_commit_cleanup`), then remove `SQUASH_MSG`
 * and the merge state. Waffle has no sequencer, so `.git/sequencer` is left alone.
 */
export async function removeBranchState(context: GitContext, verbose: boolean) {
  for (const [name, operation] of SEQUENCER_HEADS) {
    if ((await exactRef(context, name)) === undefined) continue;
    await removeFiles(context, [name]);
    const warning = `warning: cancelling a ${operation} in progress\n`;
    if (verbose) await context.invocation.stderr(new TextEncoder().encode(warning));
  }
  await removeFiles(context, ["SQUASH_MSG"]);
  await removeMergeState(context);
}

/** Native removes these with an unchecked `unlink`, so a file that cannot be removed stays. */
async function removeFiles(context: GitContext, names: readonly string[]) {
  for (const name of names)
    await context.fs.promises.unlink(`${context.gitdir}/${name}`).catch(() => undefined);
}

const FAST_FORWARD = ["--ff", "--no-ff", "--ff-only"];

export async function gitMerge(context: GitContext, args: readonly string[]) {
  const parsed = options(args, FAST_FORWARD.concat("--abort", "--quit"), ["-m", "--message"]);
  if (parsed.flags.has("--abort")) return abortMerge(context, args);
  // Native `--quit` forgets the merge and leaves the index and work tree alone.
  if (parsed.flags.has("--quit")) {
    arity(args, 1);
    return removeMergeState(context);
  }
  await requireNoMerge(context);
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
  if (bases.includes(target.commit)) return;
  const merge = { parsed, target, ours, head };
  return withIndexLock(context, () => mergeCommit(context, merge));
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
  try {
    await git.merge({ ...merge, abortOnConflict: false });
    await git.checkout({ ...context, ref: ours });
  } catch (error) {
    if (error instanceof git.Errors.FastForwardError)
      throw new GitFailure("Not possible to fast-forward, aborting.");
    if (!(error instanceof git.Errors.MergeConflictError)) throw error;
    await context.fs.promises.writeFile(`${context.gitdir}/ORIG_HEAD`, `${head}\n`);
    await context.fs.promises.writeFile(`${context.gitdir}/MERGE_HEAD`, `${target.commit}\n`);
    await context.fs.promises.writeFile(
      `${context.gitdir}/MERGE_MSG`,
      `${message ?? `Merge branch '${theirs}'`}\n`,
    );
    throw new GitFailure(error.message, 1);
  }
}

async function abortMerge(context: GitContext, args: readonly string[]) {
  arity(args, 1);
  if (!(await present(context, "MERGE_HEAD")))
    throw new GitFailure("There is no merge to abort (MERGE_HEAD missing).");
  return withIndexLock(context, async () => {
    await requireSafeNames(context);
    await git.abortMerge(context);
    await removeMergeState(context);
  });
}

/**
 * Refuse to start a merge over an unfinished operation, as native `cmd_merge` does before it
 * reads the merge target, all with exit 128: unmerged index entries, then `MERGE_HEAD`, then a
 * `CHERRY_PICK_HEAD` that resolves. A revert in progress does not stop a merge.
 */
async function requireNoMerge(context: GitContext) {
  if ((await conflictStatus(context)).size)
    throw new GitFailure(
      "Merging is not possible because you have unmerged files.\nExiting because of an unresolved conflict.",
    );
  const advice = (await configFlag(context, "advice.resolveConflict", true))
    ? "\nPlease, commit your changes before you merge."
    : "";
  if (await present(context, "MERGE_HEAD"))
    throw new GitFailure(`You have not concluded your merge (MERGE_HEAD exists).${advice}`);
  if ((await exactRef(context, "CHERRY_PICK_HEAD")) !== undefined)
    throw new GitFailure(
      `You have not concluded your cherry-pick (CHERRY_PICK_HEAD exists).${advice}`,
    );
}

/** Whether a name exists in the Git directory, as native `file_exists` (`lstat`) sees it: a
 * dangling symbolic link exists. */
async function present(context: GitContext, name: string) {
  try {
    await context.fs.promises.lstat(`${context.gitdir}/${name}`);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return false;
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
