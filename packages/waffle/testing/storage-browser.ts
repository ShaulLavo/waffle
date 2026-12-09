import { SharedFilesystem } from "../browser/shared-fs.js";
import { crc32 } from "../vfs/diskfs/crc32.js";
import type { ExtentDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import {
  FORMAT_MAJOR_V1,
  LifecycleState,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
  selectSuperblock,
  unpackPbn,
} from "../vfs/diskfs/format.js";
import { IndexedDbExtentDisk } from "../vfs/diskfs/idb-disk.js";
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js";
import { DISKFS_OPFS_META, DISKFS_OPFS_ROOT } from "../vfs/diskfs/opfs-layout.js";
import {
  WORKSPACE_CATALOG_NAME,
  WORKSPACE_CATALOG_STORE,
} from "../vfs/diskfs/workspace-catalog.js";
import { IdbTxMode, workspaceDatabaseName } from "../vfs/diskfs/workspace-database.js";
import { Errno, isVfsErrnoError } from "../vfs/errno.js";
import type { RootedFilesystem } from "../vfs/public/types.js";
import { VfsError } from "../vfs/runtime-bridge.js";
import { BLOCK_SIZE } from "../vfs/types.js";
import { legacyOpfsDirectoryName } from "../vfs/worker/legacy-format.js";
import { applyDiskRecords, type DiskRecord } from "./indexeddb-disk-records.js";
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
    workspace: (index: number) => string,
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
const textDecoder = new TextDecoder();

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

const BLOCK_BYTES = 4096;

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const EPOCH_KEY = ["ctrl", "epoch"];
const META_KEYS = [
  ["meta", 0],
  ["meta", 1],
];

function openDiskDatabase(workspace: string): Promise<IDBDatabase> {
  const request = indexedDB.open(workspaceDatabaseName(workspace), 1);
  request.onupgradeneeded = () => request.result.createObjectStore("disk");
  return idbRequest(request);
}

/** A stored record, present even when the value stored under its key is `undefined`. */
interface StoredRecord {
  readonly value: unknown;
}

async function readRecord(store: IDBObjectStore, key: IDBValidKey) {
  const [count, value] = await Promise.all([
    idbRequest(store.count(key)),
    idbRequest<unknown>(store.get(key)),
  ]);
  return count === 0 ? undefined : ({ value } satisfies StoredRecord);
}

/** Raw records of a closed IndexedDB diskfs volume, undefined where the key is absent. */
async function readDiskRecords(workspace: string, keys: readonly IDBValidKey[]) {
  const db = await openDiskDatabase(workspace);
  try {
    const store = db.transaction("disk", IdbTxMode.READONLY).objectStore("disk");
    return await Promise.all(keys.map((key) => readRecord(store, key)));
  } finally {
    db.close();
  }
}

/** Store `puts` (an `undefined` value included) and remove `deletes` in a closed volume. */
async function writeDiskRecords(
  workspace: string,
  puts: readonly DiskRecord[],
  deletes: readonly IDBValidKey[] = [],
): Promise<void> {
  const db = await openDiskDatabase(workspace);
  try {
    await applyDiskRecords(db, puts, deletes);
  } finally {
    db.close();
  }
}

function sameValue(left: unknown, right: unknown): boolean {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) {
    return JSON.stringify(left) === JSON.stringify(right);
  }
  return left.byteLength === right.byteLength && left.every((byte, i) => byte === right[i]);
}

function sameRecord(left: StoredRecord | undefined, right: StoredRecord | undefined): boolean {
  if (!left || !right) return left === right;
  return sameValue(left.value, right.value);
}

/** The newest superblock slot of a closed volume, and the slot key it is stored under. */
async function newestSlot(workspace: string) {
  const slots = await readDiskRecords(workspace, META_KEYS);
  const envelopes = slots.flatMap((slot, i) => {
    const bytes = slot?.value;
    const envelope = bytes instanceof Uint8Array ? decodeSuperblockSlot(bytes) : undefined;
    return envelope ? [{ envelope, slot: i }] : [];
  });
  return envelopes.reduce((a, b) =>
    b.envelope.commitSequence > a.envelope.commitSequence ? b : a,
  );
}

/** The key of the root block the newest superblock slot of a closed volume points at. */
async function activeRootKey(workspace: string): Promise<IDBValidKey> {
  const { envelope } = await newestSlot(workspace);
  const { extent, block } = unpackPbn(envelope.rootRef.pbn);
  return ["block", extent, block];
}

/** Supersede a closed volume's newest slot with a valid DELETING one in the other slot. */
async function seedDeletingSlot(workspace: string): Promise<void> {
  const { envelope, slot } = await newestSlot(workspace);
  const deleting = encodeSuperblockSlot({
    ...envelope,
    commitSequence: envelope.commitSequence + 1n,
    lifecycle: LifecycleState.DELETING,
    rootRef: { pbn: 0n, incarnation: 0n, crc: 0 },
  });
  await writeDiskRecords(workspace, [[META_KEYS[1 - slot]!, deleting]]);
}

/** Mount workspace 0, expect the mount to be refused, and expect `keys` to hold what they held. */
async function expectRefusedUnchanged(
  open: OpenWorkspace,
  workspace: string,
  keys: readonly IDBValidKey[],
  inspect?: (error: unknown) => void,
): Promise<void> {
  const before = await readDiskRecords(workspace, keys);
  const opened: unknown = await open(0).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  check(opened instanceof Error, `Expected the mount to be refused, got ${String(opened)}`);
  inspect?.(opened);
  const after = await readDiskRecords(workspace, keys);
  keys.forEach((key, i) => {
    check(sameRecord(before[i], after[i]), `Refused mount changed ${JSON.stringify(key)}`);
  });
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
      await disk.claimOwnership();
      await disk.publishRoot(envelope.commitSequence, activeSlot === 0 ? 1 : 0, slot);
    } finally {
      await disk.close();
    }
  });
}

const majorVersion = (major: number) => (view: DataView) => view.setUint32(8, major, true);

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
  await withDiskStore(workspace, IdbTxMode.READWRITE, (store) =>
    idbRequest(store.put(record, ["ctrl", "epoch"])),
  );
}

function readControlRecord(workspace: string): Promise<unknown> {
  return withDiskStore(workspace, IdbTxMode.READONLY, (store) =>
    idbRequest(store.get(["ctrl", "epoch"])),
  );
}

/** Run `body` on a catalog connection, closing it after; the catalog store is made if missing. */
async function withCatalogStore<T>(
  mode: IDBTransactionMode,
  body: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const request = indexedDB.open(WORKSPACE_CATALOG_NAME, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(WORKSPACE_CATALOG_STORE);
  const db = await idbRequest(request);
  try {
    const tx = db.transaction(WORKSPACE_CATALOG_STORE, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    const result = await body(tx.objectStore(WORKSPACE_CATALOG_STORE));
    await done;
    return result;
  } finally {
    db.close();
  }
}

/**
 * Run `body` with `workspace` catalogued as a removal a closed page left `deleting`, then drop the
 * catalog row. The workspace's database itself belongs to the case's storage cleanup.
 */
async function withRemovalTombstone(workspace: string, body: () => Promise<void>): Promise<void> {
  const info = {
    id: workspace,
    name: "tombstone",
    backend: "indexeddb",
    format: "waffle-diskfs-v1",
    retention: "unknown",
    metadata: {},
    metadataVersion: 1,
  };
  const row = { info, state: "active", slots: ["deleting", "deleting"] };
  await withCatalogStore(IdbTxMode.READWRITE, (store) => idbRequest(store.put(row, workspace)));
  try {
    await body();
  } finally {
    await withCatalogStore(IdbTxMode.READWRITE, (store) => idbRequest(store.delete(workspace)));
  }
}

function catalogSlots(workspace: string): Promise<unknown> {
  return withCatalogStore(IdbTxMode.READONLY, async (store) => {
    const row = (await idbRequest(store.get(workspace))) as { slots?: unknown } | undefined;
    return row?.slots;
  });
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
      const store = db.transaction("disk", IdbTxMode.READONLY).objectStore("disk");
      const blocks = await idbRequest(store.count(IDBKeyRange.bound(["block"], ["block", []])));
      return blocks * BLOCK_BYTES;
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

async function holdOpfsMetaHandle(workspaceName: string): Promise<() => void> {
  const source = `
    (async () => {
      try {
        const root = await navigator.storage.getDirectory();
        const disks = await root.getDirectoryHandle(${JSON.stringify(DISKFS_OPFS_ROOT)});
        const dir = await disks.getDirectoryHandle(${JSON.stringify(workspaceName)});
        const meta = await dir.getFileHandle(${JSON.stringify(DISKFS_OPFS_META)});
        globalThis.__heldMeta = await meta.createSyncAccessHandle();
        self.postMessage({ ok: true });
      } catch (error) {
        self.postMessage({ ok: false, message: String(error) });
      }
    })();
  `;
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const worker = new Worker(url, { type: "module" });
  const release = () => {
    worker.terminate();
    URL.revokeObjectURL(url);
  };
  try {
    const reply = await firstMessage<{ readonly ok: boolean; readonly message?: string }>(
      worker,
      10_000,
    );
    check(reply?.ok, `Failed to hold OPFS metadata handle: ${reply?.message ?? "timed out"}`);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

async function remountAfterFailedClose(
  open: OpenWorkspace,
  _measure: (index: number) => Promise<number>,
  workspace: (index: number) => string,
): Promise<void> {
  const NativeWorker = globalThis.Worker;
  let held: (() => void) | undefined;
  let releaseMeta: (() => void) | undefined;
  let selected = false;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const terminateRequested = Promise.withResolvers<void>();
  const stopHeld = () => {
    const stop = held;
    held = undefined;
    stop?.();
  };
  const stopMeta = () => {
    const stop = releaseMeta;
    releaseMeta = undefined;
    stop?.();
  };
  // Hold the first OPFS I/O Worker alive past terminate() to prove the workspace lock stays held
  // until exit proof arrives, then exercise native metadata handle handoff after unmount finishes.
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
      if (this.delayed) {
        terminateRequested.resolve();
        return;
      }
      super.terminate();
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
    const unmounting = first.mounts.unmount(root.id).catch((reason: unknown) => reason);
    await terminateRequested.promise;

    // While the old OPFS I/O Worker is still alive, retirement waits for exit proof and keeps the
    // workspace lock, so a successor open fails busy immediately.
    const locked: unknown = await open(0).catch((reason: unknown) => reason);
    check(
      locked instanceof VfsError && locked.code === "WORKSPACE_BUSY",
      `Expected workspace lock contention before OPFS exit proof, got ${String(locked)}`,
    );

    stopHeld();
    const error = await unmounting;
    check(
      error instanceof Error && error.message === CLOSE_SEND_FAILURE,
      "Expected close send failure",
    );
    check(first.mounts.list().length === 0, "Unmount left the old root mounted");

    // Simulate a native metadata sync access handle outliving the workspace lock across shutdown.
    releaseMeta = await holdOpfsMetaHandle(workspace(0));
    const contention: unknown = await open(0).catch((reason: unknown) => reason);
    check(
      contention instanceof VfsError &&
        contention.code === "WORKSPACE_BUSY" &&
        /retry/i.test(contention.message),
      `Expected retryable workspace contention while the old handle is held, got ${String(contention)}`,
    );

    stopTimer = setTimeout(stopMeta, 2_200);
    const successor = await open(0);
    check((await successor.readText("/handoff.txt")) === "kept", "Remount lost committed data");
  } finally {
    clearTimeout(stopTimer);
    stopHeld();
    stopMeta();
    globalThis.Worker = NativeWorker;
  }
}

/** The first message on `target`, or undefined after `ms`. */
function firstMessage<T>(
  target: { onmessage: ((event: MessageEvent<T>) => void) | null },
  ms: number,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    target.onmessage = (event: MessageEvent<T>) => {
      clearTimeout(timer);
      resolve(event.data);
    };
  });
}

const REPLACEMENT_ROUNDS = 30;
const REPLACEMENT_READERS = 4;

/** Distinct sizes and fills, so a torn or mixed read never matches a whole generation. */
function replacementText(round: number): string {
  return `generation-${round}:`.padEnd(
    64 + (round % 7) * 1024,
    String.fromCharCode(97 + (round % 26)),
  );
}

async function readWholeFd(root: RootedFilesystem, path: string): Promise<string> {
  const fd = await root.open(path, { access: "read" });
  try {
    const into = new Uint8Array(Number((await fd.stat()).size));
    let filled = 0;
    while (filled < into.byteLength) {
      const n = await fd.read(into.subarray(filled), { offset: BigInt(filled) });
      if (n === 0) break;
      filled += n;
    }
    return textDecoder.decode(into.subarray(0, filled));
  } finally {
    await fd.close();
  }
}

/** What one read of `/index` saw that is not a whole valid replacement. */
function replacementFailure(
  what: string,
  text: string | undefined,
  valid: ReadonlySet<string>,
): readonly string[] {
  if (text === undefined) return [`${what} found no file`];
  if (valid.has(text)) return [];
  return [`${what} saw ${JSON.stringify(text.slice(0, 24))}`];
}

/** One reader pass over `/index`; records its failures and reports whether it completed. */
async function readReplacementOnce(
  filesystem: SharedFilesystem,
  root: RootedFilesystem,
  valid: ReadonlySet<string>,
  failures: string[],
): Promise<boolean> {
  try {
    if ((await filesystem.stat("/index")) === undefined) failures.push("stat found no file");
    failures.push(...replacementFailure("fd read", await readWholeFd(root, "index"), valid));
    const bytes = await filesystem.readFile("/index");
    failures.push(...replacementFailure("readFile", bytes && textDecoder.decode(bytes), valid));
    return true;
  } catch (error) {
    failures.push(String(error));
    return false;
  }
}

/** Readers stat, open, read and readFile `/index` while a writer renames fresh files over it. */
async function raceReplacements(filesystem: SharedFilesystem): Promise<void> {
  const root = await filesystem.root("/");
  await filesystem.writeFile("/index", replacementText(0));
  const valid = new Set([replacementText(0)]);
  const failures: string[] = [];
  let reads = 0;
  let done = false;
  const reader = async () => {
    while (!done) {
      if (await readReplacementOnce(filesystem, root, valid, failures)) reads++;
    }
  };
  const writer = async () => {
    try {
      for (let round = 1; round <= REPLACEMENT_ROUNDS; round++) {
        valid.add(replacementText(round));
        await filesystem.writeFile("/index.lock", replacementText(round));
        await filesystem.move("/index.lock", "/index");
      }
    } finally {
      done = true;
    }
  };
  await Promise.all([writer(), ...Array.from({ length: REPLACEMENT_READERS }, reader)]);
  await root.close();
  check(reads > 0, "No reader finished a pass");
  check(
    failures.length === 0,
    `Readers failed ${failures.length} times: ${failures.slice(0, 5).join("; ")}`,
  );
  check(
    (await filesystem.readText("/index")) === replacementText(REPLACEMENT_ROUNDS),
    "The last replacement is missing",
  );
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
    async run(_open, _measure, _workspace, fixture) {
      const disk = fixture(0);
      await seedControlRecord(disk.workspace, record);
      await expectStartupError(disk, inspect);
    },
  }));
}

/**
 * Rewrite a closed volume's active root as root record version 2 under its version 1 superblock,
 * with the root checksum and the superblock's copy of it recomputed.
 */
async function seedRootVersion2(workspace: string, rootKey: IDBValidKey): Promise<void> {
  const { envelope, slot } = await newestSlot(workspace);
  const [stored] = await readDiskRecords(workspace, [rootKey]);
  check(stored?.value instanceof Uint8Array, "The active root block is missing");
  const root = new Uint8Array(stored.value);
  const view = new DataView(root.buffer);
  view.setUint32(4, 2, true);
  const crc = crc32(root, 0, BLOCK_SIZE - 4);
  view.setUint32(BLOCK_SIZE - 4, crc, true);
  const superblock = encodeSuperblockSlot({ ...envelope, rootRef: { ...envelope.rootRef, crc } });
  await writeDiskRecords(workspace, [
    [rootKey, root],
    [META_KEYS[slot]!, superblock],
  ]);
}

type Damage = (workspace: string, rootKey: IDBValidKey) => Promise<void>;

/** Move the newest superblock to `["meta", 0, "stray"]`, which no slot read takes. */
async function seedStraySuperblock(workspace: string): Promise<void> {
  const { slot } = await newestSlot(workspace);
  const [stored] = await readDiskRecords(workspace, [META_KEYS[slot]!]);
  await writeDiskRecords(workspace, [[["meta", 0, "stray"], stored!.value]], META_KEYS);
}

/** Leave only that stray superblock: every other record, the blocks included, is gone. */
async function seedLoneStraySuperblock(workspace: string): Promise<void> {
  await seedStraySuperblock(workspace);
  const db = await openDiskDatabase(workspace);
  const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
    const req = db.transaction("disk", IdbTxMode.READONLY).objectStore("disk").getAllKeys();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).finally(() => db.close());
  const stray = JSON.stringify(["meta", 0, "stray"]);
  await writeDiskRecords(
    workspace,
    [],
    keys.filter((key) => JSON.stringify(key) !== stray),
  );
}

const SLOTLESS_BLOCKS = "IndexedDB volume has blocks but no superblock slots";
const RECORD_WITHOUT_CONTROL =
  "IndexedDB volume has a record but no ownership control record or superblock slots";

/**
 * Damage a mount must report as an I/O error, never as a newer format or an empty volume. Each
 * applies to a written, closed volume, under a future control schema or with no control record.
 */
function controlRecordDamageCases(): readonly WorkspaceCase[] {
  const future = { schema: 2, epoch: 1 };
  const table: readonly (readonly [string, Damage, string, typeof future | undefined])[] = [
    [
      "a missing root block",
      (name, root) => writeDiskRecords(name, [], [root]),
      "Missing root record block",
      future,
    ],
    [
      "blocks without superblock slots",
      (name) => writeDiskRecords(name, [], META_KEYS),
      SLOTLESS_BLOCKS,
      future,
    ],
    [
      "a stray key between the superblock slots",
      (name) => writeDiskRecords(name, [[["meta", 0.5], new Uint8Array(BLOCK_SIZE)]], META_KEYS),
      SLOTLESS_BLOCKS,
      future,
    ],
    ["a superblock at a key extending slot 0", seedStraySuperblock, SLOTLESS_BLOCKS, future],
    [
      "a root of another version",
      seedRootVersion2,
      "Root record version 2 under a version 1 superblock",
      future,
    ],
    [
      "a superblock at a key extending slot 0",
      seedStraySuperblock,
      RECORD_WITHOUT_CONTROL,
      undefined,
    ],
    [
      "a lone superblock at a key extending slot 0",
      seedLoneStraySuperblock,
      RECORD_WITHOUT_CONTROL,
      undefined,
    ],
  ];
  return table.map(([what, damage, message, control]) => ({
    label: control
      ? `reports a future control schema over ${what} as an I/O error`
      : `reports ${what} without a control record as an I/O error, never formatting`,
    workspaces: 1,
    backends: ["indexeddb"],
    async run(open, _physical, workspace) {
      const first = await open(0);
      await first.writeFile("/kept.txt", "kept");
      await first.dispose();
      const name = workspace(0);
      const root = await activeRootKey(name);
      await damage(name, root);
      if (control) await writeDiskRecords(name, [[EPOCH_KEY, control]]);
      else await writeDiskRecords(name, [], [EPOCH_KEY]);
      await expectRefusedUnchanged(
        open,
        name,
        [EPOCH_KEY, ...META_KEYS, root],
        expectCorrupt(message),
      );
    },
  }));
}

/** The names in an OPFS directory, sorted, with a trailing slash on directories. */
async function entryNames(dir: FileSystemDirectoryHandle): Promise<string[]> {
  const names: string[] = [];
  for await (const [name, handle] of dir as unknown as AsyncIterable<[string, FileSystemHandle]>) {
    names.push(handle.kind === "directory" ? `${name}/` : name);
  }
  return names.sort();
}

type VolumeDamage = (volume: FileSystemDirectoryHandle) => Promise<unknown>;

/**
 * Damage to an OPFS diskfs volume that the legacy probe must report as an I/O error, never as a
 * missing volume: each case leaves the extents and seeds a legacy `metadata` directory beside it.
 */
function legacyProbeDamageCases(): readonly WorkspaceCase[] {
  const table: readonly (readonly [string, VolumeDamage, (name: string) => string])[] = [
    [
      "a diskfs meta entry of the wrong kind",
      async (volume) => {
        await volume.removeEntry("meta");
        await volume.getDirectoryHandle("meta", { create: true });
      },
      () => 'OPFS entry "meta" is not a file',
    ],
    [
      "diskfs extents without their meta file",
      (volume) => volume.removeEntry("meta"),
      (name) => `OPFS diskfs volume "${name}" has extent files but no "meta" file`,
    ],
  ];
  return table.map(([what, damage, message]) => ({
    label: `reports ${what} beside a legacy layout as an I/O error`,
    workspaces: 1,
    backends: ["opfs"],
    async run(open, _physical, workspace) {
      const first = await open(0);
      await first.writeFile("/kept.txt", "kept");
      await first.dispose();
      const name = workspace(0);
      const volume = await opfsVolumeDirectory(name);
      check(volume, `No OPFS volume for ${name}`);
      await damage(volume);
      const legacyName = legacyOpfsDirectoryName(name);
      try {
        const root = await navigator.storage.getDirectory();
        const legacy = await root.getDirectoryHandle(legacyName, { create: true });
        await legacy.getDirectoryHandle("metadata", { create: true });
        const before = await entryNames(volume);
        const refused: unknown = await open(0).then(
          (filesystem) => filesystem.dispose().then(() => undefined),
          (error: unknown) => error,
        );
        check(refused !== undefined, `A volume with ${what} mounted`);
        expectCorrupt(message(name))(refused);
        const after = await entryNames(volume);
        check(after.join() === before.join(), `The refusal changed the volume: ${after.join()}`);
      } finally {
        await removeOpfsDirectoryEntry(legacyName);
      }
    },
  }));
}

const workspaceCases: readonly WorkspaceCase[] = [
  ...legacyProbeDamageCases(),
  {
    label: "reports UNSUPPORTED_FORMAT when opening a future diskfs format",
    workspaces: 1,
    async run(_open, _measure, _workspace, fixture) {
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
    async run(_open, _measure, _workspace, fixture) {
      const disk = fixture(0);
      await seedSuperblock(disk, majorVersion(0));
      await expectStartupError(disk, expectCorrupt("Superblock major version 0 is reserved"));
    },
  },
  {
    label: "reports a future diskfs format with a damaged v1 invariant as an I/O error",
    workspaces: 1,
    async run(_open, _measure, _workspace, fixture) {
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
    async run(open, _measure, _workspace, fixture) {
      const disk = fixture(0);
      await seedSuperblock(disk, majorVersion(FUTURE_FORMAT));
      // Lengthen the newer slot's record by one byte: its first 4 KiB still checksum.
      await withDiskStore(disk.workspace, IdbTxMode.READWRITE, async (store) => {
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
  ...controlRecordDamageCases(),
  {
    label: "leaves a removal tombstone over a newer control schema for a build that reads it",
    workspaces: 1,
    backends: ["indexeddb"],
    async run(_open, _measure, _workspace, fixture) {
      const { workspace } = fixture(0);
      const newer = { schema: 2, epoch: 1 };
      await seedControlRecord(workspace, newer);
      await withRemovalTombstone(workspace, async () => {
        const { createBrowserWorkspacesApi } = await import("../vfs/public/browser-workspaces.js");
        const api = createBrowserWorkspacesApi({
          channelName: `waffle-storage-test-${crypto.randomUUID()}`,
        });
        await api.list();
        // `remove` joins the removal the listing's sweep started, or runs its own.
        const refusal = await api.remove(workspace).then(
          () => undefined,
          (error: unknown) => error,
        );
        check(
          (refusal as { code?: unknown } | undefined)?.code === "UNSUPPORTED_FORMAT",
          `Removing a newer-schema volume reported ${String(refusal)}`,
        );
        const stored = (await readControlRecord(workspace)) as typeof newer | undefined;
        check(
          stored?.schema === newer.schema && stored.epoch === newer.epoch,
          "The refused removal deleted or rewrote the newer control record",
        );
        const slots = (await catalogSlots(workspace)) as readonly string[] | undefined;
        check(
          slots?.[0] === "deleting" && slots[1] === "deleting",
          `The refused removal changed the tombstone to ${String(slots)}`,
        );
      });
    },
  },
  {
    label: "reports a stored undefined control record as an I/O error and leaves it in place",
    workspaces: 1,
    backends: ["indexeddb"],
    async run(_open, _measure, _workspace, fixture) {
      const disk = fixture(0);
      await seedControlRecord(disk.workspace, undefined);
      await expectStartupError(
        disk,
        expectCorrupt("IndexedDB adapter control record is malformed"),
      );
      const present = await withDiskStore(disk.workspace, IdbTxMode.READONLY, (store) =>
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
    async run(_open, _measure, _workspace, fixture) {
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
    label: "refuses a damaged superblock slot instead of reformatting",
    workspaces: 1,
    backends: ["indexeddb"],
    async run(open, _physical, workspace) {
      const first = await open(0);
      await first.writeFile("/kept.txt", "kept");
      await first.dispose();
      const name = workspace(0);
      await writeDiskRecords(name, [[META_KEYS[0]!, new Uint8Array(16)]], [META_KEYS[1]!]);
      await expectRefusedUnchanged(open, name, [EPOCH_KEY, ...META_KEYS]);
    },
  },
  {
    label: "refuses a volume whose control record is gone instead of restarting its epoch",
    workspaces: 1,
    backends: ["indexeddb"],
    async run(open, _physical, workspace) {
      const first = await open(0);
      await first.writeFile("/kept.txt", "kept");
      await first.dispose();
      const name = workspace(0);
      await writeDiskRecords(name, [], [EPOCH_KEY]);
      await expectRefusedUnchanged(
        open,
        name,
        [EPOCH_KEY, ...META_KEYS],
        expectCorrupt("IndexedDB volume has superblock slots but no ownership control record"),
      );
    },
  },
  {
    label: "refuses a superblock slot that stores undefined instead of reformatting",
    workspaces: 1,
    backends: ["indexeddb"],
    async run(open, _physical, workspace) {
      const first = await open(0);
      await first.writeFile("/kept.txt", "kept");
      await first.dispose();
      const name = workspace(0);
      await writeDiskRecords(name, [[META_KEYS[0]!, undefined]], [META_KEYS[1]!]);
      await expectRefusedUnchanged(
        open,
        name,
        [EPOCH_KEY, ...META_KEYS],
        expectCorrupt("Both superblock slots are invalid or torn"),
      );
    },
  },
  {
    label: "refuses a future diskfs format without advancing the ownership epoch",
    workspaces: 1,
    backends: ["indexeddb"],
    async run(open, _physical, workspace) {
      const first = await open(0);
      await first.writeFile("/kept.txt", "kept");
      await first.dispose();
      const name = workspace(0);
      const slots = await readDiskRecords(name, META_KEYS);
      const future = slots.flatMap((slot, i): DiskRecord[] => {
        const bytes = slot?.value;
        const envelope = bytes instanceof Uint8Array ? decodeSuperblockSlot(bytes) : undefined;
        if (!envelope) return [];
        const next = encodeSuperblockSlot({ ...envelope, majorVersion: FORMAT_MAJOR_V1 + 1 });
        return [[META_KEYS[i]!, next]];
      });
      check(future.length > 0, "The volume has no superblock to rewrite");
      await writeDiskRecords(name, future);
      await expectRefusedUnchanged(open, name, [EPOCH_KEY, ...META_KEYS]);
    },
  },
  {
    label: "reports a deleting volume under a future control schema as UNSUPPORTED_FORMAT",
    workspaces: 1,
    backends: ["indexeddb"],
    async run(open, _physical, workspace) {
      await (await open(0)).dispose();
      const name = workspace(0);
      await seedDeletingSlot(name);
      await writeDiskRecords(name, [[EPOCH_KEY, { schema: 2, epoch: 1 }]]);
      await expectRefusedUnchanged(
        open,
        name,
        [EPOCH_KEY, ...META_KEYS],
        expectUnsupported("Unknown IndexedDB adapter control schema: 2"),
      );
    },
  },
  {
    label: "formats a volume whose superblock slots are both absent",
    workspaces: 1,
    backends: ["indexeddb"],
    async run(open, _physical, workspace) {
      await writeDiskRecords(workspace(0), [[EPOCH_KEY, { schema: 1, epoch: 1 }]]);
      const filesystem = await open(0);
      await filesystem.writeFileDurable("/fresh.txt", "fresh");
      check((await filesystem.readText("/fresh.txt")) === "fresh", "Fresh volume lost its file");
      await filesystem.dispose();
      const [epoch] = await readDiskRecords(workspace(0), [EPOCH_KEY]);
      check(
        (epoch?.value as { epoch?: number } | undefined)?.epoch === 2,
        `Expected the mount to claim epoch 2, found ${JSON.stringify(epoch)}`,
      );
    },
  },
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
    label: "rename over a file never hides it from concurrent readers",
    workspaces: 1,
    async run(open) {
      await raceReplacements(await open(0));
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
        () => run(open, measure, workspace, fixture),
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
