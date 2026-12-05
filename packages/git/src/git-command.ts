import * as git from "#isomorphic-git";
import type { GitFilesystem, GitInvocation } from "./git-types";
import {
  absolute,
  advice,
  asciiLower,
  arity,
  directoryOperands,
  findGitdir,
  GitFailure,
  options,
  output,
  pathspec,
  selected,
  selectedRow,
  porcelain,
  requireNoLeadingSymlink,
  workingDirectory,
  type GitContext,
} from "./git-context";
import { gitBranch, gitCheckout, gitCommit, gitLog, gitSwitch } from "./git-history";
import { gitDiff } from "./git-diff";
import { gitMerge, strerror } from "./git-merge";
import { requireNewPaths, requireSafeNames } from "./git-names";
import { gitStash } from "./git-stash";
import { checkConversions, commandFilesystem, ignoresCase } from "./git-convert";
import {
  conflictStatus,
  gitlink,
  heldFiles,
  indexGitlinks,
  stagePaths,
  warn,
  withIndexLock,
  type StoredBlob,
} from "./git-index";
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
      fs: await commandFilesystem({
        fs,
        dir,
        gitdir,
        warn: (message) => warning(invocation, message),
        unreadable: (path, error) => stderrLine(invocation, `${path}: ${strerror(error)}`),
      }),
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
  await stderrLine(invocation, `warning: ${message}`);
}

async function stderrLine(invocation: GitInvocation, line: string) {
  await invocation.stderr(new TextEncoder().encode(`${line}\n`));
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
    await requireDirectoryOperand(context, spec, path);
    specs.push(spec);
  }
  const force = flags.has("-f") || flags.has("--force");
  const exact = directoryOperands(paths, specs);
  return withIndexLock(context, () => addPaths(context, specs, exact, update, force));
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
 * staging failure after the list still exits 128.
 */
async function addPaths(
  context: GitContext,
  specs: string[],
  exact: ReadonlySet<string>,
  update: boolean,
  force: boolean,
) {
  await requireSafeNames(context);
  // Upstream's scan writes refreshed stats to the index; `add` may still refuse a new path. Like
  // native `ie_match_stat`, a file whose stats match its stage-0 entry outside the racy window is
  // not read again, so `core.safecrlf` never judges it; changed stats list it as modified.
  const rows = await git.statusMatrix({
    ...context,
    ignored: force,
    refresh: false,
    statChanges: true,
    nested: true,
  });
  const ignored = force ? new Set<string>() : await ignoredUntracked(context, rows);
  const refused: string[] = [];
  for (const spec of specs) if (await ignoredOperand(context, spec, rows, ignored)) refused.push(spec);
  const chosen = rows.filter(
    ([filepath, head, , stage]) =>
      !ignored.has(filepath) &&
      selectedRow(filepath, specs, exact) &&
      !(update && head === 0 && stage === 0),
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
  const created = paths(await untrackedRows(context, rows, added));
  const removed = chosen.filter(([, , work]) => work === 0).map(([filepath]) => filepath);
  // An embedded repository is a new path `sub/`, whose name is `sub`.
  requireNewPaths(context, tracked.concat(created.map((path) => path.replace(/\/$/u, ""))));
  await checkConversions(context.fs, tracked);
  const beforeCreated = async () => {
    if (refused.length) await listIgnored(context, refused);
    return await addCreated(context, created);
  };
  await stagePaths(context, { tracked, created, removed }, beforeCreated);
  return refused.length ? 1 : 0;
}

/**
 * Native `add_files` over the new paths, in order: `core.safecrlf` judges each file, and an
 * embedded repository (`sub/`) becomes a gitlink to its HEAD commit, then is warned about, with
 * `advice.addEmbeddedRepo`'s hint once per command. One without a commit stops the command.
 */
async function addCreated(context: GitContext, created: readonly string[]) {
  const gitlinks: StoredBlob[] = [];
  for (const path of created) {
    if (!path.endsWith("/")) {
      await checkConversions(context.fs, [path]);
      continue;
    }
    const name = path.slice(0, -1);
    const entry = await gitlink(context, name);
    if (!entry) throw new GitFailure(unborn(path), 128, true);
    const hint = gitlinks.length ? "" : await advice(context, "addEmbeddedRepo", embedded(name));
    await warn(context, `warning: adding embedded git repository: ${name}\n${hint}`);
    gitlinks.push(entry);
  }
  return gitlinks;
}

/**
 * The rows without an index entry that native `add` stages: the untracked files its walk finds.
 * That walk never enters a gitlink's directory or a repository's (`sub/`), so HEAD's file there,
 * which the work tree still has, is not staged; native's `add_files_to_cache` takes only index
 * entries.
 */
async function untrackedRows(
  context: GitContext,
  rows: readonly git.StatusRow[],
  added: readonly git.StatusRow[],
) {
  const created = added.filter(([, , , stage]) => stage === 0);
  if (!created.some(([path, head]) => head !== 0 && path.includes("/"))) return created;
  const repositories = await indexGitlinks(context);
  for (const [path] of rows) if (path.endsWith("/")) repositories.add(path.slice(0, -1));
  return created.filter(([path, head]) => head === 0 || !insideAny(path, repositories));
}

/** Whether a leading directory of `path` is in `directories`. */
function insideAny(path: string, directories: ReadonlySet<string>) {
  for (let end = path.indexOf("/"); end > 0; end = path.indexOf("/", end + 1))
    if (directories.has(path.slice(0, end))) return true;
  return false;
}

const unborn = (path: string) =>
  `error: '${path}' does not have a commit checked out\n` +
  `error: unable to index file '${path}'\nfatal: adding files failed\n`;

/** Native `embedded_advice` (builtin/add.c). */
const embedded = (name: string) =>
  [
    "You've added another git repository inside your current repository.",
    "Clones of the outer repository will not contain the contents of",
    "the embedded repository and will not know how to obtain it.",
    "If you meant to add a submodule, use:",
    "",
    `\tgit submodule add <url> ${name}`,
    "",
    "If you added this path by mistake, you can remove it from the",
    "index with:",
    "",
    `\tgit rm --cached ${name}`,
    "",
    'See "git help submodule" for more information.',
  ].join("\n");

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

/**
 * Compare two names by their UTF-8 bytes, as native's `strcmp` orders them, without encoding
 * them: UTF-8 orders code points, and UTF-16 code units do too once a surrogate, which only a
 * code point above U+FFFF has, ranks above every other unit.
 */
function byteOrder(a: string, b: string) {
  const end = Math.min(a.length, b.length);
  let at = 0;
  while (at < end && a.charCodeAt(at) === b.charCodeAt(at)) at++;
  if (at === end) return a.length - b.length;
  return codePointRank(a.charCodeAt(at)) - codePointRank(b.charCodeAt(at));
}

function codePointRank(unit: number) {
  if (unit >= 0xe000) return unit - 0x800;
  if (unit >= 0xd800) return unit + 0x2000;
  return unit;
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
 * Whether an operand names only ignored paths; one that names nothing exits 128. Native lists an
 * ignored operand only when the path exists (`file_exists` in `cmd_add`), so a missing one fails
 * the whole command before anything is staged, even when an ignore rule matches it.
 */
async function ignoredOperand(
  context: GitContext,
  spec: string,
  rows: git.StatusRow[],
  ignored: ReadonlySet<string>,
) {
  if (ignored.has(spec)) return true;
  if (spec === "." || rows.some(([path]) => selected(path, [spec]))) return false;
  const missing = new GitFailure(`pathspec '${spec}' did not match any files`);
  if (!(await present(context, spec))) throw missing;
  // With core.ignoreCase, native matches the operand against index names exactly, so the work
  // tree's spelling of an index entry stages nothing, but it exists, so it is no error either.
  const folded = asciiLower(spec);
  if (ignoresCase(context.fs) && rows.some(([path]) => selected(asciiLower(path), [folded])))
    return false;
  // Native's walk never enters an embedded repository (`sub/`), so a path inside it is neither
  // matched nor ignored, but it exists, so naming it is no error either.
  if (rows.some(([path]) => path.endsWith("/") && spec.startsWith(path))) return false;
  if (await git.isIgnored({ ...context, filepath: spec })) return true;
  throw missing;
}

async function present(context: GitContext, spec: string) {
  return context.fs.promises.lstat(`${context.dir}/${spec}`).then(
    () => true,
    () => false,
  );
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
  const exact = directoryOperands(parsed.paths, specs);
  await requireSafeNames(context);
  const rows = await git.statusMatrix({ ...context, nested: true });
  const selected = specs.length ? rows.filter(([path]) => selectedRow(path, specs, exact)) : rows;
  await output(context, porcelain(byFullName(selected), await conflictStatus(context)));
}

/**
 * Native sorts by full name in bytes, a repository's with its slash: `a.c` and `sub.z` before
 * `a/b` and `sub/`. The walk orders each directory's names, so the rows are usually in order
 * already, which one pass confirms more cheaply than a sort.
 */
function byFullName(rows: git.StatusRow[]) {
  for (let at = 1; at < rows.length; at++) {
    if (!inOrder(rows[at - 1]![0], rows[at]![0])) return rows.sort(([a], [b]) => byteOrder(a, b));
  }
  return rows;
}

/**
 * Whether `a` sorts before `b` in bytes. Their UTF-16 units order as UTF-8's bytes unless the
 * first that differ are a surrogate and one at U+E000 or above, which only such a `b` can hold.
 */
function inOrder(a: string, b: string) {
  return a < b && (!aboveSurrogates.test(b) || byteOrder(a, b) < 0);
}

const aboveSurrogates = /[\ue000-\uffff]/;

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
