import { deleteWorkspace, openIdleWorkspace } from "@waffle-os/runtime/workspaces";
import { opfsWorkspaceDirectoryName } from "../fs/opfs.js";

let blocker: IDBDatabase | undefined;

async function populateOpfs(root: FileSystemDirectoryHandle, directory: string) {
  const dir = await root.getDirectoryHandle(directory, { create: true });
  const file = await dir.getFileHandle("saved", { create: true });
  const writable = await file.createWritable();
  try {
    await writable.write("OPFS data");
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
  return file;
}

const workspaceDelete = {
  async preserveOpfsCollision(name: string) {
    const root = await navigator.storage.getDirectory();
    const directory = opfsWorkspaceDirectoryName(name);
    try {
      const file = await populateOpfs(root, directory);
      const opened = await openIdleWorkspace(
        { mode: "fast", name },
        { writable: true, create: "new" },
      );
      if (typeof opened === "object" && opened.status === "open") await opened.close();
      if (opened !== "exists") throw new Error(`Expected an OPFS collision, got ${opened}`);
      if ((await (await file.getFile()).text()) !== "OPFS data")
        throw new Error("OPFS content changed on collision");
      if ((await indexedDB.databases()).some((db) => db.name === name))
        throw new Error("OPFS collision created an IndexedDB database");
    } finally {
      await root.removeEntry(directory, { recursive: true });
    }
  },

  async seed(name: string) {
    const opened = await openIdleWorkspace(
      { name, mode: "fast" },
      { writable: true, create: "new" },
    );
    if (typeof opened === "string" || opened.status !== "open")
      throw new Error(`Expected a fresh workspace, got ${opened}`);
    try {
      await opened.writeFile("/saved", "IndexedDB data");
      await opened.flush();
    } finally {
      await opened.close();
    }
    const root = await navigator.storage.getDirectory();
    await populateOpfs(root, opfsWorkspaceDirectoryName(name));
  },

  async block(name: string) {
    blocker = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open(name);
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
  },

  unblock() {
    blocker?.close();
    blocker = undefined;
  },

  async queue(name: string) {
    const outcome = await deleteWorkspace({ mode: "fast", name });
    return typeof outcome === "string" ? outcome : outcome.status;
  },

  async opfsPresent(name: string) {
    const root = await navigator.storage.getDirectory();
    return (await Array.fromAsync(root.keys())).includes(opfsWorkspaceDirectoryName(name));
  },

  async recreate(name: string) {
    const opened = await openIdleWorkspace(
      { name, mode: "fast" },
      { writable: true, create: "new" },
    );
    if (typeof opened === "string" || opened.status !== "open") return opened;
    try {
      return await opened.delete();
    } finally {
      await opened.close();
    }
  },
};

declare global {
  var workspaceDeleteTest: typeof workspaceDelete;
}
globalThis.workspaceDeleteTest = workspaceDelete;
