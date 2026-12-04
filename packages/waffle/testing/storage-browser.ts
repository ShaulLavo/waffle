import { SharedFilesystem } from "../browser/shared-fs.js";
import {
  FORMAT_MAJOR_V1,
  decodeSuperblockSlot,
  encodeSuperblockSlot,
} from "../vfs/diskfs/format.js";
import { workspaceDatabaseName } from "../vfs/diskfs/workspace-database.js";
import type { RootedFilesystem } from "../vfs/public/types.js";
import { VfsError } from "../vfs/runtime-bridge.js";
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
    const store = db.transaction("disk", "readonly").objectStore("disk");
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

/** Mount workspace 0, expect the mount to be refused, and expect `keys` to hold what they held. */
async function expectRefusedUnchanged(
  open: OpenWorkspace,
  workspace: string,
  keys: readonly IDBValidKey[],
): Promise<void> {
  const before = await readDiskRecords(workspace, keys);
  const opened: unknown = await open(0).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  check(opened instanceof Error, `Expected the mount to be refused, got ${String(opened)}`);
  const after = await readDiskRecords(workspace, keys);
  keys.forEach((key, i) => {
    check(sameRecord(before[i], after[i]), `Refused mount changed ${JSON.stringify(key)}`);
  });
}

/** Bytes a closed diskfs volume occupies: its IndexedDB block records or its OPFS files. */
async function physicalBytes(backend: Backend, workspace: string): Promise<number> {
  if (backend === "indexeddb") {
    const open = indexedDB.open(workspaceDatabaseName(workspace));
    const db = await idbRequest(open);
    try {
      const store = db.transaction("disk", "readonly").objectStore("disk");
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

const workspaceCases: readonly WorkspaceCase[] = [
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
    label: "refuses a superblock slot that stores undefined instead of reformatting",
    workspaces: 1,
    backends: ["indexeddb"],
    async run(open, _physical, workspace) {
      const first = await open(0);
      await first.writeFile("/kept.txt", "kept");
      await first.dispose();
      const name = workspace(0);
      await writeDiskRecords(name, [[META_KEYS[0]!, undefined]], [META_KEYS[1]!]);
      await expectRefusedUnchanged(open, name, [EPOCH_KEY, ...META_KEYS]);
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
      await withStorageCleanup(
        () => run(open, measure, workspace),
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
