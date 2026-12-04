/// <reference path="./isomorphic-git-patched.d.ts" />
import * as git from "#isomorphic-git";
import { GitIndexManager, isReservedEntryName } from "#isomorphic-git/managers";
import { FileSystem } from "#isomorphic-git/models";
import { GitFailure, type GitContext } from "./git-context";
import { recordIndex } from "./git-convert";
import { NOT_UTF8 } from "./git-filesystem";
import { packedRefs } from "./git-refs";

/**
 * Refuse, before a command changes anything, every name it could not safely write back or
 * install. A command that reads trees or the index calls this first: it reads the index without
 * refreshing it and walks HEAD's tree and every listed commit's tree, and it names the path from
 * the repository root.
 *
 * - isomorphic-git holds names as strings, so a name that is not valid UTF-8 cannot be written
 *   back unchanged. The patched upstream decoder throws on it wherever it is read, but a command
 *   may already have refreshed the index, written objects or created a ref by then.
 * - A path inside the Git directory would overwrite or delete metadata if checkout, merge or
 *   stash installed it. The work-tree walker never lists metadata, so upstream would take such a
 *   path for a free one. Native `verify_path` refuses a `.git` component (read-cache.c), and so
 *   does upstream's tree parser, but not its index parser. This also refuses a path inside a
 *   separate Git directory that lives in the work tree.
 * - A component upstream's tree parser reserves (`.GIT`, `.git `, `git~1`, `.g\u200cit` and the
 *   other NTFS and HFS+ spellings of `.git`) could be staged but not read back from the commit.
 */
export async function requireSafeNames(
  context: GitContext,
  commits: readonly string[] = [],
  { head: readsHead = true } = {},
) {
  await requireRefNames(context);
  await list(context, `${context.gitdir}/objects/pack`);
  const metadata = metadataPath(context);
  try {
    await GitIndexManager.acquire(
      { fs: new FileSystem(context.fs), gitdir: context.gitdir, cache: context.cache },
      (index) => {
        const blobs = new Map<string, string>();
        for (const { path, stages } of index.entries) {
          requirePath(path, metadata);
          const blob = stages[0] ?? stages[2];
          if (blob) blobs.set(path, blob.oid);
        }
        // The index each conversion reads, as native has_crlf_in_index reads it.
        recordIndex(context.fs, blobs);
      },
    );
  } catch (error) {
    throw refusal(error, "");
  }
  const head = readsHead ? await headCommit(context) : undefined;
  const seen = new Set<string>();
  for (const oid of (head ? [head] : []).concat(commits)) {
    const { commit } = await git.readCommit({ ...context, oid });
    await requireTree(context, commit.tree, "", { seen, metadata });
  }
}

/** The Git directory relative to the work tree, when it lives inside it, else undefined. */
function metadataPath(context: GitContext) {
  const prefix = `${context.dir === "/" ? "" : context.dir}/`;
  return context.gitdir.startsWith(prefix) ? context.gitdir.slice(prefix.length) : undefined;
}

/**
 * Refuse, before a command stages or stashes anything, a work-tree path it would write into the
 * index or a tree. The walker lists reserved spellings such as `.GIT/x` or `git~1` as untracked,
 * as native `status` does, and native `add` refuses them the same way.
 */
export function requireNewPaths(context: GitContext, paths: readonly string[]) {
  const metadata = metadataPath(context);
  for (const path of paths) requirePath(path, metadata);
}

/** Refuse a path with a component upstream's tree parser reserves, or one inside the Git directory. */
function requirePath(path: string, metadata: string | undefined) {
  const reserved = path.split("/").some(isReservedEntryName);
  const inside = metadata !== undefined && (path === metadata || path.startsWith(`${metadata}/`));
  if (reserved || inside) throw new GitFailure(`invalid path '${path}'`, 128);
}

/**
 * Refuse a ref name that is not valid UTF-8, loose or packed, before upstream lists or rewrites
 * refs: deleting one packed branch would write every other packed name back.
 */
export async function requireRefNames(context: GitContext) {
  await listDeep(context, `${context.gitdir}/refs`);
  await packedRefs(context);
}

/**
 * List a directory through the command's filesystem, which refuses a name that is not valid
 * UTF-8. Upstream lists every ref, and the top of the pack directory, whenever it needs them,
 * often after it has written something, so the preflight lists them first. Both are small.
 */
async function list(context: GitContext, path: string) {
  try {
    return await context.fs.promises.readdir(path);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && LEAF.has(String(error.code)))
      return [];
    throw error;
  }
}

/** Every ref, as upstream's `readdirDeep` finds them. */
async function listDeep(context: GitContext, path: string): Promise<void> {
  for (const name of await list(context, path)) await listDeep(context, `${path}/${name}`);
}
/** A file, or a directory that does not exist, ends the walk. */
const LEAF = new Set(["ENOENT", "ENOTDIR"]);

async function headCommit(context: GitContext) {
  try {
    return await git.resolveRef({ ...context, ref: "HEAD" });
  } catch {
    return undefined;
  }
}

interface TreeWalk {
  readonly seen: Set<string>;
  readonly metadata: string | undefined;
}

/** Walk each distinct tree once at each path; commits that share subtrees are cheap. */
async function requireTree(context: GitContext, oid: string, prefix: string, walk: TreeWalk) {
  // The same tree at another path can hold another path's metadata, so the path is in the key.
  const key = `${prefix}\0${oid}`;
  if (walk.seen.has(key)) return;
  walk.seen.add(key);
  let entries: git.TreeEntry[];
  try {
    entries = (await git.readTree({ ...context, oid })).tree;
  } catch (error) {
    throw refusal(error, prefix);
  }
  for (const entry of entries) {
    if (entry.type !== "tree") requirePath(`${prefix}${entry.path}`, walk.metadata);
    else await requireTree(context, entry.oid, `${prefix}${entry.path}/`, walk);
  }
}

/**
 * The patched decoder's error carries the name as shown, with raw bytes spelled `\xNN`. Upstream's
 * tree parser refuses a `.git` entry, in any case or NTFS and HFS+ spelling, as native
 * `verify_path` does; report it from the repository root like every other refused path.
 */
function refusal(error: unknown, prefix: string) {
  if (!error || typeof error !== "object" || !("code" in error)) return error;
  const data = "data" in error ? error.data : undefined;
  if (error.code === "UnsafeFilepathError") {
    const path = data && typeof data === "object" && "filepath" in data ? data.filepath : undefined;
    return typeof path === "string" ? new GitFailure(`invalid path '${prefix}${path}'`) : error;
  }
  if (error.code !== "EILSEQ") return error;
  const path = data && typeof data === "object" && "path" in data ? data.path : undefined;
  if (typeof path !== "string") return error;
  return new GitFailure(`EILSEQ: ${prefix}${path}: ${NOT_UTF8}`, 128);
}
