import { SharedFilesystem } from "../browser/shared-fs.js";
import {
  withStorageCleanup,
  type StorageAllocationHooks,
  type StorageEntry,
} from "./storage-allocation.js";

/** One browser storage case. `run()` owns every workspace it allocates. */
export interface BrowserStorageTest {
  readonly label: string;
  run(): Promise<void>;
}

type Backend = "indexeddb" | "opfs";

interface WorkspaceCase {
  readonly label: string;
  /** Number of independent workspaces the case opens, suffixed `-0`, `-1`, ... */
  readonly workspaces: number;
  /** Backends the case applies to; every backend when absent. */
  readonly backends?: readonly Backend[];
  run(open: OpenWorkspace, workspace: (index: number) => string): Promise<void>;
}

/**
 * Open workspace `index`. With `observeSyncHandles`, the filesystem's Workers report every
 * rejected `createSyncAccessHandle()` on the BroadcastChannel of that name.
 */
type OpenWorkspace = (index: number, observeSyncHandles?: string) => Promise<SharedFilesystem>;

/** A sync access handle request the filesystem's OPFS I/O Worker saw rejected. */
interface SyncHandleRejection {
  readonly file: string;
  readonly error: string;
}

const textEncoder = new TextEncoder();

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function encodedName(logical: string): string {
  return btoa(JSON.stringify(logical))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** The kernel Worker's diskfs storage name for one logical workspace on one backend. */
function workspaceStorage(
  backend: Backend,
  logical: string,
): {
  readonly workspace: string;
  readonly entry: StorageEntry;
} {
  if (backend === "indexeddb")
    return { workspace: logical, entry: { kind: "indexeddb", name: `waffle-diskfs-${logical}` } };
  const workspace = `bun-wasm-${encodedName(logical)}`;
  return { workspace, entry: { kind: "opfs-directory", name: workspace } };
}

async function deleteStorage(entry: StorageEntry): Promise<void> {
  if (entry.kind === "indexeddb") {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(entry.name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
    return;
  }
  if (entry.kind !== "opfs-directory") return;
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(entry.name, { recursive: true }).catch((error: unknown) => {
    if (!(error instanceof DOMException) || error.name !== "NotFoundError") throw error;
  });
}

/**
 * A module Worker URL that runs `workerURL` after wrapping `createSyncAccessHandle()` so each
 * rejection is posted to `channel` before it reaches the caller. Revoke the returned URLs.
 */
function syncHandleObserverURLs(workerURL: string | URL, channel: string): string[] {
  const target = new URL(workerURL, globalThis.location.href).href;
  const probe = `const channel = new BroadcastChannel(${JSON.stringify(channel)});
const prototype = FileSystemFileHandle.prototype;
const create = prototype.createSyncAccessHandle;
prototype.createSyncAccessHandle = async function () {
  try {
    return await create.call(this);
  } catch (error) {
    channel.postMessage({ file: this.name, error: String(error?.name ?? error) });
    throw error;
  }
};`;
  const probeURL = URL.createObjectURL(new Blob([probe], { type: "text/javascript" }));
  // Static imports evaluate in order, so the wrapper is in place before the Worker installs.
  const entry = `import ${JSON.stringify(probeURL)};\nimport ${JSON.stringify(target)};\n`;
  return [URL.createObjectURL(new Blob([entry], { type: "text/javascript" })), probeURL];
}

/**
 * Open a sync access handle on every extent file of an OPFS workspace, as a closing owner still
 * does for a moment after its Web Lock is gone. Resolves to the function that closes them.
 */
async function holdOpfsExtents(workspace: string): Promise<() => void> {
  const root = await navigator.storage.getDirectory();
  const disks = await root.getDirectoryHandle("waffle-disks");
  const dir = await disks.getDirectoryHandle(workspace);
  const held: { close(): void }[] = [];
  const release = () => {
    for (const handle of held.splice(0)) handle.close();
  };
  try {
    const entries = (
      dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }
    ).entries();
    for await (const [name, handle] of entries) {
      if (handle.kind !== "file" || name === "meta") continue;
      const file = handle as FileSystemFileHandle & {
        createSyncAccessHandle(): Promise<{ close(): void }>;
      };
      held.push(await file.createSyncAccessHandle());
    }
  } catch (error) {
    release();
    throw error;
  }
  check(held.length > 0, "The workspace has no extent files to hold");
  return release;
}

const workspaceCases: readonly WorkspaceCase[] = [
  {
    label: "diskfs commit survives a full kernel Worker restart",
    workspaces: 1,
    async run(open) {
      const first = await open(0);
      await first.mkdirp("/home/user");
      await first.writeFile("/home/user/notes.txt", "persisted");
      await first.writeFileDurable("/home/user/durable.bin", new Uint8Array([1, 2, 3, 4]));
      await first.dispose();
      const second = await open(0);
      check(
        (await second.readText("/home/user/notes.txt")) === "persisted",
        "Committed text did not survive restart",
      );
      const durable = await second.readFile("/home/user/durable.bin");
      check(durable?.join(",") === "1,2,3,4", "Durable bytes did not survive restart");
      await second.dispose();
    },
  },
  {
    label: "independent workspaces never observe each other's files",
    workspaces: 2,
    async run(open) {
      const left = await open(0);
      await left.writeFile("/only-left.txt", textEncoder.encode("left"));
      await left.dispose();
      const right = await open(1);
      check(
        (await right.stat("/only-left.txt")) === undefined,
        "A second workspace observed the first",
      );
      await right.writeFile("/only-right.txt", "right");
      await right.dispose();
      const reopened = await open(0);
      check(
        (await reopened.stat("/only-right.txt")) === undefined,
        "Workspaces shared a namespace",
      );
      check((await reopened.readText("/only-left.txt")) === "left", "Left workspace lost data");
      await reopened.dispose();
    },
  },
  {
    // WebKit releases a closing tab's Web Lock before its storage process has closed every sync
    // access handle the tab held: `meta` can be free while an extent is still locked. The extents
    // stay held until the new owner has been refused one, so the open must retry to succeed.
    label: "a new owner opens while the last owner's extent handles are still closing",
    workspaces: 1,
    backends: ["opfs"],
    async run(open, workspace) {
      const first = await open(0);
      await first.writeFile("/handoff.txt", "kept");
      await first.dispose();
      const release = await holdOpfsExtents(workspace(0));
      const channel = new BroadcastChannel(`waffle-sync-handles-${crypto.randomUUID()}`);
      let refused: SyncHandleRejection | undefined;
      channel.onmessage = (event: MessageEvent<SyncHandleRejection>) => {
        refused ??= event.data;
        release();
      };
      // Only a hang cap: a new owner that is never refused fails the check below.
      const cap = setTimeout(release, 30_000);
      try {
        const second = await open(0, channel.name);
        check(refused, "The new owner opened without being refused a held extent");
        check(refused.file !== "meta", `The new owner was refused ${refused.file}`);
        check((await second.readText("/handoff.txt")) === "kept", "Handoff lost committed data");
        await second.dispose();
      } finally {
        clearTimeout(cap);
        channel.close();
        release();
      }
    },
  },
];

function backendCases(
  backend: Backend,
  filesystemWorkerURL: string | URL | undefined,
  allocation: StorageAllocationHooks | undefined,
): BrowserStorageTest[] {
  if (filesystemWorkerURL === undefined) return [];
  const prefix = backend === "indexeddb" ? "bun-wasm-storage-test" : "bun-wasm-opfs-test";
  const name = backend === "indexeddb" ? "IndexedDB" : "OPFS";
  const cases = workspaceCases.filter((item) => !item.backends || item.backends.includes(backend));
  return cases.map(({ label, workspaces, run }) => ({
    label: `${name} ${label}`,
    async run() {
      const base = allocation?.name() ?? `${prefix}-${crypto.randomUUID()}`;
      const allocated: StorageEntry[] = [];
      const opened: SharedFilesystem[] = [];
      const names: string[] = [];
      for (let index = 0; index < workspaces; index++) {
        const { workspace, entry } = workspaceStorage(backend, `${base}-${index}`);
        await allocation?.allocate(entry);
        allocated.push(entry);
        names.push(workspace);
      }
      const workspace = (index: number) => {
        const name = names[index];
        check(name !== undefined, `Case opened unallocated workspace ${index}`);
        return name;
      };
      const workerURLs: string[] = [];
      const open: OpenWorkspace = async (index, observeSyncHandles) => {
        const name = workspace(index);
        let worker = filesystemWorkerURL;
        if (observeSyncHandles !== undefined) {
          const urls = syncHandleObserverURLs(filesystemWorkerURL, observeSyncHandles);
          workerURLs.push(...urls);
          worker = urls[0]!;
        }
        const filesystem = new SharedFilesystem({ storage: backend, name, worker });
        opened.push(filesystem);
        await filesystem.ready();
        return filesystem;
      };
      await withStorageCleanup(
        () => run(open, workspace),
        async () => {
          for (const filesystem of opened) await filesystem.dispose().catch(() => {});
          for (const url of workerURLs) URL.revokeObjectURL(url);
          for (const entry of allocated) await deleteStorage(entry);
        },
      );
    },
  }));
}

/** IndexedDB-backed diskfs cases. Pass the consumer-owned kernel Worker URL to include them. */
export function storageTests(
  filesystemWorkerURL?: string | URL,
  allocation?: StorageAllocationHooks,
): BrowserStorageTest[] {
  return backendCases("indexeddb", filesystemWorkerURL, allocation);
}

/** OPFS-backed diskfs cases. Pass the consumer-owned kernel Worker URL to include them. */
export function opfsStorageTests(
  filesystemWorkerURL?: string | URL,
  allocation?: StorageAllocationHooks,
): BrowserStorageTest[] {
  return backendCases("opfs", filesystemWorkerURL, allocation);
}
