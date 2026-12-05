import { checkRefnameFormat, readLooseRef } from "#isomorphic-git";
import { searchable } from "./git-context";
import type { GitFilesystem } from "./git-types";

// A repository inside the work tree, as native Git v2.56.0 finds one. Paths are joined as
// strings and never normalized, so the filesystem resolves `..` after following links, as the
// kernel does for native's `access` and `open`.

/** The metadata of the repository a work-tree directory holds. */
interface NestedGitdir {
  readonly gitdir: string;
  /** Set when `.git` exists but cannot be opened or read, which still marks a repository. */
  readonly unreadable?: true;
}

/**
 * Native `treat_directory` (dir.c): whether the work-tree directory `path` holds a repository
 * of its own (`is_nonbare_repository_dir`, setup.c) that is not the work tree's own gitdir,
 * which a `.git` link there may name. `gitdir` is the command's real gitdir.
 */
export async function nestedRepository(fs: GitFilesystem, path: string, gitdir: string) {
  if (!(await nestedGitdir(fs, path))) return false;
  const real = await fs.promises.realpath(`${path}/.git`).catch(() => `${path}/.git`);
  return real !== gitdir;
}

/**
 * Native `repo_resolve_gitlink_ref(path, "HEAD")`: the commit the repository at `path` has
 * checked out, through `HEAD` in its gitdir and the loose or packed refs of its common
 * directory. A `HEAD` that names no commit, the null object ID, or an object ID followed by
 * anything but whitespace gives none.
 */
export async function nestedHead(fs: GitFilesystem, path: string) {
  const found = await nestedGitdir(fs, path);
  if (!found || found.unreadable) return undefined;
  // A ref native cannot read, such as one without read permission, resolves to nothing.
  const oid = await resolveHead(fs, found.gitdir).catch(() => undefined);
  if (oid === undefined || /^0{40}$/u.test(oid)) return undefined;
  return oid;
}

/**
 * Native `parse_loose_ref_contents` for `ref:`: the rest without the whitespace around it, which
 * `refs_resolve_ref_unsafe` then refuses unless it is a well-formed name.
 */
function symbolicTarget(head: string) {
  const target = head.slice("ref:".length).replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/gu, "");
  return checkRefnameFormat(target) ? target : undefined;
}

/**
 * Native `parse_loose_ref_contents`: an object ID followed by nothing, a NUL, which ends the C
 * string native reads, or Git's `isspace` (space, tab, LF or CR).
 */
function looseObjectId(contents: string) {
  const match = /^([0-9a-fA-F]{40})(?:[\t\n\r \0]|$)/u.exec(contents);
  return match?.[1]!.toLowerCase();
}

/**
 * Native `refs_resolve_ref_unsafe` for `HEAD`: each ref read loose where `files_ref_path` places
 * it, with `files_read_raw_ref` (`readLooseRef`: a link to a name under `refs/` is a symbolic
 * ref, and only a missing file or a directory falls back), else from the common directory's
 * `packed-refs`, and followed, at most five reads.
 */
async function resolveHead(fs: GitFilesystem, gitdir: string) {
  const common = await commonDir(fs, gitdir);
  let contents = await readLooseRef(fs.promises, gitdir, "HEAD");
  for (let reads = 1; contents?.startsWith("ref:"); reads++) {
    const ref = symbolicTarget(contents);
    if (ref === undefined || reads === 5) return undefined;
    const [base, name] = refPath(gitdir, common, ref);
    contents = await readLooseRef(fs.promises, base, name);
    if (contents === undefined) return packedRef(fs, common, ref);
  }
  return contents === undefined ? undefined : looseObjectId(contents);
}

/**
 * Native `files_ref_path`, as the directory and the name below it: a worktree's own refs
 * (`refs/worktree/`, `refs/bisect/`, `refs/rewritten/` and root refs such as `ORIG_HEAD`) in its
 * gitdir, another worktree's under `worktrees/<name>/`, the main worktree's under
 * `main-worktree/`, every other ref in the common directory.
 */
function refPath(gitdir: string, common: string, ref: string): readonly [string, string] {
  const other = /^worktrees\/([^/]+)\/(.*)$/su.exec(ref);
  if (other && worktreeRef(other[2]!)) return [`${common}/worktrees/${other[1]}`, other[2]!];
  const main = /^main-worktree\/(.*)$/su.exec(ref);
  if (main && worktreeRef(main[1]!)) return [common, main[1]!];
  return [worktreeRef(ref) ? gitdir : common, ref];
}

/** Native `is_current_worktree_ref`. */
function worktreeRef(ref: string) {
  return /^[A-Z_-]*$/u.test(ref) || /^refs\/(?:worktree|bisect|rewritten)\//u.test(ref);
}

/** The object ID the common directory's `packed-refs` has for `ref`. */
async function packedRef(fs: GitFilesystem, common: string, ref: string) {
  const packed = await readText(fs, `${common}/packed-refs`);
  const line = packed?.split("\n").find((line) => line.slice(41).replace(/\r$/u, "") === ref);
  return line === undefined ? undefined : looseObjectId(line);
}

/**
 * Native `is_nonbare_repository_dir`: `read_gitfile_gently` on `path/.git`, then
 * `is_git_directory`. A `.git` that exists but cannot be opened or read still counts.
 */
async function nestedGitdir(fs: GitFilesystem, path: string): Promise<NestedGitdir | undefined> {
  const dotgit = `${path}/.git`;
  // `stat`, as native's, follows a link: `.git` may link to a directory or a gitfile.
  const stats = await fs.promises.stat(dotgit).catch(() => undefined);
  if (!stats) return undefined;
  if (stats.isDirectory()) return (await gitDirectory(fs, dotgit)) ? { gitdir: dotgit } : undefined;
  // Native `read_gitfile_gently` refuses a file over 1 MiB as too large, which is no repository.
  if (!stats.isFile() || stats.size > 1 << 20) return undefined;
  const contents = await readText(fs, dotgit);
  if (contents === undefined) return { gitdir: dotgit, unreadable: true };
  if (!contents.startsWith("gitdir: ")) return undefined;
  // Native strips only trailing line ends, so `gitdir: meta ` names `meta `.
  const named = contents.slice("gitdir: ".length).replace(/[\n\r]+$/u, "");
  if (!named) return undefined;
  const gitdir = named.startsWith("/") ? named : `${path}/${named}`;
  return (await gitDirectory(fs, gitdir)) ? { gitdir } : undefined;
}

/**
 * Native `is_git_directory`: a valid `HEAD`, then `objects` and `refs` in the common directory,
 * which `commondir` names when it exists, each passing `access(X_OK)`.
 */
async function gitDirectory(fs: GitFilesystem, dir: string) {
  if (!(await validHead(fs, `${dir}/HEAD`))) return false;
  const common = await commonDir(fs, dir);
  return (await searchable(fs, `${common}/objects`)) && (await searchable(fs, `${common}/refs`));
}

/** Native `get_common_dir_noenv`: `commondir`, without its line ends, relative to `dir`. */
async function commonDir(fs: GitFilesystem, dir: string) {
  const named = (await readText(fs, `${dir}/commondir`))?.replace(/[\n\r]+$/u, "");
  if (!named) return dir;
  return named.startsWith("/") ? named : `${dir}/${named}`;
}

/**
 * Native `validate_headref`: a link to `refs/…`, `ref:` and a name under `refs/`, or an
 * object ID, read from the first 255 bytes.
 */
async function validHead(fs: GitFilesystem, path: string) {
  const stats = await fs.promises.lstat(path).catch(() => undefined);
  if (!stats) return false;
  if (stats.isSymbolicLink()) {
    const target = await fs.promises.readlink(path).catch(() => "");
    return target.slice(0, 255).startsWith("refs/");
  }
  const head = (await readText(fs, path))?.slice(0, 255);
  if (head === undefined) return false;
  if (/^ref:[\t\n\v\f\r ]*refs\//u.test(head)) return true;
  return /^[0-9a-fA-F]{40}/u.test(head);
}

async function readText(fs: GitFilesystem, path: string) {
  const contents = await fs.promises.readFile(path).catch(() => undefined);
  if (contents === undefined) return undefined;
  return typeof contents === "string" ? contents : new TextDecoder().decode(contents);
}
