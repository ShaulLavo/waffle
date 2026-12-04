import * as git from "#isomorphic-git";
import type { GitFilesystem, GitInvocation } from "./git-types";
import {
  absolute,
  arity,
  findGitdir,
  GitFailure,
  options,
  output,
  pathspec,
  selected,
  porcelain,
  requireNoLeadingSymlink,
  workingDirectory,
  type GitContext,
} from "./git-context";
import { gitBranch, gitCheckout, gitCommit, gitLog, gitSwitch } from "./git-history";
import { gitDiff } from "./git-diff";
import { gitMerge } from "./git-merge";
import { requireNewPaths, requireSafeNames } from "./git-names";
import { gitStash } from "./git-stash";
import { checkConversions, commandFilesystem } from "./git-convert";
import { conflictStatus, heldFiles, withIndexLock } from "./git-index";
import { gitRevParse } from "./git-revision";

export async function runGit(fs: GitFilesystem, invocation: GitInvocation): Promise<number> {
  try {
    if (!invocation.cwd.startsWith("/")) throw new GitFailure("cwd must be absolute", 129);
    const [command, ...args] = invocation.argv;
    if (command === "--version") {
      await invocation.stdout(
        new TextEncoder().encode(`git version isomorphic-git ${git.version()}\n`),
      );
      return 0;
    }
    if (command === "init") return await gitInit(fs, invocation, args);
    if (command === "rev-parse") return await gitRevParse(fs, invocation, args);
    if (
      ![
        "add",
        "commit",
        "status",
        "log",
        "diff",
        "branch",
        "checkout",
        "switch",
        "merge",
        "stash",
        "config",
      ].includes(command)
    )
      throw new GitFailure(`unsupported local command '${command ?? ""}'`, 129);
    // Work-tree paths are compared by name, so every command sees one canonical spelling.
    const cwd = await workingDirectory(fs, invocation.cwd);
    const dir = await git.findRoot({ fs, filepath: cwd });
    const gitdir = await findGitdir(fs, dir);
    const context = {
      fs: await commandFilesystem({ fs, dir, gitdir, warn: (message) => warning(invocation, message) }),
      dir,
      gitdir,
      invocation: { ...invocation, cwd },
      cache: { heldFiles },
    };
    const status = await dispatch(context, command, args);
    return typeof status === "number" ? status : 0;
  } catch (thrown) {
    const error = unwrap(thrown);
    const message = error instanceof Error ? error.message : String(error);
    await invocation.stderr(new TextEncoder().encode(`git: ${message}\n`));
    return error instanceof GitFailure ? error.status : 128;
  }
}

/** One `warning:` line on the command's stderr, as native `warning()` prints it. */
async function warning(invocation: GitInvocation, message: string) {
  await invocation.stderr(new TextEncoder().encode(`warning: ${message}\n`));
}

/** Upstream gathers errors from parallel writes into one; report a refused name directly. */
function unwrap(error: unknown) {
  if (!(error instanceof git.Errors.MultipleGitError)) return error;
  const errors: unknown[] = error.data.errors;
  return errors.find((inner) => inner instanceof Error && "code" in inner && inner.code === "EILSEQ") ?? error;
}

async function dispatch(context: GitContext, command: string, args: readonly string[]) {
  switch (command) {
    case "add":
      return gitAdd(context, args);
    case "commit":
      return gitCommit(context, args);
    case "status":
      return gitStatus(context, args);
    case "log":
      return gitLog(context, args);
    case "diff":
      return gitDiff(context, args);
    case "branch":
      return gitBranch(context, args);
    case "checkout":
      return gitCheckout(context, args);
    case "switch":
      return gitSwitch(context, args);
    case "merge":
      return gitMerge(context, args);
    case "stash":
      return gitStash(context, args);
    case "config":
      return gitConfig(context, args);
  }
}

async function gitInit(fs: GitFilesystem, invocation: GitInvocation, args: readonly string[]) {
  const parsed = options(
    args,
    ["-q", "--quiet"],
    ["-b", "--initial-branch", "--object-format", "--template"],
  );
  arity(parsed.paths, 0, 1);
  if ((parsed.named.get("--object-format") ?? "sha1") !== "sha1")
    throw new GitFailure("only SHA-1 repositories are supported", 129);
  if (parsed.named.get("--template")) throw new GitFailure("templates are unsupported", 129);
  const dir = absolute(invocation.cwd, parsed.paths[0] ?? ".");
  await git.init({
    fs,
    dir,
    defaultBranch: parsed.named.get("-b") ?? parsed.named.get("--initial-branch") ?? "main",
  });
  return 0;
}

async function gitAdd(context: GitContext, args: readonly string[]) {
  const { flags, paths } = options(args, ["-A", "--all", "-u", "--update", "-f", "--force"]);
  const update = flags.has("-u") || flags.has("--update");
  if (!paths.length && !update && !flags.has("-A") && !flags.has("--all"))
    throw new GitFailure("nothing specified to add", 129);
  const specs: string[] = [];
  for (const path of paths) {
    const spec = await pathspec(context, path);
    await requireNoLeadingSymlink(context, spec, path);
    specs.push(spec);
  }
  const force = flags.has("-f") || flags.has("--force");
  return withIndexLock(context, () => addPaths(context, specs, update, force));
}

async function addPaths(context: GitContext, specs: string[], update: boolean, force: boolean) {
  await requireSafeNames(context);
  // Upstream's scan writes refreshed stats to the index; `add` may still refuse a new path. Like
  // native `ie_match_stat`, a file whose stats match its stage-0 entry outside the racy window is
  // not read again, so `core.safecrlf` never judges it; changed stats list it as modified.
  const rows = await git.statusMatrix({
    ...context,
    ignored: force,
    refresh: false,
    statChanges: true,
  });
  for (const spec of specs) await requirePath(context, spec, rows);
  const chosen = rows.filter(
    ([filepath, head, , stage]) =>
      selected(filepath, specs) && !(update && head === 0 && stage === 0),
  );
  // An unmerged path has no stage-0 entry to match, so adding it always resolves it.
  const unmerged = await conflictStatus(context);
  const added = chosen.filter(
    ([filepath, , work, stage]) => work !== 0 && (work !== stage || unmerged.has(filepath)),
  );
  requireNewPaths(context, added.map(([filepath]) => filepath));
  // Native updates tracked files first (`add_files_to_cache`), then adds new ones (`add_files`).
  const tracked = added.filter(([, , , stage]) => stage !== 0).map(([filepath]) => filepath);
  const fresh = added.filter(([, , , stage]) => stage === 0).map(([filepath]) => filepath);
  await checkConversions(context.fs, tracked.concat(fresh));
  const removed = chosen.filter(([, , work]) => work === 0).map(([filepath]) => filepath);
  if (!added.length && !removed.length) return;
  // One upstream `add` removes the deleted entries exactly, stores every path and writes the index
  // once; its read of each file runs `core.safecrlf` on the bytes it stores, so a refusal writes
  // no index.
  await git.add({ ...context, filepath: tracked.concat(fresh), force, remove: removed });
}

async function requirePath(context: GitContext, spec: string, rows: git.StatusRow[]) {
  if (spec === "." || rows.some(([path]) => selected(path, [spec]))) return;
  if (await git.isIgnored({ ...context, filepath: spec }))
    throw new GitFailure(`'${spec}' is ignored`, 1);
  throw new GitFailure(`pathspec '${spec}' did not match any files`);
}

async function gitStatus(context: GitContext, args: readonly string[]) {
  const parsed = options(
    args,
    ["--porcelain", "--short", "-s"],
    ["--porcelain", "--untracked-files"],
  );
  if (parsed.named.has("--porcelain") && parsed.named.get("--porcelain") !== "v1")
    throw new GitFailure("only porcelain v1 is supported", 129);
  if (parsed.named.has("--untracked-files") && parsed.named.get("--untracked-files") !== "all")
    throw new GitFailure("only --untracked-files=all is supported", 129);
  const specs = await Promise.all(parsed.paths.map((path) => pathspec(context, path)));
  await requireSafeNames(context);
  const rows = await git.statusMatrix(context);
  await output(
    context,
    porcelain(
      rows.filter(([path]) => selected(path, specs)),
      await conflictStatus(context),
    ),
  );
}

async function gitConfig(context: GitContext, args: readonly string[]) {
  const { paths } = options(args, ["--local"]);
  arity(paths, 1, 2);
  if (!["user.name", "user.email"].includes(paths[0]))
    throw new GitFailure("only repository user.name and user.email config are supported", 129);
  if (paths.length === 2) return git.setConfig({ ...context, path: paths[0], value: paths[1] });
  const value = await git.getConfig({ ...context, path: paths[0] });
  if (value === undefined) throw new GitFailure("config entry not found", 1);
  await output(context, `${value}\n`);
}
