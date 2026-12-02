import {
  nextReservation,
  storeReservation,
  type IdentityReservation,
  type StoredReservation,
} from "./storage/file-identity.js";
import { LEGACY_OPFS_FORMAT, OPFS_FORMAT } from "./vfs-format.js";
import {
  LEGACY_NAMESPACE_METADATA_POLICY,
  RAW_BYTES_NAMESPACE_METADATA_POLICY,
} from "./storage/namespace-budget.js";
import { VfsError } from "./vfs.js";
import { reportRuntimeStartup, type RuntimeStartupObserver } from "./startup.js";
/*
 * The sync-access retry constants and retry loop are adapted from
 * SLICC-kernel, src/fs/opfs.ts at revision 88c5bb3, Apache-2.0. The
 * surrounding snapshot and storage implementation is original Waffle code.
 * See LICENSES/Apache-2.0.txt and docs/bun-patches.md.
 */
import {
  PayloadRetentions,
  PayloadCorruption,
  type PayloadRetention,
  type ReaderMetadataBudget,
  snapshotBatch,
  decodeSnapshotWithFormat,
  encodeSnapshot,
  metadataCapacityError,
  validatePersistedIndex,
  validatePersistedNode,
  validInteger,
  type PersistenceBatch,
  type PersistedIndex,
  type PersistedNode,
  type StorageBackend,
} from "./storage.js";
import type { StorageLockManager } from "./indexeddb.js";
import { holdLock } from "./storage-maintenance.js";

/** OPFS is owned by the filesystem worker, never a document or guest. */
export interface OpfsStorageOptions {
  onStartupStage?: RuntimeStartupObserver;
  signal?: AbortSignal;
  onWaiting?: () => void;
  root?: FileSystemDirectoryHandle;
  storage?: StorageManager;
  locks?: StorageLockManager;
  /** Default 32, or 1 on Firefox, whose sync-handle opens serialize. */
  createConcurrency?: number;
  /** Default 64. Cache + in-flight creates + metadata must stay well below Safari's 253. */
  handleCacheSize?: number;
}
/** A bounded read of an existing immutable payload key, not a pathname or stable file ID. */
export interface OpfsRangeOptions {
  offset: number;
  length: number;
  signal?: AbortSignal;
}
interface SyncAccess {
  getSize(): number;
  read(buffer: Uint8Array, options: { at: number }): number;
  write(buffer: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}
type SyncFile = FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncAccess> };
type Directory = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemFileHandle | FileSystemDirectoryHandle]>;
};
type FailedClose = { kind: "failed-close"; reason: unknown };
type AccessOwnership = { kind: "open" } | FailedClose;
type CloseOutcome = { kind: "closed" } | FailedClose;
interface Snapshot {
  name: string;
  index: PersistedIndex;
  legacy: boolean;
}
const encoder = new TextEncoder();
const BACKOFF_MS = [5, 10, 20, 40, 80];
const LOCKED = new Set(["NotReadableError", "NoModificationAllowedError", "InvalidStateError"]);
const OPFS_UNAVAILABLE = new Set([
  "SecurityError",
  "NotAllowedError",
  "NotSupportedError",
  "UnknownError",
]);
function missing(error: unknown): boolean {
  return (error as { name?: unknown })?.name === "NotFoundError";
}
function opfsUnavailable(error: unknown): boolean {
  const name = (error as { name?: unknown })?.name;
  return typeof name === "string" && OPFS_UNAVAILABLE.has(name);
}
function errorCodeForOpfs(name: string, error: unknown): string {
  if (name === "QuotaExceededError") return "ENOSPC";
  if (missing(error)) return "ENOENT";
  return "EIO";
}
function translate(error: unknown, operation: string): Error {
  if (typeof (error as { code?: unknown })?.code === "string") return error as Error;
  const name = (error as { name?: string })?.name ?? "Error";
  return Object.assign(
    new Error(
      `OPFS ${operation}: ${name}: ${error instanceof Error ? error.message : String(error)}`,
    ),
    {
      code: errorCodeForOpfs(name, error),
      cause: error,
    },
  );
}
function encodeName(key: string): string {
  // Opaque keys can contain slashes and NULs. UTF-8 base64url is injective for our string keys.
  // JSON preserves lone UTF-16 surrogates as well, instead of TextEncoder replacing them.
  let binary = "";
  for (const byte of encoder.encode(JSON.stringify(key))) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
export function opfsWorkspaceDirectoryName(name: string): string {
  return `bun-wasm-${encodeName(name)}`;
}
interface OpfsIdleClaim {
  inspect(): Promise<(() => Promise<"deleted" | "missing">) | undefined>;
  release(): Promise<void>;
}

async function inspectWorkspaceDirectory(
  directory: string,
  root: FileSystemDirectoryHandle | undefined,
  storage: StorageManager | undefined,
): Promise<(() => Promise<"deleted" | "missing">) | undefined> {
  let inspectedRoot: FileSystemDirectoryHandle | undefined;
  try {
    inspectedRoot = root ?? (await storage?.getDirectory?.());
  } catch (error) {
    // A context that cannot open OPFS, such as an ephemeral WebKit page or private browsing,
    // cannot hold an OPFS workspace.
    if (opfsUnavailable(error)) return;
    throw translate(error, "inspect");
  }
  if (!inspectedRoot) return;
  try {
    await inspectedRoot.getDirectoryHandle(directory);
  } catch (error) {
    if (missing(error)) return;
    throw translate(error, "inspect");
  }
  const parent = inspectedRoot;
  return async () => {
    try {
      await parent.removeEntry(directory, { recursive: true });
      return "deleted";
    } catch (error) {
      if (missing(error)) return "missing";
      throw translate(error, "delete");
    }
  };
}
function payloadName(key: string): string {
  return `p-${encodeName(key)}`;
}
function keys(index: PersistedIndex): string[] {
  return index.nodes.flatMap((node) => (node.data === undefined ? [] : [node.data]));
}
type ParallelState = { cursor: number; failure: PromiseRejectedResult | undefined };
async function parallelWorker<T>(
  items: readonly T[],
  action: (item: T) => Promise<void>,
  state: ParallelState,
): Promise<void> {
  while (state.cursor < items.length && state.failure === undefined) {
    const item = items[state.cursor++]!;
    try {
      await action(item);
    } catch (reason) {
      state.failure ??= { status: "rejected", reason };
    }
  }
}
async function parallel<T>(
  items: readonly T[],
  concurrency: number,
  action: (item: T) => Promise<void>,
): Promise<void> {
  const state: ParallelState = { cursor: 0, failure: undefined };
  const jobs = Array.from({ length: Math.min(items.length, concurrency) }, () =>
    parallelWorker(items, action, state),
  );
  // Settle every acquisition/write before cleanup; Promise.all's first rejection is too early.
  await Promise.all(jobs);
  if (state.failure !== undefined) throw state.failure.reason;
}

// File snapshots can become unreadable after native modification. Retry only that
// native failure, reacquiring the File each time; decoding failures are not retries.
async function readSnapshot<T>(
  handle: FileSystemFileHandle,
  read: (file: File) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      const file = await handle.getFile();
      signal?.throwIfAborted();
      const result = await read(file);
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof DOMException) || error.name !== "NotReadableError" || attempt === 2)
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 5 * (attempt + 1)));
    }
  }
}

/** One immutable OPFS payload per logical file revision, and two checksummed snapshot copies.
 * A checkpoint closes payloads without flushing each one; explicit flush(keys) fsyncs those
 * payloads and then the naming snapshot. No payload is read while loading the index. */
export class OpfsStorage implements StorageBackend {
  readonly metadataPolicy = RAW_BYTES_NAMESPACE_METADATA_POLICY;
  private tail: Promise<void> = Promise.resolve();
  private readonly readers = new PayloadRetentions();
  private readonly readerWork = new Set<Promise<unknown>>();
  private readonly garbagePayloads = new Map<string, string>();
  private persistenceError: unknown;
  private initialized = false;
  private closed = false;
  private closing?: Promise<void>;
  private snapshots: Snapshot[] = [];
  private known = new Map<string, number>();
  private dirty = new Set<string>();
  private handles = new Map<string, SyncAccess>();
  private owned = new Map<SyncAccess, AccessOwnership>();
  private failedClose?: FailedClose;
  private terminalFailureListener?: (reason: unknown) => void;
  private peakHandles = 0;
  private garbage = new Set<string>();
  private needsOrphanSweep = true;
  private identityMarkers: { name: string; value: StoredReservation }[] = [];

  private constructor(
    private data: Directory,
    private metadata: Directory,
    private unlock: () => Promise<void>,
    private concurrency: number,
    private cacheSize: number,
  ) {}

  static async delete(
    name: string,
    options: Pick<OpfsStorageOptions, "root" | "storage" | "locks"> = {},
  ): Promise<void> {
    // Deletion is a writer operation too; it must never remove a live tab's workspace.
    const owner = await OpfsStorage.open(name, options);
    try {
      const storage = options.storage ?? globalThis.navigator?.storage;
      if (!options.root && !storage) throw new Error("OPFS storage requires browser storage");
      const root = options.root ?? (await storage!.getDirectory());
      await root.removeEntry(opfsWorkspaceDirectoryName(name), { recursive: true });
    } catch (error) {
      if (!missing(error)) throw translate(error, "delete");
    } finally {
      await owner.close();
    }
  }
  /** Removes a workspace without reading its snapshots, so an unreadable one can start fresh.
   * A workspace another tab holds keeps running and gets "busy" instead of waiting. */
  static async claimIdle(
    name: string,
    options: Pick<OpfsStorageOptions, "root" | "storage" | "locks" | "signal"> = {},
  ): Promise<OpfsIdleClaim | "busy"> {
    options.signal?.throwIfAborted();
    const locks: StorageLockManager | undefined = options.locks ?? globalThis.navigator?.locks;
    const storage = options.storage ?? globalThis.navigator?.storage;
    if (!locks) throw new Error("OPFS storage requires Web Locks");
    const lease = await holdLock(
      locks,
      `bun-wasm:filesystem:${name}`,
      { mode: "exclusive", ifAvailable: true },
      options.signal,
    );
    if (lease === "busy") return "busy";
    const directory = opfsWorkspaceDirectoryName(name);
    return {
      inspect: () => inspectWorkspaceDirectory(directory, options.root, storage),
      release: () => lease.release(),
    };
  }
  static async open(name: string, options: OpfsStorageOptions = {}): Promise<OpfsStorage> {
    const locks: StorageLockManager | undefined = options.locks ?? globalThis.navigator?.locks;
    if (!locks) throw new Error("OPFS storage requires Web Locks");
    const concurrency =
      options.createConcurrency ??
      (/Firefox\//.test(globalThis.navigator?.userAgent ?? "") ? 1 : 32);
    const cacheSize = options.handleCacheSize ?? 64;
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64)
      throw new Error("Invalid OPFS create concurrency");
    if (!Number.isSafeInteger(cacheSize) || cacheSize < 1 || cacheSize + concurrency + 1 > 192)
      throw new Error("Invalid OPFS handle cache size");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired = false;
    let released = false;
    let resolveOpened!: (storage: OpfsStorage) => void;
    let rejectOpened!: (error: unknown) => void;
    const opened = new Promise<OpfsStorage>((resolve, reject) => {
      resolveOpened = resolve;
      rejectOpened = reject;
    });
    reportRuntimeStartup(options.onStartupStage, "filesystem-lock-requested");
    const lifetime = locks.request(
      `bun-wasm:filesystem:${name}`,
      { mode: "exclusive", signal: options.signal },
      async (lock) => {
        if (lock === null) throw new Error("OPFS storage lock request returned no lock");
        acquired = true;
        reportRuntimeStartup(options.onStartupStage, "filesystem-lock-acquired");
        try {
          if (options.signal?.aborted)
            throw (
              options.signal.reason ?? new DOMException("The operation was aborted", "AbortError")
            );
          const root =
            options.root ??
            (await (options.storage ?? globalThis.navigator?.storage)?.getDirectory());
          if (!root) throw new Error("OPFS storage requires navigator.storage.getDirectory()");
          const workspace = await root.getDirectoryHandle(opfsWorkspaceDirectoryName(name), {
            create: true,
          });
          const data = await workspace.getDirectoryHandle("data", { create: true });
          const metadata = await workspace.getDirectoryHandle("metadata", { create: true });
          const storage = new OpfsStorage(
            data as Directory,
            metadata as Directory,
            async () => {
              if (!released) {
                released = true;
                release();
              }
              await lifetime;
            },
            concurrency,
            cacheSize,
          );
          resolveOpened(storage);
          await held;
        } catch (error) {
          rejectOpened(error);
          throw error;
        }
      },
    );
    void lifetime.catch(rejectOpened);
    queueMicrotask(() => {
      if (!acquired && !released && !options.signal?.aborted) {
        try {
          options.onWaiting?.();
        } catch {
          /* Observation cannot change ownership. */
        }
      }
    });
    try {
      return await opened;
    } catch (error) {
      let failure = error;
      try {
        await lifetime;
      } catch (lifetimeError) {
        failure = lifetimeError;
      }
      if (options.signal?.aborted || (failure as { name?: unknown })?.name === "AbortError")
        throw failure;
      throw translate(failure, "open");
    }
  }
  resources(): Record<string, number> {
    return {
      ...this.readers.resources(),
      opfsReaderWork: this.readerWork.size,
      opfsHandles: this.owned.size,
      opfsPeakHandles: this.peakHandles,
      opfsCachedHandles: this.handles.size,
      opfsHandleLimit: this.cacheSize + this.concurrency + 1,
    };
  }
  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Filesystem storage is closed"));
    const result = this.tail.then(() => {
      this.assertHandleOwnership();
      return action();
    });
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  load(): Promise<PersistedIndex | undefined> {
    return this.enqueue(async () => {
      await this.initialize();
      return this.snapshots[0] && structuredClone(this.snapshots[0].index);
    });
  }
  reserveIdentity(workspace?: string): Promise<IdentityReservation> {
    return this.enqueue(async () => {
      await this.initialize();
      this.identityMarkers.sort((a, b) => {
        const left = BigInt(`0x${a.value.era}`),
          right = BigInt(`0x${b.value.era}`);
        if (left === right) return 0;
        return left > right ? -1 : 1;
      });
      const latest = this.identityMarkers[0];
      const reservation = nextReservation(latest?.value, workspace);
      if (latest) await this.normalizeIdentityMarkers(latest.name);
      const value = storeReservation(reservation);
      const name = `identity-${value.workspace}-${value.era}`;
      // An ambiguous create/open/flush remains a consumed reservation on the next scan.
      this.identityMarkers.unshift({ name, value });
      await this.write(
        await this.metadata.getFileHandle(name, { create: true }),
        new Uint8Array(),
        true,
      );
      await this.normalizeIdentityMarkers(name);
      return reservation;
    });
  }
  private async normalizeIdentityMarkers(latest: string): Promise<void> {
    // Re-flush the observed highwater before removing any lower witness. A crash at any
    // deletion leaves this witness; a failure prevents another marker from being created.
    await this.write(await this.metadata.getFileHandle(latest), new Uint8Array(), true);
    for (const marker of this.identityMarkers) {
      if (marker.name === latest) continue;
      await this.metadata.removeEntry(marker.name);
    }
    this.identityMarkers = this.identityMarkers.filter((marker) => marker.name === latest);
  }
  private readIdentityMarker(name: string, kind: string): boolean {
    if (!name.startsWith("identity-")) return false;
    const match = /^identity-([0-9a-f-]{36})-([1-9a-f][0-9a-f]{0,15})$/.exec(name);
    if (!match || kind !== "file") throw new Error("Invalid OPFS identity reservation marker");
    const value: StoredReservation = {
      format: "waffle-identity-reservation-v1",
      workspace: match[1]!,
      era: match[2]!,
    };
    // Validation must also accept the final era, which cannot be renewed.
    const validated = nextReservation({ ...value, era: "1" });
    if (this.identityMarkers.some((marker) => marker.value.workspace !== validated.workspace))
      throw new Error("Mixed OPFS identity reservation workspaces");
    this.identityMarkers.push({ name, value });
    return true;
  }
  read(key: string): Promise<Uint8Array> {
    return this.enqueue(async () => {
      await this.initialize();
      const size = this.known.get(key);
      if (size === undefined) throw new Error(`Missing filesystem payload: ${key}`);
      try {
        const access = await this.cached(key);
        if (access.getSize() !== size) throw new Error(`Invalid filesystem payload size: ${key}`);
        const bytes = new Uint8Array(size);
        this.readPayloadRange(access, bytes, 0);
        return bytes;
      } catch (error) {
        throw translate(error, "read payload");
      }
    });
  }
  retainPayload(
    key: string,
    expectedSize: number,
    metadata?: ReaderMetadataBudget,
  ): PayloadRetention {
    if (this.closed || this.known.get(key) !== expectedSize)
      throw new Error("Missing retained filesystem payload");
    this.assertHandleOwnership();
    return this.readers.retain(key, expectedSize, metadata);
  }
  checkPayload(key: string, expectedSize: number): void {
    if (this.closed || this.known.get(key) !== expectedSize)
      throw new Error("Missing retained filesystem payload");
    this.assertHandleOwnership();
  }
  private retainedRange(key: string, options: OpfsRangeOptions): Promise<Uint8Array> {
    if (this.closed) return Promise.reject(new Error("Filesystem storage is closed"));
    const work = this.readImmutableRange(key, options);
    this.readerWork.add(work);
    void work.then(
      () => this.readerWork.delete(work),
      () => this.readerWork.delete(work),
    );
    return work;
  }
  private async readImmutableRange(
    key: string,
    { offset, length, signal }: OpfsRangeOptions,
  ): Promise<Uint8Array> {
    this.assertHandleOwnership();
    signal?.throwIfAborted();
    const size = this.known.get(key);
    if (size === undefined || !this.readers.has(key))
      throw new Error("Missing retained filesystem payload");
    // Immutable File snapshots need no exclusive sync handle or writer-queue turn.
    const count = Math.min(length, Math.max(0, size - offset));
    const handle = await this.data.getFileHandle(payloadName(key));
    const bytes = await readSnapshot(
      handle,
      async (file) => {
        if (file.size !== size)
          throw new PayloadCorruption("Invalid retained filesystem payload size");
        return new Uint8Array(await file.slice(offset, offset + count).arrayBuffer());
      },
      signal,
    );
    signal?.throwIfAborted();
    this.assertHandleOwnership();
    if (bytes.length !== count) throw new Error("Short retained filesystem payload range");
    return bytes;
  }
  readRange(key: string, options: OpfsRangeOptions): Promise<Uint8Array> {
    const { offset, length, signal } = options;
    if (!validInteger(offset) || !validInteger(length) || !Number.isSafeInteger(offset + length))
      return Promise.reject(new RangeError("Invalid OPFS payload range"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.readers.has(key)) return this.retainedRange(key, options);
    return this.enqueue(async () => {
      signal?.throwIfAborted();
      await this.initialize();
      signal?.throwIfAborted();
      const size = this.known.get(key);
      if (size === undefined) throw new Error(`Missing filesystem payload: ${key}`);
      try {
        const access = await this.cached(key, signal);
        signal?.throwIfAborted();
        if (access.getSize() !== size) throw new Error(`Invalid filesystem payload size: ${key}`);
        const bytes = new Uint8Array(Math.min(length, Math.max(0, size - offset)));
        this.readPayloadRange(access, bytes, offset, signal);
        return bytes;
      } catch (error) {
        signal?.throwIfAborted();
        throw translate(error, "read payload range");
      }
    });
  }
  private readPayloadRange(
    access: SyncAccess,
    bytes: Uint8Array,
    offset: number,
    signal?: AbortSignal,
  ): void {
    for (let filled = 0; filled < bytes.length;) {
      signal?.throwIfAborted();
      const count = access.read(bytes.subarray(filled), { at: offset + filled });
      if (!Number.isSafeInteger(count) || count <= 0 || count > bytes.length - filled)
        throw new Error("Short or invalid filesystem payload range read");
      filled += count;
    }
    signal?.throwIfAborted();
  }
  persist(batch: PersistenceBatch): Promise<void> {
    let copy: PersistenceBatch;
    try {
      copy = snapshotBatch(batch);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.enqueue(async () => {
      try {
        await this.initialize();
        await this.commit(copy);
        this.persistenceError = undefined;
      } catch (error) {
        this.persistenceError = error;
        throw error;
      }
    });
  }
  flush(selected?: readonly string[]): Promise<void> {
    return this.enqueue(async () => {
      if (this.persistenceError !== undefined) throw this.persistenceError;
      await this.initialize();
      const pending =
        selected === undefined ? Array.from(this.dirty) : Array.from(new Set(selected));
      try {
        for (const key of pending) {
          if (!this.known.has(key)) throw new Error(`Missing filesystem payload: ${key}`);
          const access = await this.cached(key);
          access.flush();
          this.dirty.delete(key);
        }
        // Order is payload flush, then naming metadata flush. fsync never promises durability
        // for unrelated files in the same memory-first checkpoint.
        const snapshot = this.snapshots[0];
        if (snapshot) {
          const access = await this.access(await this.metadata.getFileHandle(snapshot.name));
          try {
            access.flush();
          } finally {
            this.closeAccess(access);
          }
        }
      } catch (error) {
        throw translate(error, "flush");
      }
    });
  }
  close(): Promise<void> {
    if (!this.closing) {
      this.closed = true;
      this.closing = Promise.allSettled(Array.from(this.readerWork).concat([this.tail])).then(() =>
        this.closeOwned(),
      );
    }
    return this.closing;
  }
  private async closeOwned(): Promise<void> {
    for (const access of this.owned.keys()) this.closeResult(access);
    for (const [key, access] of this.handles) if (!this.owned.has(access)) this.handles.delete(key);
    this.assertHandleOwnership();
    await this.unlock();
  }
  private assertHandleOwnership(): void {
    if (this.failedClose !== undefined) throw this.failedClose.reason;
  }
  private closeAccess(access: SyncAccess): void {
    const result = this.closeResult(access);
    if (result.kind === "failed-close") throw result.reason;
  }
  isTerminallyFailed(): boolean {
    return this.failedClose !== undefined;
  }
  terminalFailureReason(): unknown {
    return this.failedClose?.reason;
  }
  setTerminalFailureListener(listener: (reason: unknown) => void): void {
    this.terminalFailureListener = listener;
    if (this.failedClose !== undefined) {
      try {
        listener(this.failedClose.reason);
      } catch {}
    }
  }
  private closeResult(access: SyncAccess): CloseOutcome {
    const previous = this.owned.get(access);
    if (previous?.kind === "failed-close") return previous;
    try {
      access.close();
    } catch (reason) {
      const failure: FailedClose = { kind: "failed-close", reason };
      this.owned.set(access, failure);
      const first = this.failedClose === undefined;
      this.failedClose ??= failure;
      this.closed = true;
      if (first) {
        try {
          this.terminalFailureListener?.(reason);
        } catch {}
      }
      return failure;
    }
    this.owned.delete(access);
    return { kind: "closed" };
  }
  private async access(handle: FileSystemFileHandle, signal?: AbortSignal): Promise<SyncAccess> {
    if (typeof (handle as SyncFile).createSyncAccessHandle !== "function")
      throw new Error("OPFS storage requires sync access handles in a dedicated worker");
    for (let attempt = 0; ; attempt++) {
      this.assertHandleOwnership();
      signal?.throwIfAborted();
      try {
        const access = await (handle as SyncFile).createSyncAccessHandle();
        this.owned.set(access, { kind: "open" });
        this.peakHandles = Math.max(this.peakHandles, this.owned.size);
        return access;
      } catch (error) {
        signal?.throwIfAborted();
        const delay = BACKOFF_MS[attempt];
        if (!LOCKED.has((error as { name?: string })?.name ?? "") || delay === undefined)
          throw translate(error, "open sync handle");
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  private drop(key: string): void {
    const access = this.handles.get(key);
    if (access) {
      this.closeAccess(access);
      this.handles.delete(key);
    }
  }
  private async cached(key: string, signal?: AbortSignal): Promise<SyncAccess> {
    let access = this.handles.get(key);
    if (access) {
      this.handles.delete(key);
      this.handles.set(key, access);
      return access;
    }
    // Evict before opening, including the transient handle in the cap.
    if (this.handles.size >= this.cacheSize) this.drop(this.handles.keys().next().value!);
    const handle = await this.data.getFileHandle(payloadName(key));
    signal?.throwIfAborted();
    access = await this.access(handle, signal);
    this.handles.set(key, access);
    return access;
  }
  private async collectMetadataSnapshots(): Promise<{
    currentFormatPresent: boolean;
    legacyFormatPresent: boolean;
    handles: { name: string; handle: FileSystemFileHandle }[];
  }> {
    let currentFormatPresent = false;
    let legacyFormatPresent = false;
    const handles: { name: string; handle: FileSystemFileHandle }[] = [];
    for await (const [name, handle] of this.metadata.entries()) {
      if (this.readIdentityMarker(name, handle.kind)) continue;
      const format = classifyFormatEntry(name, handle.kind);
      if (format === "current") {
        currentFormatPresent = true;
        continue;
      }
      if (format === "legacy") {
        legacyFormatPresent = true;
        continue;
      }
      if (handle.kind !== "file" || !name.startsWith("snapshot-")) {
        throw new VfsError(
          "INVALID_VFS_FORMAT",
          "opfs-memory",
          "Incompatible OPFS metadata layout",
        );
      }
      handles.push({ name, handle: handle as FileSystemFileHandle });
    }
    return { currentFormatPresent, legacyFormatPresent, handles };
  }
  private async initialize(): Promise<void> {
    if (this.initialized) return;
    this.identityMarkers = [];
    const { currentFormatPresent, legacyFormatPresent, handles } =
      await this.collectMetadataSnapshots();
    const filePolicy = currentFormatPresent
      ? RAW_BYTES_NAMESPACE_METADATA_POLICY
      : LEGACY_NAMESPACE_METADATA_POLICY;
    const recordBounds = {
      maxJsonBytes: filePolicy.recoveryRecordBytes,
      legacyMaxJsonBytes: LEGACY_NAMESPACE_METADATA_POLICY.recoveryRecordBytes,
    };
    const existed = handles.length > 0;
    const ordinarySnapshotExisted = handles.some((entry) => entry.name !== "snapshot-initial.json");
    const snapshots: Snapshot[] = [];
    for (const { name, handle } of handles) {
      const text = await readSnapshot(handle, (file) =>
        file.size > filePolicy.recoveryFileBytes ? Promise.resolve(undefined) : file.text(),
      );
      if (text === undefined) continue;
      let record: unknown;
      try {
        record = JSON.parse(text);
      } catch (error) {
        // Torn bytes may fall back to a complete checkpoint. Native I/O faults may not.
        if (error instanceof SyntaxError) continue;
        throw error;
      }
      const decoded = await decodeSnapshotWithFormat(record, recordBounds);
      if (decoded) snapshots.push({ name, index: decoded.index, legacy: decoded.legacy });
    }
    if (!existed && !currentFormatPresent && !legacyFormatPresent) await this.assertEmptyData();
    snapshots.sort(
      (a, b) =>
        b.index.generation - a.index.generation ||
        Number(a.name === "snapshot-initial.json") - Number(b.name === "snapshot-initial.json") ||
        Number(a.legacy) - Number(b.legacy),
    );
    if (!snapshots.length && ordinarySnapshotExisted)
      throw new VfsError(
        "INVALID_VFS_FORMAT",
        "opfs-memory",
        "Existing OPFS filesystem storage is corrupt or incompatible; no valid snapshot can be recovered",
      );
    // A torn initial empty baseline means no payload write or committed namespace ever started.
    if (!snapshots.length && existed)
      await this.metadata.removeEntry("snapshot-initial.json").catch(() => {});
    // Encode and validate any legacy migration BEFORE writing the v2 format fence, then write
    // the mandatory new format marker BEFORE publishing the migrated generation so old runtimes
    // refuse as soon as any v2 snapshot exists while failed validation leaves no orphan fence.
    const newest = snapshots[0];
    let pendingMigration:
      | { readonly name: string; readonly index: PersistedIndex; readonly record: Uint8Array }
      | undefined;
    if (newest?.legacy) {
      const migrated: PersistedIndex = {
        version: 1,
        generation: newest.index.generation + 1,
        root: newest.index.root,
        nodes: newest.index.nodes,
      };
      const migratedName = `snapshot-${migrated.generation}-${crypto.randomUUID()}.json`;
      const encodedMigrated = await encodeSnapshot(migrated);
      const record = encoder.encode(JSON.stringify(encodedMigrated));
      if (
        encodedMigrated.json.length * 2 > this.metadataPolicy.recoveryRecordBytes ||
        record.byteLength > this.metadataPolicy.recoveryFileBytes
      ) {
        throw new VfsError(
          "INVALID_VFS_FORMAT",
          "opfs-memory",
          "Migrated OPFS snapshot metadata exceeds durable recovery bound",
        );
      }
      pendingMigration = { name: migratedName, index: migrated, record };
    }
    if (!currentFormatPresent) {
      await this.write(
        await this.metadata.getFileHandle(`format-${OPFS_FORMAT}`, { create: true }),
        new Uint8Array(),
        true,
      );
    }
    if (pendingMigration) {
      try {
        await this.write(
          await this.metadata.getFileHandle(pendingMigration.name, { create: true }),
          pendingMigration.record,
          true,
        );
      } catch (error) {
        await this.metadata.removeEntry(pendingMigration.name).catch(() => {});
        throw translate(error, "migrate snapshot");
      }
      snapshots.unshift({
        name: pendingMigration.name,
        index: pendingMigration.index,
        legacy: false,
      });
    }
    if (legacyFormatPresent) {
      await this.metadata.removeEntry(`format-${LEGACY_OPFS_FORMAT}`).catch(() => {});
    }
    this.snapshots = snapshots.slice(0, 2);
    // A freshly created workspace has no interrupted attempts to collect. Avoid enumerating
    // its just-written corpus; reopened workspaces sweep only after their next checkpoint.
    this.needsOrphanSweep = existed;
    for (const snapshot of this.snapshots)
      for (const node of snapshot.index.nodes)
        if (node.data !== undefined) this.known.set(node.data, node.size);
    // Reload cannot infer physical durability from a previous close-only checkpoint. Only the
    // current tree, not obsolete rollback-only payloads, is owed by a global fsync.
    if (this.snapshots[0]) this.dirty = new Set(keys(this.snapshots[0].index));
    this.readers.recovery(new Set(this.snapshots.flatMap((snapshot) => keys(snapshot.index))));
    this.initialized = true;
  }
  private async assertEmptyData(): Promise<void> {
    const first = await this.data.entries().next();
    if (first.done) return;
    throw new VfsError(
      "INVALID_VFS_FORMAT",
      "opfs-memory",
      "Unrecognized OPFS workspace without a snapshot",
    );
  }
  private buildNextCommitIndex(
    old: PersistedIndex | undefined,
    initial: boolean,
    batch: PersistenceBatch,
  ): { readonly index: PersistedIndex; readonly nodes: Map<number, PersistedNode> } {
    if (
      !validInteger(batch.generation) ||
      (old &&
        (batch.generation < old.generation || (batch.generation === old.generation && !initial)))
    )
      throw new Error("Filesystem generation must increase");
    const nodes = new Map<number, PersistedNode>(old?.nodes.map((node) => [node.ino, node]));
    const changed = new Set<number>();
    for (const node of batch.upserts) {
      validatePersistedNode(node);
      if (changed.has(node.ino)) throw new Error("Invalid filesystem metadata: duplicate inode");
      changed.add(node.ino);
      nodes.set(node.ino, node);
    }
    for (const ino of batch.removes) {
      if (!validInteger(ino) || changed.has(ino))
        throw new Error("Invalid filesystem metadata: invalid removal");
      changed.add(ino);
      nodes.delete(ino);
    }
    const index: PersistedIndex = {
      version: 1,
      generation: batch.generation,
      root: batch.root,
      nodes: Array.from(nodes.values()),
    };
    validatePersistedIndex(index);
    return { index, nodes };
  }
  private verifyCommitPayloads(index: PersistedIndex, batch: PersistenceBatch): void {
    const expected = new Map<string, number>();
    for (const node of index.nodes) {
      if (node.data === undefined) continue;
      const size = expected.get(node.data);
      if (size !== undefined && size !== node.size)
        throw new Error(`Invalid filesystem payload size: ${node.data}`);
      expected.set(node.data, node.size);
    }
    for (const [key, size] of expected) {
      const supplied = batch.data.get(key),
        known = this.known.get(key);
      if (supplied === undefined && known === undefined)
        throw new Error(`Missing filesystem payload: ${key}`);
      if ((supplied?.length ?? known) !== size)
        throw new Error(`Invalid filesystem payload size: ${key}`);
    }
    for (const key of batch.retainedData ?? []) {
      if (!this.known.has(key) && !batch.data.has(key))
        throw new Error(`Missing filesystem payload: ${key}`);
    }
  }
  private async writeOrVerifyPayload(
    key: string,
    bytes: Uint8Array,
    created: string[],
  ): Promise<void> {
    if (this.known.has(key)) {
      this.drop(key); // A second exclusive handle must not conflict with our own read cache.
      const access = await this.access(await this.data.getFileHandle(payloadName(key)));
      try {
        if (access.getSize() !== bytes.length)
          throw new Error(`Cannot overwrite immutable filesystem payload: ${key}`);
        this.verifyPayload(access, bytes, key);
      } finally {
        this.closeAccess(access);
      }
      return;
    }
    // Any same-key file left by an interrupted *uncommitted* attempt is an orphan.
    created.push(key);
    const handle = await this.data.getFileHandle(payloadName(key), { create: true });
    await this.write(handle, bytes, false);
  }
  private async commit(batch: PersistenceBatch): Promise<void> {
    const old = this.snapshots[0]?.index;
    const initial = this.snapshots[0]?.name === "snapshot-initial.json";
    const { index, nodes } = this.buildNextCommitIndex(old, initial, batch);
    this.verifyCommitPayloads(index, batch);
    const encoded = await encodeSnapshot(index);
    const record = encoder.encode(JSON.stringify(encoded));
    if (
      encoded.json.length * 2 > this.metadataPolicy.recoveryRecordBytes ||
      record.byteLength > this.metadataPolicy.recoveryFileBytes
    ) {
      throw metadataCapacityError();
    }
    const name = `snapshot-${batch.generation}-${crypto.randomUUID()}.json`;
    const created: string[] = [];
    try {
      if (!old) {
        // Make the previous empty state recoverable before the first payload/snapshot can tear.
        const root = nodes.get(batch.root)!;
        const empty: PersistedIndex = {
          version: 1,
          generation: 0,
          root: batch.root,
          nodes: [{ ...root, children: [] }],
        };
        await this.write(
          await this.metadata.getFileHandle("snapshot-initial.json", { create: true }),
          encoder.encode(JSON.stringify(await encodeSnapshot(empty))),
          true,
        );
        this.snapshots = [{ name: "snapshot-initial.json", index: empty, legacy: false }];
      }
      await parallel(Array.from(batch.data), this.concurrency, ([key, bytes]) =>
        this.writeOrVerifyPayload(key, bytes, created),
      );
      await this.write(await this.metadata.getFileHandle(name, { create: true }), record, true);
    } catch (error) {
      await Promise.all(
        created.map((key) => this.data.removeEntry(payloadName(key)).catch(() => {})),
      );
      await this.metadata.removeEntry(name).catch(() => {});
      throw translate(error, "persist");
    }
    const previous = this.snapshots[0];
    this.snapshots = [{ name, index, legacy: false }].concat(previous ? [previous] : []);
    for (const [key, bytes] of batch.data) {
      this.known.set(key, bytes.length);
      this.dirty.add(key);
      // Failed earlier collection may still name a key that this checkpoint has re-adopted.
      this.garbage.delete(payloadName(key));
      this.garbagePayloads.delete(payloadName(key));
    }
    const required = new Set(keys(index).concat(batch.retainedData ?? []));
    for (const key of this.dirty) if (!required.has(key)) this.dirty.delete(key);
    const retained = new Set(
      this.snapshots.flatMap((snapshot) => keys(snapshot.index)).concat(batch.retainedData ?? []),
    );
    this.readers.recovery(retained);
    this.retirePayloads(retained);
    await this.collect();
  }
  private retirePayloads(retained: ReadonlySet<string>): void {
    // Orphans from killed workers are swept on later checkpoints, not lazy open.
    for (const key of this.known.keys())
      if (!retained.has(key) && !this.readers.has(key)) {
        this.drop(key);
        this.known.delete(key);
        this.dirty.delete(key);
        this.garbage.add(payloadName(key));
        this.garbagePayloads.set(payloadName(key), key);
      }
  }
  private verifyPayload(access: SyncAccess, bytes: Uint8Array, key: string): void {
    const scratch = new Uint8Array(Math.min(bytes.length, 64 * 1024));
    for (let offset = 0; offset < bytes.length; offset += scratch.length) {
      const part = scratch.subarray(0, Math.min(scratch.length, bytes.length - offset));
      this.readPayloadRange(access, part, offset);
      if (part.some((byte, i) => byte !== bytes[offset + i]))
        throw new Error(`Cannot overwrite immutable filesystem payload: ${key}`);
    }
  }
  private async write(
    handle: FileSystemFileHandle,
    bytes: Uint8Array,
    durable: boolean,
  ): Promise<void> {
    const access = await this.access(handle);
    try {
      access.truncate(bytes.length);
      for (let offset = 0; offset < bytes.length;) {
        const count = access.write(bytes.subarray(offset), { at: offset });
        if (!(count > 0))
          throw Object.assign(new Error("OPFS write made no progress"), { code: "ENOSPC" });
        offset += count;
      }
      if (durable) access.flush();
    } finally {
      this.closeAccess(access);
    }
  }
  private async sweepOrphanPayloads(): Promise<void> {
    try {
      const retained = new Set(Array.from(this.known.keys(), payloadName));
      for await (const [name, handle] of this.data.entries()) {
        if (handle.kind === "file" && !retained.has(name)) this.garbage.add(name);
      }
      this.needsOrphanSweep = false;
    } catch {
      /* Retry after the next checkpoint; ownership is still this worker's. */
    }
  }
  private async collect(): Promise<void> {
    // Garbage collection is after publication. A cleanup failure cannot uncommit a save.
    // Sweep unknown crash remnants once at the first checkpoint, never during lazy startup.
    if (this.needsOrphanSweep) await this.sweepOrphanPayloads();
    for (const name of this.garbage) {
      const key = this.garbagePayloads.get(name);
      if (key && this.readers.has(key)) continue;
      try {
        await this.data.removeEntry(name);
        this.garbage.delete(name);
        if (key) {
          this.readers.deleted(key);
          this.garbagePayloads.delete(name);
        }
      } catch {
        /* Retry at the next checkpoint. */
      }
    }
    const retained = new Set(this.snapshots.map((snapshot) => snapshot.name));
    try {
      for await (const [name, handle] of this.metadata.entries())
        if (handle.kind === "file" && name.startsWith("snapshot-") && !retained.has(name)) {
          await this.metadata.removeEntry(name);
        }
    } catch {
      /* Retaining an extra valid snapshot is safe; cleanup retries next time. */
    }
  }
}

function classifyFormatEntry(name: string, kind: string): "current" | "legacy" | undefined {
  if (!name.startsWith("format-")) return undefined;
  if (kind === "file" && name === `format-${OPFS_FORMAT}`) return "current";
  if (kind === "file" && name === `format-${LEGACY_OPFS_FORMAT}`) return "legacy";
  throw new VfsError(
    "INVALID_VFS_FORMAT",
    "opfs-memory",
    "Incompatible OPFS filesystem format identity",
  );
}
