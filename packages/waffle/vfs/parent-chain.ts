import type { InodeId, ParentLink } from "./types.js";

/**
 * Whether `ancestor` is `dir` or above it. Walks the parent chain to its top, however deep, and
 * stops if it ever revisits a directory.
 */
export async function isDirectoryAncestor(
  tree: { getDirectoryParent(ino: InodeId): Promise<ParentLink | undefined> },
  ancestor: InodeId,
  dir: InodeId,
): Promise<boolean> {
  const visited = new Set<InodeId>();
  let cur: InodeId | undefined = dir;
  while (cur !== undefined && !visited.has(cur)) {
    if (cur === ancestor) return true;
    visited.add(cur);
    cur = (await tree.getDirectoryParent(cur))?.parent;
  }
  return false;
}
