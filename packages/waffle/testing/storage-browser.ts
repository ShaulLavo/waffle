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
  run(open: (index: number) => Promise<SharedFilesystem>): Promise<void>;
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
];

function backendCases(
  backend: Backend,
  filesystemWorkerURL: string | URL | undefined,
  allocation: StorageAllocationHooks | undefined,
): BrowserStorageTest[] {
  if (filesystemWorkerURL === undefined) return [];
  const prefix = backend === "indexeddb" ? "bun-wasm-storage-test" : "bun-wasm-opfs-test";
  const name = backend === "indexeddb" ? "IndexedDB" : "OPFS";
  return workspaceCases.map(({ label, workspaces, run }) => ({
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
      const open = async (index: number) => {
        const name = names[index];
        check(name !== undefined, `Case opened unallocated workspace ${index}`);
        const filesystem = new SharedFilesystem({
          storage: backend,
          name,
          worker: filesystemWorkerURL,
        });
        opened.push(filesystem);
        await filesystem.ready();
        return filesystem;
      };
      await withStorageCleanup(
        () => run(open),
        async () => {
          for (const filesystem of opened) await filesystem.dispose().catch(() => {});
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
