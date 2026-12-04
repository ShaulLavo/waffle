import { clearMerge } from "./git-merge";
import { withIndexLock } from "./git-index";
import { requireUtf8Names } from "./git-names";
import * as git from "isomorphic-git";
import {
  arity,
  clean,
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
  return withIndexLock(context, () => commit(context, message, parsed.flags.has("--allow-empty")));
}

async function commit(context: GitContext, message: string, allowEmpty: boolean) {
  await requireUtf8Names(context);
  const mergeHead = `${context.dir}/.git/MERGE_HEAD`;
  const parent = (await exists(context.fs, mergeHead))
    ? [
        await git.resolveRef({ ...context, ref: "HEAD" }),
        (await text(context.fs, mergeHead)).trim(),
      ]
    : undefined;
  const author = await identity(context, "AUTHOR");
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
    if (parent) await clearMerge(context);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EmptyCommitError")
      throw new GitFailure("nothing to commit", 1);
    throw error;
  }
}

export async function gitLog(context: GitContext, args: readonly string[]) {
  const parsed = options(
    args,
    ["--oneline", "--first-parent"],
    ["--format", "--pretty", "-n", "--max-count"],
  );
  arity(parsed.paths, 0, 1);
  const format =
    parsed.named.get("--format") ??
    parsed.named.get("--pretty")?.replace(/^format:/, "") ??
    (parsed.flags.has("--oneline") ? "%h %s" : "medium");
  if (!new Set(["medium", "%s", "%H", "%h %s", "%H %s"]).has(format))
    throw new GitFailure("unsupported log format", 129);
  const count = Number(
    parsed.named.get("-n") ?? parsed.named.get("--max-count") ?? Number.MAX_SAFE_INTEGER,
  );
  if (!Number.isSafeInteger(count) || count < 0) throw new GitFailure("invalid log count", 129);
  const ref = parsed.paths[0] ?? "HEAD";
  if (count === 0) return;
  const commits = parsed.flags.has("--first-parent")
    ? await firstParent(context, ref, count)
    : await git.log({ ...context, ref, depth: count });
  if (format === "medium") return output(context, commits.map(medium).join("\n"));
  await output(
    context,
    commits
      .map(
        ({ oid, commit }) =>
          `${format.replace("%H", oid).replace("%h", oid.slice(0, 7)).replace("%s", commit.message.split("\n")[0])}\n`,
      )
      .join(""),
  );
}

/** Git's default `log` layout: header, author, author date in its own zone, indented message. */
function medium({ oid, commit }: Awaited<ReturnType<typeof git.log>>[number]) {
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
  const parsed = options(args, ["--list", "--show-current", "-d", "-D"]);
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
  if (!parsed.flags.has("-d") && !parsed.flags.has("-D"))
    return git.branch({ ...context, ref, object: parsed.paths[1] });
  if (ref === current) throw new GitFailure("cannot delete the checked out branch", 1);
  if (!parsed.flags.has("-D")) await requireMerged(context, ref);
  await git.deleteBranch({ ...context, ref });
}

async function requireMerged(context: GitContext, ref: string) {
  const oid = await git.resolveRef({ ...context, ref: "HEAD" });
  const ancestor = await git.resolveRef({ ...context, ref });
  if (oid === ancestor || (await git.isDescendent({ ...context, oid, ancestor }))) return;
  throw new GitFailure(`branch '${ref}' is not fully merged`, 1);
}

export async function gitCheckout(context: GitContext, args: readonly string[]) {
  const parsed = options(args, [], ["-b"]);
  if (await exists(context.fs, `${context.dir}/.git/MERGE_HEAD`))
    throw new GitFailure("finish or abort the current merge first", 1);
  arity(parsed.paths, parsed.named.has("-b") ? 0 : 1, 1);
  const created = parsed.named.get("-b");
  const name = parsed.paths[0] ?? "HEAD";
  const target =
    created === undefined ? await checkoutTarget(context, name) : await startPoint(context, name);
  const install = () => checkoutCommit(context, target, created);
  // Like native, only a new branch at HEAD leaves the index alone and needs no index lock.
  if (created !== undefined && !parsed.paths.length) return install();
  return withIndexLock(context, install);
}

async function checkoutCommit(
  context: GitContext,
  target: { ref: string; commit: string },
  created: string | undefined,
) {
  await requireUtf8Names(context, [target.commit]);
  await clean(context);
  if (created !== undefined) return createAndCheckout(context, created, target.ref);
  await git.checkout({ ...context, ref: target.ref });
}

/** Check the start point can be installed before writing the branch, so a refused
 * create-and-switch leaves refs, HEAD, index and worktree untouched. */
async function createAndCheckout(context: GitContext, branch: string, oid: string) {
  await git.checkout({ ...context, ref: oid, dryRun: true });
  await git.branch({ ...context, ref: branch, object: oid });
  await git.checkout({ ...context, ref: `refs/heads/${branch}` });
}

/** `switch` is checkout restricted to local branches: `-c` creates, otherwise the branch must exist. */
export async function gitSwitch(context: GitContext, args: readonly string[]) {
  const parsed = options(args, [], ["-c", "--create"]);
  const created = parsed.named.get("-c") ?? parsed.named.get("--create");
  if (created !== undefined) return gitCheckout(context, ["-b", created].concat(parsed.paths));
  arity(parsed.paths, 1, 1);
  const branches = await git.listBranches(context);
  if (!branches.includes(parsed.paths[0]))
    throw new GitFailure(`invalid reference: ${parsed.paths[0]}`, 128);
  return gitCheckout(context, parsed.paths);
}

/**
 * Resolve a checkout target once, exactly as upstream checkout resolves the name it is given:
 * a local branch as `refs/heads/<name>`, anything else as typed. Its `resolve` gives the
 * commit, and HEAD stays symbolic only when its `expand` lands under `refs/heads`. Checkout then
 * gets that full ref, or else the commit, so it installs exactly what the preflight walked.
 */
async function checkoutTarget(context: GitContext, name: string) {
  const local = (await git.listBranches(context)).includes(name);
  const ref = local ? `refs/heads/${name}` : name;
  const { commit } = await startPoint(context, ref);
  const full = await git.expandRef({ ...context, ref });
  return { ref: full.startsWith("refs/heads") ? full : commit, commit };
}

/** A `-b` start point resolves as typed; the new branch records that oid. */
async function startPoint(context: GitContext, name: string) {
  let oid: string;
  try {
    oid = await git.resolveRef({ ...context, ref: name });
  } catch {
    throw new GitFailure(`pathspec '${name}' did not match a local revision`, 1);
  }
  return { ref: oid, commit: (await git.readCommit({ ...context, oid })).oid };
}
