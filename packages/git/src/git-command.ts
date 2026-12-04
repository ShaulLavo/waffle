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
    const text = error instanceof GitFailure && error.verbatim ? message : `git: ${message}\n`;
    await invocation.stderr(new TextEncoder().encode(text));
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
  const operands: Operand[] = [];
  for (const path of paths) {
    const spec = await pathspec(context, path);
    await requireNoLeadingSymlink(context, spec, path);
    await requireDirectoryOperand(context, spec, path);
    operands.push({ spec, written: path });
  }
  const force = flags.has("-f") || flags.has("--force");
  return withIndexLock(context, () => addPaths(context, operands, update, force));
}

/** An `add` operand: its path from the repository root, and as written, which errors name. */
interface Operand {
  readonly spec: string;
  readonly written: string;
}

/**
 * Native matches an operand that ends in `/` only as a directory: a work-tree directory, or one
 * the index has entries under. Any other such operand matches nothing and exits 128 before
 * anything is staged, and a symbolic link is one the operand reaches beyond.
 */
async function requireDirectoryOperand(context: GitContext, spec: string, path: string) {
  if (!path.endsWith("/") || spec === ".") return;
  const stats = await context.fs.promises.lstat(`${context.dir}/${spec}`).catch(() => undefined);
  if (stats?.isDirectory()) return;
  if (stats?.isSymbolicLink())
    throw new GitFailure(`pathspec '${path}' is beyond a symbolic link`);
  const prefix = `${spec}/`;
  if ((await git.listFiles(context)).some((file) => file.startsWith(prefix))) return;
  throw new GitFailure(`pathspec '${path}' did not match any files`);
}

/**
 * Native `cmd_add`: an operand that matches nothing exits 128 before anything is staged, and an
 * ignored one is listed, the rest staged, and the command exits 1 once staging succeeded; a
 * staging failure after the list still exits 128. `-u` takes only index entries.
 */
async function addPaths(
  context: GitContext,
  operands: readonly Operand[],
  update: boolean,
  force: boolean,
) {
  await requireSafeNames(context);
  const specs = operands.map(({ spec }) => spec);
  // Upstream's scan writes refreshed stats to the index; `add` may still refuse a new path. Like
  // native `ie_match_stat`, a file whose stats match its stage-0 entry outside the racy window is
  // not read again, so `core.safecrlf` never judges it; changed stats list it as modified.
  const rows = await git.statusMatrix({
    ...context,
    ignored: force,
    refresh: false,
    statChanges: true,
  });
  const indexed = rows.filter(([, , , stage]) => stage !== 0);
  // Without -u, native's directory scan also matches operands, but a file only HEAD has and
  // the work tree lacks is in neither; with -u only the index matches.
  const scanned = rows.filter(([, , work, stage]) => stage !== 0 || work !== 0);
  const unknown = await requireOperands(context, operands, update ? indexed : scanned);
  const collect = !force && !update;
  const ignored = collect ? await ignoredUntracked(context, rows) : new Set<string>();
  const refused = collect ? await ignoredEntries(context, specs, rows, ignored) : [];
  const chosen = (update ? indexed : rows).filter(
    ([filepath]) => !ignored.has(filepath) && selected(filepath, specs),
  );
  // An unmerged path has no stage-0 entry to match, so adding it always resolves it.
  const unmerged = await conflictStatus(context);
  const added = chosen.filter(
    ([filepath, , work, stage]) => work !== 0 && (work !== stage || unmerged.has(filepath)),
  );
  // Native `add_files_to_cache` stores changed tracked files before `add_files` lists the
  // ignored operands and adds new files; each phase goes in full-path byte order, and
  // `core.safecrlf` judges each file as its phase reaches it.
  const paths = (rows: git.StatusRow[]) => rows.map(([filepath]) => filepath).sort(byteOrder);
  const tracked = paths(added.filter(([, , , stage]) => stage !== 0));
  const created = paths(added.filter(([, , , stage]) => stage === 0));
  const removed = chosen.filter(([, , work]) => work === 0).map(([filepath]) => filepath);
  requireNewPaths(context, tracked.concat(created));
  await checkConversions(context.fs, tracked);
  if (update) refuseUnknown(unknown);
  const beforeCreated = async () => {
    if (refused.length) await listIgnored(context, refused);
    await checkConversions(context.fs, created);
  };
  await stagePaths(context, { tracked, created, removed }, beforeCreated);
  return refused.length ? 1 : 0;
}

/**
 * Native `cmd_add`'s first operand check: in order, the first operand that nothing matches and
 * that does not exist dies. Returns the operands nothing matched, which `-u` reports later.
 */
async function requireOperands(
  context: GitContext,
  operands: readonly Operand[],
  matches: readonly git.StatusRow[],
) {
  const unmatched = operands.filter(
    ({ spec }) => spec !== "." && !matches.some(([path]) => selected(path, [spec])),
  );
  for (const { spec, written } of unmatched)
    if (!(await entry(context, spec)))
      throw new GitFailure(`pathspec '${written}' did not match any files`);
  return unmatched;
}

/**
 * Native `report_path_error`, which `add -u` reaches after `add_files_to_cache` has converted
 * the tracked files, so a `core.safecrlf` refusal comes first: an error for each operand no
 * index entry matches, and exit 128 before the index is written.
 */
function refuseUnknown(unknown: readonly Operand[]) {
  if (unknown.length === 0) return;
  const errors = unknown.map(
    ({ written }) => `error: pathspec '${written}' did not match any file(s) known to git\n`,
  );
  throw new GitFailure(errors.join(""), 128, true);
}

/** Native `add_files`' list of ignored operands, printed before it stages the others. */
async function listIgnored(context: GitContext, paths: readonly string[]) {
  // Native's list is a sorted directory listing, so a path named twice appears once.
  const listed = Array.from(new Set(paths)).sort(byteOrder);
  const text = ["The following paths are ignored by one of your .gitignore files:"]
    .concat(listed, [
      "hint: Use -f if you really want to add them.",
      'hint: Disable this message with "git config set advice.addIgnoredFile false"',
      "",
    ])
    .join("\n");
  await context.invocation.stderr(new TextEncoder().encode(text));
}

const encoder = new TextEncoder();

/** Compare two names by their UTF-8 bytes, as native's `strcmp` orders them. */
function byteOrder(a: string, b: string) {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  const at = left.findIndex((byte, index) => byte !== right[index]);
  if (at >= 0 && at < right.length) return left[at]! - right[at]!;
  return left.length - right.length;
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
 * The ignored paths native `fill_directory` collects for the operands, each once: the
 * shallowest excluded directory at or above an operand, even one holding tracked files, else
 * the operand itself when it is an untracked ignored file. `listIgnored` sorts them.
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
  return Array.from(found);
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
  // A directory was tested with its '/' above, as every leading directory is.
  const found = await entry(context, spec);
  if (!found || (found.mode & 0o170000) === 0o040000) return undefined;
  if (await git.isIgnored({ ...context, filepath: spec })) return spec;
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
