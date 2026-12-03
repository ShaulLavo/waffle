import { SharedFilesystem } from "../browser/shared-fs.js";
import { Errno, isVfsErrnoError } from "../vfs/errno.js";
import { workspaces as api } from "../workspaces.js";

export interface DeletePageApi {
  createAndOpenWorker(name: string): Promise<string>;
  createAndHoldDanglingIdb(name: string): Promise<string>;
  closeDanglingIdb(id: string): Promise<void>;
  waitForLockFree(id: string, timeoutMs: number): Promise<void>;
  /**
   * Create a workspace and open a runtime on it here that answers takeover requests with each
   * of `answers` in turn, checkpointing `/checkpoint.txt` before every answer.
   */
  openConsentingWorker(name: string, answers: readonly ("release" | "decline")[]): Promise<string>;
  /** `workspaces.requestTakeover` from here: its status, and its busy reason if any. */
  takeOver(id: string): Promise<{ readonly status: string; readonly reason?: string }>;
  /** Read one file of a workspace through a read-only session here. */
  readWorkspaceFile(id: string, path: string): Promise<string>;
  /** `openElsewhere` as `list()` and `inspect()` report it here. */
  openElsewhere(id: string): Promise<{ readonly listed: boolean; readonly inspected: boolean }>;
  /** Mount a removed workspace by id: the errno it fails with, and whether storage came back. */
  mountRemoved(id: string): Promise<{ readonly errno: number; readonly recreated: boolean }>;
  removeAndInspect(
    id: string,
    timeoutMs: number,
    probeConcurrentBusy: boolean,
  ): Promise<{
    readonly status: "deleted" | "queued";
    readonly lockHeldImmediately: boolean;
    readonly listedAfterRemove: boolean;
    readonly inspectErrno: number;
    readonly concurrentRemoveErrno: number | null;
  }>;
  awaitQueuedSettled(id: string): Promise<{ readonly lockHeldAfterSettled: boolean }>;
}

const heldDbs = new Map<string, IDBDatabase>();
const heldWorkers: SharedFilesystem[] = [];
const queuedSettled = new Map<string, Promise<void>>();

async function isLockHeld(id: string): Promise<boolean> {
  const held = (await navigator.locks.query()).held ?? [];
  return held.some((lock) => lock.name === `waffle-diskfs-lock-${id}`);
}

async function captureErrno(work: Promise<unknown>): Promise<number> {
  try {
    await work;
    return 0;
  } catch (error) {
    if (isVfsErrnoError(error)) return error.errno;
    throw error;
  }
}

function openRawIdb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error(`Failed to open ${name}`));
  });
}

const pageApi: DeletePageApi = {
  async createAndOpenWorker(name) {
    const info = await api.create({ name });
    const fs = new SharedFilesystem({
      mounts: [{ at: "/", type: "diskfs", workspace: info.id }],
      worker: "/fs-worker.js",
    });
    heldWorkers.push(fs);
    await fs.ready();
    await fs.writeFileDurable("/probe.txt", new TextEncoder().encode("held-by-worker"));
    return info.id;
  },

  async createAndHoldDanglingIdb(name) {
    const info = await api.create({ name });
    // Hold an IndexedDB connection without holding the Web Lock or closing on versionchange,
    // reproducing Firefox's post-close gap where locks drop before the IDB connection tears down.
    const db = await openRawIdb(`waffle-diskfs-${info.id}`);
    heldDbs.set(info.id, db);
    return info.id;
  },

  async closeDanglingIdb(id) {
    const db = heldDbs.get(id);
    heldDbs.delete(id);
    db?.close();
  },

  async waitForLockFree(id, timeoutMs) {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (!(await isLockHeld(id))) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for lock waffle-diskfs-lock-${id} to release`);
  },

  async openConsentingWorker(name, answers) {
    const info = await api.create({ name });
    const pending = answers.slice();
    let round = 0;
    const fs: SharedFilesystem = new SharedFilesystem({
      mounts: [{ at: "/", type: "diskfs", workspace: info.id }],
      worker: "/fs-worker.js",
      workspaceOwnership: {
        releaseTimeoutMs: 5_000,
        onReleaseRequest: async () => {
          round++;
          await fs.writeFileDurable("/checkpoint.txt", new TextEncoder().encode(`round ${round}`));
          return pending.shift() ?? "decline";
        },
      },
    });
    heldWorkers.push(fs);
    await fs.ready();
    return info.id;
  },

  async takeOver(id) {
    const result = await api.requestTakeover(id, { timeoutMs: 10_000 });
    return result.status === "busy"
      ? { status: result.status, reason: result.reason }
      : { status: result.status };
  },

  async readWorkspaceFile(id, path) {
    const session = await api.open(id, { writable: false });
    try {
      return new TextDecoder().decode((await session.filesystem.readFile(path)).bytes);
    } finally {
      await session.close();
    }
  },

  async openElsewhere(id) {
    const liveness = { liveness: true };
    const listed = (await api.list(liveness)).find((entry) => entry.id === id);
    if (!listed) throw new Error(`Workspace ${id} is not listed`);
    const inspected = await api.inspect(id, liveness);
    return { listed: listed.openElsewhere === true, inspected: inspected.openElsewhere === true };
  },

  async mountRemoved(id) {
    const fs = new SharedFilesystem({
      mounts: [{ at: "/", type: "diskfs", workspace: id }],
      worker: "/fs-worker.js",
    });
    try {
      const errno = await captureErrno(fs.ready());
      const names = (await indexedDB.databases()).map((entry) => entry.name);
      return { errno, recreated: names.includes(`waffle-diskfs-${id}`) };
    } finally {
      await fs.dispose();
    }
  },

  async removeAndInspect(id, timeoutMs, probeConcurrentBusy) {
    const result = await api.remove(id, { timeoutMs });
    if (result.status === "queued") queuedSettled.set(id, result.settled);
    const lockHeldImmediately = await isLockHeld(id);
    const listedAfterRemove = (await api.list()).some((entry) => entry.id === id);
    const inspectErrno = await captureErrno(api.inspect(id));
    const concurrentRemoveErrno =
      probeConcurrentBusy && result.status === "queued"
        ? await captureErrno(api.remove(id, { timeoutMs: 50 }))
        : null;
    if (inspectErrno !== Errno.ENOENT) {
      throw new Error(`Expected ENOENT (${Errno.ENOENT}) from inspect, got ${inspectErrno}`);
    }
    return {
      status: result.status,
      lockHeldImmediately,
      listedAfterRemove,
      inspectErrno,
      concurrentRemoveErrno,
    };
  },

  async awaitQueuedSettled(id) {
    const settled = queuedSettled.get(id);
    queuedSettled.delete(id);
    if (!settled) throw new Error(`No queued removal recorded for ${id}`);
    await settled;
    return { lockHeldAfterSettled: await isLockHeld(id) };
  },
};

(globalThis as unknown as { __waffleWorkspaceDelete: DeletePageApi }).__waffleWorkspaceDelete =
  pageApi;
