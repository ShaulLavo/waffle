import * as git from "#isomorphic-git";
import { checkRefnameFormat } from "#isomorphic-git";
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
  const head = await readText(fs, `${found.gitdir}/HEAD`);
  if (head === undefined) return undefined;
  const oid = head.startsWith("ref:")
    ? await resolveRef(fs, found.gitdir, symbolicTarget(head))
    : looseObjectId(head);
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

/** Native `parse_loose_ref_contents`: an object ID ends the contents or a whitespace follows. */
function looseObjectId(contents: string) {
  const match = /^([0-9a-fA-F]{40})(?:[\t\n\v\f\r ]|$)/u.exec(contents);
  return match?.[1]!.toLowerCase();
}

/**
 * A symbolic `HEAD`'s target, read loose or packed and followed. Native's files backend keeps a
 * worktree's own refs (`refs/worktree/`, `refs/bisect/`, `refs/rewritten/`) in its gitdir and
 * every other ref in the common directory (`files_ref_path`).
 */
async function resolveRef(fs: GitFilesystem, gitdir: string, ref: string | undefined) {
  if (ref === undefined) return undefined;
  const own = /^refs\/(?:worktree|bisect|rewritten)\//u.test(ref);
  const base = own ? gitdir : await commonDir(fs, gitdir);
  const loose = await readText(fs, `${base}/${ref}`);
  if (loose !== undefined && !loose.startsWith("ref:") && !looseObjectId(loose)) return undefined;
  return git.resolveRef({ fs, gitdir: base, ref }).catch(() => undefined);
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
