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
  run(
    open: (index: number) => Promise<SharedFilesystem>,
    physicalBytes: (index: number) => Promise<number>,
  ): Promise<void>;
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

/** OPFS holds each diskfs volume in `waffle-disks/<workspace>` (see `vfs/diskfs/opfs-io-worker.ts`). */
const OPFS_DISKS_DIR = "waffle-disks";
const BLOCK_BYTES = 4096;

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Bytes a closed diskfs volume occupies: its IndexedDB block records or its OPFS files. */
async function physicalBytes(backend: Backend, workspace: string): Promise<number> {
  if (backend === "indexeddb") {
    const open = indexedDB.open(`waffle-diskfs-${workspace}`);
    const db = await idbRequest(open);
    try {
      const store = db.transaction("disk", "readonly").objectStore("disk");
      const blocks = await idbRequest(store.count(IDBKeyRange.bound(["block"], ["block", []])));
      return blocks * BLOCK_BYTES;
    } finally {
      db.close();
    }
  }
  const root = await navigator.storage.getDirectory();
  const disks = await root.getDirectoryHandle(OPFS_DISKS_DIR);
  const dir = await disks.getDirectoryHandle(workspace);
  let total = 0;
  for await (const handle of dir as unknown as AsyncIterable<[string, FileSystemHandle]>) {
    if (handle[1].kind === "file")
      total += (await (handle[1] as FileSystemFileHandle).getFile()).size;
  }
  return total;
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
  const ignoreMissing = (error: unknown) => {
    if (!isNotFound(error)) throw error;
  };
  await root.removeEntry(entry.name, { recursive: true }).catch(ignoreMissing);
  const disks = await root.getDirectoryHandle(OPFS_DISKS_DIR).catch((error: unknown) => {
    ignoreMissing(error);
    return undefined;
  });
  await disks?.removeEntry(entry.name, { recursive: true }).catch(ignoreMissing);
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
    label: "diskfs physical size stays bounded under overwrite and delete churn",
    workspaces: 1,
    async run(open, physical) {
      const live = CHURN_FILES * CHURN_FILE_BYTES;
      // GC pacing (vfs/diskfs/gc-pacer.ts) collects once growth since the last collection reaches
      // max(live, 8 MiB). Peak: live data, the previous commit the fallback root still pins (one
      // round here), that growth goal, the commit that crosses it (one round), and up to 4 MiB of
      // tree, allocator and root pages: 3 x live + max(live, 8 MiB) + 4 MiB, about 6 x live.
      const bound = 3 * live + Math.max(live, 8 * MIB) + 4 * MIB;
      const sizes: number[] = [];
      for (let session = 0; session < CHURN_SESSIONS; session++) {
        const filesystem = await open(0);
        await filesystem.mkdirp("/churn");
        for (let round = 0; round < CHURN_ROUNDS_PER_SESSION; round++) {
          const generation = session * CHURN_ROUNDS_PER_SESSION + round;
          await churnRound(filesystem, generation);
        }
        await verifyChurn(filesystem, (session + 1) * CHURN_ROUNDS_PER_SESSION - 1);
        await filesystem.dispose();
        sizes.push(await physical(0));
      }
      const written = CHURN_SESSIONS * CHURN_ROUNDS_PER_SESSION * live;
      const peak = Math.max(...sizes);
      check(
        peak <= bound,
        `Physical size grew to ${peak} B (sessions: ${sizes.join(", ")}) for ${live} B live ` +
          `after ${written} B written; bound ${bound} B`,
      );
      const reopened = await open(0);
      await verifyChurn(reopened, CHURN_SESSIONS * CHURN_ROUNDS_PER_SESSION - 1);
      await reopened.dispose();
    },
  },
];

const MIB = 1024 * 1024;
const CHURN_FILES = 32;
const CHURN_FILE_BYTES = 128 * 1024;
const CHURN_SESSIONS = 4;
const CHURN_ROUNDS_PER_SESSION = 4;

function churnBytes(file: number, generation: number): Uint8Array {
  const bytes = new Uint8Array(CHURN_FILE_BYTES);
  const view = new DataView(bytes.buffer);
  for (let offset = 0; offset < bytes.byteLength; offset += 4)
    view.setUint32(offset, (generation * 0x9e3779b1 + file * 0x85ebca6b + offset) >>> 0, true);
  return bytes;
}

/** Overwrite every file, and delete then recreate a quarter of them under new names. */
async function churnRound(filesystem: SharedFilesystem, generation: number): Promise<void> {
  for (let file = 0; file < CHURN_FILES; file++) {
    const previous = `/churn/f${file}-${generation - 1}`;
    if (file % 4 === 0) await filesystem.remove(previous);
    const name = file % 4 === 0 ? `/churn/f${file}-${generation}` : `/churn/f${file}`;
    await filesystem.writeFile(name, churnBytes(file, generation));
  }
  await filesystem.sync();
}

async function verifyChurn(filesystem: SharedFilesystem, generation: number): Promise<void> {
  for (let file = 0; file < CHURN_FILES; file++) {
    const name = file % 4 === 0 ? `/churn/f${file}-${generation}` : `/churn/f${file}`;
    const bytes = await filesystem.readFile(name);
    const expected = churnBytes(file, generation);
    check(
      bytes !== undefined && bytes.byteLength === expected.byteLength,
      `${name} is missing or truncated after churn`,
    );
    check(
      bytes.every((byte, index) => byte === expected[index]),
      `${name} lost its latest content after churn`,
    );
  }
  const listed = await filesystem.listFiles("/churn");
  check(
    listed.length === CHURN_FILES,
    `Expected ${CHURN_FILES} live files, found ${listed.length}`,
  );
}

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
      const measure = (index: number) => {
        const name = names[index];
        check(name !== undefined, `Case measured unallocated workspace ${index}`);
        return physicalBytes(backend, name);
      };
      await withStorageCleanup(
        () => run(open, measure),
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
