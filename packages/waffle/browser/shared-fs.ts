import { validateMachineId } from "../core/devices.js";
import { FilesystemError, type FileHandle, type WatchBatch } from "../core/filesystem.js";
import { normalize } from "../core/path.js";
import { allocateSharedControl } from "../memory/control.js";
import type { Headroom, RuntimeReservations } from "../memory/reservations.js";
import { Errno, isVfsErrnoError } from "../vfs/errno.js";
import {
  DurableWriteError,
  FileSizeLimitError,
  UnsupportedFormatError,
  VfsError,
  allocateVfsIdentity,
  createIdentityAllocator,
  createOwnerStatesBuffer,
  createSiblingVfsIdentity,
  fsErrno,
  getVfsDescriptor,
  isVfsIdentityRevoked,
  reapVfsIdentity,
  revokeVfsIdentity,
  waitForVfsQuiescence,
  wakeVfsLaneLost,
  type DurableWriteReceipt,
  type FilesystemWatchHandle,
  type FilesystemWatchOptions,
  type ReadFileOptions,
  type RuntimeStartupObserver,
  type VfsConnection,
  type VfsDescriptor,
  type VfsIdentity,
  type WriteFileMode,
  type WriteFileOptions,
} from "../vfs/runtime-bridge.js";
import type { PathStat as VfsPathStat } from "../vfs/types.js";
import { VfsWorkerHostClient } from "../vfs/worker/host-client.js";
import type { HostWatchNotification, KernelWorkerMountConfig } from "../vfs/worker/protocol.js";
import type { OperationBinding } from "./operations/protocol.js";
import { createModuleWorker, type WorkerSource } from "./worker/source.js";

export interface StatOptions {
  readonly follow?: boolean;
}

export interface PathStat {
  readonly kind: "file" | "dir" | "socket" | "symlink";
  readonly ino: number;
  readonly nlink: number;
  readonly size: number;
  readonly atime: number;
  readonly mtime: number;
  readonly ctime: number;
  readonly mode: number;
  /** The link text when `kind` is `"symlink"`. */
  readonly target?: string;
}

export interface DirectoryHandleLease {
  readonly handle: FileHandle;
  release(): void;
}

/** @public Lifecycle status reported by the shared filesystem state observer. */
export type SharedFilesystemStatus = "opening" | "waiting" | "ready" | "failed" | "disposed";

export interface SharedFilesystemState {
  readonly status: SharedFilesystemStatus;
  readonly error?: Error;
  readonly lockGrantedAt?: number;
}

export type SharedFilesystemStateObserver = (
  state: SharedFilesystemState,
) => void | PromiseLike<void>;

/** @public Storage engine selector for the runtime filesystem root. */
export type StorageKind = "opfs" | "indexeddb" | "memory" | "auto";

export interface SharedFilesystemOptions {
  /** Storage engine for `/`: `"opfs"`, `"indexeddb"`, `"memory"`, or `"auto"` (default `"memory"`). */
  readonly storage?: StorageKind;
  /** Persistent workspace identifier (used when `storage` is `"opfs"` or `"indexeddb"`). */
  readonly name?: string;
  /** Behavior when another live owner holds the persistent workspace lease. */
  readonly onBusy?: "error" | "wait";
  /** Custom worker source (URL, string, or factory) for the VFS Kernel Worker. */
  readonly worker?: WorkerSource;
  /** Optional explicit 32-char lowercase hex machine-id(5) served via `/etc/machine-id`. */
  readonly machineId?: string;
  /** Called whenever lifecycle state changes. */
  readonly onStateChange?: SharedFilesystemStateObserver;
}

export type ResolvedEntry = { readonly path: string } & (
  | { readonly kind: "file" | "dir" | "socket" }
  | { readonly kind: "symlink"; readonly target: string }
);

interface EntryStat {
  ino: number;
  mtime: number;
  ctime: number;
}

type LeafEntry = EntryStat &
  ({ kind: "file" } | { kind: "socket" } | { kind: "symlink"; target: string });

export interface RemoveCondition {
  readonly ifContent: Uint8Array;
}

export type EntryMetadata = LeafEntry | (EntryStat & { kind: "dir" });
export type Entry = LeafEntry | (EntryStat & { kind: "dir"; children: Map<string, EntryMetadata> });

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const defaultFilesystemWorker = (): Worker =>
  new Worker(new URL("./fs-worker.ts", import.meta.url), { type: "module", name: "waffle-fs" });

function resolveStorageKind(requested: StorageKind | undefined): "opfs" | "indexeddb" | "memory" {
  if (requested === "opfs" || requested === "indexeddb" || requested === "memory") {
    return requested;
  }
  if (requested === "auto") {
    if (typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function") {
      return "opfs";
    }
    if (typeof indexedDB !== "undefined") return "indexeddb";
  }
  return "memory";
}

function deriveOpfsWorker(source: WorkerSource | undefined): {
  readonly worker?: Worker;
  readonly port?: MessagePort;
} {
  let url: URL | undefined;
  if (typeof source === "string") {
    url = new URL(source, globalThis.location?.href ?? import.meta.url);
  } else if (source instanceof URL) {
    url = new URL(source.href);
  } else if (source === undefined) {
    url = new URL("./fs-worker.ts", import.meta.url);
  }
  if (!url) return {};
  url.hash = "#opfs-io";
  const worker = new Worker(url, { type: "module", name: "waffle-opfs-io" });
  const channel = new MessageChannel();
  worker.postMessage({ type: "attach-port", port: channel.port2 }, [channel.port2]);
  return { worker, port: channel.port1 };
}

/** A memory root has no workspace identity to derive from: it gets one random id for its
 * lifetime, shared by every lane (docs/host-abi.md). */
function machineIdFor(
  explicit: string | undefined,
  storage: "opfs" | "indexeddb" | "memory",
): string | undefined {
  if (explicit !== undefined) return validateMachineId(explicit);
  if (storage !== "memory") return undefined;
  return crypto.randomUUID().replaceAll("-", "");
}

function mapKind(kind: VfsPathStat["kind"]): PathStat["kind"] {
  if (kind === "directory") return "dir";
  if (kind === "symlink") return "symlink";
  if (kind === "socket") return "socket";
  return "file";
}

function toPublicPathStat(st: VfsPathStat): PathStat {
  return {
    kind: mapKind(st.kind),
    ino: Number(st.ino),
    nlink: Number(st.nlink),
    size: Number(st.size),
    atime: Number(st.atimeNs / 1_000_000n),
    mtime: Number(st.mtimeNs / 1_000_000n),
    ctime: Number(st.ctimeNs / 1_000_000n),
    mode: st.mode,
  };
}

function normalizeError(err: unknown, storage: string): Error {
  if (err instanceof UnsupportedFormatError) {
    return new VfsError("UNSUPPORTED_FORMAT", storage, err.message, { cause: err });
  }
  if (err instanceof VfsError) return err;
  if (isVfsErrnoError(err) && err.errno === Errno.EBUSY) {
    return new VfsError("WORKSPACE_BUSY", storage, err.message, { cause: err });
  }
  return err instanceof Error ? err : new Error(String(err));
}

function parentDirOf(path: string): string {
  const norm = normalize(path);
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return "/";
  return norm.slice(0, idx);
}

/**
 * Page-side async filesystem façade backed by the authoritative `VfsKernelWorker`.
 * Owns no filesystem tree on the main thread; every mutation and guest lane routes
 * through the single kernel owner worker.
 */
export class SharedFilesystem {
  readonly vfs: VfsDescriptor;
  readonly host: VfsWorkerHostClient;
  readonly rootIdentity: VfsIdentity;
  readonly machineId: string | undefined;
  ownershipLost = false;
  onOwnershipLost?: () => void;
  onStateChange?: SharedFilesystemStateObserver;

  private readonly allocator = createIdentityAllocator();
  private readonly ownerStates = createOwnerStatesBuffer();
  private readonly rootRevocation = allocateSharedControl(4);
  private readonly ownerEpoch = 1;
  private readonly readyPromise: Promise<void>;
  private readonly opfsIoWorker: Worker | undefined;
  private readonly kernelWorker: Worker;
  private readonly activeWatches = new Set<() => void>();
  private readonly siblingLanes = new Map<number, Set<VfsIdentity>>();
  private _state: SharedFilesystemState = Object.freeze({ status: "opening" });
  private disposed = false;
  private fatal: Error | undefined;
  private disposal: Promise<void> | undefined;

  constructor(
    options: SharedFilesystemOptions = {},
    onStartupStage?: RuntimeStartupObserver,
    _reservations?: RuntimeReservations,
  ) {
    const storage = resolveStorageKind(options.storage);
    this.machineId = machineIdFor(options.machineId, storage);
    this.onStateChange = options.onStateChange;
    this.vfs = getVfsDescriptor(storage);
    const workspace = options.name ?? "waffle-workspace";
    // Allocate the root lane before any Worker exists, so a failed allocation owns no Worker.
    this.rootIdentity = this.createIdentity();
    const opfsSpawn = storage === "opfs" ? deriveOpfsWorker(options.worker) : {};
    this.opfsIoWorker = opfsSpawn.worker;
    const rootMount: KernelWorkerMountConfig =
      storage === "memory"
        ? { at: "/", type: "tmpfs", rootMode: 0o755, maxBytes: 512 * 1024 * 1024 }
        : {
            at: "/",
            type: "diskfs",
            workspace,
            backend: storage,
            ...(opfsSpawn.port ? { opfsPort: opfsSpawn.port } : {}),
          };
    const mounts: readonly KernelWorkerMountConfig[] = [
      rootMount,
      {
        at: "/run",
        type: "tmpfs",
        rootMode: 0o755,
        createMountPoint: true,
        allowSharedMapping: true,
      },
      { at: "/proc", type: "procfs", createMountPoint: true },
      { at: "/dev", type: "devfs", createMountPoint: true },
    ];
    let worker: Worker;
    try {
      worker = createModuleWorker(options.worker ?? defaultFilesystemWorker);
    } catch (error) {
      // The kernel Worker would have owned the OPFS I/O Worker and its port.
      opfsSpawn.worker?.terminate();
      opfsSpawn.port?.close();
      throw error;
    }
    this.kernelWorker = worker;
    const { client, ready } = VfsWorkerHostClient.create(
      {
        mounts,
        ...(this.machineId !== undefined ? { machineId: this.machineId } : {}),
        ...(options.onBusy !== undefined ? { onBusy: options.onBusy } : {}),
      },
      { worker },
    );
    this.host = client;
    onStartupStage?.("opening");
    this.readyPromise = ready.then(
      () => {
        if (this.disposed) return;
        // Only persistent workspaces take the cross-tab writer lock.
        this.transitionState(
          this.vfs.persistent
            ? { status: "ready", lockGrantedAt: performance.now() }
            : { status: "ready" },
        );
        onStartupStage?.("ready");
      },
      (err: unknown) => {
        const mapped = normalizeError(err, this.vfs.implementation);
        this.fatal = mapped;
        this.kernelWorker.terminate();
        this.opfsIoWorker?.terminate();
        this.transitionState({ status: "failed", error: mapped });
        onStartupStage?.("failed", mapped);
        throw mapped;
      },
    );
    this.readyPromise.catch(() => {});
  }

  get state(): SharedFilesystemState {
    return this._state;
  }

  /** Wait for readiness. Rejects on startup failure, or with `signal.reason` on abort. */
  ready(signal?: AbortSignal): Promise<void> {
    if (!signal) return this.readyPromise;
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      void this.readyPromise
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
  }

  createIdentity(): VfsIdentity {
    return allocateVfsIdentity({
      allocator: this.allocator,
      ownerEpoch: this.ownerEpoch,
      rootRevocation: this.rootRevocation,
      ownerStates: this.ownerStates,
      caller: { uid: 1000, gid: 1000, umask: 0o022 },
      ...(this.machineId !== undefined ? { machineId: this.machineId } : {}),
    });
  }

  connect(identity: VfsIdentity, _headroom: Headroom | null = null): VfsConnection {
    if (this.disposed || isVfsIdentityRevoked(identity)) {
      throw new FilesystemError(11, "Filesystem is revoked or disposed");
    }
    const channel = new MessageChannel();
    void this.host
      .attachGuestLane(identity.laneId, identity.pid, identity.sab, channel.port1, identity.caller)
      .catch(() => {
        revokeVfsIdentity(identity);
      });
    return { ...identity, port: channel.port2 };
  }

  connectObserved(
    identity: VfsIdentity,
    headroom: Headroom | null = null,
    _operations?: OperationBinding,
  ): VfsConnection {
    return this.connect(identity, headroom);
  }

  connectSibling(identity: VfsIdentity, _headroom: Headroom | null = null): VfsConnection {
    if (this.disposed || isVfsIdentityRevoked(identity)) {
      throw new FilesystemError(11, "Filesystem is revoked or disposed");
    }
    const sibling = createSiblingVfsIdentity(identity);
    let set = this.siblingLanes.get(identity.pid);
    if (!set) {
      set = new Set();
      this.siblingLanes.set(identity.pid, set);
    }
    set.add(sibling);
    const channel = new MessageChannel();
    void this.host
      .attachGuestLane(sibling.laneId, sibling.pid, sibling.sab, channel.port1, sibling.caller)
      .catch(() => {
        wakeVfsLaneLost(sibling);
      });
    return { ...sibling, port: channel.port2 };
  }

  detachSibling(sibling: VfsIdentity): void {
    const set = this.siblingLanes.get(sibling.pid);
    if (set) {
      set.delete(sibling);
      if (set.size === 0) this.siblingLanes.delete(sibling.pid);
    }
    wakeVfsLaneLost(sibling);
    void this.host.detachGuestLane(sibling.laneId).catch(() => {});
  }

  fork(): VfsConnection {
    return this.connect(this.createIdentity());
  }

  revoke(identity: VfsIdentity): void {
    revokeVfsIdentity(identity);
    for (const sibling of this.siblingLanes.get(identity.pid) ?? []) {
      wakeVfsLaneLost(sibling);
    }
    void this.host.detachGuestLane(identity.laneId).catch(() => {});
  }

  reap(identity: VfsIdentity): void {
    reapVfsIdentity(identity);
    const siblings = this.siblingLanes.get(identity.pid);
    if (siblings) {
      this.siblingLanes.delete(identity.pid);
      for (const sibling of siblings) wakeVfsLaneLost(sibling);
    }
    void this.host.exitProcess(identity.pid).catch(() => {});
  }

  /** Revoke, join admitted filesystem sections, then release the kernel lane and process. */
  async quiesce(identity: VfsIdentity): Promise<void> {
    const siblings = this.siblingLanes.get(identity.pid);
    if (siblings) {
      this.siblingLanes.delete(identity.pid);
      for (const sibling of siblings) wakeVfsLaneLost(sibling);
    }
    await waitForVfsQuiescence(identity);
    if (siblings) {
      await Promise.all(
        Array.from(siblings, (sibling) =>
          this.host.detachGuestLane(sibling.laneId).catch(() => {}),
        ),
      );
    }
    await this.host.detachGuestLane(identity.laneId).catch(() => {});
    await this.host.exitProcess(identity.pid).catch(() => {});
  }

  discardFd(transferId: bigint): void {
    void this.host.discardFd(transferId).catch(() => {});
  }

  beginRuntimeDispose(): void {
    Atomics.store(new Int32Array(this.rootRevocation), 0, 1);
    this.stopWatches();
  }

  stopWatches(): void {
    for (const stop of Array.from(this.activeWatches)) stop();
    this.activeWatches.clear();
  }

  async dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposal = this.performDispose();
    return this.disposal;
  }

  private async performDispose(): Promise<void> {
    this.disposed = true;
    this.beginRuntimeDispose();
    try {
      // A failed startup already terminated the kernel Worker; it cannot answer dispose.
      if (!this.fatal) await this.host.dispose().catch(() => {});
    } finally {
      // The facade created the kernel Worker, so it owns its termination.
      this.kernelWorker.terminate();
      this.opfsIoWorker?.terminate();
      this.transitionState({ status: "disposed" });
    }
  }

  /** Metadata for one path without reading file bytes; `undefined` when it does not exist. */
  async stat(path: string, options: StatOptions = {}): Promise<PathStat | undefined> {
    await this.readyPromise;
    const norm = normalize(path);
    let stat: PathStat;
    try {
      stat = toPublicPathStat(await this.host.stat(norm, options.follow ?? true));
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return undefined;
      throw err;
    }
    if (stat.kind !== "symlink") return stat;
    return { ...stat, target: await this.host.readlink(norm) };
  }

  async lookup(path: string): Promise<Entry | undefined> {
    await this.readyPromise;
    const norm = normalize(path);
    let st: VfsPathStat;
    try {
      st = await this.host.stat(norm, false);
    } catch (err) {
      if (isVfsErrnoError(err) && (err.errno === Errno.ENOENT || err.errno === Errno.EISDIR)) {
        return undefined;
      }
      throw err;
    }
    const base: EntryStat = {
      ino: Number(st.ino),
      mtime: Number(st.mtimeNs / 1_000_000n),
      ctime: Number(st.ctimeNs / 1_000_000n),
    };
    if (st.kind === "symlink") {
      const target = await this.host.readlink(norm);
      return { ...base, kind: "symlink", target };
    }
    if (st.kind === "socket") return { ...base, kind: "socket" };
    if (st.kind !== "directory") return { ...base, kind: "file" };
    const entries = await this.host.readdir(norm);
    const children = new Map<string, EntryMetadata>();
    for (const child of entries) {
      if (child.kind === "symlink") {
        const target = await this.host.readlink(
          norm === "/" ? `/${child.name}` : `${norm}/${child.name}`,
        );
        children.set(child.name, {
          ino: Number(child.ino),
          mtime: base.mtime,
          ctime: base.ctime,
          kind: "symlink",
          target,
        });
        continue;
      }
      const mapped = mapKind(child.kind);
      const entryKind = mapped === "symlink" ? "file" : mapped;
      children.set(child.name, {
        ino: Number(child.ino),
        mtime: base.mtime,
        ctime: base.ctime,
        kind: entryKind,
      });
    }
    return { ...base, kind: "dir", children };
  }

  /** Walk the path in the kernel; lexical `..` cancellation is not resolution. */
  async resolvePath(path: string): Promise<ResolvedEntry | undefined> {
    await this.readyPromise;
    try {
      return await this.host.resolvePath(path);
    } catch (err) {
      if (isVfsErrnoError(err)) throw new FilesystemError(fsErrno(err), err.message);
      throw err;
    }
  }

  async readFile(path: string, options: ReadFileOptions = {}): Promise<Uint8Array | undefined> {
    if (
      options.maxBytes !== undefined &&
      (!Number.isInteger(options.maxBytes) || options.maxBytes < 0)
    ) {
      throw new RangeError(`maxBytes must be a non-negative integer, got ${options.maxBytes}`);
    }
    options.signal?.throwIfAborted();
    await this.readyPromise;
    options.signal?.throwIfAborted();
    const norm = normalize(path);
    try {
      const bytes = await this.host.readFile(norm, options.maxBytes);
      options.signal?.throwIfAborted();
      return bytes;
    } catch (err) {
      if (isVfsErrnoError(err) && (err.errno === Errno.ENOENT || err.errno === Errno.EISDIR)) {
        return undefined;
      }
      if (isVfsErrnoError(err) && err.errno === Errno.ERANGE && options.maxBytes !== undefined) {
        const st = await this.stat(norm);
        throw new FileSizeLimitError(norm, st?.size ?? options.maxBytes + 1, options.maxBytes);
      }
      throw err;
    }
  }

  async readText(path: string, options: ReadFileOptions = {}): Promise<string | undefined> {
    const bytes = await this.readFile(path, options);
    return bytes === undefined ? undefined : textDecoder.decode(bytes);
  }

  async listFiles(path = "/"): Promise<string[]> {
    await this.readyPromise;
    try {
      return Array.from(await this.host.listFiles(normalize(path)));
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return [];
      throw err;
    }
  }

  async mkdirp(path: string): Promise<void> {
    await this.readyPromise;
    const target = path.startsWith("/") ? path : `/${path}`;
    await this.host.mkdir(target, { recursive: true, mode: 0o755 });
  }

  async writeFile(
    path: string,
    content: Uint8Array | string,
    options?: WriteFileOptions | WriteFileMode,
  ): Promise<void> {
    await this.readyPromise;
    const norm = normalize(path);
    const parent = parentDirOf(norm);
    if (parent !== "/") {
      await this.host.mkdir(parent, { recursive: true, mode: 0o755 });
    }
    const bytes = typeof content === "string" ? textEncoder.encode(content) : content;
    const durable = typeof options === "object" && options !== null ? options.durable : false;
    const mode = typeof options === "string" ? options : options?.mode;
    const exclusive =
      mode === "exclusive" ||
      (typeof options === "object" && options !== null && options.exclusive === true);
    try {
      await this.host.writeFile(norm, bytes, { durable, exclusive });
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.EEXIST) {
        throw new FilesystemError(20, `File exists: ${norm}`);
      }
      throw err;
    }
  }

  async writeFileDurable(
    path: string,
    content: Uint8Array | string,
    options: WriteFileOptions = {},
  ): Promise<DurableWriteReceipt> {
    const norm = normalize(path);
    try {
      await this.writeFile(norm, content, { ...options, durable: true });
      return { path: norm, durable: true };
    } catch (err) {
      throw new DurableWriteError(norm, err instanceof Error ? err.message : String(err), {
        cause: err,
      });
    }
  }

  async remove(path: string, condition?: RemoveCondition): Promise<boolean> {
    if (
      condition !== undefined &&
      condition.ifContent !== undefined &&
      !(condition.ifContent instanceof Uint8Array)
    ) {
      throw new TypeError("remove condition ifContent must be a Uint8Array");
    }
    const expected =
      condition?.ifContent !== undefined ? new Uint8Array(condition.ifContent) : undefined;
    await this.readyPromise;
    const norm = normalize(path);
    try {
      await this.host.remove(norm, {
        recursive: true,
        ...(expected !== undefined ? { ifContent: expected } : {}),
      });
      return true;
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return false;
      if (
        isVfsErrnoError(err) &&
        condition?.ifContent !== undefined &&
        err.errno === Errno.EAGAIN
      ) {
        return false;
      }
      throw err;
    }
  }

  async move(from: string, to: string): Promise<void> {
    await this.readyPromise;
    const dst = normalize(to);
    const parent = parentDirOf(dst);
    if (parent !== "/") {
      await this.host.mkdir(parent, { recursive: true, mode: 0o755 });
    }
    await this.host.rename(normalize(from), dst);
  }

  async flush(_path?: string): Promise<void> {
    await this.readyPromise;
    await this.host.sync();
  }

  async drain(): Promise<void> {
    await this.readyPromise;
  }

  async directoryHandle(path: string): Promise<DirectoryHandleLease> {
    await this.readyPromise;
    const target = path.startsWith("/") ? path : `/${path}`;
    let opened: { readonly handle: number; readonly ino: number };
    try {
      opened = await this.host.openDirHandle(target);
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) {
        throw new FilesystemError(44, `No such directory: ${path}`);
      }
      if (isVfsErrnoError(err) && err.errno === Errno.ENOTDIR) {
        throw new FilesystemError(54, `Not a directory: ${path}`);
      }
      throw err;
    }
    let released = false;
    const host = this.host;
    return {
      handle: opened.handle,
      release() {
        if (released) return;
        released = true;
        void host.closeDirHandle(opened.handle).catch(() => {});
      },
    };
  }

  watch(path: string, options: FilesystemWatchOptions = {}): FilesystemWatchHandle {
    const norm = normalize(path);
    const recursive = options.recursive ?? true;
    let closed = false;
    let closeRemote: (() => Promise<void>) | undefined;
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const finish = () => {
      if (closed) return;
      closed = true;
      this.activeWatches.delete(finish);
      if (closeRemote) void closeRemote().catch(() => {});
      options.onClose?.();
      resolveClosed();
    };
    this.activeWatches.add(finish);
    let seq = 1n;
    const deliver = (msg: HostWatchNotification) => {
      if (closed) return;
      let batch: WatchBatch;
      if (msg.kind === "overflow") {
        batch = { kind: "overflow", events: [] };
      } else if (msg.kind === "closed") {
        batch = { kind: "closed", events: [] };
      } else {
        batch = {
          kind: "events",
          events: msg.events.map((e) => ({ type: e.type, id: seq++, name: e.name })),
        };
      }
      options.onBatch?.(batch);
      options.onEvent?.(batch);
      if (msg.kind === "closed") finish();
    };
    void this.readyPromise
      .then(async () => {
        if (closed) return;
        const handle = await this.host.watch(norm, recursive, deliver);
        if (closed) {
          await handle.close().catch(() => {});
          return;
        }
        closeRemote = handle.close;
      })
      .catch((err: unknown) => {
        if (closed) return;
        options.onError?.(err instanceof Error ? err : new Error(String(err)));
        finish();
      });
    return {
      closed: closedPromise,
      close: finish,
    };
  }

  async attachSocketScope(
    guest: VfsIdentity,
    directory: number,
  ): Promise<{
    readonly client: { asyncCall(op: string, args: unknown[]): Promise<unknown>; dispose(): void };
    readonly root: FileHandle;
    readonly rootIno: number;
  }> {
    await this.readyPromise;
    if (this.disposed || isVfsIdentityRevoked(guest)) throw new FilesystemError(11);
    if (guest.allocator !== this.allocator) throw new FilesystemError(76);
    let opened: { readonly scopeId: number; readonly rootIno: number };
    try {
      opened = await this.host.openSocketScope(guest.pid, directory, guest.caller);
    } catch (err) {
      if (this.disposed || isVfsIdentityRevoked(guest)) throw new FilesystemError(11);
      if (isVfsErrnoError(err) && err.errno === Errno.EPERM) throw new FilesystemError(76);
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) throw new FilesystemError(44);
      throw err;
    }
    const host = this.host;
    const { scopeId, rootIno } = opened;
    let disposed = false;
    return {
      root: scopeId,
      rootIno,
      client: {
        async asyncCall(operation: string, args: unknown[]): Promise<unknown> {
          if (operation === "bindSocketPath") {
            return host.scopeBindSocket(scopeId, String(args[1] ?? ""));
          }
          if (operation === "connectSocket") {
            return host.scopeConnectSocket(scopeId, String(args[1] ?? ""));
          }
          if (operation === "unbindSocket") {
            const binding = args[0];
            const bindingId =
              typeof binding === "object" && binding !== null && "node" in binding
                ? Number((binding as { node: unknown }).node)
                : 0;
            const unlink = Boolean(args[3]);
            return host.scopeUnbindSocket(scopeId, bindingId, unlink);
          }
          return { error: 58 };
        },
        dispose(): void {
          if (disposed) return;
          disposed = true;
          void host.closeSocketScope(scopeId).catch(() => {});
        },
      },
    };
  }

  private transitionState(next: SharedFilesystemState): void {
    this._state = Object.freeze(next);
    void this.onStateChange?.(this._state);
  }
}
