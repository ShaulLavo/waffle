import { deleteWorkspace, openIdleWorkspace } from "@waffle-os/runtime/workspaces";
import { opfsWorkspaceDirectoryName } from "../fs/opfs.js";

let blocker: IDBDatabase | undefined;

const workspaceDelete = {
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
    const dir = await root.getDirectoryHandle(opfsWorkspaceDirectoryName(name), { create: true });
    await dir.getFileHandle("saved", { create: true });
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
