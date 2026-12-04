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
import { conflictStatus, heldFiles, stagePaths, withIndexLock } from "./git-index";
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
    const context = {
      fs,
      dir,
      gitdir: await findGitdir(fs, dir),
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

/**
 * Native `cmd_add`: an operand that matches nothing exits 128 before anything is staged, and an
 * ignored one is listed, the rest staged, and the command exits 1 once staging succeeded; a
 * staging failure after the list still exits 128. `-u` takes only index entries.
 */
async function addPaths(context: GitContext, specs: string[], update: boolean, force: boolean) {
  await requireSafeNames(context);
  // Upstream's scan writes refreshed stats to the index; `add` may still refuse a new path.
  const rows = await git.statusMatrix({ ...context, ignored: force, refresh: false });
  const indexed = rows.filter(([, , , stage]) => stage !== 0);
  // Without -u, native's directory scan also matches operands, but a file only HEAD has and
  // the work tree lacks is in neither; with -u only the index matches.
  const scanned = rows.filter(([, , work, stage]) => stage !== 0 || work !== 0);
  for (const spec of specs) await requireOperand(context, spec, update ? indexed : scanned, update);
  const collect = !force && !update;
  const ignored = collect ? await ignoredUntracked(context, rows) : new Set<string>();
  const refused = collect ? await ignoredEntries(context, specs, rows, ignored) : [];
  const chosen = (update ? indexed : rows).filter(
    ([filepath]) => !ignored.has(filepath) && selected(filepath, specs),
  );
  const added = chosen.filter(([, , work]) => work !== 0).map(([filepath]) => filepath);
  const removed = chosen.filter(([, , work]) => work === 0).map(([filepath]) => filepath);
  if (refused.length) await listIgnored(context, refused);
  requireNewPaths(context, added);
  if (added.length || removed.length) await stagePaths(context, added, removed);
  return refused.length ? 1 : 0;
}

/**
 * Native `cmd_add`'s operand checks: one that nothing matches and that does not exist dies
 * first; with `-u`, one that no index entry matches dies next, even if it exists.
 */
async function requireOperand(
  context: GitContext,
  spec: string,
  matches: readonly git.StatusRow[],
  update: boolean,
) {
  if (spec === "." || matches.some(([path]) => selected(path, [spec]))) return;
  if (!(await entry(context, spec)))
    throw new GitFailure(`pathspec '${spec}' did not match any files`);
  if (update) throw new GitFailure(`pathspec '${spec}' did not match any file(s) known to git`);
}

/** Native `add_files`' list of ignored operands, printed before it stages the others. */
async function listIgnored(context: GitContext, paths: readonly string[]) {
  const text = ["The following paths are ignored by one of your .gitignore files:"]
    .concat(paths, [
      "hint: Use -f if you really want to add them.",
      'hint: Disable this message with "git config set advice.addIgnoredFile false"',
      "",
    ])
    .join("\n");
  await context.invocation.stderr(new TextEncoder().encode(text));
}

/**
 * Native `add` sees a file that HEAD has but the index does not as untracked, so an ignore rule
 * skips it, as after `git rm --cached` of a file `.gitignore` now names; `-f` adds it. The scan
 * reports untracked ignored files only with `-f`, so these are the only rows to check.
 */
async function ignoredUntracked(context: GitContext, rows: git.StatusRow[]) {
  const ignored = new Set<string>();
  for (const [filepath, head, work, stage] of rows)
    if (head !== 0 && stage === 0 && work !== 0 && (await git.isIgnored({ ...context, filepath })))
      ignored.add(filepath);
  return ignored;
}

/**
 * The ignored paths native `fill_directory` collects for the operands, sorted and each once: the
 * shallowest excluded directory at or above an operand, even one holding tracked files, else
 * the operand itself when it is an untracked ignored file.
 */
async function ignoredEntries(
  context: GitContext,
  specs: readonly string[],
  rows: readonly git.StatusRow[],
  ignored: ReadonlySet<string>,
) {
  const found = new Set<string>();
  for (const spec of specs) {
    const path = await ignoredEntry(context, spec, rows, ignored);
    if (path !== undefined) found.add(path);
  }
  return Array.from(found).sort();
}

/** The scan leaves out untracked ignored files, so a file among its rows is not one. */
async function ignoredEntry(
  context: GitContext,
  spec: string,
  rows: readonly git.StatusRow[],
  ignored: ReadonlySet<string>,
) {
  if (spec === ".") return undefined;
  const parts = spec.split("/");
  for (let end = 1; end <= parts.length; end++) {
    const path = parts.slice(0, end).join("/");
    if (await ignoredDirectory(context, path)) return path;
  }
  if (ignored.has(spec)) return spec;
  if (rows.some(([path]) => path === spec)) return undefined;
  const found = await entry(context, spec);
  if (found && (await git.isIgnored({ ...context, filepath: spec }))) return spec;
  return undefined;
}

/** A directory is checked with a trailing '/', so a directory-only pattern such as `d/` applies. */
async function ignoredDirectory(context: GitContext, path: string) {
  const stats = await entry(context, path);
  if (!stats || (stats.mode & 0o170000) !== 0o040000) return false;
  return git.isIgnored({ ...context, filepath: `${path}/` });
}

/** The work-tree entry at a repository path, as native `file_exists` sees it, or undefined. */
function entry(context: GitContext, path: string) {
  const full = `${context.dir === "/" ? "" : context.dir}/${path}`;
  return context.fs.promises.lstat(full).catch(() => undefined);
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
