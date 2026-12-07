/// <reference path="./isomorphic-git-patched.d.ts" />
import { abbrevSetting, abbreviator, type AbbrevLength } from "./git-abbrev";
import {
  readTodo,
  removeBranchState,
  removeCommitState,
  resolveConflictAdvice,
  unresolved,
} from "./git-merge";
import { conflictStatus, requireMergedIndex, warn, withIndexLock } from "./git-index";
import { checkoutWorktree } from "./git-worktree";
import { requireRefNames, requireSafeNames } from "./git-names";
import { logConfig, logFormat, logOutputEncoding, renderLog } from "./git-log-format";
import {
  branchUpstreamConfig,
  checkFetchRefspecs,
  commitOf,
  deleteRef,
  exactRef,
  followRef,
  matchingRefs,
  remoteTracking,
  resolveRevision,
  storedRef,
  trackingRefs,
} from "./git-refs";
import * as git from "#isomorphic-git";
import { GitConfigManager } from "#isomorphic-git";
import { FileSystem } from "#isomorphic-git/models";
import {
  advice,
  arity,
  clean,
  configFlag,
  fatal,
  GitFailure,
  identity,
  exists,
  text,
  options,
  output,
  type GitContext,
} from "./git-context";

export async function gitCommit(context: GitContext, args: readonly string[]) {
  const parsed = options(args, ["--allow-empty", "-q", "--quiet"], ["-m", "--message"]);
  arity(parsed.paths, 0);
  const message = parsed.named.get("-m") ?? parsed.named.get("--message");
  if (!message)
    throw new GitFailure(
      "commit requires a nonempty -m message; editors and hooks are unsupported",
      129,
    );
  const advice = await resolveConflictAdvice(context);
  return withIndexLock(context, () =>
    commit(context, message, parsed.flags.has("--allow-empty"), advice),
  );
}

async function commit(context: GitContext, message: string, allowEmpty: boolean, advice: boolean) {
  await requireSafeNames(context);
  // Native's index refresh lists each unmerged path on stdout, then the commit dies.
  const unmerged = Array.from((await conflictStatus(context)).keys());
  if (unmerged.length) {
    await output(context, unmerged.map((path) => `U\t${path}\n`).join(""));
    throw unresolved("Committing", advice);
  }
  const mergeHead = `${context.gitdir}/MERGE_HEAD`;
  const parent = (await exists(context.fs, mergeHead))
    ? [
        await git.resolveRef({ ...context, ref: "HEAD" }),
        (await text(context.fs, mergeHead)).trim(),
      ]
    : undefined;
  const picked = parent === undefined ? await pickedAuthor(context) : undefined;
  const author = picked ?? (await identity(context, "AUTHOR"));
  const committer = await identity(context, "COMMITTER");
  try {
    await git.commit({
      ...context,
      message,
      author,
      committer,
      disallowEmpty: parent === undefined && !allowEmpty,
      parent,
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EmptyCommitError")
      throw new GitFailure("nothing to commit", 1);
    throw error;
  }
  await removeCommitState(context);
}

/**
 * Native `commit` concluding a cherry-pick (`CHERRY_PICK_HEAD` without `MERGE_HEAD`) keeps the
 * picked commit's author, name, email and date, over `GIT_AUTHOR_*` (`determine_author_info`
 * in builtin/commit.c, Git v2.56.0).
 */
async function pickedAuthor(context: GitContext) {
  const picked = await exactRef(context, "CHERRY_PICK_HEAD");
  if (picked === undefined) return undefined;
  return (await git.readCommit({ ...context, oid: picked })).commit.author;
}

export async function gitLog(context: GitContext, args: readonly string[]) {
  // Native reads the config, then the options, before it looks at any revision.
  const config = await logConfig(context);
  const format = await logFormat(context, args, config);
  // A bare `--pretty` is the default layout and a bare `--format` is not an option; neither
  // takes the next argument.
  const parsed = logOptions(args);
  const count = Number(
    parsed.named.get("-n") ?? parsed.named.get("--max-count") ?? Number.MAX_SAFE_INTEGER,
  );
  if (!Number.isSafeInteger(count) || count < 0) throw new GitFailure("invalid log count", 129);
  if (parsed.flags.has("--format")) await refuseBareFormat(context, args);
  arity(parsed.paths, 0, 1);
  const encoding = logOutputEncoding(config.encoding);
  const ref = parsed.paths[0] ?? "HEAD";
  if (count === 0) return;
  const commits = parsed.flags.has("--first-parent")
    ? await firstParent(context, ref, count)
    : await git.log({ ...context, ref, depth: count });
  if (format.kind === "medium") {
    const id = await commitId(context, format.abbrevCommit);
    const entries: string[] = [];
    for (const entry of commits) entries.push(medium(entry, await id(entry.oid)));
    return output(context, entries.join("\n"));
  }
  const bytes = await renderLog(context, commits, format, encoding);
  if (bytes.length > 0) await context.invocation.stdout(bytes);
}

function logOptions(args: readonly string[]) {
  return options(
    args,
    ["--oneline", "--first-parent", "--pretty", "--format"],
    ["--format", "--pretty", "-n", "--max-count"],
  );
}

/**
 * Native `cmd_log_init_finish` reports an argument it does not know only after
 * `setup_revisions` has read every option and revision, so a bad count or revision is reported
 * first. The operands after `--` are paths, which native does not resolve.
 */
async function refuseBareFormat(context: GitContext, args: readonly string[]) {
  const end = args.indexOf("--");
  const revisions = logOptions(end === -1 ? args : args.slice(0, end)).paths;
  for (const ref of revisions) await git.resolveRef({ ...context, ref });
  throw new GitFailure("unrecognized argument: --format", 128);
}

/** The ID `medium` prints: abbreviated as `%h` is when `abbrev_commit` is set. */
async function commitId(context: GitContext, abbrevCommit: boolean) {
  if (!abbrevCommit) return async (oid: string) => oid;
  const abbreviate = abbreviator(context);
  const minimum = await abbrevSetting(context);
  return (oid: string) => abbreviate(oid, minimum);
}

/** Git's default `log` layout: header, author, author date in its own zone, indented message. */
function medium({ commit }: Awaited<ReturnType<typeof git.log>>[number], oid: string) {
  const { name, email, timestamp, timezoneOffset } = commit.author;
  const merge = commit.parent.length > 1 ? `Merge: ${commit.parent.map((parent) => parent.slice(0, 7)).join(" ")}\n` : "";
  const body = commit.message.replace(/\n+$/, "").split("\n").map((line) => `    ${line}`).join("\n");
  return `commit ${oid}\n${merge}Author: ${name} <${email}>\nDate:   ${authorDate(timestamp, timezoneOffset)}\n\n${body}\n`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** isomorphic-git stores the zone like Date#getTimezoneOffset: minutes west of UTC. */
function authorDate(seconds: number, offsetMinutes: number) {
  const east = -offsetMinutes;
  const local = new Date((seconds + east * 60) * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  const zone = `${east < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(east) / 60))}${pad(Math.abs(east) % 60)}`;
  const time = `${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}`;
  return `${DAYS[local.getUTCDay()]} ${MONTHS[local.getUTCMonth()]} ${local.getUTCDate()} ${time} ${local.getUTCFullYear()} ${zone}`;
}

async function firstParent(context: GitContext, ref: string, count: number) {
  const commits: Awaited<ReturnType<typeof git.log>> = [];
  let oid: string | undefined = await git.resolveRef({ ...context, ref });
  while (oid && commits.length < count) {
    const result = await git.readCommit({ ...context, oid });
    commits.push(result);
    oid = result.commit.parent[0];
  }
  return commits;
}

export async function gitBranch(context: GitContext, args: readonly string[]) {
  // Native reads core.abbrev with the rest of its config before it parses arguments, so an
  // invalid value ends every `branch` command, whatever it would have printed.
  const abbrev = await abbrevSetting(context);
  const parsed = options(args, ["--list", "--show-current", "-d", "-D"]);
  await requireRefNames(context);
  const current = await git.currentBranch(context);
  if (parsed.flags.has("--show-current")) {
    arity(parsed.paths, 0);
    return output(context, current ? `${current}\n` : "");
  }
  if (!parsed.paths.length) {
    const branches = await git.listBranches(context);
    return output(
      context,
      branches.map((branch) => `${branch === current ? "*" : " "} ${branch}\n`).join(""),
    );
  }
  arity(parsed.paths, 1, parsed.flags.has("-d") || parsed.flags.has("-D") ? 1 : 2);
  if (parsed.flags.has("--list")) throw new GitFailure("branch list patterns are unsupported", 129);
  const ref = parsed.paths[0];
  if (!parsed.flags.has("-d") && !parsed.flags.has("-D")) {
    const start = parsed.paths[1] ?? "HEAD";
    const commit = await startCommit(context, start, `not a valid object name: '${start}'`);
    return git.branch({ ...context, ref, object: commit });
  }
  return deleteBranch(context, ref, parsed.flags.has("-D"), abbrev);
}

/**
 * Native `delete_branches` (builtin/branch.c, Git v2.56.0) for one name. The branch HEAD's
 * symbolic chain ends at is checked out and refused, even when HEAD names it through another
 * branch. A branch is read without following it, so a symbolic branch is deleted without a merge
 * check, and its target is what the message reports.
 */
async function deleteBranch(
  context: GitContext,
  name: string,
  force: boolean,
  abbrev: AbbrevLength,
) {
  const branch = `refs/heads/${name}`;
  const head = await followRef(context, "HEAD");
  if (head?.ref === branch)
    return refuse(context, `cannot delete branch '${name}' used by worktree at '${context.dir}'`);
  const stored = await storedRef(context, branch);
  if (stored === undefined) return refuse(context, `branch '${name}' not found`);
  if ("oid" in stored && !(await checkBranchCommit(context, name, stored.oid, force, head?.oid)))
    return 1;
  // Native describes the branch before it deletes anything, so a failed lookup changes nothing.
  const was = "oid" in stored ? await abbreviator(context)(stored.oid, abbrev) : stored.target;
  await deleteRef(context, branch);
  await deleteBranchConfig(context, name);
  await output(context, `Deleted branch ${name} (was ${was}).\n`);
  return 0;
}

async function refuse(context: GitContext, message: string) {
  await warn(context, `error: ${message}\n`);
  return 1;
}

/**
 * Native `check_branch_commit`: the branch's commit is looked up even with `-D`, which reports a
 * branch that names something else and deletes it anyway; without `-D` it must be merged.
 */
async function checkBranchCommit(
  context: GitContext,
  name: string,
  oid: string,
  force: boolean,
  head?: string,
) {
  if (force) {
    await reportNonCommit(context, oid);
    return true;
  }
  const commit = await commitOf(context, oid);
  if (commit !== undefined) return mergedBranch(context, name, commit, head);
  await notCommit(context, oid);
  await refuse(context, `couldn't look up commit object for 'refs/heads/${name}'`);
  return false;
}

/**
 * `-D`'s lookup only reports what the branch names. A version 1 pack index, which Waffle cannot
 * read, leaves nothing to report and must not stop a deletion that needs no object.
 */
async function reportNonCommit(context: GitContext, oid: string) {
  try {
    if ((await commitOf(context, oid)) === undefined) await notCommit(context, oid);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "UnsupportedPackIndex"))
      throw error;
  }
}

/**
 * Native `branch_merged`: the branch must be merged into its upstream when that resolves to a
 * commit, else into HEAD. When the upstream and HEAD differ and only one of them has the branch,
 * native warns either way.
 */
async function mergedBranch(context: GitContext, name: string, commit: string, head?: string) {
  await checkFetchRefspecs(context);
  await refuseGrafts(context);
  const headCommit = head === undefined ? undefined : await commitOf(context, head);
  const upstream = await upstreamCommit(context, name);
  const reference = upstream?.commit ?? headCommit;
  const merged = reference !== undefined && (await contains(context, reference, commit));
  // Native `branch_merged` warns only when HEAD is a commit other than the upstream.
  if (upstream !== undefined && headCommit !== undefined && upstream.commit !== headCommit) {
    const inHead = await contains(context, headCommit, commit);
    if (inHead !== merged) await warn(context, mergeWarning(name, upstream.ref, merged));
  }
  if (!merged) await notMerged(context, name);
  return merged;
}

/**
 * Native reads `info/grafts` (or `GIT_GRAFT_FILE`) as replacement parents for every ancestry
 * check. Waffle's ancestry walk does not, so the merge check refuses rather than guess; `-D`
 * deletes without it. Native opens a relative `GIT_GRAFT_FILE` from the work tree's top, where
 * setup moved it, and the filesystem resolves its `..` after any symbolic link before it.
 */
async function refuseGrafts(context: GitContext) {
  const configured = context.invocation.env?.GIT_GRAFT_FILE;
  const path = configured ? fromTop(context.dir, configured) : `${context.gitdir}/info/grafts`;
  if (!(await exists(context.fs, path))) return;
  throw new GitFailure("Waffle does not read grafts; delete with -D instead", 129);
}

/** `path` as a process at `top` opens it: joined, never collapsed. */
function fromTop(top: string, path: string) {
  if (path.startsWith("/")) return path;
  return `${top === "/" ? "" : top}/${path}`;
}

/**
 * Native `lookup_commit_reference` reports a branch that peels to something else, naming the
 * branch's own object with the type its tags end at; a missing object it reports as nothing.
 */
async function notCommit(context: GitContext, oid: string) {
  const type = await peeledType(context, oid);
  if (type !== undefined) await warn(context, `error: object ${oid} is a ${type}, not a commit\n`);
}

/** The type of the object a chain of annotated tags ends at, or undefined when one is missing. */
async function peeledType(context: GitContext, oid: string) {
  let current = oid;
  while (true) {
    const object = await readParsed(context, current);
    if (object?.type !== "tag") return object?.type;
    current = (await git.readTag({ ...context, oid: current })).tag.object;
  }
}

async function readParsed(context: GitContext, oid: string) {
  try {
    return await git.readObject({ ...context, oid, format: "parsed" });
  } catch (error) {
    if (error instanceof git.Errors.NotFoundError) return undefined;
    throw error;
  }
}

function mergeWarning(name: string, upstream: string, merged: boolean) {
  if (merged)
    return `warning: deleting branch '${name}' that has been merged to\n         '${upstream}', but not yet merged to HEAD\n`;
  return `warning: not deleting branch '${name}' that is not yet merged to\n         '${upstream}', even though it is merged to HEAD\n`;
}

async function notMerged(context: GitContext, name: string) {
  const text = `If you are sure you want to delete it, run 'git branch -D ${name}'`;
  const hint = await advice(context, "forceDeleteBranch", text);
  await warn(context, `error: the branch '${name}' is not fully merged\n${hint}`);
}

/** Whether `commit` is `tip` or one of its ancestors, as native `repo_in_merge_bases` asks. */
async function contains(context: GitContext, tip: string, commit: string) {
  return tip === commit || git.isDescendent({ ...context, oid: tip, ancestor: commit });
}

/**
 * The upstream native `branch_get_upstream` gives a branch, resolved to a commit: the first
 * `branch.<name>.merge` value mapped through `branch.<name>.remote`'s fetch refspecs, or, for
 * the remote `.`, the one ref it abbreviates, else the value itself. The name reported is the
 * end of that ref's symbolic chain.
 */
async function upstreamCommit(context: GitContext, name: string) {
  const config = await branchUpstreamConfig(context, name);
  const remote = config?.remote;
  const merge = config?.merges[0];
  if (remote === undefined || merge === undefined) return undefined;
  // An empty mapping names no ref, so native checks the branch against HEAD.
  const ref = await upstreamRef(context, remote, merge);
  const resolved = ref ? await followRef(context, ref) : undefined;
  if (resolved?.oid === undefined) return undefined;
  const commit = await commitOf(context, resolved.oid);
  return commit === undefined ? undefined : { ref: resolved.ref, commit };
}

async function upstreamRef(context: GitContext, remote: string, merge: string) {
  const tracking = await remoteTracking(context, remote, merge);
  if (tracking !== undefined || remote !== ".") return tracking;
  const matches = await matchingRefs(context, merge);
  return matches.length === 1 ? matches[0]!.ref : merge;
}

/** Native removes the `branch.<name>` config section after the ref, as upstream's delete did. */
async function deleteBranchConfig(context: GitContext, name: string) {
  const fs = new FileSystem(context.fs);
  const config = await GitConfigManager.get({ fs, gitdir: context.gitdir });
  await config.deleteSection("branch", name);
  await GitConfigManager.save({ fs, gitdir: context.gitdir, config });
}

export async function gitCheckout(context: GitContext, args: readonly string[]) {
  const parsed = options(args, [], ["-b"]);
  const guess = await guessEnabled(context);
  arity(parsed.paths, parsed.named.has("-b") ? 0 : 1, 1);
  const created = parsed.named.get("-b");
  const name = parsed.paths[0]!;
  if (created !== undefined) await createBranch(context, created, parsed.paths[0], false);
  else if (name === "HEAD" || name === "@") await checkoutHead(context, name);
  else await switchTo(context, name, true, guess);
  await removeBranchState(context, true);
}

/** Native checks out `HEAD` (and `@`) in place: HEAD stays attached and local changes stay. An
 * unborn HEAD names nothing, so like native the name falls through to an unmatched pathspec,
 * after the refs are listed and a raw name among them is refused. */
async function checkoutHead(context: GitContext, name: string) {
  await requireSafeNames(context);
  const head = await resolveRevision(context, "HEAD");
  if (head === undefined)
    throw unmatched(name);
  // Native parses HEAD's commit, and with it `.git/shallow`, holding the index lock.
  await withIndexLock(context, async () => {
    await commitOf(context, head.oid);
    await requireMergedIndex(context, UNRESOLVED, 1);
  });
}

/** `switch` is checkout restricted to branches: `-c` creates, otherwise the name must be a
 * local branch or, through the remote guess, a remote-only one. */
export async function gitSwitch(context: GitContext, args: readonly string[]) {
  const parsed = options(args, [], ["-c", "--create"]);
  const created = parsed.named.get("-c") ?? parsed.named.get("--create");
  const guess = await guessEnabled(context);
  arity(parsed.paths, created === undefined ? 1 : 0, 1);
  if (created !== undefined) await createBranch(context, created, parsed.paths[0], true);
  else await switchTo(context, parsed.paths[0]!, false, guess);
  await removeBranchState(context, true);
}

/**
 * Native `die_if_some_operation_in_progress`, which `switch` runs once the name is resolved and
 * `checkout` never does. It sees a merge when `MERGE_HEAD` passes `stat`, and a cherry-pick or
 * revert when its head resolves or the sequencer's todo list starts with one
 * (`wt_status_get_state`, `sequencer_get_last_command`).
 */
async function requireNoOperation(context: GitContext) {
  if (await exists(context.fs, `${context.gitdir}/MERGE_HEAD`))
    throw inProgress("merging", "merge");
  const next = await nextSequencerCommand(context);
  if ((await exactRef(context, "CHERRY_PICK_HEAD")) !== undefined || next === "pick")
    throw inProgress("cherry-picking", "cherry-pick");
  if ((await exactRef(context, "REVERT_HEAD")) !== undefined || next === "revert")
    throw inProgress("reverting", "revert");
}

/** Native `sequencer_get_last_command`: `pick` (or `p`) or `revert` at the start of the todo
 * list, after leading whitespace, followed by a space or tab. */
async function nextSequencerCommand(context: GitContext) {
  const todo = await readTodo(context);
  const command = todo?.match(/^[ \t\r\n]*(pick|p|revert)[ \t]/u)?.[1];
  if (command === "p") return "pick";
  return command;
}

function inProgress(operation: string, command: string) {
  return fatal(
    `cannot switch branch while ${operation}\nConsider "git ${command} --quit" or "git worktree add".`,
  );
}

/** Native checkout's refusal of a name that is neither a revision nor a path. */
function unmatched(name: string) {
  return new GitFailure(
    `error: pathspec '${name}' did not match any file(s) known to git\n`,
    1,
    true,
  );
}

/**
 * Switch to a name as native checkout does: a local branch wins, then any other revision
 * detaches HEAD (checkout only), and a name that resolves to nothing becomes a new branch
 * tracking the one remote-tracking branch it maps to.
 */
async function switchTo(context: GitContext, name: string, detach: boolean, guess: boolean) {
  const branch = `refs/heads/${name}`;
  const local = await exactRef(context, branch);
  if (local !== undefined) {
    const commit = await requireCommit(context, local, name);
    if (!detach) await requireNoOperation(context);
    return install(context, branch, commit);
  }
  const revision = await resolveRevision(context, name);
  if (revision === undefined) return checkoutGuess(context, name, detach, guess);
  const commit = await requireCommit(context, revision.oid, name);
  if (!detach) throw new GitFailure(`a branch is expected, got '${name}'`, 128);
  return install(context, commit, commit);
}

/** Install a full branch ref, or a commit to detach at, after the preflight. */
async function install(context: GitContext, ref: string, commit: string) {
  await withIndexLock(context, async () => {
    await preflight(context, commit);
    await checkoutWorktree(context, { ref });
  });
}

/** Native's `checkout.guess`, which checkout and switch read before anything else. Native's
 * config callback parses every entry in order, so any value that is not a boolean fails them
 * all, and the last one wins. */
function guessEnabled(context: GitContext) {
  return configFlag(context, "checkout.guess", true);
}

/** Unless `checkout.guess` is false, a name only one remote has becomes a local tracking
 * branch. */
async function checkoutGuess(context: GitContext, name: string, detach: boolean, guess: boolean) {
  const tracking = guess ? await uniqueTracking(context, name) : undefined;
  if (tracking === undefined && detach)
    throw unmatched(name);
  if (tracking === undefined) throw fatal(`invalid reference: ${name}`);
  const commit = await requireCommit(context, tracking.oid, name);
  if (!detach) await requireNoOperation(context);
  await withIndexLock(context, async () => {
    await preflight(context, commit);
    await createAndCheckout(context, name, commit, async () => {
      // Native `install_branch_config` sets `remote`, removes `merge` and adds it again, each a
      // file rewrite, so an old `merge` goes and the new one follows `remote`.
      const remote = `branch.${name}.remote`;
      const merge = `branch.${name}.merge`;
      if (await singleValue(context, remote))
        await git.setConfig({ ...context, path: remote, value: tracking.remote });
      if (await singleValue(context, merge))
        await git.setConfig({ ...context, path: merge, value: undefined });
      await git.setConfig({ ...context, path: merge, value: `refs/heads/${name}`, append: true });
    });
  });
}

/**
 * Whether a single-value set or unset may change `path`. Native `repo_config_set_gently` leaves
 * a variable with several values as it is, with a warning, and the caller carries on.
 */
async function singleValue(context: GitContext, path: string) {
  if ((await git.getConfigAll({ ...context, path })).length < 2) return true;
  await warn(context, `warning: ${path} has multiple values\n`);
  return false;
}

/**
 * The one remote-tracking branch a name guesses, as native `unique_tracking_name` picks it: the
 * only remote that has the branch, else the one `checkout.defaultRemote` names among several.
 */
async function uniqueTracking(context: GitContext, name: string) {
  // Native reads the setting first, as a string, so a key with no value fails every guess.
  const preferred: unknown = await git.getConfig({ ...context, path: "checkout.defaultRemote" });
  if (preferred === true)
    throw new GitFailure("missing value for 'checkout.defaultremote'", 128);
  const found = await trackingRefs(context, name);
  if (found.length < 2) return found[0];
  const chosen = found.find(({ remote }) => remote === preferred);
  if (chosen) return chosen;
  const remotes = found.map(({ remote }) => remote).join(", ");
  throw new GitFailure(`'${name}' is a branch on several remotes: ${remotes}`, 128);
}

/**
 * A `-b`/`-c` start point resolves as native `create_branch` does: as a revision, and when it
 * also names refs, the one ref it names. Native refuses a start point that names several refs.
 * With no start point, native skips `merge_working_tree`: it creates the branch at HEAD and
 * attaches HEAD to it, and leaves the index and work tree alone, with no index lock.
 */
async function createBranch(
  context: GitContext,
  branch: string,
  given: string | undefined,
  switching: boolean,
) {
  const start = given ?? "HEAD";
  const notCommit = `'${start}' is not a commit and a branch '${branch}' cannot be created from it`;
  const commit = await startCommit(context, start, notCommit);
  if (switching) await requireNoOperation(context);
  if (given === undefined)
    return git.branch({ ...context, ref: branch, object: commit, checkout: true });
  return withIndexLock(context, async () => {
    await preflight(context, commit);
    await createAndCheckout(context, branch, commit);
  });
}

const UNRESOLVED = "you need to resolve your current index first";

/** What native `merge_working_tree` refuses before a two-way checkout, holding the index lock:
 * a raw name, unmerged entries, then local changes. */
async function preflight(context: GitContext, commit: string) {
  await requireSafeNames(context, [commit]);
  await requireMergedIndex(context, UNRESOLVED, 1);
  await clean(context);
}

/** The commit a new branch starts at, resolved once by Waffle's lookup, as native
 * `create_branch` does, so the ref is written with the commit the command checked. */
async function startCommit(context: GitContext, start: string, invalid: string) {
  const revision = await resolveRevision(context, start);
  if (revision === undefined) throw fatal(invalid);
  const refs = await matchingRefs(context, start);
  if (refs.length > 1) throw fatal(`ambiguous object name: '${start}'`);
  const commit = await commitOf(context, refs[0]?.oid ?? revision.oid);
  if (commit === undefined) throw fatal(invalid);
  return commit;
}

async function requireCommit(context: GitContext, oid: string, name: string) {
  const commit = await commitOf(context, oid);
  if (commit === undefined) throw fatal(`reference is not a tree: ${name}`);
  return commit;
}

/** Check the start point can be installed before writing the branch, so a refused
 * create-and-switch leaves refs, config, HEAD, index and worktree untouched. */
async function createAndCheckout(
  context: GitContext,
  branch: string,
  commit: string,
  configure?: () => Promise<void>,
) {
  await git.checkout({ ...context, ref: commit, dryRun: true });
  await git.branch({ ...context, ref: branch, object: commit });
  await configure?.();
  await checkoutWorktree(context, { ref: `refs/heads/${branch}` });
}
