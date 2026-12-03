import { encodeBytePath } from "../bytes.js";
import type { VfsEngine } from "../engine.js";
import { traverseMountedChildren, type MountNode } from "../engine-helpers.js";
import { Errno, isVfsErrnoError } from "../errno.js";
import type { VfsRootedFilesystem } from "../rooted.js";
import { ROOT_CALLER, type DirectoryEntry, type InodeId, type PathStat } from "../types.js";
import type { Entry, EntryMetadata } from "./protocol.js";

export async function lookupPath(engine: VfsEngine, path: string): Promise<Entry | undefined> {
  const raw = encodeBytePath(path);
  let resolved: Awaited<ReturnType<VfsEngine["lookupPath"]>>;
  try {
    resolved = await engine.lookupPath(raw);
  } catch (err) {
    if (isVfsErrnoError(err) && (err.errno === Errno.ENOENT || err.errno === Errno.EISDIR)) {
      return undefined;
    }
    throw err;
  }
  const { inode } = resolved;
  if (resolved.kind === "symlink") {
    return {
      ...entryTimes(inode),
      kind: "symlink",
      target: new TextDecoder().decode(resolved.link),
    };
  }
  if (resolved.kind === "leaf") return leafMetadata(inode);
  const { root, mount } = resolved;
  try {
    const children = await lookupChildren(root, mount);
    return { ...entryTimes(inode), kind: "dir", children };
  } finally {
    await root.close();
  }
}

export async function readlinkPath(engine: VfsEngine, path: string): Promise<string> {
  const parent = await engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
  try {
    const bytes = await parent.parentRoot.readlink(parent.leaf);
    return new TextDecoder().decode(bytes);
  } finally {
    await parent.parentRoot.close();
  }
}

function entryTimes(stat: Pick<PathStat, "ino" | "mtimeNs" | "ctimeNs">) {
  return {
    ino: Number(stat.ino),
    mtime: Number(stat.mtimeNs / 1_000_000n),
    ctime: Number(stat.ctimeNs / 1_000_000n),
  };
}

function leafMetadata(stat: Pick<PathStat, "kind" | "ino" | "mtimeNs" | "ctimeNs">) {
  const times = entryTimes(stat);
  if (stat.kind === "socket") return { ...times, kind: "socket" as const };
  return { ...times, kind: "file" as const };
}

async function lookupChildren(root: VfsRootedFilesystem, mount: MountNode) {
  const decoder = new TextDecoder();
  const children = new Map<string, EntryMetadata>();
  for await (const page of root.readdir(".", { pageEntries: 256 })) {
    for (const entry of page) {
      const metadata = await listedChildMetadata(mount, root.rootInode, entry, decoder);
      if (metadata === undefined) continue;
      // Preserve existing page keys. Only the raw dirent name identifies the child.
      children.set(decoder.decode(entry.name), metadata);
    }
  }
  return children;
}

async function listedChildMetadata(
  mount: MountNode,
  dir: InodeId,
  entry: DirectoryEntry,
  decoder: TextDecoder,
): Promise<EntryMetadata | undefined> {
  try {
    // The directory snapshot holds raw names and inode IDs even after a rename or unlink.
    const found = await mount.driver.lookup(ROOT_CALLER, dir, entry.name);
    if (found?.inode.ino !== entry.ino) return undefined;
    const target = await traverseMountedChildren(
      mount,
      found.inode,
      found.entryVersion,
      ROOT_CALLER,
      false,
    );
    const { inode } = target;
    if (inode.kind === "directory") return { ...entryTimes(inode), kind: "dir" };
    if (inode.kind !== "symlink") return leafMetadata(inode);
    const link = await target.mount.driver.readlink(ROOT_CALLER, inode.ino);
    return { ...entryTimes(inode), kind: "symlink", target: decoder.decode(link.target) };
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return undefined;
    throw err;
  }
}
