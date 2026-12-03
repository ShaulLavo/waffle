import { decodePathBytes } from "../../core/path-bytes.js";
import { encodeBytePath } from "../bytes.js";
import { DevfsDriver } from "../devfs.js";
import { DiskfsDriver } from "../diskfs/engine.js";
import { readCatalogRow } from "../diskfs/workspace-catalog.js";
import { acquireWorkspaceLock, hasWebLocks } from "../diskfs/workspace-lock.js";
import { VfsEngine } from "../engine.js";
import { realpathAt } from "../engine-wasi-ops.js";
import { validateRenameTrailingSlash } from "../engine-helpers.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
import { KernelProcessTable } from "../kernel/process-table.js";
import { RuntimeViewHost } from "../ownership/runtime-view.js";
import { TakeoverDeclinedError } from "../ownership/takeover.js";
import { ACCESS_EXEC, ACCESS_WRITE, checkInodeAccess } from "../permissions.js";
import { ProcfsDriver } from "../procfs.js";
import {
  PublicRootedHandle,
  getOwnedRootedInternals,
  reconcileOperationOnDriver,
} from "../public/handles.js";
import type {
  MountSpec,
  OperationId,
  OperationReceipt,
  ReconcileResult,
  RootedFilesystem,
} from "../public/types.js";
import type { RootedPublishContext, VfsRootedFilesystem } from "../rooted.js";
import { TmpfsBudget, TmpfsDriver } from "../tmpfs.js";
import { VfsKernelDispatcher } from "../transport/kernel-dispatcher.js";
import { LaneSupervisor } from "../transport/supervisor.js";
import {
  DEFAULT_GUEST_GID,
  DEFAULT_GUEST_UID,
  ROOT_CALLER,
  type BytePath,
  type CallerContext,
  type CommitReceipt,
  type EntryVersion,
  type InodeId,
  type MountInfo,
  type PathStat,
  type RootOptions,
  type VolumeId,
  type WatchBatch,
} from "../types.js";
import type { ExtentDisk } from "../diskfs/disk.js";
import type { OpfsExtentDisk as OpfsDisk } from "../diskfs/opfs-disk.js";
import {
  abortError,
  raceAbort,
  rejectLegacyIndexedDbWorkspace,
  rejectLegacyOpfsWorkspace,
} from "./legacy-format.js";
import {
  UnsupportedFormatError,
  type HostResolvedPath,
  type HostWatchNotification,
  type KernelWorkerInitConfig,
  type KernelWorkerInitResult,
  type KernelWorkerNotification,
  type KernelWorkerMountConfig,
  type KernelWorkerRequest,
  type KernelWorkerResponse,
  type MountTableResult,
  type RemoteHandleArg,
  type RemoteObjectRef,
  type RemoteReadArg,
  type RemoteValue,
} from "./protocol.js";
import { SocketScopeRegistry, unlinkSocketEntry } from "./socket-scopes.js";
import { WorkspaceTakeover, type MountedDiskHandle } from "./workspace-takeover.js";

const DEFAULT_TMPFS_BUDGET_BYTES = 512 * 1024 * 1024;
const MAX_WRITE_SYMLINK_HOPS = 40;
const HOST_CREATE_CALLER: CallerContext = {
  uid: DEFAULT_GUEST_UID,
  gid: DEFAULT_GUEST_GID,
  groups: [],
  pid: 1,
  umask: 0,
};

interface WorkerMessageScope {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

/** Write and search rights are judged here; the publish already refused a read-only mount. */
const PUBLISH_MOUNT_FLAGS = { readOnly: false, noexec: false, nodev: false } as const;

/** A workspace disk under its exclusive lock, and how to close it and its I/O transport. */
export interface OpenedDisk {
  readonly disk: ExtentDisk;
  readonly close: () => Promise<void>;
  /** Fault a stalled I/O transport so `close()` does not queue behind a hung bootstrap read. */
  readonly abort?: (error: Error) => void;
}

/** Requests a drain never joins: the barriers themselves and the lock-wait cancel. */
const UNJOINED_REQUESTS: ReadonlySet<KernelWorkerRequest["type"]> = new Set([
  "drain",
  "dispose",
  "cancelLockWaits",
]);

/** `release` made safe to call more than once: only the first call releases. */
function releaseOnce(release: () => void): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
  };
}

/** Posts one notification to the page, moving `transfer` with it. */
type KernelEventSink = (msg: KernelWorkerNotification, transfer?: Transferable[]) => void;

/** Where a diskfs mount's volume lives, and whether the mount may format it. */
interface DiskTarget {
  readonly backend: "opfs" | "indexeddb";
  readonly create: boolean;
}

/**
 * A workspace the catalog issued opens its existing volume on the backend its row records, and
 * only while the row is published: `workspaces.create` alone formats one. A removed or unknown
 * catalog id fails ENOENT. Only a named root volume outside the catalog is formatted on mount.
 */
async function diskTarget(workspace: string, spec: KernelWorkerMountConfig): Promise<DiskTarget> {
  const row = await readCatalogRow(workspace, { listFirst: !spec.catalog });
  if (row?.slots) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} was removed`);
  if (row?.state === "draft") {
    throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} is still being created`);
  }
  if (row) return { backend: row.info.backend, create: false };
  if (spec.catalog) {
    throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} is not in the workspace catalog`);
  }
  return { backend: spec.backend ?? "opfs", create: !spec.readOnly };
}

type HandledRequest = {
  readonly response: KernelWorkerResponse;
  readonly transfer?: Transferable[];
};

/** Public Spec §12 members the page may invoke on a kernel object; nothing TS-private. */
const REMOTE_METHODS = new Set([
  "stat",
  "open",
  "openRevision",
  "readFile",
  "mkdir",
  "link",
  "linkFrom",
  "symlink",
  "readlink",
  "chmod",
  "setTimes",
  "stageFile",
  "stageTree",
  "replaceFile",
  "replaceContent",
  "replaceSymlink",
  "publishTree",
  "unpublishTree",
  "rename",
  "unlink",
  "rmdir",
  "readdir",
  "watch",
  "reconcile",
  "sync",
  "close",
  "read",
  "write",
  "seek",
  "truncate",
  "lock",
  "duplicate",
  "finish",
  "seal",
  "abort",
  "release",
  "next",
  "return",
]);
const REMOTE_PROPS = ["volume", "version", "size", "identity", "root"] as const;
const RELEASING_METHODS = new Set(["close", "release", "abort", "return"]);

function isRemotable(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record[Symbol.asyncIterator as unknown as string] === "function") return true;
  return ["close", "release", "abort"].some((name) => typeof record[name] === "function");
}

/**
 * Kernel objects (roots, stages, trees, open files, iterators) held for the page by handle.
 * Arguments name page proxies by handle; results that carry methods come back as handles.
 */
class RemoteObjectTable {
  private readonly objects = new Map<number, object>();
  /** Watch iterators: a `next` on one parks until a change, so it is never a drained request. */
  private readonly watches = new Set<number>();
  private nextHandle = 1;

  encode(value: unknown): RemoteValue {
    if (!isRemotable(value)) return { kind: "value", value };
    const iterable = (value as Partial<AsyncIterable<unknown>>)[Symbol.asyncIterator];
    const target = iterable ? iterable.call(value) : value;
    const handle = this.nextHandle++;
    this.objects.set(handle, target);
    const props: Record<string, RemoteValue> = {};
    const record = value as Record<string, unknown>;
    for (const name of REMOTE_PROPS) {
      if (!(name in record) || typeof record[name] === "function") continue;
      props[name] = this.encode(record[name]);
    }
    const ref: RemoteObjectRef = { handle, props, iterator: iterable !== undefined };
    return { kind: "remote", ref };
  }

  get(handle: number): object {
    const value = this.objects.get(handle);
    if (!value) throw new VfsErrnoError(Errno.EBADF, "Unknown or released kernel object");
    return value;
  }

  release(handle: number): void {
    this.objects.delete(handle);
    this.watches.delete(handle);
  }

  /** True for a `next` parked on a watch iterator. */
  parks(req: KernelWorkerRequest): boolean {
    return req.type === "objectCall" && req.method === "next" && this.watches.has(req.handle);
  }

  /** End every watch iterator, settling each parked `next` with `done`. */
  async closeWatches(): Promise<void> {
    const handles = Array.from(this.watches);
    this.watches.clear();
    for (const handle of handles) {
      const value = this.objects.get(handle);
      this.objects.delete(handle);
      if (value) await closeRemote(value);
    }
  }

  async call(handle: number, method: string, args: readonly unknown[]): Promise<RemoteValue> {
    if (!REMOTE_METHODS.has(method)) {
      throw new VfsErrnoError(Errno.ENOTSUP, `Kernel object has no public method ${method}`);
    }
    const target = this.get(handle) as Record<string, unknown>;
    const fn = target[method];
    if (typeof fn !== "function") {
      throw new VfsErrnoError(Errno.ENOTSUP, `Kernel object has no method ${method}`);
    }
    const readInto = readBuffer(args[0]);
    const resolved = Array.from(args, (arg, index) =>
      index === 0 && readInto ? readInto : this.resolveArg(arg),
    );
    const result: unknown = await (fn as (...a: unknown[]) => unknown).apply(target, resolved);
    if (RELEASING_METHODS.has(method) || isFinishedStep(method, result)) this.release(handle);
    if (readInto) return { kind: "read", bytes: readInto.subarray(0, Number(result)) };
    const encoded = this.encode(result);
    if (method === "watch" && encoded.kind === "remote") this.watches.add(encoded.ref.handle);
    return encoded;
  }

  private resolveArg(arg: unknown): unknown {
    if (typeof arg !== "object" || arg === null || !("remoteHandle" in arg)) return arg;
    return this.get(Number((arg as RemoteHandleArg).remoteHandle));
  }

  /** Close what the page left open, so mounts and stages release before disks close. */
  async closeAll(): Promise<void> {
    const remaining = Array.from(this.objects.values());
    this.objects.clear();
    this.watches.clear();
    for (const value of remaining) await closeRemote(value);
  }
}

function readBuffer(arg: unknown): Uint8Array | undefined {
  if (typeof arg !== "object" || arg === null || !("remoteReadLength" in arg)) return undefined;
  const length = Number((arg as RemoteReadArg).remoteReadLength);
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid read length");
  }
  return new Uint8Array(length);
}

function isFinishedStep(method: string, result: unknown): boolean {
  return method === "next" && (result as IteratorResult<unknown> | undefined)?.done === true;
}

async function closeRemote(value: object): Promise<void> {
  const record = value as Record<string, unknown>;
  for (const name of ["close", "abort", "return"]) {
    const fn = record[name];
    if (typeof fn !== "function") continue;
    // Caller-retained objects close best-effort: their owner already dropped them.
    await Promise.resolve()
      .then(() => (fn as () => unknown).call(value))
      .catch(() => {});
    return;
  }
}

function bytePathText(path: BytePath): string {
  return typeof path === "string" ? path : decodePathBytes(path);
}

function toHostWatchEvents(
  batch: WatchBatch,
  filterFile: string | undefined,
): HostWatchNotification["events"] | undefined {
  if (batch.kind !== "changes") return undefined;
  const matched =
    filterFile === undefined ? batch.changes : batch.changes.filter((ch) => ch.file === filterFile);
  if (matched.length === 0) return undefined;
  return matched.map((ch) => ({
    type:
      ch.kind === "create" || ch.kind === "remove" || ch.kind === "rename" ? "rename" : "change",
    name: ch.path && ch.path.byteLength > 0 ? decodePathBytes(ch.path) : null,
  }));
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hasErrno(err: unknown, errno: number): boolean {
  return isVfsErrnoError(err) && err.errno === errno;
}

/** An entry replaced or removed after it was read: a conditional mutation must not apply. */
function isConditionLost(err: unknown): boolean {
  if (!isVfsErrnoError(err)) return false;
  const lost: readonly number[] = [Errno.ENOENT, Errno.ESTALE, Errno.EEXIST, Errno.EINVAL];
  return lost.includes(err.errno);
}

/**
 * Authoritative single-owner VFS Kernel Worker runtime (Spec Sections 3, 9, 10, 14 Phase 5).
 * Owns one `VfsEngine`, one `VfsSupervisor`, one `VfsKernelDispatcher`, and all mounted disks
 * (isolating OPFS sync access handles inside sibling `opfs-io-worker.ts`).
 */
export class VfsKernelWorkerHost {
  private readonly engine: VfsEngine;
  private readonly supervisor: LaneSupervisor;
  private readonly processTable: KernelProcessTable;
  private readonly dispatcher: VfsKernelDispatcher;
  private readonly socketScopes: SocketScopeRegistry;
  private tmpfsBudget = new TmpfsBudget(DEFAULT_TMPFS_BUDGET_BYTES);
  private readonly mountedDisks: MountedDiskHandle[] = [];
  /** Unmounted volumes a detached reference still holds, each with the retirement closing it. */
  private readonly retiringDisks = new Map<MountedDiskHandle, Promise<void>>();
  private readonly ioWorkers: Worker[] = [];
  /**
   * Aborted when the page starts disposing, before it drains: cancels every waiting workspace
   * lock, at startup or in a later `mounts.mount`, so disposal never joins one.
   */
  private readonly lifetime = new AbortController();
  /** Aborted when a takeover starts; renewed when that takeover fails and the runtime stays. */
  private takeoverLockWaits = new AbortController();
  private takeover: WorkspaceTakeover | undefined;
  private readonly hostWatches = new Map<number, AbortController>();
  private nextHostWatchId = 1;
  private readonly emitEvent: KernelEventSink | undefined;
  private readonly unsubAutoSync: () => void;
  private readonly ownerId = Symbol("waffle-kernel-worker");
  private readonly remote = new RemoteObjectTable();
  private readonly receipts = new Map<VolumeId, Map<OperationId, OperationReceipt>>();
  private readonly viewHost: RuntimeViewHost;
  /** Admitted host requests; `drain` and `dispose` join them before they answer. */
  private readonly hostOps = new Set<Promise<void>>();
  private config: KernelWorkerInitConfig = { mounts: [] };
  private nextViewId = 1;
  private bgSyncTimer: ReturnType<typeof setTimeout> | undefined;
  private initialized = false;
  private initPromise: Promise<void> | undefined;
  /** A startup mount opened its disk over the OPFS port the page gave it. */
  private opfsPortUsed = false;
  private disposed = false;

  constructor(emitEvent?: KernelEventSink) {
    this.emitEvent = emitEvent;
    this.engine = new VfsEngine({ tmpfsBudget: this.tmpfsBudget });
    this.supervisor = new LaneSupervisor();
    this.processTable = new KernelProcessTable(this.engine);
    this.dispatcher = new VfsKernelDispatcher(this.engine, this.supervisor, {
      processTable: this.processTable,
      useWaitAsyncDoorbell: true,
    });
    this.socketScopes = new SocketScopeRegistry(this.engine, this.processTable);
    this.viewHost = new RuntimeViewHost(this.engine, this.supervisor);
    this.unsubAutoSync = this.engine.onNamespaceChange(() => {
      this.scheduleBackgroundSync();
    });
  }

  private scheduleBackgroundSync(): void {
    if (this.disposed || !this.initialized || this.mountedDisks.length === 0) return;
    if (this.bgSyncTimer !== undefined) clearTimeout(this.bgSyncTimer);
    this.bgSyncTimer = setTimeout(() => {
      this.bgSyncTimer = undefined;
      if (this.disposed || this.mountedDisks.length === 0) return;
      void this.engine.syncAll().catch(() => {});
    }, 40);
  }

  async handleRequest(req: KernelWorkerRequest): Promise<HandledRequest> {
    const task = this.dispatchRequest(req);
    if (!UNJOINED_REQUESTS.has(req.type) && !this.remote.parks(req)) {
      const settled = task.then(
        () => {},
        () => {},
      );
      this.hostOps.add(settled);
      void settled.finally(() => this.hostOps.delete(settled));
    }
    try {
      return await task;
    } catch (err) {
      return { response: formatErrorResponse(req.id, err) };
    }
  }

  /** The page is disposing: a waiting or later workspace lock fails instead of waiting. */
  private cancelLockWaits(): void {
    this.lifetime.abort(new VfsErrnoError(Errno.ECANCELED, "VFS Kernel Worker disposed"));
  }

  /** Join every admitted host request and every admitted guest lane request. */
  private async joinAdmitted(): Promise<void> {
    while (this.hostOps.size > 0) await Promise.allSettled(Array.from(this.hostOps));
    await this.dispatcher.drain();
  }

  private async dispatchRequest(req: KernelWorkerRequest): Promise<HandledRequest> {
    if (req.type === "init") {
      this.initPromise = this.init(req.config);
      await this.initPromise;
      const result: KernelWorkerInitResult = {
        value: { opfsPortUsed: this.opfsPortUsed },
        mounts: this.engine.listMounts(),
      };
      return { response: { id: req.id, ok: true, result } };
    }
    if (req.type === "dispose") {
      await this.dispose();
      return { response: { id: req.id, ok: true } };
    }
    if (req.type === "cancelLockWaits") {
      this.cancelLockWaits();
      return ok(req.id);
    }
    if (!this.initialized && this.initPromise) {
      await this.initPromise;
    }
    if (!this.initialized || this.disposed) {
      throw new VfsErrnoError(Errno.EBADF, "VFS Kernel Worker is not active");
    }
    if (this.takeover?.takenOver) throw new VfsErrnoError(Errno.EIO, "Workspace was taken over");
    if (req.type === "drain") {
      await this.joinAdmitted();
      return { response: { id: req.id, ok: true } };
    }
    const result = await this.dispatchSpecRequest(req);
    if (result) return result;
    return this.dispatchHostRequest(req);
  }

  /** Spec §12 runtime surface: roots and their objects, mounts, reconcile, view ports. */
  private async dispatchSpecRequest(req: KernelWorkerRequest): Promise<HandledRequest | undefined> {
    switch (req.type) {
      case "rootOpen":
        return ok(req.id, this.remote.encode(await this.openPublicRoot(req.path, req.options)));
      case "objectCall":
        return ok(req.id, await this.remote.call(req.handle, req.method, req.args));
      case "objectRelease":
        this.remote.release(req.handle);
        return ok(req.id);
      case "reconcile":
        return ok(req.id, await this.reconcile(req.volume, req.operation));
      case "mountAdd":
        return ok(req.id, this.withMounts(await this.mountSpec(req.spec)));
      case "mountBind":
        return ok(req.id, this.withMounts(await this.bindRoot(req.source, req.at, req.readOnly)));
      case "mountRemove":
        await this.unmountById(req.mountId, req.detach ?? false);
        return ok(req.id, this.withMounts(undefined));
      case "viewPort":
        this.openViewPort(req);
        return ok(req.id);
      default:
        return undefined;
    }
  }

  private async dispatchHostRequest(req: KernelWorkerRequest): Promise<HandledRequest> {
    switch (req.type) {
      case "admitLane":
        return this.admitLane(req.id, req.pid, req.caller);
      case "attachLane": {
        const admitted = this.supervisor.registerExternalLane(req.laneId, req.sab);
        const laneCaller: CallerContext = { ...(req.caller ?? HOST_CREATE_CALLER), pid: req.pid };
        this.dispatcher.attachLane(admitted.view, req.doorbellPort, { caller: laneCaller });
        return { response: { id: req.id, ok: true } };
      }
      case "detachLane":
        await this.dispatcher.detachLaneSettled(req.laneId);
        return { response: { id: req.id, ok: true } };
      case "exitProcess":
        await this.processTable.exitProcess(req.pid);
        return { response: { id: req.id, ok: true } };
      case "stat": {
        const st = await this.engine.statPath(encodeBytePath(req.path), {
          follow: req.follow ?? true,
        });
        return { response: { id: req.id, ok: true, result: st } };
      }
      case "readFile": {
        const bytes = await this.readWholeFile(req.path, req.maxBytes);
        return { response: { id: req.id, ok: true, result: bytes } };
      }
      case "writeFile": {
        const durable = await this.writeWholeFile(
          req.path,
          req.bytes,
          req.durable ?? false,
          req.mode ?? 0o644,
          req.exclusive ?? false,
        );
        return { response: { id: req.id, ok: true, result: { durable } } };
      }
      case "mkdir": {
        await this.mkdirPath(req.path, req.recursive ?? false, req.mode ?? 0o755);
        return { response: { id: req.id, ok: true } };
      }
      case "unlink": {
        await this.unlinkPath(req.path);
        return { response: { id: req.id, ok: true } };
      }
      case "rmdir": {
        await this.rmdirPath(req.path);
        return { response: { id: req.id, ok: true } };
      }
      case "remove": {
        await this.removePath(req.path, req.recursive ?? false, req.ifContent);
        return { response: { id: req.id, ok: true } };
      }
      case "rename": {
        await this.renamePath(req.from, req.to);
        return { response: { id: req.id, ok: true } };
      }
      case "readdir": {
        const entries = await this.readdirPath(req.path);
        return { response: { id: req.id, ok: true, result: entries } };
      }
      case "listFiles": {
        const files = await this.listFilesRecursive(req.path);
        return { response: { id: req.id, ok: true, result: files } };
      }
      case "readlink": {
        const target = await this.readlinkPath(req.path);
        return { response: { id: req.id, ok: true, result: target } };
      }
      case "resolvePath": {
        const resolved = await this.resolvePath(req.path);
        return { response: { id: req.id, ok: true, result: resolved } };
      }
      case "symlink": {
        await this.symlinkPath(req.target, req.path);
        return { response: { id: req.id, ok: true } };
      }
      case "watchOpen": {
        const watchId = await this.openHostWatch(req.path, req.recursive ?? true);
        return { response: { id: req.id, ok: true, result: watchId } };
      }
      case "watchClose": {
        this.closeHostWatch(req.watchId);
        return { response: { id: req.id, ok: true } };
      }
      case "discardFd": {
        await this.dispatcher.discardExportedFd(req.transferId);
        return { response: { id: req.id, ok: true } };
      }
      case "readExportedFd": {
        const bytes = await this.dispatcher.readExportedFd(req.transferId, req.offset, req.length);
        return { response: { id: req.id, ok: true, result: bytes } };
      }
      case "writeExportedFd": {
        const res = await this.dispatcher.writeExportedFd(
          req.transferId,
          req.offset,
          req.bytes,
          req.append,
        );
        return { response: { id: req.id, ok: true, result: res } };
      }
      case "bindSocketPath": {
        const created = await this.engine.createSocketNode(encodeBytePath(req.path), ROOT_CALLER);
        return { response: { id: req.id, ok: true, result: Number(created.ino) } };
      }
      case "connectSocketPath": {
        const resolved = await this.engine.resolveSocketNode(encodeBytePath(req.path), ROOT_CALLER);
        return { response: { id: req.id, ok: true, result: Number(resolved.ino) } };
      }
      case "unbindSocketPath": {
        await this.unbindSocketPath(req.path, req.expectedIno);
        return { response: { id: req.id, ok: true } };
      }
      case "openDirHandle": {
        const result = await this.socketScopes.openDirHandle(req.path);
        return { response: { id: req.id, ok: true, result } };
      }
      case "closeDirHandle": {
        await this.socketScopes.closeDirHandle(req.handle);
        return { response: { id: req.id, ok: true } };
      }
      case "openSocketScope": {
        const result = await this.socketScopes.openScope(req.pid, req.dirHandle, req.caller);
        return { response: { id: req.id, ok: true, result } };
      }
      case "scopeBindSocket": {
        const result = await this.socketScopes.bind(req.scopeId, req.path);
        return { response: { id: req.id, ok: true, result } };
      }
      case "scopeConnectSocket": {
        const result = await this.socketScopes.connect(req.scopeId, req.path);
        return { response: { id: req.id, ok: true, result } };
      }
      case "scopeUnbindSocket": {
        const result = await this.socketScopes.unbind(req.scopeId, req.bindingId, req.unlink);
        return { response: { id: req.id, ok: true, result } };
      }
      case "closeSocketScope": {
        await this.socketScopes.closeScope(req.scopeId);
        return { response: { id: req.id, ok: true } };
      }
      case "sync":
        return ok(req.id, await this.engine.syncAll());
    }
    throw new VfsErrnoError(Errno.ENOTSUP, `Unknown kernel request ${req.type}`);
  }

  private async openPublicRoot(path: BytePath, options?: RootOptions): Promise<RootedFilesystem> {
    const inner = await this.engine.openRoot(path, options ?? {});
    return this.wrapRoot(inner);
  }

  private async wrapRoot(inner: VfsRootedFilesystem): Promise<PublicRootedHandle> {
    const driver = this.engine.getDriverForMount(inner.mountId);
    if (!driver) {
      await inner.close();
      throw new VfsErrnoError(Errno.ENOENT, `Mount driver unavailable for ${inner.mountId}`);
    }
    let receipts = this.receipts.get(inner.volume);
    if (!receipts) {
      receipts = new Map();
      this.receipts.set(inner.volume, receipts);
    }
    return new PublicRootedHandle(this.ownerId, this.engine, inner, driver, receipts);
  }

  private async reconcile(volume: VolumeId, operation: OperationId): Promise<ReconcileResult> {
    const stored = this.receipts.get(volume)?.get(operation);
    if (stored) return { status: "committed", receipt: stored };
    const mount = this.engine.listMounts().find((info) => info.volume === volume);
    const driver = mount ? this.engine.getDriverForMount(mount.id) : undefined;
    if (!driver) return { status: "unknown", reason: "unavailable" };
    return reconcileOperationOnDriver(volume, driver, operation);
  }

  private withMounts<T>(value: T): MountTableResult<T> {
    return { value, mounts: this.engine.listMounts() };
  }

  private mountSpec(spec: MountSpec): Promise<MountInfo> {
    const base = {
      at: bytePathText(spec.at),
      ...(spec.createMountPoint !== undefined ? { createMountPoint: spec.createMountPoint } : {}),
    };
    if (spec.type !== "diskfs") return this.mountOne({ ...spec, ...base }, this.config);
    return this.mountDiskfs(
      {
        ...base,
        type: "diskfs",
        workspace: spec.workspace,
        catalog: true,
        ...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
        ...(spec.noexec !== undefined ? { noexec: spec.noexec } : {}),
        ...(spec.nodev !== undefined ? { nodev: spec.nodev } : {}),
      },
      this.config,
    );
  }

  private ownedRoot(handle: number): ReturnType<typeof getOwnedRootedInternals> {
    const internals = getOwnedRootedInternals(
      this.remote.get(handle) as RootedFilesystem,
      this.ownerId,
    );
    if (internals.isClosed()) throw new VfsErrnoError(Errno.EBADF, "Root is closed");
    return internals;
  }

  private bindRoot(source: number, at: BytePath, readOnly: boolean): Promise<MountInfo> {
    return this.engine.bindMount(this.ownedRoot(source).inner, at, { readOnly });
  }

  /**
   * The last unmount of a disk volume commits before its driver releases, so an acknowledged
   * visible write survives. A volume still held by a detached mount's open reference keeps its
   * disk until that reference retires the driver; only then do the disk and its I/O transport
   * close. Only an unmount that released the driver itself waits for the disk to close: one
   * that left it to a detached reference returns at once, and `dispose` closes what remains.
   */
  private async unmountById(mountId: string, detach: boolean): Promise<void> {
    const driver = this.engine.getDriverForMount(mountId);
    const mounted = this.mountedDisks.find((disk) => disk.driver === driver);
    const commit = mounted ? () => mounted.driver.sync(0n).then(() => {}) : undefined;
    await this.engine.unmount(mountId, {
      detach,
      ...(commit ? { beforeDriverRelease: commit } : {}),
    });
    if (!mounted || this.isMounted(mounted.driver)) return;
    this.mountedDisks.splice(this.mountedDisks.indexOf(mounted), 1);
    const retired = mounted.driver
      .whenReleased()
      .then(() => mounted.closeDisk())
      .finally(() => this.retiringDisks.delete(mounted));
    this.retiringDisks.set(mounted, retired);
    if (!detach && mounted.driver.isReleased) return retired;
    void retired.catch(() => {});
  }

  private isMounted(driver: DiskfsDriver): boolean {
    return this.engine
      .listMounts()
      .some((info) => this.engine.getDriverForMount(info.id) === driver);
  }

  /** Answer on `req.port`: a view bound directly to the granted root, or the refusal. */
  private openViewPort(req: Extract<KernelWorkerRequest, { readonly type: "viewPort" }>): void {
    const init = { kind: "view-init", terminals: req.terminals, surfaces: req.surfaces };
    if (req.root === undefined) {
      req.port.postMessage({ ...init, hasFs: false });
      return;
    }
    try {
      const internals = this.ownedRoot(req.root);
      // A tree stage keeps its own engine and resolves its external links itself, so a view
      // bound to its inner root would bypass both.
      if (internals.engine !== this.engine) {
        throw new VfsErrnoError(
          Errno.EBADF,
          "Cannot grant a RuntimeView from a staging or foreign RootedFilesystem",
        );
      }
      const viewId = `view-${this.nextViewId++}`;
      const { clientPort } = this.viewHost.openScopedViewFromRoot(viewId, internals.inner, {
        readOnly: !req.writable,
        caller: ROOT_CALLER,
      });
      internals.onClose(() => {
        void this.viewHost.revokeView(viewId);
      });
      req.port.postMessage({ ...init, hasFs: true, fsPort: clientPort }, [clientPort]);
    } catch (err) {
      req.port.postMessage({
        kind: "view-error",
        message: err instanceof Error ? err.message : String(err),
      });
      req.port.close();
    }
  }

  private async init(config: KernelWorkerInitConfig): Promise<void> {
    if (this.initialized)
      throw new VfsErrnoError(Errno.EBUSY, "VFS Kernel Worker already initialized");
    this.config = config;
    if (config.tmpfsBytes !== undefined) this.tmpfsBudget = new TmpfsBudget(config.tmpfsBytes);
    const mounts = config.mounts.length > 0 ? config.mounts : defaultMounts();
    for (const spec of mounts) {
      await this.mountOne(spec, config);
    }
    if (!mounts.some((m) => m.at === "/tmp")) {
      await this.mkdirPath("/tmp", true, 0o1777).catch(() => {});
    }
    this.initialized = true;
  }

  private async mountOne(
    spec: KernelWorkerMountConfig,
    config: KernelWorkerInitConfig,
  ): Promise<MountInfo> {
    if (spec.type === "tmpfs") {
      const driver = new TmpfsDriver({
        volumeId: `tmpfs:${spec.at}`,
        budget: this.tmpfsBudget,
        uid: DEFAULT_GUEST_UID,
        gid: DEFAULT_GUEST_GID,
        ...(spec.maxBytes !== undefined ? { maxBytes: spec.maxBytes } : {}),
        ...(spec.rootMode !== undefined ? { rootMode: spec.rootMode } : {}),
      });
      return this.engine.mount({
        at: spec.at,
        driver,
        type: "tmpfs",
        createMountPoint: spec.createMountPoint ?? spec.at !== "/",
      });
    }
    if (spec.type === "procfs") {
      return this.engine.mount({
        at: spec.at,
        driver: new ProcfsDriver(this.processTable.createProcfsHooks()),
        type: "procfs",
        createMountPoint: spec.createMountPoint ?? true,
      });
    }
    if (spec.type === "devfs") {
      return this.engine.mount({
        at: spec.at,
        driver: new DevfsDriver(),
        type: "devfs",
        createMountPoint: spec.createMountPoint ?? true,
      });
    }
    return this.mountDiskfs(spec, config);
  }

  private async mountDiskfs(
    spec: KernelWorkerMountConfig,
    config: KernelWorkerInitConfig,
  ): Promise<MountInfo> {
    const workspace = spec.workspace ?? "waffle-workspace";
    const openSignal = this.openCancelSignal();
    // The catalog is read under the workspace lock, which `workspaces.remove` holds while it
    // tombstones a row, so a removal can never land between the check and the open.
    const releaseLock = hasWebLocks()
      ? releaseOnce(await this.acquireDiskLock(workspace, config, openSignal))
      : undefined;
    let opened: OpenedDisk | undefined;
    let driver: DiskfsDriver | undefined;
    let openingDriver: Promise<DiskfsDriver> | undefined;
    const onBootstrapAbort = () => {
      opened?.abort?.(abortError(openSignal, "Diskfs bootstrap cancelled"));
    };
    try {
      const target = await raceAbort(
        diskTarget(workspace, spec),
        openSignal,
        "Diskfs open cancelled",
      );
      // The page's OPFS I/O Worker serves only a root whose storage resolved to OPFS.
      if (target.backend !== "opfs") spec.opfsPort?.close();
      opened =
        target.backend === "indexeddb"
          ? await this.openIndexedDbDisk(workspace, target.create, spec, openSignal, releaseLock)
          : await this.openOpfsDisk(workspace, target.create, spec, config, openSignal, releaseLock);
      const disk = opened.disk;
      openSignal.addEventListener("abort", onBootstrapAbort, { once: true });
      try {
        if (openSignal.aborted) onBootstrapAbort();
        openingDriver = DiskfsDriver.open(disk, {
          volumeId: `diskfs:${workspace}`,
          formatIfEmpty: target.create,
          uid: DEFAULT_GUEST_UID,
          gid: DEFAULT_GUEST_GID,
        });
        driver = await raceAbort(openingDriver, openSignal, "Diskfs bootstrap cancelled");
      } finally {
        openSignal.removeEventListener("abort", onBootstrapAbort);
      }
      if (this.disposed || openSignal.aborted) {
        throw new VfsErrnoError(Errno.ECANCELED, "VFS Kernel Worker disposed");
      }
      const info = await this.attachDiskfs(spec, driver);
      this.mountedDisks.push({ workspace, driver, closeDisk: opened.close });
      this.serveTakeover();
      return info;
    } catch (error) {
      if (!driver && openSignal.aborted) onBootstrapAbort();
      // A refused or cancelled mount releases the workspace lock now, not at runtime disposal.
      if (driver) await driver.release().catch(() => {});
      else
        void openingDriver?.then(
          (late) => late.release().catch(() => {}),
          () => {},
        );
      await opened?.close().catch(() => {});
      releaseLock?.();
      throw error;
    }
  }

  private openCancelSignal(): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, this.takeoverLockWaits.signal]);
  }

  /**
   * The disk takes over the workspace lock this kernel already holds. Protected so the in-process
   * test filesystem can supply in-memory disks instead.
   */
  protected async openIndexedDbDisk(
    workspace: string,
    create: boolean,
    spec: KernelWorkerMountConfig,
    openSignal: AbortSignal,
    heldLockRelease: (() => void) | undefined,
  ): Promise<OpenedDisk> {
    const dbName = `waffle-diskfs-${workspace}`;
    await rejectLegacyIndexedDbWorkspace(workspace, dbName, globalThis.indexedDB, openSignal);
    const { IndexedDbExtentDisk } = await import("../diskfs/idb-disk.js");
    if (openSignal.aborted) throw abortError(openSignal, "IndexedDB open cancelled");
    const disk = await IndexedDbExtentDisk.open({
      workspaceId: workspace,
      dbName,
      create,
      ...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
      signal: openSignal,
      ...(heldLockRelease ? { heldLockRelease } : {}),
    });
    return { disk, close: () => disk.close() };
  }

  /**
   * Acquire the exclusive workspace lock. `onBusy: "wait"` waits until disposal; `onBusy: "error"`
   * with a reload grace waits that long for a reloading page's owner to let go, then fails busy.
   * Scoped strictly to lock acquisition so post-lock storage errors are never reported as `EBUSY`.
   */
  private async acquireDiskLock(
    workspace: string,
    config: KernelWorkerInitConfig,
    cancelled: AbortSignal,
  ): Promise<() => void> {
    if (config.onBusy === "wait") return acquireWorkspaceLock(workspace, "wait", cancelled);
    const grace = config.reloadGraceMs ?? 0;
    if (grace <= 0) return acquireWorkspaceLock(workspace, "error", cancelled);
    const expired = AbortSignal.timeout(grace);
    try {
      return await acquireWorkspaceLock(workspace, "wait", AbortSignal.any([cancelled, expired]));
    } catch (error) {
      if (cancelled.aborted || !expired.aborted) throw error;
      throw new VfsErrnoError(Errno.EBUSY, "Workspace is open in another owner");
    }
  }

  /**
   * An OPFS volume holds the same workspace Web Lock as an IndexedDB one, for as long as its
   * disk is open, so `workspaces.requestTakeover` and every other owner see it busy. The disk
   * takes over the lock this kernel already holds.
   */
  private async openOpfsDisk(
    workspace: string,
    create: boolean,
    spec: KernelWorkerMountConfig,
    config: KernelWorkerInitConfig,
    openSignal: AbortSignal,
    releaseLock: (() => void) | undefined,
  ): Promise<OpenedDisk> {
    await rejectLegacyOpfsWorkspace(workspace, undefined, openSignal);
    const opened = await this.openOpfsExtentDisk(workspace, create, spec, config, openSignal);
    return {
      disk: opened.disk,
      close: () => opened.close().finally(releaseLock),
      ...(opened.abort ? { abort: opened.abort } : {}),
    };
  }

  private async openOpfsExtentDisk(
    workspace: string,
    create: boolean,
    spec: KernelWorkerMountConfig,
    config: KernelWorkerInitConfig,
    signal: AbortSignal,
  ): Promise<OpenedDisk> {
    if (signal.aborted) throw abortError(signal, "OPFS open cancelled");
    const { OpfsExtentDisk } = await import("../diskfs/opfs-disk.js");
    if (signal.aborted) throw abortError(signal, "OPFS open cancelled");
    const io: { readonly port: MessagePort; readonly worker?: Worker } = spec.opfsPort
      ? { port: spec.opfsPort }
      : this.spawnOpfsWorker(config);
    this.opfsPortUsed ||= io.port === spec.opfsPort;
    const lost = new AbortController();
    let disk: OpfsDisk | undefined;
    // Listen before opening: a Worker that dies while bootstrapping must not strand the open.
    // A lost I/O Worker fails the disk terminally and fences the whole runtime.
    const onLost = () => {
      const error = new VfsErrnoError(Errno.EIO, "OPFS I/O worker failed");
      lost.abort(error);
      disk?.fail(error);
      this.reportOwnerLost(error.message);
    };
    io.worker?.addEventListener("error", onLost);
    io.worker?.addEventListener("messageerror", onLost);
    const close = async () => {
      try {
        await disk?.close();
      } finally {
        io.port.close();
        this.retireIoWorker(io.worker);
      }
    };
    try {
      disk = await OpfsExtentDisk.open({
        port: io.port,
        dirName: workspace,
        incarnation: 1,
        create,
        ...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
        signal: AbortSignal.any([signal, lost.signal]),
      });
    } catch (error) {
      await close().catch(() => {});
      throw error;
    }
    return { disk, close, abort: (error) => disk?.fail(error) };
  }

  private spawnOpfsWorker(config: KernelWorkerInitConfig): {
    readonly port: MessagePort;
    readonly worker: Worker;
  } {
    const selfHref =
      typeof globalThis.location !== "undefined" && globalThis.location?.href
        ? new URL("#opfs-io", globalThis.location.href).href
        : new URL("../diskfs/opfs-io-worker.ts", import.meta.url).href;
    const worker = new Worker(config.opfsIoWorkerUrl ?? selfHref, {
      type: "module",
      name: "waffle-opfs-io",
    });
    this.ioWorkers.push(worker);
    const channel = new MessageChannel();
    worker.postMessage({ type: "attach-port", port: channel.port2 }, [channel.port2]);
    return { port: channel.port1, worker };
  }

  private retireIoWorker(worker: Worker | undefined): void {
    if (!worker) return;
    const index = this.ioWorkers.indexOf(worker);
    if (index >= 0) this.ioWorkers.splice(index, 1);
    worker.terminate();
  }

  /** Tell the page its runtime lost authority; it fences calls, lanes and watches. */
  private reportOwnerLost(message: string): void {
    if (this.disposed) return;
    this.emitEvent?.({ type: "owner-lost", message });
  }

  /**
   * Answer `workspaces.requestTakeover` for every workspace this kernel mounts. A disposing
   * kernel answers none: a mount finishing during disposal starts no responder.
   */
  private serveTakeover(): void {
    if (this.disposed) return;
    this.takeover ??= WorkspaceTakeover.serve({
      ownedDisks: () => this.mountedDisks.concat(Array.from(this.retiringDisks.keys())),
      askRelease: (workspaces) => this.askRelease(workspaces),
      quiesce: () => this.quiesceForTakeover(),
      resume: () => {
        this.takeoverLockWaits = new AbortController();
        this.dispatcher.sealAdmission(false);
      },
      closeDisks: () => this.closeDisks(),
      reportLost: (message) => this.reportOwnerLost(message),
    });
  }

  /**
   * Ask the page, one workspace at a time, whether each of `workspaces` may go, while every disk
   * stays open for its checkpoint. One deadline, `releaseTimeoutMs` from now, covers the whole
   * round. A page without a release handler is not asked, and the result is false. The first
   * answer other than `"release"`, or none by the deadline, declines the round and asks no further
   * workspace.
   */
  private async askRelease(workspaces: readonly string[]): Promise<boolean> {
    const timeoutMs = this.config?.releaseTimeoutMs;
    if (timeoutMs === undefined) return false;
    const expiresAt = Date.now() + timeoutMs;
    for (const workspace of workspaces) await this.askReleaseOf(workspace, expiresAt);
    return true;
  }

  /** One release request on its own reply port, closed once decided so a late answer is dropped. */
  private askReleaseOf(workspace: string, expiresAt: number): Promise<void> {
    const { port1: answers, port2: reply } = new MessageChannel();
    const answered = Promise.withResolvers<unknown>();
    answers.onmessage = (event: MessageEvent) => answered.resolve(event.data);
    const timer = setTimeout(
      () => answered.resolve("decline"),
      Math.max(0, expiresAt - Date.now()),
    );
    this.emitEvent?.({ type: "release-request", workspace, expiresAt, reply }, [reply]);
    return answered.promise.then((answer) => {
      clearTimeout(timer);
      answers.close();
      if (answer === "release") return;
      throw new TakeoverDeclinedError(
        "declined",
        `The owner of ${workspace} declined to release it`,
      );
    });
  }

  /** Revoked views stay revoked even when the takeover's commit then fails. */
  private async quiesceForTakeover(): Promise<void> {
    this.dispatcher.sealAdmission(true);
    await this.viewHost.revokeAll();
    await this.remote.closeWatches();
    this.takeoverLockWaits.abort(new VfsErrnoError(Errno.ECANCELED, "Workspace taken over"));
    this.dispatcher.interruptActiveRequests();
    await this.joinAdmitted();
  }

  /**
   * Committed disks close, mounted ones and those a detached reference still holds: each driver's
   * release drains its admitted work and closes the disk, then the transport closes. The loss is
   * reported even when one fails to close: the runtime already gave its workspaces up. Takeover
   * and disposal share this order.
   */
  private async closeDisks(): Promise<unknown[]> {
    const failures: unknown[] = [];
    const fail = (error: unknown) => failures.push(error);
    // A failed release still closed its disk; closing the transport frees the workspace lock.
    for (const mounted of this.mountedDisks.slice().reverse()) {
      await mounted.driver.release().catch(fail);
      await mounted.closeDisk().catch(fail);
      const index = this.mountedDisks.indexOf(mounted);
      if (index !== -1) this.mountedDisks.splice(index, 1);
    }
    for (const [mounted, retired] of Array.from(this.retiringDisks)) {
      await mounted.driver.release().catch(fail);
      await retired.catch(fail);
    }
    return failures;
  }

  private attachDiskfs(spec: KernelWorkerMountConfig, driver: DiskfsDriver): Promise<MountInfo> {
    return this.engine.mount({
      at: spec.at,
      driver,
      type: "diskfs",
      readOnly: spec.readOnly ?? false,
      noexec: spec.noexec ?? false,
      nodev: spec.nodev ?? false,
      createMountPoint: spec.createMountPoint ?? spec.at !== "/",
    });
  }

  private admitLane(
    reqId: number,
    pid: number,
    caller: CallerContext = { ...HOST_CREATE_CALLER, pid },
  ): { readonly response: KernelWorkerResponse; readonly transfer: Transferable[] } {
    const laneCaller: CallerContext = { ...caller, pid };
    const admitted = this.supervisor.admitLane();
    const channel = new MessageChannel();
    this.dispatcher.attachLane(admitted.view, channel.port1, { caller: laneCaller });
    return {
      response: {
        id: reqId,
        ok: true,
        result: {
          laneId: admitted.view.laneId,
          pid,
          sab: admitted.view.sab,
          doorbellPort: channel.port2,
          ownerEpoch: admitted.ownerEpoch,
          caller: laneCaller,
        },
      },
      transfer: [channel.port2],
    };
  }

  private async readWholeFile(path: string, maxBytes = 16 * 1024 * 1024): Promise<Uint8Array> {
    const file = await this.engine.openPath(
      encodeBytePath(path),
      { access: "read" },
      HOST_CREATE_CALLER,
    );
    try {
      const st = await file.stat();
      if (st.kind === "directory") {
        throw new VfsErrnoError(Errno.EISDIR, `Cannot read directory: ${path}`);
      }
      if (Number(st.size) > maxBytes) {
        throw new VfsErrnoError(Errno.ERANGE, `File exceeds maxBytes (${maxBytes})`);
      }
      const out = new Uint8Array(Number(st.size));
      let off = 0;
      while (off < out.byteLength) {
        const n = await file.read(out.subarray(off), { offset: BigInt(off) });
        if (n <= 0) break;
        off += n;
      }
      return off === out.byteLength ? out : out.subarray(0, off);
    } finally {
      await file.close();
    }
  }

  /**
   * Replace `path` atomically: the new bytes are staged off-namespace and published in one kernel
   * mutation, so watchers see one change on the leaf and a failed, short or quota-limited write
   * leaves the previous contents intact. An existing file swaps its contents in place, keeping
   * its inode, links, mode and owner, as `open(O_TRUNC)` does. A durable request is refused up front on a volatile mount (tmpfs cannot earn a
   * receipt) and resolves true only when the publish carries a durable commit receipt. Device
   * and synthetic files have no replaceable contents and are written in place.
   */
  private async writeWholeFile(
    path: string,
    bytes: Uint8Array,
    durable: boolean,
    mode: number,
    exclusive = false,
  ): Promise<boolean> {
    const target = await this.writeTarget(path, exclusive);
    if (isDirectoryLeaf(lastComponent(target))) {
      await this.engine.statPath(target);
      throw new VfsErrnoError(exclusive ? Errno.EEXIST : Errno.EISDIR, `Directory: ${path}`);
    }
    const parent = await this.engine.openParentRootForPath(target, HOST_CREATE_CALLER);
    try {
      if (parent.trailingSlash) throw new VfsErrnoError(Errno.EISDIR, `Not a file path: ${path}`);
      const driver = this.engine.getDriverForMount(parent.mountId);
      if (durable && !(driver instanceof DiskfsDriver)) {
        throw new VfsErrnoError(Errno.ENOTSUP, `A ${driver?.kind} mount cannot commit durably`);
      }
      if (!(driver instanceof DiskfsDriver) && !(driver instanceof TmpfsDriver)) {
        await this.writeInPlace(target, bytes, mode, exclusive);
        return false;
      }
      const publish = { root: parent.parentRoot, leaf: parent.leaf, bytes, mode, exclusive };
      if (driver instanceof TmpfsDriver) {
        await this.publishTmpfs(driver, publish);
        return false;
      }
      return await this.publishDiskfs(driver, publish, durable);
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async publishTmpfs(driver: TmpfsDriver, publish: HostPublish): Promise<void> {
    await this.engine.runRootedPublish(publish.root, publish.leaf, HOST_PUBLISH, async (ctx) => {
      if (ctx.driver !== driver) throw new VfsErrnoError(Errno.EXDEV, "Mount changed");
      const replace = await replacesExisting(ctx, publish);
      const published = replace
        ? driver.replaceFileContent(ctx.parent.ino, ctx.leaf, publish.bytes, {})
        : driver.publishStagedFile(ctx.parent.ino, ctx.leaf, publish.bytes, newFile(publish));
      await emitHostPublish(ctx, replace, published.inode.ino, published);
    });
  }

  private async publishDiskfs(
    driver: DiskfsDriver,
    publish: HostPublish,
    durable: boolean,
  ): Promise<boolean> {
    const stage = await driver.openFileStage(newFile(publish));
    let durableCommitted = false;
    let watermark: CommitReceipt | undefined;
    try {
      if (publish.bytes.byteLength > 0) await driver.appendFileStage(stage, publish.bytes);
      await this.engine.runRootedPublish(publish.root, publish.leaf, HOST_PUBLISH, async (ctx) => {
        if (ctx.driver !== driver) throw new VfsErrnoError(Errno.EXDEV, "Mount changed");
        const replace = await replacesExisting(ctx, publish);
        const committed = replace
          ? await driver.replaceContentFromStage(stage, ctx.parent.ino, ctx.leaf, { durable })
          : await driver.commitFileStage(stage, ctx.parent.ino, ctx.leaf, {
              exclusive: true,
              durable,
            });
        await emitHostPublish(ctx, replace, committed.targetIno, committed);
        durableCommitted = "durableCommitted" in committed ? committed.durableCommitted : durable;
        watermark =
          ("durableWatermark" in committed ? committed.durableWatermark : undefined) ??
          committed.receipt;
      });
    } catch (err) {
      await driver.abortFileStage(stage).catch(() => {});
      throw err;
    }
    if (!durable || !watermark) return false;
    await this.engine.notifyDurableCommit(driver.volumeId, watermark);
    return durableCommitted && watermark.kind === "durable";
  }

  private async writeInPlace(
    target: Uint8Array,
    bytes: Uint8Array,
    mode: number,
    exclusive: boolean,
  ): Promise<void> {
    const file = await this.engine.openPath(
      target,
      { access: "write", create: true, exclusive, truncate: !exclusive, mode },
      HOST_CREATE_CALLER,
    );
    try {
      for (let off = 0; off < bytes.byteLength;) {
        const n = await file.write(bytes.subarray(off), { offset: BigInt(off) });
        if (n <= 0) throw new VfsErrnoError(Errno.EIO, "Short write");
        off += n;
      }
    } finally {
      await file.close();
    }
  }

  /**
   * The entry a write replaces. Final symlinks are followed and a dangling one names the file to
   * create, as `open(O_CREAT)` does; an exclusive create never follows one.
   */
  private async writeTarget(path: string, exclusive: boolean): Promise<Uint8Array> {
    let target = encodeBytePath(path);
    if (exclusive) return target;
    for (let hops = 0; hops < MAX_WRITE_SYMLINK_HOPS; hops++) {
      if ((await this.entryKind(target)) !== "symlink") return target;
      target = symlinkReferent(target, await this.engine.readlinkPath(target));
    }
    throw new VfsErrnoError(Errno.ELOOP, `Too many symlinks writing ${path}`);
  }

  private async entryKind(path: Uint8Array): Promise<string | undefined> {
    try {
      return (await this.engine.statPath(path, { follow: false })).kind;
    } catch (err) {
      if (hasErrno(err, Errno.ENOENT)) return undefined;
      throw err;
    }
  }

  private async mkdirPath(path: string, recursive: boolean, mode: number): Promise<void> {
    const parts = path.split("/").filter(Boolean);
    if (parts.length === 0) return;
    if (!recursive) {
      const parent = await this.engine.openParentRootForPath(
        encodeBytePath(path),
        HOST_CREATE_CALLER,
      );
      try {
        await parent.parentRoot.mkdir(parent.leaf, { mode });
      } finally {
        await parent.parentRoot.close();
      }
      return;
    }
    let current = "";
    const created: string[] = [];
    try {
      for (const part of parts) {
        current += `/${part}`;
        if (await this.ensureDirStep(current, mode)) created.push(current);
      }
    } catch (err) {
      for (let i = created.length - 1; i >= 0; i--) {
        await this.rmdirPath(created[i]!).catch(() => {});
      }
      throw err;
    }
  }

  private async ensureDirStep(current: string, mode: number): Promise<boolean> {
    if (await this.dirExistsAt(current)) return false;
    const parent = await this.engine.openParentRootForPath(
      encodeBytePath(current),
      HOST_CREATE_CALLER,
    );
    try {
      await parent.parentRoot.mkdir(parent.leaf, { mode });
      return true;
    } catch (err) {
      if (!isVfsErrnoError(err) || err.errno !== Errno.EEXIST) throw err;
      if (!(await this.dirExistsAt(current))) {
        throw new VfsErrnoError(Errno.ENOENT, `Dangling symlink at ${current}`);
      }
      return false;
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async dirExistsAt(path: string): Promise<boolean> {
    try {
      const st = await this.engine.statPath(encodeBytePath(path), { follow: true });
      if (st.kind !== "directory")
        throw new VfsErrnoError(Errno.ENOTDIR, `Not a directory: ${path}`);
      return true;
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return false;
      throw err;
    }
  }

  private async unlinkPath(path: string): Promise<void> {
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    try {
      if (parent.trailingSlash) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Cannot unlink path with trailing slash");
      }
      await parent.parentRoot.unlink(parent.leaf);
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async unbindSocketPath(path: string, expectedIno?: number): Promise<void> {
    if (expectedIno === undefined) {
      await this.unlinkPath(path);
      return;
    }
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    try {
      if (parent.trailingSlash) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Cannot unlink path with trailing slash");
      }
      const removed = await unlinkSocketEntry(parent.parentRoot, parent.leaf, BigInt(expectedIno));
      if (!removed) throw new VfsErrnoError(Errno.ENOENT, "Socket binding no longer matches path");
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async rmdirPath(path: string): Promise<void> {
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    try {
      await parent.parentRoot.rmdir(parent.leaf);
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async renamePath(from: string, to: string): Promise<void> {
    const src = await this.engine.openParentRootForPath(encodeBytePath(from), ROOT_CALLER);
    try {
      const dst = await this.engine.openParentRootForPath(encodeBytePath(to), ROOT_CALLER);
      try {
        await validateRenameTrailingSlash(src, dst);
        await dst.parentRoot.renameFrom(src.parentRoot, src.leaf, dst.leaf);
      } finally {
        await dst.parentRoot.close();
      }
    } finally {
      await src.parentRoot.close();
    }
  }

  private async readdirPath(
    path: string,
  ): Promise<readonly { name: string; ino: bigint; kind: string }[]> {
    const root = await this.engine.openRoot(encodeBytePath(path), {}, ROOT_CALLER);
    const dec = new TextDecoder();
    const out: { name: string; ino: bigint; kind: string }[] = [];
    try {
      for await (const page of root.readdir(".", { pageEntries: 256 })) {
        for (const entry of page) {
          out.push({ name: dec.decode(entry.name), ino: entry.ino, kind: entry.kind });
        }
      }
      return out;
    } finally {
      await root.close();
    }
  }

  private async listFilesRecursive(basePath: string): Promise<readonly string[]> {
    const out: string[] = [];
    const queue = [basePath.replace(/\/+$/, "") || "/"];
    for (let i = 0; i < queue.length; i++) {
      const dirPath = queue[i]!;
      const entries = await this.readdirPath(dirPath);
      for (const entry of entries) {
        const child = dirPath === "/" ? `/${entry.name}` : `${dirPath}/${entry.name}`;
        if (entry.kind === "directory") queue.push(child);
        else out.push(child);
      }
    }
    return out;
  }

  private async removePath(
    path: string,
    recursive: boolean,
    ifContent?: Uint8Array,
  ): Promise<void> {
    if (ifContent === undefined) {
      await this.removeEntryRecursive(path, recursive);
      return;
    }
    if (!(await this.removeIfContent(path, ifContent))) {
      throw new VfsErrnoError(Errno.EAGAIN, "Conditional remove did not match");
    }
  }

  /**
   * Remove a regular file only if it still holds `expected`. The version read with the bytes
   * conditions the unlink itself, so a write or replacement after the read keeps the entry.
   */
  private async removeIfContent(path: string, expected: Uint8Array): Promise<boolean> {
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    try {
      if (parent.trailingSlash) return false;
      const st = await parent.parentRoot.stat(parent.leaf, { follow: false });
      if (st.kind !== "file") return false;
      const current = await parent.parentRoot.readFile(parent.leaf, {
        maxBytes: Math.max(1, expected.byteLength),
      });
      if (!bytesEqual(current.bytes, expected)) return false;
      return await parent.parentRoot.unlink(parent.leaf, { ifVersion: current.version });
    } catch (err) {
      if (isConditionLost(err) || hasErrno(err, Errno.ERANGE)) return false;
      throw err;
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async removeEntryRecursive(path: string, recursive: boolean): Promise<void> {
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    let kind: string;
    let trailingSlash = false;
    try {
      trailingSlash = parent.trailingSlash;
      kind = (await parent.parentRoot.stat(parent.leaf, { follow: false })).kind;
    } finally {
      await parent.parentRoot.close();
    }
    if (kind !== "directory") {
      if (trailingSlash) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory");
      }
      await this.unlinkPath(path);
      return;
    }
    if (recursive) {
      const entries = await this.readdirPath(path);
      const base = path.replace(/\/+$/, "") || "";
      for (const entry of entries) {
        await this.removeEntryRecursive(`${base}/${entry.name}`, true);
      }
    }
    await this.rmdirPath(path);
  }

  /**
   * Walk an absolute path as POSIX does (`..` after a missing or non-directory component fails)
   * and name it canonically: intermediate symlinks resolve, a final symlink does not.
   */
  private async resolvePath(path: string): Promise<HostResolvedPath | undefined> {
    if (!path.startsWith("/"))
      throw new VfsErrnoError(Errno.EINVAL, "Path resolution requires an absolute path");
    let stat: PathStat;
    try {
      stat = await this.engine.statPath(encodeBytePath(path), { follow: false });
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return undefined;
      throw err;
    }
    const canonical = async (raw: string) =>
      new TextDecoder().decode(await realpathAt(this.engine, encodeBytePath(raw)));
    if (stat.kind === "directory") return { path: await canonical(path), kind: "dir" };
    // A non-directory leaf is a real name: no trailing slash, `.` or `..` survived the walk.
    const slash = path.lastIndexOf("/");
    const parent = await canonical(path.slice(0, slash) || "/");
    const resolved = `${parent === "/" ? "" : parent}/${path.slice(slash + 1)}`;
    if (stat.kind === "symlink")
      return { path: resolved, kind: "symlink", target: await this.readlinkPath(resolved) };
    return { path: resolved, kind: stat.kind === "socket" ? "socket" : "file" };
  }

  private async readlinkPath(path: string): Promise<string> {
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    try {
      const bytes = await parent.parentRoot.readlink(parent.leaf);
      return new TextDecoder().decode(bytes);
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async symlinkPath(target: string, path: string): Promise<void> {
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    try {
      if (parent.trailingSlash) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Symlink path cannot end with slash");
      }
      await parent.parentRoot.symlink(encodeBytePath(target), parent.leaf);
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async openHostWatch(path: string, recursive: boolean): Promise<number> {
    const raw = encodeBytePath(path);
    const st = await this.engine.statPath(raw, { follow: true });
    let root: Awaited<ReturnType<VfsEngine["openRoot"]>>;
    let watchRecursive = recursive;
    let filterFile: string | undefined;
    if (st.kind === "directory") {
      root = await this.engine.openRoot(raw, {}, ROOT_CALLER);
    } else {
      const parent = await this.engine.openParentRootForPath(raw, ROOT_CALLER);
      root = parent.parentRoot;
      watchRecursive = false;
      filterFile = st.version.file;
    }
    const watchId = this.nextHostWatchId++;
    const ac = new AbortController();
    this.hostWatches.set(watchId, ac);
    void this.pumpHostWatch(watchId, root, watchRecursive, filterFile, ac.signal);
    return watchId;
  }

  private async pumpHostWatch(
    watchId: number,
    root: Awaited<ReturnType<VfsEngine["openRoot"]>>,
    recursive: boolean,
    filterFile: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      for await (const batch of root.watch({ recursive, signal })) {
        this.emitWatchBatch(watchId, batch, filterFile);
      }
    } catch {
      // Aborted or unmounted
    } finally {
      this.hostWatches.delete(watchId);
      this.emitEvent?.({ type: "watch-event", watchId, kind: "closed", events: [] });
      await root.close().catch(() => {});
    }
  }

  private emitWatchBatch(watchId: number, batch: WatchBatch, filterFile: string | undefined): void {
    if (batch.kind === "gap") {
      this.emitEvent?.({ type: "watch-event", watchId, kind: "overflow", events: [] });
      return;
    }
    const events = toHostWatchEvents(batch, filterFile);
    if (events) this.emitEvent?.({ type: "watch-event", watchId, kind: "events", events });
  }

  private closeHostWatch(watchId: number): void {
    const ac = this.hostWatches.get(watchId);
    if (!ac) return;
    this.hostWatches.delete(watchId);
    ac.abort();
  }

  /**
   * Seal admission, join every admitted host and guest request, then release descriptors, run
   * the final persistence barrier and close the disks. Barrier and close failures reject.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    // Fence takeover before anything async: a request arriving from here on is never joined.
    const takeoverClosed = this.takeover?.close();
    this.unsubAutoSync();
    if (this.bgSyncTimer !== undefined) {
      clearTimeout(this.bgSyncTimer);
      this.bgSyncTimer = undefined;
    }
    const failures: unknown[] = [];
    const attempt = async (step: () => Promise<unknown>) => {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    };
    // Settle what never ends by itself first: waiting workspace locks and parked watches.
    this.cancelLockWaits();
    for (const ac of this.hostWatches.values()) ac.abort();
    this.hostWatches.clear();
    await this.remote.closeWatches();
    // A takeover under way closes the disks itself; its requesters hear before the channel shuts.
    await takeoverClosed;
    await attempt(() => this.joinAdmitted());
    await this.remote.closeAll();
    await attempt(() => this.viewHost.revokeAll());
    await attempt(() => this.socketScopes.closeAll());
    await attempt(() => this.dispatcher.close());
    // A runtime taken over already committed and closed every disk.
    if (this.initialized && !this.takeover?.takenOver) await attempt(() => this.engine.syncAll());
    failures.push(...(await this.closeDisks()));
    for (const worker of this.ioWorkers.splice(0)) {
      worker.terminate();
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "VFS kernel disposal failed");
  }
}

interface HostPublish {
  readonly root: VfsRootedFilesystem;
  readonly leaf: Uint8Array;
  readonly bytes: Uint8Array;
  readonly mode: number;
  readonly exclusive: boolean;
}

/** A host-created file belongs to the default guest user so guest programs can rewrite it. */
function newFile(publish: HostPublish) {
  return { mode: publish.mode, uid: DEFAULT_GUEST_UID, gid: DEFAULT_GUEST_GID, exclusive: true };
}

/** Rights are judged in `replacesExisting`, against the entry the publish finds. */
const HOST_PUBLISH = { followFinalSymlink: false, requireParentWrite: false } as const;

/**
 * Decided under the mutation lock with the host caller's rights, as `open(O_CREAT)` judges
 * them: an existing regular file keeps its inode and needs write permission on itself; only a
 * new file needs write permission on its directory.
 */
async function replacesExisting(ctx: RootedPublishContext, publish: HostPublish): Promise<boolean> {
  checkInodeAccess(HOST_CREATE_CALLER, ctx.parent, ACCESS_EXEC, PUBLISH_MOUNT_FLAGS);
  const found = await ctx.driver.lookup(ROOT_CALLER, ctx.parent.ino, ctx.leaf);
  if (!found) {
    checkInodeAccess(HOST_CREATE_CALLER, ctx.parent, ACCESS_WRITE, PUBLISH_MOUNT_FLAGS);
    return false;
  }
  if (publish.exclusive) throw new VfsErrnoError(Errno.EEXIST, "File exists");
  if (found.inode.kind === "directory") {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot replace a directory");
  }
  checkInodeAccess(HOST_CREATE_CALLER, found.inode, ACCESS_WRITE, PUBLISH_MOUNT_FLAGS);
  return true;
}

function emitHostPublish(
  ctx: RootedPublishContext,
  replace: boolean,
  ino: InodeId,
  published: { readonly mutationSeq: bigint; readonly entryVersion: EntryVersion },
): Promise<void> {
  return ctx.emitMutation(
    replace ? "modify" : "create",
    "file",
    ino,
    published.entryVersion.file,
    published.mutationSeq,
    ctx.parent.ino,
    ctx.leaf,
  );
}

function isDirectoryLeaf(leaf: Uint8Array): boolean {
  if (leaf.byteLength === 0) return true;
  if (leaf.byteLength > 2 || leaf[0] !== 0x2e) return false;
  return leaf.byteLength === 1 || leaf[1] === 0x2e;
}

/** The final component of `path`, ignoring trailing slashes; empty for the root. */
function lastComponent(path: Uint8Array): Uint8Array {
  let end = path.byteLength;
  while (end > 0 && path[end - 1] === 0x2f) end--;
  return path.subarray(path.lastIndexOf(0x2f, end - 1) + 1, end);
}

/** Where a symlink at `link` points: absolute targets as-is, relative ones from its directory. */
function symlinkReferent(link: Uint8Array, target: Uint8Array): Uint8Array {
  if (target[0] === 0x2f) return target;
  let end = link.byteLength;
  while (end > 1 && link[end - 1] === 0x2f) end--;
  const slash = link.lastIndexOf(0x2f, end - 1);
  return concatBytes(link.subarray(0, slash + 1), target);
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function ok(id: number, result?: unknown): HandledRequest {
  return { response: { id, ok: true, result } };
}

function defaultMounts(): readonly KernelWorkerMountConfig[] {
  return [
    { at: "/", type: "tmpfs", rootMode: 0o755 },
    { at: "/tmp", type: "tmpfs", rootMode: 0o1777, createMountPoint: true },
    { at: "/run", type: "tmpfs", rootMode: 0o755, createMountPoint: true },
    { at: "/proc", type: "procfs", createMountPoint: true },
    { at: "/dev", type: "devfs", createMountPoint: true },
  ];
}

function formatErrorResponse(id: number, err: unknown): KernelWorkerResponse {
  if (err instanceof UnsupportedFormatError) {
    return { id, ok: false, code: err.code, message: err.message };
  }
  if (isVfsErrnoError(err)) {
    return { id, ok: false, errno: err.errno, message: err.message };
  }
  return { id, ok: false, message: err instanceof Error ? err.message : String(err) };
}

/** Attach a `VfsKernelWorkerHost` to a Web Worker global scope or `MessagePort`. */
export function installVfsKernelWorker(scope: WorkerMessageScope): VfsKernelWorkerHost {
  const host = new VfsKernelWorkerHost((event, transfer) => {
    scope.postMessage(event, transfer ?? []);
  });
  scope.onmessage = (event: MessageEvent) => {
    const req = event.data as KernelWorkerRequest;
    void host.handleRequest(req).then(({ response, transfer }) => {
      scope.postMessage(response, transfer ?? []);
    });
  };
  return host;
}
