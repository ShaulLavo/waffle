/**
 * Run as its own Bun process: it replaces the workspace-session chunk with one whose load the
 * script holds, aborts a cold `open()` while that load is pending, and prints one JSON outcome.
 */
import { mock } from "bun:test";
import { Errno, VfsErrnoError } from "../../vfs/errno.js";
import type { AcquiredVolumeLease } from "../../vfs/public/workspaces.js";
import { installFakeBrowserStorage } from "./fake-browser-storage.js";

const HANG_CAP_MS = 5_000;
const sessionURL = new URL("../../vfs/public/workspace-session.ts", import.meta.url).href;

const storage = installFakeBrowserStorage();
const loadStarted = Promise.withResolvers<void>();
const releaseLoad = Promise.withResolvers<void>();
let sessionsOpened = 0;
// Bun evaluates this factory when the chunk is first imported, which only `open()` does.
mock.module(sessionURL, async () => {
  loadStarted.resolve();
  await releaseLoad.promise;
  return {
    async openWorkspaceSession(_owner: symbol, _info: unknown, lease: AcquiredVolumeLease) {
      sessionsOpened++;
      await lease.releaseLease();
      throw new Error("an aborted open reached session setup");
    },
  };
});

const { createBrowserWorkspacesApi } = await import("../../workspaces.js");
const api = createBrowserWorkspacesApi();
const { id } = await api.create({ name: "held" });
const disksBefore = storage.idb.opened.length;

const controller = new AbortController();
const opening = api.open(id, { signal: controller.signal }).then(
  () => "opened",
  (error: unknown) => {
    if (error instanceof VfsErrnoError && error.errno === Errno.EINTR) return "EINTR";
    return `rejected: ${String(error)}`;
  },
);
await loadStarted.promise;
controller.abort();
const hangCap = new Promise<string>((resolve) => setTimeout(resolve, HANG_CAP_MS, "pending"));
const whileHeld = await Promise.race([opening, hangCap]);

releaseLoad.resolve();
const settled = await opening;
// Give a late lease acquisition every chance to start before looking for it.
for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 10));
const lockName = `waffle-diskfs-lock-${id}`;
const held = (await navigator.locks.query()).held ?? [];

console.log(
  JSON.stringify({
    whileHeld,
    settled,
    disksOpenedAfterAbort: storage.idb.opened.length - disksBefore,
    sessionsOpened,
    lockHeld: held.some((lock) => lock.name === lockName),
  }),
);
storage.restore();
// The API keeps its takeover channel open for the page lifetime; this script is the whole page.
process.exit(0);
