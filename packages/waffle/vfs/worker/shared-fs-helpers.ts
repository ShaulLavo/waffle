import { validateMachineId } from "../../core/devices.js";
import { FilesystemError, type FileHandle, type WatchBatch } from "../../core/filesystem.js";
import { decodePathBytes } from "../../core/path-bytes.js";
import { Errno, isVfsErrnoError } from "../errno.js";
import type { MountSpec } from "../public/types.js";
import {
  FileSizeLimitError,
  UnsupportedFormatError,
  VfsError,
  fsErrno,
  isVfsIdentityRevoked,
  type FilesystemWatchHandle,
  type FilesystemWatchOptions,
  type ReadFileOptions,
  type VfsIdentity,
} from "../runtime-bridge.js";
import {
  type ExecutableCwdContext,
  type PathStat as VfsPathStat,
  DriverKind,
  StorageBackend,
} from "../types.js";
import type { VfsWorkerHostClient } from "./host-client.js";
import type { PageOpfsIo } from "./opfs-io-host.js";
import type {
  Entry,
  HostAcquiredExecutableLease,
  HostExecutableProbe,
  HostFileIdentityRevision,
  HostWatchNotification,
  KernelWorkerMountConfig,
} from "./protocol.js";
import { NodeKinds } from "../../core/node-kinds.js";
import { WatchBatchKind } from "../../core/watch-batch-kind.js";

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

/** @public Storage engine selector for the runtime filesystem root. */
export type StorageKind = "opfs" | "indexeddb" | "memory" | "auto";

/** Volatile, world-writable sticky `/tmp`: never persisted, even on a persistent root. */
const TMP_MOUNT: KernelWorkerMountConfig = {
  at: "/tmp",
  type: DriverKind.TMPFS,
  rootMode: 0o1777,
  createMountPoint: true,
};

const DEFAULT_SUPPORT_MOUNTS: readonly KernelWorkerMountConfig[] = [
  TMP_MOUNT,
  { at: "/run", type: DriverKind.TMPFS, rootMode: 0o755, createMountPoint: true },
  { at: "/proc", type: DriverKind.PROCFS, createMountPoint: true },
  { at: "/dev", type: DriverKind.DEVFS, createMountPoint: true },
];

function kernelMount(spec: MountSpec): KernelWorkerMountConfig {
  const at = typeof spec.at === "string" ? spec.at : decodePathBytes(spec.at);
  return { ...spec, at, ...(spec.type === DriverKind.DISKFS ? { catalog: true } : {}) };
}

/**
 * The kernel mount list: the named storage root plus the default layout, or the caller's
 * explicit Spec §12 mount list, whose diskfs volumes are catalog-issued workspace ids.
 */
export function kernelMounts(
  mounts: readonly MountSpec[] | undefined,
  storage: "opfs" | "indexeddb" | "memory",
  workspace: string,
  opfsIo: PageOpfsIo["mount"] | undefined,
): readonly KernelWorkerMountConfig[] {
  if (mounts) return mounts.map(kernelMount);
  const root: KernelWorkerMountConfig =
    storage === StorageBackend.MEMORY
      ? { at: "/", type: DriverKind.TMPFS, rootMode: 0o755, maxBytes: 512 * 1024 * 1024 }
      : { at: "/", type: DriverKind.DISKFS, workspace, backend: storage, ...opfsIo };
  return [root].concat(DEFAULT_SUPPORT_MOUNTS);
}

export function resolveStorageKind(
  requested: StorageKind | undefined,
  mounts: readonly { readonly type: string }[] | undefined,
): "opfs" | "indexeddb" | "memory" {
  if (
    requested === StorageBackend.OPFS ||
    requested === StorageBackend.INDEXEDDB ||
    requested === StorageBackend.MEMORY
  ) {
    return requested;
  }
  // An explicit workspace mount is persistent: IndexedDB, as `workspaces` issues it.
  if (requested === undefined && mounts?.some((spec) => spec.type === DriverKind.DISKFS)) {
    return StorageBackend.INDEXEDDB;
  }
  if (requested === "auto") {
    if (typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function") {
      return StorageBackend.OPFS;
    }
    if (typeof indexedDB !== "undefined") return StorageBackend.INDEXEDDB;
  }
  return StorageBackend.MEMORY;
}

/** A memory root has no workspace identity to derive from: it gets one random id for its
 * lifetime, shared by every lane (docs/host-abi.md). */
export function machineIdFor(
  explicit: string | undefined,
  storage: "opfs" | "indexeddb" | "memory",
): string | undefined {
  if (explicit !== undefined) return validateMachineId(explicit);
  if (storage !== StorageBackend.MEMORY) return undefined;
  return crypto.randomUUID().replaceAll("-", "");
}

function mapKind(kind: VfsPathStat["kind"]): PathStat["kind"] {
  if (kind === NodeKinds.DIRECTORY) return "dir";
  if (kind === NodeKinds.SYMLINK) return "symlink";
  if (kind === NodeKinds.SOCKET) return "socket";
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

export function normalizeError(err: unknown, storage: string): Error {
  if (err instanceof UnsupportedFormatError) {
    return new VfsError("UNSUPPORTED_FORMAT", storage, err.message, { cause: err });
  }
  if (err instanceof VfsError) return err;
  if (isVfsErrnoError(err) && err.errno === Errno.EBUSY) {
    return new VfsError("WORKSPACE_BUSY", storage, err.message, { cause: err });
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * The state's error for a startup its ownership signal abandoned. The reason may be any value,
 * even one that throws on inspection, so it is carried unread as the cause.
 */
export function abandonedStartupError(reason: unknown): Error {
  return new Error("Filesystem startup was abandoned by its workspace ownership signal", {
    cause: reason,
  });
}

/** Failure reporting runs observers; a throw from one never replaces the failure it reports. */
export function reportFailure(report: () => void): void {
  try {
    report();
  } catch {
    // The observer's owner reports its own failure.
  }
}

/**
 * Anchor a host path at `/` without lexical `..` cancellation: the kernel resolves `..` after
 * following symlinks, as POSIX does.
 */
export function absolutePath(path: string): string {
  return path.startsWith("/") ? path : `/${path}`;
}

export function parentDirOf(path: string): string {
  const trimmed = path.replace(/\/+$/u, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

export function createWatchHandle(
  readyPromise: Promise<void>,
  host: VfsWorkerHostClient,
  activeWatches: Set<() => void>,
  path: string,
  options: FilesystemWatchOptions,
): FilesystemWatchHandle {
  const norm = absolutePath(path);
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
    activeWatches.delete(finish);
    if (closeRemote) void closeRemote().catch(() => {});
    options.onClose?.();
    resolveClosed();
  };
  activeWatches.add(finish);
  let seq = 1n;
  const deliver = (msg: HostWatchNotification) => {
    if (closed) return;
    const batch = watchBatchFor(msg, () => seq++);
    options.onBatch?.(batch);
    options.onEvent?.(batch);
    if (msg.kind === WatchBatchKind.closed) finish();
  };
  void readyPromise
    .then(async () => {
      if (closed) return;
      const handle = await host.watch(norm, recursive, deliver);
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
  return { closed: closedPromise, close: finish };
}

function watchBatchFor(msg: HostWatchNotification, nextSeq: () => bigint): WatchBatch {
  if (msg.kind === WatchBatchKind.overflow) return { kind: WatchBatchKind.overflow, events: [] };
  if (msg.kind === WatchBatchKind.closed) return { kind: WatchBatchKind.closed, events: [] };
  return {
    kind: WatchBatchKind.events,
    events: msg.events.map((e) => ({ type: e.type, id: nextSeq(), name: e.name })),
  };
}

function createSocketScopeClient(host: VfsWorkerHostClient, scopeId: number) {
  let disposed = false;
  return {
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
  };
}

export async function attachSocketScopeOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  allocator: SharedArrayBuffer,
  guest: VfsIdentity,
  directory: number,
  isDisposed: () => boolean,
): Promise<{
  readonly client: { asyncCall(op: string, args: unknown[]): Promise<unknown>; dispose(): void };
  readonly root: FileHandle;
  readonly rootIno: number;
}> {
  await readyPromise;
  if (isDisposed() || isVfsIdentityRevoked(guest)) throw new FilesystemError(11);
  if (guest.allocator !== allocator) throw new FilesystemError(76);
  let opened: { readonly scopeId: number; readonly rootIno: number };
  try {
    opened = await host.openSocketScope(guest.pid, directory, guest.caller);
  } catch (err) {
    if (isDisposed() || isVfsIdentityRevoked(guest)) throw new FilesystemError(11);
    if (isVfsErrnoError(err) && err.errno === Errno.EPERM) throw new FilesystemError(76);
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) throw new FilesystemError(44);
    throw err;
  }
  return {
    root: opened.scopeId,
    rootIno: opened.rootIno,
    client: createSocketScopeClient(host, opened.scopeId),
  };
}

export async function statFileOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
  follow = true,
): Promise<PathStat | undefined> {
  await readyPromise;
  const norm = absolutePath(path);
  let stat: PathStat;
  try {
    stat = toPublicPathStat(await host.stat(norm, follow));
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return undefined;
    throw err;
  }
  if (stat.kind !== "symlink") return stat;
  return { ...stat, target: await host.readlink(norm) };
}

export async function readFileOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
  options: ReadFileOptions,
): Promise<Uint8Array | undefined> {
  if (
    options.maxBytes !== undefined &&
    (!Number.isInteger(options.maxBytes) || options.maxBytes < 0)
  ) {
    throw new RangeError(`maxBytes must be a non-negative integer, got ${options.maxBytes}`);
  }
  options.signal?.throwIfAborted();
  await readyPromise;
  options.signal?.throwIfAborted();
  const norm = absolutePath(path);
  try {
    const bytes = await host.readFile(norm, options.maxBytes);
    options.signal?.throwIfAborted();
    return bytes;
  } catch (err) {
    if (isVfsErrnoError(err) && (err.errno === Errno.ENOENT || err.errno === Errno.EISDIR)) {
      return undefined;
    }
    if (isVfsErrnoError(err) && err.errno === Errno.ERANGE && options.maxBytes !== undefined) {
      const st = await statFileOnHost(host, readyPromise, norm, true);
      throw new FileSizeLimitError(norm, st?.size ?? options.maxBytes + 1, options.maxBytes);
    }
    throw err;
  }
}

export async function removePathOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
  condition?: { readonly ifContent: Uint8Array },
): Promise<boolean> {
  if (
    condition !== undefined &&
    condition.ifContent !== undefined &&
    !(condition.ifContent instanceof Uint8Array)
  ) {
    throw new TypeError("remove condition ifContent must be a Uint8Array");
  }
  const expected =
    condition?.ifContent !== undefined ? new Uint8Array(condition.ifContent) : undefined;
  await readyPromise;
  const norm = absolutePath(path);
  try {
    await host.remove(norm, {
      recursive: true,
      ...(expected !== undefined ? { ifContent: expected } : {}),
    });
    return true;
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return false;
    if (isVfsErrnoError(err) && condition?.ifContent !== undefined && err.errno === Errno.EAGAIN) {
      return false;
    }
    throw err;
  }
}

export async function movePathOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  from: string,
  to: string,
): Promise<void> {
  await readyPromise;
  const dst = absolutePath(to);
  const parent = parentDirOf(dst);
  if (parent !== "/") {
    await host.mkdir(parent, { recursive: true, mode: 0o755 });
  }
  await host.rename(absolutePath(from), dst);
}

export async function openDirectoryHandleOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
): Promise<{ readonly handle: FileHandle; release(): void }> {
  await readyPromise;
  const target = path.startsWith("/") ? path : `/${path}`;
  let opened: { readonly handle: number; readonly ino: number };
  try {
    opened = await host.openDirHandle(target);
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
  return {
    handle: opened.handle,
    release() {
      if (released) return;
      released = true;
      void host.closeDirHandle(opened.handle).catch(() => {});
    },
  };
}

/**
 * Filesystem startup failed, and a Worker it had started could not be proven stopped. That
 * Worker may still map the runtime's lanes, so the runtime keeps their charges and the page.
 */
export class FilesystemStartupStopError extends AggregateError {
  constructor(failure: unknown, stop: unknown) {
    super([failure, stop], "filesystem startup failed and its Workers could not be stopped", {
      cause: failure,
    });
  }
}

/**
 * A stop from an event or a settled startup, where nothing can report a throw. One that fails
 * leaves its Worker in place, so the facade's `stopped` stays false and disposal retries it and
 * reports that failure.
 */
export function attemptStop(stop: () => void | Promise<void>): void {
  try {
    void stop()?.catch(() => {});
  } catch {
    // Retried, and reported, by disposal.
  }
}

/** Stops what a failed startup started; a stop that throws replaces `failure` with proof of it. */
export function stopAfterFailure(failure: unknown, stop: () => void | Promise<void>): void {
  try {
    void stop()?.catch(() => {});
  } catch (error) {
    throw new FilesystemStartupStopError(failure, error);
  }
}

export async function lookupPathOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
): Promise<Entry | undefined> {
  await readyPromise;
  return host.lookup(absolutePath(path));
}

export async function resolvePathOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
) {
  await readyPromise;
  try {
    return await host.resolvePath(path);
  } catch (err) {
    if (isVfsErrnoError(err)) throw new FilesystemError(fsErrno(err), err.message);
    throw err;
  }
}

export async function acquireExecutableLeaseOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
  cwd?: ExecutableCwdContext,
): Promise<HostAcquiredExecutableLease | undefined> {
  await readyPromise;
  try {
    return await host.acquireExecutableLease(path, cwd);
  } catch (err) {
    if (isVfsErrnoError(err)) throw new FilesystemError(fsErrno(err), err.message);
    throw err;
  }
}

export async function readExecutableLeaseOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  leaseId: number,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  await readyPromise;
  try {
    return await host.readExecutableLease(leaseId, maxBytes);
  } catch (err) {
    if (isVfsErrnoError(err)) throw new FilesystemError(fsErrno(err), err.message);
    throw err;
  }
}

export async function releaseExecutableLeaseOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  leaseId: number,
): Promise<void> {
  await readyPromise;
  try {
    await host.releaseExecutableLease(leaseId);
  } catch (err) {
    if (isVfsErrnoError(err)) throw new FilesystemError(fsErrno(err), err.message);
    throw err;
  }
}

export async function probeExecutableOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
  cwd?: ExecutableCwdContext,
): Promise<HostExecutableProbe | undefined> {
  await readyPromise;
  try {
    return await host.probeExecutable(path, cwd);
  } catch (err) {
    if (isVfsErrnoError(err)) throw new FilesystemError(fsErrno(err), err.message);
    throw err;
  }
}

export async function statFileIdentityOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
): Promise<HostFileIdentityRevision | undefined> {
  await readyPromise;
  try {
    return await host.statFileIdentity(absolutePath(path));
  } catch (err) {
    if (isVfsErrnoError(err)) throw new FilesystemError(fsErrno(err), err.message);
    throw err;
  }
}

export async function listFilesOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
): Promise<string[]> {
  await readyPromise;
  try {
    return Array.from(await host.listFiles(absolutePath(path)));
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return [];
    throw err;
  }
}

export async function mkdirpOnHost(
  host: VfsWorkerHostClient,
  readyPromise: Promise<void>,
  path: string,
): Promise<void> {
  await readyPromise;
  await host.mkdir(absolutePath(path), { recursive: true, mode: 0o755 });
}

export async function initProcessCwdOnHost(
  host: VfsWorkerHostClient,
  identity: VfsIdentity,
  cwd: string,
  isDisposed: () => boolean,
): Promise<{ readonly commit: () => Promise<void>; readonly rollback: () => Promise<void> }> {
  let txId: number;
  try {
    txId = await host.initProcessCwd(identity.pid, cwd, identity.caller);
  } catch (error) {
    if (isVfsErrnoError(error)) {
      throw new FilesystemError(fsErrno(error), error.message);
    }
    throw error;
  }
  let settled = false;
  return {
    commit: async () => {
      if (settled || isDisposed()) return;
      settled = true;
      await host.commitProcessCwd(txId).catch(() => {});
    },
    rollback: async () => {
      if (settled || isDisposed()) return;
      settled = true;
      await host.rollbackProcessCwd(txId).catch(() => {});
    },
  };
}
