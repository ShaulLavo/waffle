import * as git from "isomorphic-git";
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
import { requireUtf8Names } from "./git-names";
import { commitOf, resolveRevision, shallowCommits } from "./git-refs";

export async function clearMerge(context: GitContext) {
  for (const name of ["MERGE_HEAD", "MERGE_MSG"]) {
    const path = `${context.dir}/.git/${name}`;
    if (await exists(context.fs, path)) await context.fs.promises.unlink(path);
  }
}

export async function gitMerge(context: GitContext, args: readonly string[]) {
  const parsed = options(args, ["--ff-only", "--no-ff", "--abort"], ["-m", "--message"]);
  const merging = await exists(context.fs, `${context.dir}/.git/MERGE_HEAD`);
  if (parsed.flags.has("--abort")) {
    arity(args, 1);
    if (!merging) throw new GitFailure("no merge to abort");
    return withIndexLock(context, () => abort(context));
  }
  arity(parsed.paths, 1);
  if (merging) throw new GitFailure("finish or abort the current merge first", 1);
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
  await requireUtf8Names(context, [target.commit].concat(bases));
  // Native refuses any merge while the index has conflict stages, even one already up to date.
  if ((await conflictStatus(context)).size)
    throw new GitFailure("Merging is not possible because you have unmerged files.", 128);
  // Like native, a merge that is already up to date leaves the index alone and needs no lock.
  if (bases.includes(target.commit)) return;
  const merge = { parsed, target, ours, head };
  return withIndexLock(context, () => mergeCommit(context, merge));
}

async function abort(context: GitContext) {
  await requireUtf8Names(context);
  await git.abortMerge(context);
  await clearMerge(context);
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
  // The checkout preflight prevents an untracked file from being overwritten.
  await git.checkout({ ...context, ref: target.commit, dryRun: true, noUpdateHead: true });
  try {
    await git.merge({ ...merge, abortOnConflict: false });
    await git.checkout({ ...context, ref: ours });
  } catch (error) {
    if (!(error instanceof git.Errors.MergeConflictError)) throw error;
    await context.fs.promises.writeFile(`${context.dir}/.git/ORIG_HEAD`, `${head}\n`);
    await context.fs.promises.writeFile(`${context.dir}/.git/MERGE_HEAD`, `${target.commit}\n`);
    await context.fs.promises.writeFile(
      `${context.dir}/.git/MERGE_MSG`,
      `${message ?? `Merge branch '${theirs}'`}\n`,
    );
    throw new GitFailure(error.message, 1);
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
