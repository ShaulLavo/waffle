import * as git from "#isomorphic-git";
import type { GitCaller, GitFilesystem, GitInvocation, GitStat } from "./git-types";

export class GitFailure extends Error {
  constructor(
    message: string,
    readonly status = 128,
    /** The message is native's whole stderr text, printed as is instead of after `git: `. */
    readonly verbatim = false,
  ) {
    super(message);
  }
}

/** Native `die`: `fatal: ` and the message, exit 128. */
export function fatal(message: string) {
  return new GitFailure(`fatal: ${message}\n`, 128, true);
}

export interface GitContext {
  readonly fs: GitFilesystem;
  readonly dir: string;
  /** The metadata directory: `<dir>/.git`, or where a `.git` file points. */
  readonly gitdir: string;
  readonly invocation: GitInvocation;
  /** isomorphic-git's cache for one command, so each packfile is parsed once. */
  readonly cache: GitCache;
}

/**
 * Upstream's per-command cache. `indexLock` is this command's hold on `index.lock`, which it
 * keeps until it ends; while it is held, the patched index writer writes without taking the lock.
 * `heldFiles` is the process's set of lock and temporary files it has created and not yet
 * renamed or removed, which the CLI removes when a signal ends it.
 */
export interface GitCache {
  indexLock?: { held: boolean };
  heldFiles?: Set<string>;
}

export function options(
  args: readonly string[],
  switches: readonly string[],
  values: readonly string[] = [],
) {
  const flags = new Set<string>();
  /** Every switch in the order given, for options where the last one wins. */
  const order: string[] = [];
  const named = new Map<string, string>();
  const paths: string[] = [];
  let literal = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (literal || !arg.startsWith("-") || arg === "-") {
      paths.push(arg);
      continue;
    }
    if (arg === "--") {
      literal = true;
      continue;
    }
    if (switches.includes(arg)) {
      flags.add(arg);
      order.push(arg);
      continue;
    }
    index = readOption(args, index, named, values);
  }
  return { flags, order, named, paths };
}

function readOption(
  args: readonly string[],
  index: number,
  named: Map<string, string>,
  values: readonly string[],
) {
  const arg = args[index];
  const equals = arg.indexOf("=");
  const key = equals < 0 ? arg : arg.slice(0, equals);
  if (!values.includes(key)) throw new GitFailure(`unsupported option '${arg}'`, 129);
  const value = equals < 0 ? args[index + 1] : arg.slice(equals + 1);
  if (value === undefined) throw new GitFailure(`option '${key}' needs a value`, 129);
  named.set(key, value);
  return equals < 0 ? index + 1 : index;
}

export function arity(paths: readonly string[], minimum: number, maximum = minimum) {
  if (paths.length < minimum || paths.length > maximum)
    throw new GitFailure("unexpected arguments", 129);
}

/** `path` resolved against `base` by name alone: `.` and empty parts dropped, `..` popped. */
export function absolute(base: string, path: string): string {
  const parts = (path.startsWith("/") ? path : `${base}/${path}`).split("/");
  const result: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") result.pop();
    else result.push(part);
  }
  return `/${result.join("/")}`;
}

/**
 * An operand as native `prefix_path_gently` reads it (setup.c, Git v2.56.0). A relative operand
 * is the working directory's real path plus the operand, by name: a symbolic link in it is a path
 * of its own, never followed. An absolute operand is normalized by name, then
 * `abspath_part_inside_repo` finds the work tree in it: by name, else at the first `/`-ended prefix
 * or the whole path whose real path is the work tree. A path with neither is outside.
 */
async function operand(context: GitContext, path: string) {
  if (!path.startsWith("/")) return absolute(context.invocation.cwd, path);
  const named = absolute("/", path);
  if (within(named, context.dir)) return named;
  const parts = named.split("/").slice(1);
  for (let end = 1; end <= parts.length; end++) {
    const prefix = `/${parts.slice(0, end).join("/")}`;
    if ((await realpathOf(context.fs, prefix)) === context.dir)
      return absolute(context.dir, parts.slice(end).join("/"));
  }
  return named;
}

export function within(path: string, base: string) {
  return path === base || path.startsWith(base === "/" ? "/" : `${base}/`);
}

/** Native `strbuf_realpath` with `die_on_error`: only the last component may be missing. */
async function realpathOf(fs: GitFilesystem, path: string): Promise<string> {
  const real = await fs.promises.realpath(path).catch(() => undefined);
  if (real !== undefined) return real;
  const slash = path.lastIndexOf("/");
  const parent = await fs.promises.realpath(path.slice(0, slash) || "/").catch(() => undefined);
  if (parent !== undefined) return absolute(parent, path.slice(slash + 1));
  throw new GitFailure(`Invalid path '${await firstMissing(fs, path)}': No such file or directory`);
}

/** The real path of `path`'s longest existing prefix, then its first missing component. */
async function firstMissing(fs: GitFilesystem, path: string) {
  const parts = path.split("/").slice(1);
  let real = "/";
  for (const part of parts) {
    const next = await fs.promises.realpath(absolute(real, part)).catch(() => undefined);
    if (next === undefined) return absolute(real, part);
    real = next;
  }
  return real;
}

/**
 * Native `add` refuses a pathspec with a symbolic link among its leading directories
 * (`has_symlink_leading_path`, `PATHSPEC_SYMLINK_LEADING_PATH`), since the file it names is not
 * the work-tree path it spells. A missing or non-directory component ends the check.
 */
export async function requireNoLeadingSymlink(context: GitContext, spec: string, path: string) {
  const parts = spec === "." ? [] : spec.split("/").slice(0, -1);
  let current = context.dir;
  for (const part of parts) {
    current = `${current === "/" ? "" : current}/${part}`;
    const stats = await context.fs.promises.lstat(current).catch(() => undefined);
    if (stats === undefined) return;
    const kind = stats.mode & 0o170000;
    if (kind === 0o120000)
      throw new GitFailure(`pathspec '${path}' is beyond a symbolic link`, 128);
    if (kind !== 0o040000) return;
  }
}

/**
 * The working directory's real path, which every command uses as is: native reads it with
 * `getcwd`, which spells it without symbolic links, `.` or `..`.
 */
export async function workingDirectory(fs: GitFilesystem, cwd: string): Promise<string> {
  const real = await fs.promises.realpath(cwd).catch(() => undefined);
  if (real === undefined)
    throw new GitFailure("Unable to read current working directory: No such file or directory");
  return real;
}

export async function pathspec(context: GitContext, path: string): Promise<string> {
  const resolved = await operand(context, path);
  if (resolved === context.dir) return ".";
  const prefix = context.dir === "/" ? "/" : `${context.dir}/`;
  if (!resolved.startsWith(prefix)) throw new GitFailure(`'${path}' is outside the repository`);
  const relative = resolved.slice(prefix.length);
  const metadata = (root: string) => resolved === root || resolved.startsWith(`${root}/`);
  // A gitdir above the work tree holds every path in it; only one inside the work tree is named.
  const inside = context.gitdir.startsWith(prefix) && metadata(context.gitdir);
  if (metadata(`${prefix}.git`) || inside)
    throw new GitFailure("cannot add Git metadata");
  if (/[*?[\]:]/.test(relative))
    throw new GitFailure("wildcard and magic pathspecs are unsupported", 129);
  return relative;
}

/** Git's `tolower`, which changes only ASCII letters, as `core.ignoreCase` folds names. */
export function asciiLower(text: string) {
  return text.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
}

export function selected(path: string, specs: readonly string[]) {
  return (
    specs.length === 0 ||
    specs.some((spec) => spec === "." || path === spec || path.startsWith(`${spec}/`))
  );
}

/**
 * Whether the pathspecs select a status row. Native `treat_directory` skips an embedded
 * repository's row (`sub/`) when its best match is a pathspec leading into it (`sub/t`), which
 * ranks above `sub` or `.`; only an operand written as `sub/`, in `exact`, names it exactly.
 */
export function selectedRow(path: string, specs: readonly string[], exact: ReadonlySet<string>) {
  if (!path.endsWith("/") || exact.has(path)) return selected(path, specs);
  return selected(path, specs) && !specs.some((spec) => spec.startsWith(path));
}

/** The operands written as a directory, `sub/` or `sub/.`, as `selectedRow` takes them. */
export function directoryOperands(paths: readonly string[], specs: readonly string[]) {
  const named = specs.filter((_, at) => /\/\.?$/u.test(paths[at]!));
  return new Set(named.map((spec) => `${spec}/`));
}

export async function text(fs: GitFilesystem, path: string): Promise<string> {
  const contents = await fs.promises.readFile(path, "utf8");
  return typeof contents === "string" ? contents : new TextDecoder().decode(contents);
}

/**
 * The metadata directory of the work tree at `dir`, as native `read_gitfile` finds it. `.git` is
 * either that directory or a file holding `gitdir: <path>`, which `git init --separate-git-dir`
 * writes; a relative path is relative to `dir`. Like native, only trailing line ends are
 * stripped, so `gitdir: meta ` names `meta `, and the target must look like a Git directory.
 * Every metadata path comes from here, and the context passes it to every upstream call.
 */
export async function findGitdir(fs: GitFilesystem, dir: string): Promise<string> {
  const dotgit = `${dir}/.git`;
  const gitdir = await metadataDirectory(fs, dir, dotgit);
  // Then every work-tree path is metadata: a command could stage, stash away or overwrite HEAD,
  // config and the object store as if they were files. Native Git does, so refuse the layout,
  // whether a gitfile or a `.git` symbolic link names it. A gitdir above the work tree is fine,
  // as `git init --separate-git-dir=q q/work` makes: its own entries are outside the work tree,
  // which the walker never leaves.
  if (dir === gitdir) throw new GitFailure(`the Git directory is the work tree itself: ${dotgit}`);
  return gitdir;
}

/** The real path of the directory `.git` is or names. */
async function metadataDirectory(fs: GitFilesystem, dir: string, dotgit: string) {
  if (((await fs.promises.stat(dotgit)).mode & 0o170000) === 0o040000)
    return await fs.promises.realpath(dotgit);
  const contents = await text(fs, dotgit);
  if (!contents.startsWith("gitdir: ")) throw new GitFailure(`invalid gitfile format: ${dotgit}`);
  const path = contents.slice("gitdir: ".length).replace(/[\r\n]+$/u, "");
  if (!path) throw new GitFailure(`no path in gitfile: ${dotgit}`);
  // One spelling per directory: the walker and the name preflight compare work-tree paths with
  // the gitdir by name, so `meta/`, `./meta` and a symbolic link to it must all read the same.
  // Like native, resolve the path as given: `alias/../meta` leaves the directory `alias` links to.
  const named = path.startsWith("/") ? path : `${dir}/${path}`;
  const gitdir = await fs.promises.realpath(named).catch(() => named);
  // A linked worktree's metadata shares refs and objects through `commondir`, which upstream
  // does not read; refuse it rather than show an empty repository.
  if (await exists(fs, `${gitdir}/commondir`))
    throw new GitFailure("linked worktrees are unsupported", 129);
  if (!(await isGitDirectory(fs, gitdir)))
    throw new GitFailure(`gitfile does not point to a valid repository: ${dotgit}`);
  return gitdir;
}

/**
 * Native `is_git_directory` (setup.c): `HEAD` is a symbolic ref into `refs/` or an object ID, and
 * `objects` and `refs` pass `access(X_OK)`: each is a directory the caller may search.
 */
async function isGitDirectory(fs: GitFilesystem, gitdir: string) {
  if (!(await searchable(fs, `${gitdir}/objects`)) || !(await searchable(fs, `${gitdir}/refs`)))
    return false;
  const head = await text(fs, `${gitdir}/HEAD`).catch(() => "");
  return /^ref:\s*refs\//u.test(head) || /^[0-9a-f]{40}/iu.test(head);
}

/** Native `access(path, X_OK)` on a directory: whether the caller may search it. */
export async function searchable(fs: GitFilesystem, path: string) {
  const stats = await fs.promises.stat(path).catch(() => undefined);
  if (!stats || (stats.mode & 0o170000) !== 0o040000) return false;
  return mayExecute(stats, fs.caller);
}

/**
 * `access(X_OK)` on a directory: root may search any; otherwise the owner's execute bit decides
 * when the caller owns it, else the group's when the caller is in its group, else everyone's. A
 * filesystem that names no caller is taken to be the caller's own.
 */
function mayExecute(stats: GitStat, caller: GitCaller | undefined) {
  if (caller?.uid === 0) return true;
  if (!caller || caller.uid === stats.uid) return (stats.mode & 0o100) !== 0;
  if (caller.gid === stats.gid || caller.groups.includes(stats.gid)) return (stats.mode & 0o010) !== 0;
  return (stats.mode & 0o001) !== 0;
}

/**
 * Native `strtoimax` with base 0, then an optional `k`, `m` or `g` unit (`git_parse_signed`).
 * glibc 2.38 and later also take a `0b` binary prefix there, and Git as built on Linux accepts it.
 */
const CONFIG_INT =
  /^[\t\n\v\f\r ]*([+-]?)(0[xX][0-9a-fA-F]+|0[bB][01]+|0[0-7]*|[1-9][0-9]*)([kKmMgG]?)$/u;
const UNITS: Record<string, bigint> = { "": 1n, k: 1024n, m: 1024n ** 2n, g: 1024n ** 3n };

/** A boolean setting as native reads it: every value is parsed, so any value that is not a
 * boolean fails the command, and the last one wins. */
export async function configFlag(context: GitContext, path: string, fallback: boolean) {
  const values: unknown[] = await git.getConfigAll({ ...context, path });
  return values.reduce<boolean>((_, value) => configBool(path, String(value)), fallback);
}

/**
 * A boolean config value as native `git_config_bool` reads it: `true`, `yes` and `on` or
 * `false`, `no`, `off` and the empty string in any case, else an `int` with an optional unit,
 * which is true unless zero. Anything else, or an `int` out of range, is refused like native.
 */
export function configBool(name: string, value: string): boolean {
  const word = value.toLowerCase();
  if (["true", "yes", "on"].includes(word)) return true;
  if (["false", "no", "off", ""].includes(word)) return false;
  // Native names the key as it canonicalizes it: section and key in lowercase.
  const refusal = fatal(`bad boolean config value '${value}' for '${name.toLowerCase()}'`);
  const match = CONFIG_INT.exec(value);
  if (!match) throw refusal;
  const [, sign = "", digits = "0", unit = ""] = match;
  const magnitude = BigInt(/^0[0-7]/u.test(digits) ? `0o${digits.slice(1)}` : digits);
  const number = (sign === "-" ? -magnitude : magnitude) * UNITS[unit.toLowerCase()]!;
  if (number < -(2n ** 31n) || number >= 2n ** 31n) throw refusal;
  return number !== 0n;
}

/**
 * Native `advise_if_enabled` (advice.c): the `hint:` lines for `advice.<key>`. A false
 * `advice.<key>` or `GIT_ADVICE` turns them off, and the line saying how to turn them off is
 * shown only while the key is unset.
 */
export async function advice(context: GitContext, key: string, text: string) {
  const value: unknown = await git.getConfig({ ...context, path: `advice.${key}` });
  if (value !== undefined && !configBool(`advice.${key}`, String(value))) return "";
  const global = context.invocation.env?.GIT_ADVICE;
  if (global !== undefined && !configBool("GIT_ADVICE", global)) return "";
  const off = `\nDisable this message with "git config set advice.${key} false"`;
  const lines = value === undefined ? text + off : text;
  return lines
    .split("\n")
    .map((line) => (line ? `hint: ${line}\n` : "hint:\n"))
    .join("");
}

export async function exists(fs: GitFilesystem, path: string): Promise<boolean> {
  try {
    await fs.promises.stat(path);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}

export async function output(context: GitContext, value: string) {
  if (value) await context.invocation.stdout(new TextEncoder().encode(value));
}

export async function identity(context: GitContext, kind: "AUTHOR" | "COMMITTER") {
  const env = context.invocation.env ?? {};
  const name = env[`GIT_${kind}_NAME`] ?? (await git.getConfig({ ...context, path: "user.name" }));
  const email =
    env[`GIT_${kind}_EMAIL`] ?? (await git.getConfig({ ...context, path: "user.email" }));
  if (!name || !email)
    throw new GitFailure(
      "identity unknown; set GIT_AUTHOR_NAME/GIT_AUTHOR_EMAIL or repository user config",
    );
  const rawDate = env[`GIT_${kind}_DATE`];
  if (!rawDate) return { name, email };
  const raw = /^@?(\d+) ([+-])(\d{2})(\d{2})$/.exec(rawDate);
  if (raw)
    return {
      name,
      email,
      timestamp: Number(raw[1]),
      timezoneOffset: timezoneOffset(raw[2], Number(raw[3]), Number(raw[4])),
    };
  const timestamp = Date.parse(rawDate);
  const zone = /([+-])(\d{2}):?(\d{2})$/.exec(rawDate);
  if (!Number.isFinite(timestamp) || !zone) throw new GitFailure(`invalid date '${rawDate}'`);
  return {
    name,
    email,
    timestamp: Math.floor(timestamp / 1000),
    timezoneOffset: timezoneOffset(zone[1], Number(zone[2]), Number(zone[3])),
  };
}

function timezoneOffset(sign: string, hours: number, minutes: number): number {
  const offset = (sign === "+" ? -1 : 1) * (hours * 60 + minutes);
  return Object.is(offset, -0) ? 0 : offset;
}

/**
 * Refuse local changes a checkout could lose. The scan only reads: it does not refresh index
 * stats, so a raw name found by the checkout that follows is refused while nothing has been
 * written. That checkout's own walk refreshes the stats, after every directory has been listed.
 */
export async function clean(context: GitContext) {
  // A file whose size alone changed is left to checkout's per-path checks, which refuse it only
  // where the command writes it, as native carries it otherwise (see `checkoutWorktree`).
  const rows = await git.statusMatrix({ ...context, refresh: false, sizeChanges: false });
  if (
    rows.some(
      ([, head, work, stage]) => (head !== 0 || stage !== 0) && (head !== work || head !== stage),
    )
  )
    throw new GitFailure("local changes would be overwritten", 1);
}

/** A row's porcelain line; `typeChanged` marks a work-tree file a repository replaced. */
function statusLine([path, head, work, stage]: git.StatusRow, typeChanged = false): string {
  if (head === 0 && stage === 0) return work === 0 ? "" : `?? ${quote(path)}\n`;
  const index = stage === head ? " " : stage === 0 ? "D" : head === 0 ? "A" : "M";
  const working = workingColumn(work, stage, typeChanged);
  return index === " " && working === " " ? "" : `${index}${working} ${quote(path)}\n`;
}

/** Native compares the work tree with index entries only, so a path with none has no change. */
function workingColumn(work: number, stage: number, typeChanged: boolean) {
  if (typeChanged) return "T";
  if (stage === 0 || work === stage) return " ";
  return work === 0 ? "D" : "M";
}

export function porcelain(
  rows: git.StatusRow[],
  conflicts: ReadonlyMap<string, string> = new Map(),
) {
  const tracked = rows.filter(([, head, , stage]) => head !== 0 || stage !== 0);
  const changedType = replacedFiles(rows, tracked);
  const replaced = (path: string) => path.endsWith("/") && changedType.has(path.slice(0, -1));
  const untracked = rows.filter(
    ([path, head, , stage]) => head === 0 && stage === 0 && !replaced(path),
  );
  return tracked
    .concat(untracked)
    .map((row) =>
      conflicts.has(row[0])
        ? `${conflicts.get(row[0])} ${quote(row[0])}\n`
        : statusLine(row, changedType.has(row[0])),
    )
    .join("");
}

/**
 * The files a repository replaced: a repository at a path the index has a file for is that file
 * changed in type, and native `index_name_is_other` keeps it out of the untracked list.
 */
function replacedFiles(rows: readonly git.StatusRow[], tracked: readonly git.StatusRow[]) {
  const repositories = rows.filter(([path]) => path.endsWith("/"));
  if (!repositories.length) return new Set<string>();
  const indexed = new Set(tracked.filter(([, , , stage]) => stage !== 0).map(([path]) => path));
  const names = repositories.map(([path]) => path.slice(0, -1));
  return new Set(names.filter((name) => indexed.has(name)));
}

function quote(path: string): string {
  return /[\s"\\]/.test(path) ? JSON.stringify(path) : path;
}
