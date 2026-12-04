import * as git from "#isomorphic-git";
import { checkoutWorktree } from "./git-worktree";
import {
  arity,
  clean,
  exists,
  GitFailure,
  identity,
  options,
  type GitContext,
} from "./git-context";
import { conflictStatus, withIndexLock } from "./git-index";
import { requireSafeNames } from "./git-names";
import { commitOf, resolveRevision, shallowCommits } from "./git-refs";

export async function clearMerge(context: GitContext) {
  for (const name of ["MERGE_HEAD", "MERGE_MSG"]) {
    const path = `${context.gitdir}/${name}`;
    if (await exists(context.fs, path)) await context.fs.promises.unlink(path);
  }
}

export async function gitMerge(context: GitContext, args: readonly string[]) {
  const parsed = options(args, ["--ff-only", "--no-ff", "--abort"], ["-m", "--message"]);
  if (parsed.flags.has("--abort")) return abortMerge(context, args);
  await requireNoMerge(context);
  arity(parsed.paths, 1);
  if (parsed.flags.has("--ff-only") && parsed.flags.has("--no-ff"))
    throw new GitFailure("incompatible merge flags", 129);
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
  const merge = {
    ...context,
    ours,
    theirs: target.ref,
    author,
    committer,
    fastForward: !parsed.flags.has("--no-ff"),
    fastForwardOnly: parsed.flags.has("--ff-only"),
    message,
  };
  // The checkout preflight prevents a local change or untracked file from being overwritten, and
  // refuses with exit 1 as native's merge does.
  await checkoutWorktree(context, { ref: target.commit, dryRun: true, noUpdateHead: true });
  try {
    await git.merge({ ...merge, abortOnConflict: false });
    await checkoutWorktree(context, { ref: ours });
  } catch (error) {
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
  if (!(await exists(context.fs, `${context.gitdir}/MERGE_HEAD`)))
    throw new GitFailure("There is no merge to abort (MERGE_HEAD missing).");
  return withIndexLock(context, async () => {
    await requireSafeNames(context);
    await git.abortMerge(context);
    await clearMerge(context);
  });
}

/**
 * Refuse to start a merge over an unfinished one, as native `cmd_merge` does before it reads
 * the merge target: unmerged index entries first, then `MERGE_HEAD`, both exit 128.
 */
async function requireNoMerge(context: GitContext) {
  if ((await conflictStatus(context)).size)
    throw new GitFailure("Merging is not possible because you have unmerged files.");
  if (await exists(context.fs, `${context.gitdir}/MERGE_HEAD`))
    throw new GitFailure(
      "You have not concluded your merge (MERGE_HEAD exists).\nPlease, commit your changes before you merge.",
    );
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
