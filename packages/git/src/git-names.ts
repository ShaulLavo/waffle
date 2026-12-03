import * as git from "isomorphic-git";
import { GitIndexManager } from "isomorphic-git/managers";
import { FileSystem } from "isomorphic-git/models";
import { GitFailure, type GitContext } from "./git-context";
import { NOT_UTF8 } from "./git-filesystem";

/**
 * isomorphic-git holds names as strings, so a tree or index name that is not valid UTF-8 cannot
 * be written back unchanged. The patched upstream decoder throws on such a name wherever it is
 * read, but a command may already have refreshed the index, written objects or created a ref by
 * then. A command that reads trees or the index therefore calls this first: it reads the index
 * without refreshing it and walks HEAD's tree and every listed commit's tree, so the command
 * fails before changing anything and names the path from the repository root.
 */
export async function requireUtf8Names(
  context: GitContext,
  commits: readonly string[] = [],
  { head: readsHead = true } = {},
) {
  try {
    await GitIndexManager.acquire(
      { fs: new FileSystem(context.fs), gitdir: `${context.dir}/.git`, cache: context.cache },
      () => undefined,
    );
  } catch (error) {
    throw refusal(error, "");
  }
  const head = readsHead ? await headCommit(context) : undefined;
  const seen = new Set<string>();
  for (const oid of (head ? [head] : []).concat(commits)) {
    const { commit } = await git.readCommit({ ...context, oid });
    await requireTree(context, commit.tree, "", seen);
  }
}

async function headCommit(context: GitContext) {
  try {
    return await git.resolveRef({ ...context, ref: "HEAD" });
  } catch {
    return undefined;
  }
}

/** Walk each distinct tree once; commits that share subtrees are cheap. */
async function requireTree(context: GitContext, oid: string, prefix: string, seen: Set<string>) {
  if (seen.has(oid)) return;
  seen.add(oid);
  let entries: git.TreeEntry[];
  try {
    entries = (await git.readTree({ ...context, oid })).tree;
  } catch (error) {
    throw refusal(error, prefix);
  }
  for (const entry of entries)
    if (entry.type === "tree")
      await requireTree(context, entry.oid, `${prefix}${entry.path}/`, seen);
}

/** The patched decoder's error carries the name as shown, with raw bytes spelled `\xNN`. */
function refusal(error: unknown, prefix: string) {
  if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EILSEQ")
    return error;
  const data = "data" in error ? error.data : undefined;
  const path = data && typeof data === "object" && "path" in data ? data.path : undefined;
  if (typeof path !== "string") return error;
  return new GitFailure(`EILSEQ: ${prefix}${path}: ${NOT_UTF8}`, 128);
}
