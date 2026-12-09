import type { VfsEngine } from "./engine.js";
import { Errno, VfsErrnoError } from "./errno.js";
import { ACCESS_EXEC, ACCESS_READ, checkInodeAccess } from "./permissions.js";
import type { CallerContext, InodeId, MountId, WatchBatch } from "./types.js";
import { NodeKinds } from "../core/node-kinds.js";

/**
 * Watch one node by identity, like `inotify_add_watch` on an open descriptor: the caller needs
 * read (and search, for a directory) permission now, and an unlinked node is refused. A directory
 * reports its children (or, `recursive`, descendants) by path below it; a file reports its own
 * changes with an empty path wherever it is linked. The subscription keeps the node and its
 * mount alive until `signal` aborts or the mount retires.
 */
export async function openNodeWatch(
  engine: VfsEngine,
  mountId: MountId,
  inode: InodeId,
  caller: CallerContext,
  options: { readonly recursive: boolean; readonly signal: AbortSignal },
): Promise<AsyncIterable<WatchBatch>> {
  const host = engine.wasiOpsHost();
  const mount = host.getMount(mountId);
  if (!mount || mount.detached) {
    throw new VfsErrnoError(Errno.ENOENT, "Watched node's mount is no longer mounted");
  }
  const rec = await mount.driver.getattr(caller, inode);
  if (rec.nlink === 0n) throw new VfsErrnoError(Errno.ENOENT, "Watched node has been unlinked");
  const directory = rec.kind === NodeKinds.DIRECTORY;
  checkInodeAccess(caller, rec, directory ? ACCESS_READ | ACCESS_EXEC : ACCESS_READ, mount.flags);
  host.retainMountRef(mount.id);
  mount.driver.retainOpen(inode);
  return engine.watches.subscribe({
    mountId: mount.id,
    driver: mount.driver,
    rootInode: inode,
    target: directory ? "subtree" : "inode",
    recursive: directory && options.recursive,
    signal: options.signal,
    isCoveredInView: (ino) => mount.children.has(ino),
    onDispose: () => {
      mount.driver.releaseOpen(inode);
      void host.releaseMountRef(mount.id);
    },
  }).iterable;
}
