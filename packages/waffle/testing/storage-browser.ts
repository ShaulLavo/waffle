import { SharedFilesystem } from "../browser/shared-fs.js";
import type { ExtentDisk } from "../vfs/diskfs/disk.js";
import { crc32 } from "../vfs/diskfs/crc32.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { FORMAT_MAJOR_V1, selectSuperblock } from "../vfs/diskfs/format.js";
import { IndexedDbExtentDisk } from "../vfs/diskfs/idb-disk.js";
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js";
import { workspaceDatabaseName } from "../vfs/diskfs/workspace-database.js";
import { Errno, isVfsErrnoError } from "../vfs/errno.js";
import { VfsError } from "../vfs/runtime-bridge.js";
import { BLOCK_SIZE } from "../vfs/types.js";
import {
  opfsVolumeDirectory,
  removeOpfsDirectoryEntry,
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
  run(
    open: OpenWorkspace,
    physicalBytes: (index: number) => Promise<number>,
    fixture: (index: number) => WorkspaceFixture,
  ): Promise<void>;
}

/**
 * Open workspace `index`. A wrapper can instrument the supplied Worker and returns the entry
 * URL followed by any supporting blob URLs, all owned by the case.
 */
type OpenWorkspace = (
  index: number,
  wrap?: (workerURL: string | URL) => readonly string[],
) => Promise<SharedFilesystem>;

/** The extent file whose sync access handle the new owner was first refused. */
interface ExtentRefusal {
  readonly file: string;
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
    return {
      workspace: logical,
      entry: { kind: "indexeddb", name: workspaceDatabaseName(logical) },
    };
  const workspace = `bun-wasm-${encodedName(logical)}`;
  return { workspace, entry: { kind: "opfs-directory", name: workspace } };
}

interface WorkspaceFixture {
  readonly backend: Backend;
  readonly workspace: string;
  readonly filesystemWorkerURL: string | URL;
}

const FUTURE_FORMAT = FORMAT_MAJOR_V1 + 1;

/** Open the fixture's volume through its backend's disk adapter and hand it to `use`. */
async function withFixtureDisk(
  fixture: WorkspaceFixture,
  use: (disk: ExtentDisk) => Promise<void>,
): Promise<void> {
  const { backend, workspace, filesystemWorkerURL } = fixture;
  if (backend === "indexeddb") {
    await use(await IndexedDbExtentDisk.open({ workspaceId: workspace }));
    return;
  }
  const url = new URL(filesystemWorkerURL, location.href);
  url.hash = "#opfs-io";
  const worker = new Worker(url, { type: "module" });
  const { port1, port2 } = new MessageChannel();
  try {
    worker.postMessage({ type: "attach-port", port: port2 }, [port2]);
    await use(await OpfsExtentDisk.open({ port: port1, dirName: workspace, incarnation: 1 }));
  } finally {
    port1.close();
    port2.close();
    worker.terminate();
  }
}

/**
 * Format a real version 1 volume, then publish a newer copy of its active superblock with `edit`
 * applied and the slot CRC recomputed. The root record and every other v1 structure stay intact.
 */
async function seedSuperblock(
  fixture: WorkspaceFixture,
  edit: (view: DataView) => void,
): Promise<void> {
  await withFixtureDisk(fixture, async (disk) => {
    await (await DiskfsDriver.open(disk, { formatIfEmpty: true })).release();
  });
  await withFixtureDisk(fixture, async (disk) => {
    try {
      const slots = [new Uint8Array(BLOCK_SIZE), new Uint8Array(BLOCK_SIZE)] as const;
      await disk.readMeta(0, slots[0]);
      await disk.readMeta(1, slots[1]);
      const { activeSlot, envelope } = selectSuperblock(slots[0], slots[1]);
      const slot = new Uint8Array(slots[activeSlot]);
      const view = new DataView(slot.buffer);
      view.setBigUint64(32, envelope.commitSequence + 1n, true);
      edit(view);
      view.setUint32(BLOCK_SIZE - 4, 0, true);
      view.setUint32(BLOCK_SIZE - 4, crc32(slot, 0, BLOCK_SIZE), true);
      await disk.publishRoot(envelope.commitSequence, activeSlot === 0 ? 1 : 0, slot);
    } finally {
      await disk.close();
    }
  });
}

const majorVersion = (major: number) => (view: DataView) => view.setUint32(8, major, true);

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Run one transaction on a volume's IndexedDB store and return what `body` read. */
async function withDiskStore<T>(
  workspace: string,
  mode: IDBTransactionMode,
  body: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const db = await idbRequest(indexedDB.open(workspaceDatabaseName(workspace)));
  try {
    const tx = db.transaction("disk", mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    const result = await body(tx.objectStore("disk"));
    await done;
    return result;
  } finally {
    db.close();
  }
}

/** Replace the IndexedDB adapter's ownership-epoch control record of a formatted volume. */
async function seedControlRecord(workspace: string, record: unknown): Promise<void> {
  await (await IndexedDbExtentDisk.open({ workspaceId: workspace })).close();
  await withDiskStore(workspace, "readwrite", (store) =>
    idbRequest(store.put(record, ["ctrl", "epoch"])),
  );
}

function readControlRecord(workspace: string): Promise<unknown> {
  return withDiskStore(workspace, "readonly", (store) => idbRequest(store.get(["ctrl", "epoch"])));
}

/** Start a runtime on the fixture's volume and check the error its filesystem start reports. */
async function expectStartupError(
  fixture: WorkspaceFixture,
  inspect: (error: unknown) => void,
): Promise<void> {
  const { createRuntime } = await import("../runtime.js");
  const runtime = createRuntime({
    filesystem: { storage: fixture.backend, name: fixture.workspace },
    workers: { fs: fixture.filesystemWorkerURL },
  });
  let startupError: unknown;
  try {
    startupError = await runtime.filesystem.ready().then(
      () => undefined,
      (error: unknown) => error,
    );
    check(startupError !== undefined, "Filesystem started on a volume it must refuse");
    inspect(startupError);
  } finally {
    // Disposal reports the startup error that prevented the filesystem drain.
    await runtime.dispose().catch((error: unknown) => {
      if (startupError === undefined || error !== startupError) throw error;
    });
  }
}

/** Damage stays a retryable I/O error: callers offer deletion only for UNSUPPORTED_FORMAT. */
function expectCorrupt(message: string): (error: unknown) => void {
  return (error) => {
    check(
      !(error instanceof VfsError),
      `Expected an I/O error, got VfsError ${(error as VfsError).code}`,
    );
    check(
      isVfsErrnoError(error) && error.errno === Errno.EIO,
      `Expected EIO, got ${String(error)}`,
    );
    check(error.message === message, `Wrong corrupt-disk reason: ${error.message}`);
  };
}

function expectUnsupported(message: string): (error: unknown) => void {
  return (error) => {
    check(
      error instanceof VfsError && error.code === "UNSUPPORTED_FORMAT",
      `Expected VfsError UNSUPPORTED_FORMAT, got ${String(error)}`,
    );
    check(error.message === message, `Wrong unsupported-format reason: ${error.message}`);
  };
}

/** Bytes a closed diskfs volume occupies: its IndexedDB block records or its OPFS files. */
async function physicalBytes(backend: Backend, workspace: string): Promise<number> {
  if (backend === "indexeddb") {
    const open = indexedDB.open(workspaceDatabaseName(workspace));
    const db = await idbRequest(open);
    try {
      const store = db.transaction("disk", "readonly").objectStore("disk");
      const blocks = await idbRequest(store.count(IDBKeyRange.bound(["block"], ["block", []])));
      return blocks * BLOCK_SIZE;
    } finally {
      db.close();
    }
  }
  const dir = await opfsVolumeDirectory(workspace);
  if (!dir) throw new Error(`No OPFS volume for ${workspace}`);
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
  if (entry.kind === "opfs-directory") await removeOpfsDirectoryEntry(entry.name);
}

/**
 * Wrap `createSyncAccessHandle()` so the first extent request runs while the Worker already
 * holds that file, as the last owner can after losing its Web Lock. Release the held handle
 * before returning the refusal and report it on `channel`.
 */
function extentContentionProbe(channel: string): string {
  return `const channel = new BroadcastChannel(${JSON.stringify(channel)});
const prototype = FileSystemFileHandle.prototype;
const create = prototype.createSyncAccessHandle;
let contended = false;
prototype.createSyncAccessHandle = async function () {
  if (contended || this.name === "meta") return create.call(this);
  contended = true;
  const held = await create.call(this);
  let refused = true;
  try {
    const handle = await create.call(this);
    refused = false;
    return handle;
  } finally {
    held.close();
    if (refused) channel.postMessage({ file: this.name });
  }
};`;
}

const CLOSE_SEND_FAILURE = "Injected OPFS close send failure";

const CLOSE_SEND_FAILURE_PROBE = `if (self.location.hash !== "#opfs-io") {
  const send = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = new Proxy(send, {
    apply(target, port, args) {
      if (args[0]?.kind === "close") throw new DOMException(${JSON.stringify(CLOSE_SEND_FAILURE)}, "DataCloneError");
      return Reflect.apply(target, port, args);
    },
  });
}`;

function instrumentWorker(workerURL: string | URL, probe: string): string[] {
  const target = new URL(workerURL, globalThis.location.href).href;
  const probeURL = URL.createObjectURL(new Blob([probe], { type: "text/javascript" }));
  // Static imports evaluate in order, so the wrapper is in place before the Worker installs.
  const entry = `import ${JSON.stringify(probeURL)};\nimport ${JSON.stringify(target)};\n`;
  return [URL.createObjectURL(new Blob([entry], { type: "text/javascript" })), probeURL];
}

async function remountAfterFailedClose(open: OpenWorkspace): Promise<void> {
  const NativeWorker = globalThis.Worker;
  let held: (() => void) | undefined;
  let selected = false;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const stopHeld = () => {
    const stop = held;
    held = undefined;
    stop?.();
  };
  // Keep a real Worker and its native metadata handle live past the old one-second open window.
  globalThis.Worker = class extends NativeWorker {
    private readonly delayed: boolean;

    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      this.delayed = !selected && options?.name === "waffle-opfs-io";
      if (!this.delayed) return;
      selected = true;
      held = () => super.terminate();
    }

    override terminate(): void {
      if (!this.delayed) super.terminate();
    }
  };
  try {
    const first = await open(0, (workerURL) =>
      instrumentWorker(workerURL, CLOSE_SEND_FAILURE_PROBE),
    );
    await first.writeFileDurable("/handoff.txt", "kept");
    const [root, ...support] = first.mounts.list();
    check(root && held, "Expected a named OPFS root and its page-owned Worker");
    for (const mount of support.reverse()) await first.mounts.unmount(mount.id);
    const error: unknown = await first.mounts.unmount(root.id).catch((reason: unknown) => reason);
    check(
      error instanceof Error && error.message === CLOSE_SEND_FAILURE,
      "Expected close send failure",
    );
    check(first.mounts.list().length === 0, "Unmount left the old root mounted");

    const contention: unknown = await open(0).catch((reason: unknown) => reason);
    check(
      contention instanceof VfsError &&
        contention.code === "WORKSPACE_BUSY" &&
        /retry/i.test(contention.message),
      `Expected retryable workspace contention while the old handle is held, got ${String(contention)}`,
    );

    stopTimer = setTimeout(stopHeld, 2_200);
    const successor = await open(0);
    check((await successor.readText("/handoff.txt")) === "kept", "Remount lost committed data");
  } finally {
    clearTimeout(stopTimer);
    stopHeld();
    globalThis.Worker = NativeWorker;
  }
}

/** The first message on `channel`, or undefined after `ms`. */
function firstMessage<T>(channel: BroadcastChannel, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    channel.onmessage = (event: MessageEvent<T>) => {
      clearTimeout(timer);
      resolve(event.data);
    };
  });
}

/** IndexedDB control records: only a well-formed future schema reports UNSUPPORTED_FORMAT. */
function controlRecordCases(): readonly WorkspaceCase[] {
  const corrupt = "an I/O error, never UNSUPPORTED_FORMAT";
  const table: readonly [string, unknown, (error: unknown) => void][] = [
    [
      `a control record without a schema as ${corrupt}`,
      { epoch: 1 },
      expectCorrupt("Malformed IndexedDB adapter control schema: undefined"),
    ],
    [
      `a non-numeric control schema as ${corrupt}`,
      { schema: "1", epoch: 1 },
      expectCorrupt("Malformed IndexedDB adapter control schema: 1"),
    ],
    [
      `a future control schema without an epoch as ${corrupt}`,
      { schema: 2 },
      expectCorrupt("Malformed IndexedDB adapter ownership epoch: undefined"),
    ],
    [
      `a future control schema with an infinite epoch as ${corrupt}`,
      { schema: 2, epoch: Infinity },
      expectCorrupt("Malformed IndexedDB adapter ownership epoch: Infinity"),
    ],
    [
      `an array control record as ${corrupt}`,
      Object.assign([], { schema: 2, epoch: 1 }),
      expectCorrupt("IndexedDB adapter control record is malformed"),
    ],
    [
      "a future control schema as UNSUPPORTED_FORMAT",
      { schema: 2, epoch: 1 },
      expectUnsupported("Unknown IndexedDB adapter control schema: 2"),
    ],
  ];
  return table.map(([what, record, inspect]) => ({
    label: `reports ${what}`,
    workspaces: 1,
    backends: ["indexeddb"],
    async run(_open, _measure, fixture) {
      const disk = fixture(0);
      await seedControlRecord(disk.workspace, record);
      await expectStartupError(disk, inspect);
    },
  }));
}

const workspaceCases: readonly WorkspaceCase[] = [
  {
    label: "root starts through native channels after MessageChannel is replaced",
    workspaces: 1,
    backends: ["opfs"],
    async run(open) {
      const native = globalThis.MessageChannel;
      Reflect.set(
        globalThis,
        "MessageChannel",
        class {
          constructor() {
            throw new Error("replacement MessageChannel used to start the OPFS root");
          }
        },
      );
      try {
        const filesystem = await open(0);
        await filesystem.writeFileDurable("/note", textEncoder.encode("native OPFS transport"));
        check((await filesystem.readText("/note")) === "native OPFS transport", "OPFS read failed");
      } finally {
        globalThis.MessageChannel = native;
      }
    },
  },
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
    label: "reports UNSUPPORTED_FORMAT when opening a future diskfs format",
    workspaces: 1,
    async run(_open, _measure, fixture) {
      const disk = fixture(0);
      await seedSuperblock(disk, majorVersion(FUTURE_FORMAT));
      await expectStartupError(
        disk,
        expectUnsupported(`Unsupported diskfs major version: ${FUTURE_FORMAT}`),
      );
    },
  },
  {
    label: "reports a reserved diskfs major version as an I/O error, never UNSUPPORTED_FORMAT",
    workspaces: 1,
    async run(_open, _measure, fixture) {
      const disk = fixture(0);
      await seedSuperblock(disk, majorVersion(0));
      await expectStartupError(disk, expectCorrupt("Superblock major version 0 is reserved"));
    },
  },
  {
    label: "reports a future diskfs format with a damaged v1 invariant as an I/O error",
    workspaces: 1,
    async run(_open, _measure, fixture) {
      const disk = fixture(0);
      await seedSuperblock(disk, (view) => {
        majorVersion(FUTURE_FORMAT)(view);
        view.setUint32(12, 128, true);
        view.setUint8(100, 1);
      });
      await expectStartupError(disk, expectCorrupt("Superblock header length is 128, not 96"));
    },
  },
  {
    label: "treats a future diskfs meta record of the wrong length as torn, never as a format",
    workspaces: 1,
    backends: ["indexeddb"],
    async run(open, _measure, fixture) {
      const disk = fixture(0);
      await seedSuperblock(disk, majorVersion(FUTURE_FORMAT));
      // Lengthen the newer slot's record by one byte: its first 4 KiB still checksum.
      await withDiskStore(disk.workspace, "readwrite", async (store) => {
        for (const slot of [0, 1]) {
          const stored = (await idbRequest(store.get(["meta", slot]))) as Uint8Array;
          const view = new DataView(stored.buffer, stored.byteOffset, stored.byteLength);
          if (view.getUint32(8, true) !== FUTURE_FORMAT) continue;
          await idbRequest(store.put(Uint8Array.from([...stored, 0]), ["meta", slot]));
        }
      });
      // The torn newer slot falls back to the intact version 1 slot.
      const filesystem = await open(0);
      try {
        check((await filesystem.stat("/"))?.kind === "dir", "The v1 root did not mount");
      } finally {
        await filesystem.dispose();
      }
    },
  },
  ...controlRecordCases(),
  {
    label: "reports a stored undefined control record as an I/O error and leaves it in place",
    workspaces: 1,
    backends: ["indexeddb"],
    async run(_open, _measure, fixture) {
      const disk = fixture(0);
      await seedControlRecord(disk.workspace, undefined);
      await expectStartupError(
        disk,
        expectCorrupt("IndexedDB adapter control record is malformed"),
      );
      const present = await withDiskStore(disk.workspace, "readonly", (store) =>
        idbRequest(store.count(["ctrl", "epoch"])),
      );
      const stored = await readControlRecord(disk.workspace);
      check(present === 1 && stored === undefined, "The refused open rewrote the control record");
    },
  },
  {
    label: "refuses to advance an exhausted ownership epoch and leaves the record as it was",
    workspaces: 1,
    backends: ["indexeddb"],
    async run(_open, _measure, fixture) {
      const disk = fixture(0);
      const record = { schema: 1, epoch: Number.MAX_SAFE_INTEGER };
      await seedControlRecord(disk.workspace, record);
      await expectStartupError(
        disk,
        expectCorrupt("IndexedDB adapter ownership epoch is exhausted"),
      );
      const stored = (await readControlRecord(disk.workspace)) as typeof record;
      check(
        stored.schema === record.schema && stored.epoch === record.epoch,
        `The refused open rewrote the control record: ${JSON.stringify(stored)}`,
      );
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
  {
    // WebKit releases a closing tab's Web Lock before its storage process has closed every sync
    // access handle the tab held: `meta` can be free while an extent is still locked. The new
    // owner's first extent request is refused, so its open succeeds only by retrying.
    label: "a new owner opens while the last owner's extent handles are still closing",
    workspaces: 1,
    backends: ["opfs"],
    async run(open) {
      const first = await open(0);
      await first.writeFile("/handoff.txt", "kept");
      await first.dispose();
      const channel = new BroadcastChannel(`waffle-extent-contention-${crypto.randomUUID()}`);
      try {
        // The refusal report is only for the check below; the hold never waits on it.
        const refusal = firstMessage<ExtentRefusal>(channel, 30_000);
        const second = await open(0, (source) =>
          instrumentWorker(source, extentContentionProbe(channel.name)),
        );
        check(await refusal, "The new owner opened without being refused a held extent");
        check((await second.readText("/handoff.txt")) === "kept", "Handoff lost committed data");
        await second.dispose();
      } finally {
        channel.close();
      }
    },
  },
  {
    label: "immediate remount after a failed close send",
    workspaces: 1,
    backends: ["opfs"],
    run: remountAfterFailedClose,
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
        check(name !== undefined, `Case used unallocated workspace ${index}`);
        return name;
      };
      const workerURLs: string[] = [];
      const open: OpenWorkspace = async (index, wrap) => {
        const name = workspace(index);
        let worker = filesystemWorkerURL;
        if (wrap) {
          const urls = wrap(filesystemWorkerURL);
          workerURLs.push(...urls);
          worker = urls[0]!;
        }
        const filesystem = new SharedFilesystem({ storage: backend, name, worker });
        opened.push(filesystem);
        await filesystem.ready();
        return filesystem;
      };
      const measure = (index: number) => physicalBytes(backend, workspace(index));
      const fixture = (index: number): WorkspaceFixture => ({
        backend,
        workspace: workspace(index),
        filesystemWorkerURL,
      });
      await withStorageCleanup(
        () => run(open, measure, fixture),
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
