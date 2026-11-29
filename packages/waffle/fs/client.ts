import { allocateSharedControl } from "../memory/control.js";
import { FilesystemCompletion, FilesystemRequests, observeResolveWait } from "./client/requests.js";

import type { WalkPlan, WalkCursor, WalkPage, WalkPageOptions } from "./walk.js";
import { FilesystemWatch, detachFilesystemWatch, type WatchOptions } from "./watch.js";
import { checkDirectoryPage } from "./directory-pages.js";
import { ResidentAttachment, stopWorkspaceBridge } from "./publication-attachment.js";
import { localPublication } from "./publication-internal.js";
import { EpochCache } from "./client/epoch-cache.js";
import { FilesystemFileIO, type DirectDisabledIOControl } from "./client/file-io.js";
import { takeResolveObservation, type ResolveObservation } from "./resolve-observation.js";
import {
  FilesystemRequestAllocator,
  FilesystemTransportError,
  FilesystemTransportSection,
  requestMemoryRetired,
  requestMemoryRetirementError,
  requestMemorySections,
} from "./request-memory.js";
import {
  mutationIntent,
  type PublicationAdmission,
  type MutationId,
  type AdmissionResult,
} from "./publication.js";
import {
  isCooperativePath,
  permissionsFor,
  retainCooperativePath,
  type CooperativePathLease,
  type CooperativeResolveOptions,
  type FileLockConflict,
  type FileLockRange,
  type FileLockSystem,
  type FileTime,
  type LockWaitControl,
  type ProbeKind,
  type WatchFileSystem,
} from "../core/filesystem.js";
import { ExecutionUnwind } from "../core/unwind.js";
import {
  Int32ArrayConstructor,
  atomicsLoad,
  atomicsStore,
  atomicsAdd,
  atomicsCompareExchange,
  typedArrayLength,
  MapConstructor,
  mapGet,
  mapSet,
  mapHas,
  mapDelete,
  mapSize,
  mapForEach,
  arrayAppend,
  isInstance,
} from "../proc/intrinsics/core.ts";
import {
  Uint8ArrayConstructor,
  scheduleTimeout,
  cancelTimeout,
  SetConstructor,
  mapClear,
  setAdd,
  setDelete,
  setForEach,
} from "../proc/intrinsics/host.ts";
import type {
  FileSystem,
  FileHandle,
  FileStat,
  DirectoryEntry,
  ResolvedPath,
} from "../core/index.js";
import {
  CAPABILITY_HEADER,
  CAPABILITY_LENGTH,
  CAPABILITY_SLOTS,
  CAPABILITY_WORDS,
  PAGE,
  TRANSIENT_HANDLES,
  FilesystemError,
  FilesystemSection,
  createFilesystemIdentity,
  errno,
  isRevoked,
  pack,
  reapFilesystem,
  releaseFilesystemReservation,
  type FilesystemIdentity,
  type FilesystemReservation,
  type FilesystemConnection,
} from "./protocol.js";
import { SharedFilesystemState, sharedRevoked } from "./shared.js";

export interface BorrowedResolvedPath {
  readonly path: Readonly<ResolvedPath>;
  release(): void;
}

export interface WriteFileOptions {
  /** Append bytes instead of replacing the existing file. */
  append?: boolean;
  /** Fail with EEXIST when the path already names a file or directory. */
  exclusive?: boolean;
}
export type WriteFileMode = boolean | WriteFileOptions;

export function resolveWriteFileMode(mode: WriteFileMode = false): {
  append: boolean;
  exclusive: boolean;
} {
  if (typeof mode === "boolean") return { append: mode, exclusive: false };
  const append = mode.append ?? false;
  const exclusive = mode.exclusive ?? false;
  if (append && exclusive) throw new TypeError("writeFile cannot append and create exclusively");
  return { append, exclusive };
}

export { FilesystemCompletion, type DirectDisabledIOControl };

function clientWatches(
  cells: () => Int32Array,
  revoked: () => boolean,
  remote: () => boolean,
  canDrain: () => boolean,
  call: (operation: string, args: unknown[]) => any,
): WatchFileSystem {
  return {
    get cells() {
      return cells();
    },
    get revoked() {
      return revoked();
    },
    get remote() {
      return remote();
    },
    get canDrain() {
      return canDrain();
    },
    open: (handle, recursive) => call("watchOpen", [handle, recursive]),
    read: (id) => call("watchRead", [id]),
    drain: () => call("watchDrain", []),
    close: (id) => {
      call("watchClose", [id]);
    },
  };
}

function isTerminalLockReleaseErrno(code: number): boolean {
  // Non-retryable release outcomes (already gone, bad fd, unsupported, revoked/cancelled/reset).
  return (
    code === 2 ||
    code === 8 ||
    code === 11 ||
    code === 15 ||
    code === 28 ||
    code === 44 ||
    code === 58
  );
}

function clientLocks(
  owner: number,
  call: (operation: string, args: unknown[], control?: LockWaitControl) => any,
  release: (operation: "lockReleaseOfd" | "lockReleasePosix", args: unknown[]) => void,
  hasActivePosixLocks: () => boolean,
): FileLockSystem {
  return {
    owner,
    flock: (handle, ofdId, operation, control) => {
      try {
        return call("lockFlock", [handle, ofdId, operation], control);
      } catch (error) {
        if (isInstance(error, ExecutionUnwind)) throw error;
        return errno(error);
      }
    },
    setRangeLock: (handle, ofdId, pid, range: FileLockRange, blocking, control) => {
      try {
        return call(
          "lockRange",
          [handle, ofdId ?? null, pid, range.type, range.start, range.len, blocking],
          blocking ? control : undefined,
        );
      } catch (error) {
        if (isInstance(error, ExecutionUnwind)) throw error;
        return errno(error);
      }
    },
    getRangeLock: (handle, ofdId, range: FileLockRange): FileLockConflict | number => {
      try {
        return call("lockGetRange", [handle, ofdId ?? null, range.type, range.start, range.len]);
      } catch (error) {
        return errno(error);
      }
    },
    releaseOfd: (handle, ofdId, inFlight = false) => {
      release("lockReleaseOfd", [handle, ofdId, inFlight]);
    },
    releasePosix: (handle) => {
      release("lockReleasePosix", [handle]);
    },
    handoffPosix: (successorOwner) => {
      try {
        call("lockHandoffPosix", [successorOwner]);
      } catch {}
    },
    hasActivePosixLocks,
  };
}

/** Blocking preview1 adapter and non-blocking request/completion API for the async host.
 * Read/stat caches are validated by the service's global seqlock. A concurrent mutation invalidates
 * before changing data; a cached read that overlaps it is discarded, never returned as fresh.
 */
export interface FilesystemClientOptions {
  /** Trusted host capability; never included in a serialized connection or supplied to a guest. */
  readonly connect?: (identity: FilesystemIdentity) => FilesystemConnection;
}

function retiredLocalRelease(connection: FilesystemConnection, error: unknown): boolean {
  if (!(error instanceof FilesystemTransportError) || error.reason !== "stale") return false;
  if (atomicsLoad(new Int32ArrayConstructor(connection.revocations[0]!), 0) !== 2) return false;
  try {
    return (
      requestMemoryRetired(connection.requests) &&
      !requestMemoryRetirementError(connection.requests) &&
      requestMemorySections(connection.requests) === 0
    );
  } catch {
    return false;
  }
}
export class FilesystemClient implements FileSystem {
  readonly completions = new MapConstructor<number, FilesystemCompletion>();
  private readonly requests: FilesystemRequests;
  private readonly io: FilesystemFileIO;
  // A missing-path probe adds no handle, so module resolution can hold thousands of valid
  // answers within one epoch. Bound each epoch's set; the epoch itself invalidates them.
  private stats = new EpochCache<number, FileStat>(4096);
  private paths = new EpochCache<string, ResolvedPath | number>(4096);
  private readdirs = new EpochCache<number, DirectoryEntry[]>(64);
  private openHandles = new MapConstructor<number, number>();
  private capabilityEntries = new MapConstructor<number, number>();
  private capabilities: Int32Array;
  private epoch: Int32Array;
  /** Shared wake counter, viewed once: a blocking wait reads it on every loop. */
  /** Word 0 of the shared signal, one word long, as poll's wake-word checks require. */
  readonly signal: Int32Array;
  private revoked: () => boolean;
  private readonly section: FilesystemSection;
  readonly shared: SharedFilesystemState;
  readonly watches: WatchFileSystem;
  readonly locks: FileLockSystem;
  get machineId(): string | undefined {
    return this.shared.getMachineId();
  }
  private pendingLockReleases: {
    readonly operation: "lockReleaseOfd" | "lockReleasePosix";
    readonly args: unknown[];
    readonly retainedHandle?: number;
  }[] = [];
  private lockReleaseTimer?: ReturnType<typeof scheduleTimeout>;
  private flushingLockReleases = false;
  private resident: ResidentAttachment | undefined;
  private workspaceStop: Promise<void> | undefined;
  readonly #resolveCold: (key: string, args: unknown[]) => ResolvedPath | number;
  constructor(
    readonly connection: FilesystemConnection,
    private readonly options: FilesystemClientOptions = {},
  ) {
    const observation = takeResolveObservation(connection);
    this.#resolveCold = observation
      ? (key, args) => this.#resolveObserved(key, args, observation)
      : this.#resolveUnobserved;
    const allocator = new FilesystemRequestAllocator(connection.requests);
    this.capabilities = new Int32ArrayConstructor(connection.capabilities, 0, CAPABILITY_LENGTH);
    this.epoch = new Int32ArrayConstructor(connection.epoch);
    this.requests = new FilesystemRequests(connection, allocator, this.completions, {
      revoked: () => this.revoked(),
      hasPublication: () => this.shared.publication !== undefined,
      createCompletion: (buffer, publication) =>
        new FilesystemCompletion(buffer.id, buffer, this, publication),
      onDeferredIdle: () => {
        if (this.disposed) this.finishDispose();
      },
    });
    this.signal = this.requests.signal;
    const revoked = sharedRevoked(connection);
    this.revoked = () => this.disposed || revoked() || !!this.transportError();
    if (connection.residentPublication)
      this.resident = new ResidentAttachment(connection.residentPublication, this.revoked);
    this.section = new FilesystemTransportSection(connection, allocator.memory, this.revoked);
    this.shared = new SharedFilesystemState(
      connection.shared,
      connection.maxBytes,
      connection.owner,
      connection.segments,
      this.section,
      connection.publication?.buffers,
    );
    this.io = new FilesystemFileIO(
      this,
      this.section,
      this.epoch,
      this.revoked,
      this.resident,
      (handle) => mapHas(this.openHandles, handle),
      () => this.version(),
    );
    this.watches = clientWatches(
      () => this.shared.watch.cells,
      this.revoked,
      () => this.shared.isDirectDisabled(),
      () => !this.shared.isWatchDrainDisabled(),
      (operation, args) => this.call(operation, args),
    );
    this.locks = clientLocks(
      connection.owner,
      (operation, args, control) => {
        if (this.pendingLockReleases.length > 0) this.flushPendingLockReleases();
        const completion = this.submit(operation, args);
        try {
          return control ? completion.waitInterruptible(control) : completion.wait();
        } finally {
          completion.release();
        }
      },
      (operation, args) => this.enqueueLockRelease(operation, args),
      () => this.shared.posixLockCount() > 0,
    );
    this.requests.start((index, buffer) => this.attachSegment(index, buffer));
  }
  #resolveObserved(
    key: string,
    args: unknown[],
    { entered, writer }: ResolveObservation,
  ): ResolvedPath | number {
    if (!entered()) return this.#resolveUnobserved(key, args);
    let completion: FilesystemCompletion;
    try {
      completion = this.submit("resolve", args);
    } catch (error) {
      writer.submissionFailed(
        isInstance(error, FilesystemTransportError) ? "transportError" : "submissionError",
      );
      throw error;
    }
    try {
      const resolved = observeResolveWait(completion, writer);
      return this.#cacheResolved(key, completion.epoch, resolved);
    } finally {
      completion.release();
    }
  }
  transportError() {
    return this.requests.transportError();
  }
  /** An announced segment only makes later access direct. Nothing waits for it: until it
   * arrives, and for an agent that never returns to its event loop, the owner serves those
   * pages. The connection's directory is filled too, so later forks start with the segment. */
  private attachSegment(index: number, buffer: SharedArrayBuffer): void {
    this.shared.addSegment(buffer, index);
    this.connection.segments[index - 1] ??= this.shared.segments[index]!;
  }
  async attachResidentPublication(): Promise<void> {
    await this.resident?.attach();
    if (this.connection.residentPublication?.kind === "workspace")
      await this.asyncCall("workspaceBind", [this.residentPublicationClient().session]);
  }
  private beginWorkspaceStop(): Promise<void> | undefined {
    if (this.connection.residentPublication?.kind !== "workspace") return;
    if (!this.workspaceStop) {
      this.workspaceStop = stopWorkspaceBridge(this.connection);
      void this.workspaceStop.catch(() => {});
    }
    return this.workspaceStop;
  }
  async stopResidentPublication(): Promise<void> {
    this.resident?.invalidate();
    await this.beginWorkspaceStop();
    await this.resident?.stop();
  }
  residentPublicationClient() {
    const client = this.resident?.client;
    if (!client) throw new FilesystemError(6);
    return client;
  }
  private disposed = false;
  private finishedDispose = false;
  trackDeferredWrite(completion: FilesystemCompletion, onSettled: () => void): void {
    this.requests.trackDeferredWrite(completion, onSettled);
  }
  hasDeferredWrites(): boolean {
    return this.requests.hasDeferredWrites();
  }
  settleDeferredWrites(timeoutMs?: number): Promise<boolean> {
    return this.requests.settleDeferredWrites(timeoutMs);
  }
  watchRevocation(): void {
    this.requests.watchRevocation();
  }
  watchBackendSettlement(): void {
    this.requests.watchBackendSettlement();
  }
  fork(): FilesystemConnection {
    const failure = this.transportError();
    if (failure) throw failure;
    if (this.revoked()) throw new FilesystemError(11);
    const connect = this.options.connect;
    if (!connect) throw new FilesystemError(58, "filesystem fork requires a host connector");
    this.section.enter();
    try {
      return connect(createFilesystemIdentity(this.connection));
    } finally {
      this.section.exit();
    }
  }
  /** Keep source admission held until the spawn notification has been published. */
  beginTransfer(): () => void {
    this.section.enter();
    let active = true;
    return () => {
      if (active) {
        active = false;
        this.section.exit();
      }
    };
  }
  reserve(handle: FileHandle, target: FilesystemIdentity): FilesystemReservation {
    this.section.enter();
    try {
      if (isRevoked(target)) throw new FilesystemError(11);
      this.retain(handle);
      try {
        const sourceKey = this.capabilityEntry(handle)!;
        const entries = new Int32ArrayConstructor(target.capabilities, 0, CAPABILITY_LENGTH);
        let targetKey = CAPABILITY_HEADER;
        while (
          targetKey < typedArrayLength(entries) &&
          atomicsLoad(entries, targetKey + 1) >= 0 &&
          atomicsLoad(entries, targetKey) !== handle
        )
          targetKey += CAPABILITY_WORDS;
        if (targetKey >= typedArrayLength(entries)) throw new FilesystemError(51);
        const reservation: FilesystemReservation = {
          handle,
          source: this.connection.capabilities,
          sourceKey,
          target: target.capabilities,
          targetKey,
          targetOwner: target.owner,
          state: allocateSharedControl(8),
        };
        atomicsAdd(this.capabilities, sourceKey + 2, 1);
        atomicsStore(entries, targetKey, handle);
        atomicsStore(entries, targetKey + 2, 0);
        const previous = atomicsLoad(entries, targetKey + 1);
        atomicsStore(entries, targetKey + 1, previous < 0 ? 1 : previous + 1);
        arrayAppend(target.reservations, reservation);
        return reservation;
      } finally {
        this.release(handle);
      }
    } finally {
      this.section.exit();
    }
  }
  /** Import the already-owned reference, not another retain. */
  adopt(reservation: FilesystemReservation): void {
    if (atomicsLoad(new Int32ArrayConstructor(reservation.state), 0)) return;
    mapSet(
      this.openHandles,
      reservation.handle,
      (mapGet(this.openHandles, reservation.handle) ?? 0) + 1,
    );
    mapSet(this.capabilityEntries, reservation.handle, reservation.targetKey);
  }
  releaseReservation(reservation: FilesystemReservation): void {
    this.finishReleasedReservation(reservation, releaseFilesystemReservation(reservation));
  }
  /** Drop local handle accounting after `releaseFilesystemReservation` has already run. */
  finishReleasedReservation(reservation: FilesystemReservation, released: boolean): void {
    if (released) {
      const count = mapGet(this.openHandles, reservation.handle) ?? 0;
      if (count > 1) mapSet(this.openHandles, reservation.handle, count - 1);
      else {
        mapDelete(this.openHandles, reservation.handle);
        this.io.closeHandle(reservation.handle);
      }
    }
    this.connection.port.postMessage({ trim: true });
    this.sweep();
  }
  sweep(): void {
    this.connection.port.postMessage({ sweep: true });
  }
  [localPublication](
    operation: string,
    args: readonly unknown[],
    data: Uint8Array,
    id?: MutationId,
  ): AdmissionResult {
    if (this.revoked()) throw new FilesystemError(11);
    const domain = this.shared.publication,
      connection = this.connection.publication;
    if (!domain || !connection) throw new FilesystemError(58);
    const intent = mutationIntent(operation, args);
    if (!intent) throw new FilesystemError(28);
    return domain.admit(connection.session, id ?? domain.next(connection.session), intent, data);
  }
  submit(
    operation: string,
    args: unknown[] = [],
    data: Uint8Array = new Uint8ArrayConstructor(),
    capacity = operation === "read" ||
    operation === "take" ||
    operation === "readdir" ||
    operation === "walkPage"
      ? PAGE
      : 1024,
    publication?: PublicationAdmission,
  ): FilesystemCompletion {
    const failure = this.transportError();
    if (failure) throw failure;
    if (this.revoked()) throw new FilesystemError(11);
    if (this.resident && this.connection.residentPublication?.kind !== "workspace")
      throw new FilesystemError(58, "resident grant namespace is unsupported");
    if (this.resident && !this.resident.client) throw new FilesystemError(6);
    this.checkWorkspaceBounds(args, data);
    const domain = this.shared.publication;
    const connection = this.connection.publication;
    const intent = domain ? mutationIntent(operation, args) : undefined;
    if (domain && connection && intent && !publication) {
      const admitted = domain.admit(
        connection.session,
        domain.next(connection.session),
        intent,
        data,
      );
      if (admitted.kind !== "admitted") throw new FilesystemError(29);
      publication = admitted.admission;
      data = admitted.input;
    }
    if (domain && connection && intent && publication)
      domain.verify(connection.session, publication, intent, data);
    try {
      return this.requests.submit(operation, args, data, capacity, publication, this.section);
    } catch (error) {
      if (publication && connection) domain!.cancel(connection.session, publication);
      throw error;
    }
  }
  private checkWorkspaceBounds(args: unknown[], data: Uint8Array): void {
    if (this.connection.residentPublication?.kind !== "workspace") return;
    if (mapSize(this.completions) >= 16 || data.length > PAGE || pack(args).length > 8192)
      throw new FilesystemError(6);
  }
  cancelPublication(admission: PublicationAdmission): void {
    const connection = this.connection.publication;
    if (connection) this.shared.publication!.cancel(connection.session, admission);
  }
  readiness(id: number): { kind: 3; id: number; ready: boolean } | undefined {
    return this.requests.readiness(id);
  }
  private retainLockReleaseHandle(handle: number): number | undefined {
    if (!Number.isInteger(handle) || handle < 0) return undefined;
    try {
      this.retain(handle);
      return handle;
    } catch {
      return undefined;
    }
  }
  private releaseLockReleaseHandle(retainedHandle: number | undefined): void {
    if (retainedHandle === undefined) return;
    try {
      this.release(retainedHandle);
    } catch {
      // Session already revoked or disposed; server teardown drops locks.
    }
  }
  private finishNextLockRelease(): void {
    const removed = this.pendingLockReleases.splice(0, 1);
    if (removed.length > 0) this.releaseLockReleaseHandle(removed[0]!.retainedHandle);
  }
  private enqueueLockRelease(
    operation: "lockReleaseOfd" | "lockReleasePosix",
    args: unknown[],
  ): void {
    if (this.disposed || this.revoked()) return;
    const handle = typeof args[0] === "number" ? args[0] : -1;
    const retainedHandle = this.retainLockReleaseHandle(handle);
    arrayAppend(this.pendingLockReleases, { operation, args, retainedHandle });
    this.flushPendingLockReleases();
  }
  private scheduleLockReleaseRetry(): void {
    if (this.lockReleaseTimer !== undefined || this.disposed || this.revoked()) return;
    this.lockReleaseTimer = scheduleTimeout(() => {
      this.lockReleaseTimer = undefined;
      this.flushPendingLockReleases();
    }, 1);
  }
  private clearLockReleaseQueue(): void {
    const pending = this.pendingLockReleases.splice(0);
    for (let i = 0; i < pending.length; i++)
      this.releaseLockReleaseHandle(pending[i]!.retainedHandle);
    if (this.lockReleaseTimer !== undefined) {
      cancelTimeout(this.lockReleaseTimer);
      this.lockReleaseTimer = undefined;
    }
  }
  private deliverNextLockRelease(): boolean {
    const next = this.pendingLockReleases[0]!;
    let completion: FilesystemCompletion;
    try {
      completion = this.submit(next.operation, next.args);
    } catch (error) {
      if (this.revoked() || isTerminalLockReleaseErrno(errno(error))) {
        this.finishNextLockRelease();
        return true;
      }
      this.scheduleLockReleaseRetry();
      return false;
    }
    try {
      completion.wait();
      this.finishNextLockRelease();
      return true;
    } catch (error) {
      if (this.revoked() || isTerminalLockReleaseErrno(errno(error))) {
        this.finishNextLockRelease();
        return true;
      }
      this.scheduleLockReleaseRetry();
      return false;
    } finally {
      completion.release();
    }
  }
  private flushPendingLockReleases(): void {
    if (this.flushingLockReleases || this.pendingLockReleases.length === 0) return;
    if (this.disposed || this.revoked()) {
      this.clearLockReleaseQueue();
      return;
    }
    this.flushingLockReleases = true;
    try {
      while (this.pendingLockReleases.length > 0) {
        if (this.disposed || this.revoked()) {
          this.clearLockReleaseQueue();
          return;
        }
        if (!this.deliverNextLockRelease()) return;
      }
    } finally {
      this.flushingLockReleases = false;
    }
  }
  call(operation: string, args: unknown[] = [], data?: Uint8Array): any {
    if (this.pendingLockReleases.length > 0) this.flushPendingLockReleases();
    const completion = this.submit(operation, args, data);
    try {
      return completion.wait();
    } finally {
      completion.release();
    }
  }
  async asyncCall(
    operation: string,
    args: unknown[] = [],
    data?: Uint8Array,
    publication?: PublicationAdmission,
  ): Promise<any> {
    const completion = this.submit(operation, args, data, undefined, publication);
    try {
      return await completion.value();
    } finally {
      completion.release();
    }
  }
  private readonly watchers = new SetConstructor<FilesystemWatch>();
  async watch(handle: FileHandle, options: WatchOptions = {}): Promise<FilesystemWatch> {
    if (options.signal?.aborted) throw new FilesystemError(11);
    const id: number = await this.asyncCall("watchOpen", [handle, options.recursive ?? false]);
    if (this.disposed || isRevoked(this.connection)) throw new FilesystemError(11);
    const watcher = new FilesystemWatch(this, id, options.signal, (closed) =>
      setDelete(this.watchers, closed),
    );
    if (!options.signal?.aborted) setAdd(this.watchers, watcher);
    return watcher;
  }
  private clearDisposedCaches(): void {
    setForEach(this.watchers, detachFilesystemWatch);
    this.io.clear();
    this.stats.clear();
    this.paths.clear();
    this.readdirs.clear();
    mapClear(this.openHandles);
    mapClear(this.capabilityEntries);
  }
  private finishDispose(): void {
    if (this.finishedDispose) return;
    this.finishedDispose = true;
    this.disposed = true;
    // The disposing agent is quiescent: no synchronous file operation or deferred write is active.
    reapFilesystem(this.connection);
    this.clearDisposedCaches();
    this.requests.releaseAll();
    this.sweep();
    this.connection.port.close();
  }
  dispose(): void {
    if (this.finishedDispose) return;
    this.flushPendingLockReleases();
    this.clearLockReleaseQueue();
    this.disposed = true;
    this.resident?.invalidate();
    this.beginWorkspaceStop();
    if (this.hasDeferredWrites()) {
      this.clearDisposedCaches();
      this.requests.releaseOrdinary();
      return;
    }
    this.finishDispose();
  }
  private version(): number {
    if (this.revoked()) throw new FilesystemError(11);
    return atomicsLoad(this.epoch, 0);
  }
  preopen(path: string): FileHandle {
    return this.call("preopen", [path]);
  }
  private capabilityEntry(handle: FileHandle): number | undefined {
    const cached = mapGet(this.capabilityEntries, handle);
    if (
      cached !== undefined &&
      atomicsLoad(this.capabilities, cached) === handle &&
      atomicsLoad(this.capabilities, cached + 1) >= 0
    )
      return cached;
    mapDelete(this.capabilityEntries, handle);
    for (
      let key = CAPABILITY_HEADER;
      key < typedArrayLength(this.capabilities);
      key += CAPABILITY_WORDS
    ) {
      if (
        atomicsLoad(this.capabilities, key) === handle &&
        atomicsLoad(this.capabilities, key + 1) >= 0
      )
        return key;
    }
    return undefined;
  }
  private dropReference(key: number): number {
    for (;;) {
      const count = atomicsLoad(this.capabilities, key + 1);
      if (count <= 0) return count;
      if (atomicsCompareExchange(this.capabilities, key + 1, count, count - 1) !== count) continue;
      if (
        count === 1 &&
        !this.revoked() &&
        (this.shared.isDirectDisabled() ||
          (!this.resident && this.shared.isUnlinked(atomicsLoad(this.capabilities, key))) ||
          atomicsLoad(this.capabilities, 0) > TRANSIENT_HANDLES)
      )
        this.connection.port.postMessage({ trim: true });
      return count - 1;
    }
  }
  retain(handle: FileHandle): void {
    this.section.enter();
    try {
      if (!Number.isInteger(handle) || handle < 0) throw new FilesystemError(8);
      for (;;) {
        if (this.revoked()) throw new FilesystemError(11);
        const key = this.capabilityEntry(handle);
        if (key === undefined) throw new FilesystemError(8);
        const count = atomicsLoad(this.capabilities, key + 1);
        if (count < 0 || atomicsLoad(this.capabilities, key) !== handle) continue;
        if (count === 0x7fffffff) throw new FilesystemError(33);
        if (atomicsCompareExchange(this.capabilities, key + 1, count, count + 1) !== count)
          continue;
        // An idle entry may have been evicted and reassigned between the key read and CAS.
        // Our temporary reference prevents further reuse while we validate its identity.
        if (atomicsLoad(this.capabilities, key) !== handle) {
          this.dropReference(key);
          continue;
        }
        if (this.revoked()) {
          this.dropReference(key);
          throw new FilesystemError(11);
        }
        mapSet(this.capabilityEntries, handle, key);
        mapSet(this.openHandles, handle, (mapGet(this.openHandles, handle) ?? 0) + 1);
        if (mapSize(this.capabilityEntries) > CAPABILITY_SLOTS)
          mapForEach(this.capabilityEntries, (entry, cachedHandle) => {
            if (
              !mapHas(this.openHandles, cachedHandle) &&
              (atomicsLoad(this.capabilities, entry) !== cachedHandle ||
                atomicsLoad(this.capabilities, entry + 1) < 0)
            )
              mapDelete(this.capabilityEntries, cachedHandle);
          });
        return;
      }
    } finally {
      this.section.exit();
    }
  }
  release(handle: FileHandle): void {
    try {
      this.section.enter();
    } catch (error) {
      if (
        !retiredLocalRelease(this.connection, error) &&
        (!(error instanceof FilesystemError) || error.errno !== 11)
      )
        throw error;
      mapDelete(this.openHandles, handle);
      this.io.closeHandle(handle);
      return;
    }
    try {
      const count = mapGet(this.openHandles, handle) ?? 0;
      if (!count) throw new FilesystemError(8);
      const key = mapGet(this.capabilityEntries, handle)!;
      if (count > 1) mapSet(this.openHandles, handle, count - 1);
      else {
        mapDelete(this.openHandles, handle);
        this.io.closeHandle(handle);
      }
      // Keep linked zero-reference capabilities as a bounded cache. dropReference queues any
      // needed detached-file/budget trim without waiting for a worker acknowledgment.
      this.dropReference(key);
    } finally {
      this.section.exit();
    }
  }
  /** True when the backend disables direct shared-memory file I/O (e.g. multi-tab attach). */
  get directDisabled(): boolean {
    return this.shared.isDirectDisabled();
  }
  /** Bounded regular-file RPC used by ProcessABI when direct shared-memory I/O is disabled. */
  directDisabledIO(
    operation: "read" | "write" | "append",
    handle: FileHandle,
    bytes: Uint8Array,
    offset: number,
    control: DirectDisabledIOControl,
  ): { written: number; offset: number } | number {
    return this.io.directDisabledIO(operation, handle, bytes, offset, control);
  }
  /** Nonblocking runtime_proc I/O. Never retain an iovec across an EAGAIN boundary. */
  tryRead(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    return this.io.tryRead(handle, chunks, offset);
  }
  tryWrite(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    return this.io.tryWrite(handle, chunks, offset);
  }
  tryAppend(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number {
    return this.io.tryAppend(handle, chunks);
  }
  ioReadiness(
    handle: FileHandle,
    writing: boolean,
  ): { readable: boolean; writable: boolean; hangup: boolean } {
    return this.io.ioReadiness(handle, writing);
  }
  /** True while a nonblocking filesystem preparation or staged write is still in flight. */
  ioPending(handle: FileHandle, writing: boolean): boolean {
    return this.io.ioPending(handle, writing);
  }
  resolveBorrowed(
    directory: FileHandle,
    path: string,
    followFinal = false,
  ): BorrowedResolvedPath | number {
    if (this.connection.residentPublication) return 58;
    const held: FileHandle[] = [];
    const release = () => {
      for (const handle of held.splice(0)) this.release(handle);
    };
    let completion: FilesystemCompletion | undefined;
    try {
      completion = this.submit("resolve", [directory, path, followFinal]);
      const resolved: ResolvedPath | number = completion.wait();
      if (typeof resolved === "number") return resolved;
      for (const handle of [resolved.parent, resolved.node]) {
        if (handle === undefined || held.includes(handle)) continue;
        this.retain(handle);
        held.push(handle);
      }
      return { path: Object.freeze({ ...resolved }), release };
    } catch (error) {
      release();
      return errno(error);
    } finally {
      completion?.release();
    }
  }

  resolveCooperative(
    directory: FileHandle,
    path: string,
    followFinal: boolean,
    options: CooperativeResolveOptions,
  ): CooperativePathLease | number {
    let completion: FilesystemCompletion | undefined;
    try {
      completion = this.submit("resolve", [directory, path, followFinal, options]);
      const result: unknown = completion.wait();
      if (typeof result === "number") return result;
      if (!isCooperativePath(result)) return 58;
      return retainCooperativePath(this, result);
    } catch (error) {
      return errno(error);
    } finally {
      completion?.release();
    }
  }

  resolve(
    directory: FileHandle,
    path: string,
    followFinal = false,
    rooted = false,
  ): ResolvedPath | number {
    try {
      const epoch = this.version();
      const key = `${directory}\0${Number(followFinal) | (Number(rooted) << 1)}\0${path}`;
      const cacheable =
        !this.resident && !this.shared.publication && !this.shared.isClientCacheDisabled();
      const cached = cacheable ? this.paths.get(key, epoch) : undefined;
      if (cacheable && !(epoch & 1) && cached !== undefined)
        return typeof cached === "number" ? cached : { ...cached };
      return this.#resolveCold(key, [directory, path, followFinal, rooted]);
    } catch (error) {
      return errno(error);
    }
  }
  #resolveUnobserved(key: string, args: unknown[]): ResolvedPath | number {
    const completion = this.submit("resolve", args);
    try {
      const resolved: ResolvedPath | number = completion.wait();
      return this.#cacheResolved(key, completion.epoch, resolved);
    } finally {
      completion.release();
    }
  }
  #cacheResolved(
    key: string,
    epoch: number,
    resolved: ResolvedPath | number,
  ): ResolvedPath | number {
    if (!this.shared.isClientCacheDisabled()) this.paths.set(key, resolved, epoch);
    return typeof resolved === "number" ? resolved : { ...resolved };
  }
  stat(handle: FileHandle): FileStat {
    // Keep the capability's backend pin alive while reading its shared metadata slot.
    this.retain(handle);
    try {
      const direct =
        this.resident || this.shared.isDirectDisabled()
          ? undefined
          : this.shared.stat(handle, this.revoked);
      if (direct) return direct;
      const epoch = this.version();
      const cacheable =
        !this.resident && !this.shared.publication && !this.shared.isClientCacheDisabled();
      const cached = cacheable ? this.stats.get(handle, epoch) : undefined;
      if (cacheable && !(epoch & 1) && cached) return { ...cached };
      const completion = this.submit("stat", [handle]);
      try {
        const stat = completion.wait();
        if (cacheable) this.stats.set(handle, stat, completion.epoch);
        return { ...stat };
      } finally {
        completion.release();
      }
    } finally {
      this.release(handle);
    }
  }
  permissions(handle: FileHandle) {
    const stat = this.stat(handle);
    return stat.mode === undefined ? undefined : permissionsFor(stat.kind, stat.mode);
  }
  setMode(handle: FileHandle, mode: number): number {
    try {
      return this.call("setMode", [handle, mode]);
    } catch (error) {
      return errno(error);
    }
  }
  read(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    return this.io.read(handle, chunks, offset);
  }
  write(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    return this.io.write(handle, chunks, offset);
  }
  append(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number {
    return this.io.append(handle, chunks);
  }
  resize(handle: FileHandle, size: number, truncate: boolean): number {
    return this.io.resize(handle, size, truncate);
  }
  setTimes(handle: FileHandle, atime: FileTime | null, mtime: FileTime | null): number {
    return this.io.setTimes(handle, atime, mtime);
  }
  sync(handle: FileHandle): number {
    try {
      return this.call("sync", [handle]);
    } catch (error) {
      return errno(error);
    }
  }
  walkOpen(directory: FileHandle, plan: WalkPlan): WalkCursor {
    return this.call("walkOpen", [directory, plan]);
  }
  walkPage(cursor: WalkCursor, options: WalkPageOptions): WalkPage {
    const completion = this.submit("walkPage", [cursor, options], undefined, PAGE);
    try {
      return completion.wait();
    } finally {
      completion.release();
    }
  }
  walkRelease(grants: readonly number[]): void {
    this.call("walkRelease", [grants]);
  }
  walkClose(cursor: WalkCursor): void {
    this.call("walkClose", [cursor]);
  }
  readdirPage(handle: FileHandle, cookie: bigint, byteLength: number): Uint8Array {
    checkDirectoryPage(cookie, byteLength);
    const completion = this.submit(
      "readdirPage",
      [handle, cookie, byteLength],
      undefined,
      Math.min(byteLength, PAGE),
    );
    try {
      return completion.wait();
    } finally {
      completion.release();
    }
  }
  readdir(handle: FileHandle): DirectoryEntry[] {
    const epoch = this.version();
    const cacheable =
      !this.resident && !this.shared.publication && !this.shared.isClientCacheDisabled();
    const cached = cacheable ? this.readdirs.get(handle, epoch) : undefined;
    if (cacheable && !(epoch & 1) && cached) return cached.map((entry) => ({ ...entry }));
    const completion = this.submit("readdir", [handle]);
    try {
      const entries = completion.wait() as DirectoryEntry[];
      if (cacheable) this.readdirs.set(handle, entries, completion.epoch);
      return entries.map((entry) => ({ ...entry }));
    } finally {
      completion.release();
    }
  }
  create(
    path: ResolvedPath,
    kind: "file" | "directory" | "socket",
    exclusive = true,
  ): FileHandle | { error: number } {
    try {
      return this.call("create", [path, kind, exclusive]);
    } catch (error) {
      return { error: errno(error) };
    }
  }
  symlink(path: ResolvedPath, target: string): number {
    try {
      return this.call("symlink", [path, target]);
    } catch (error) {
      return errno(error);
    }
  }
  realpath(directory: FileHandle, path: string, rooted = false): string | number {
    try {
      return this.call("realpath", [directory, path, rooted]);
    } catch (error) {
      return errno(error);
    }
  }
  probe(directory: FileHandle, paths: readonly string[], kind: ProbeKind, rooted = false): number {
    return this.call("probe", [directory, paths, kind, rooted]);
  }
  readlink(handle: FileHandle): string {
    this.retain(handle);
    try {
      const direct =
        this.resident || this.shared.isDirectDisabled()
          ? undefined
          : this.shared.stat(handle, this.revoked);
      if (direct && direct.kind !== "symlink") throw new FilesystemError(28);
      return this.call("readlink", [handle]);
    } finally {
      this.release(handle);
    }
  }
  bindSocket(
    parent: FileHandle,
    name: string,
    lease: number,
  ): import("../core/filesystem.js").SocketBinding | { error: number } {
    try {
      return this.call("bindSocket", [parent, name, lease]);
    } catch (error) {
      return { error: errno(error) };
    }
  }
  unbindSocket(
    binding: import("../core/filesystem.js").SocketBinding,
    name: string,
    lease: number,
    unlink: boolean,
  ): number {
    try {
      return this.call("unbindSocket", [binding, name, lease, unlink]);
    } catch (error) {
      return errno(error);
    }
  }
  connectSocket(directory: FileHandle, path: string): { ino: number } | { error: number } {
    try {
      return this.call("connectSocket", [directory, path]);
    } catch (error) {
      return { error: errno(error) };
    }
  }
  link(from: ResolvedPath, to: ResolvedPath): number {
    try {
      return this.call("link", [from, to]);
    } catch (error) {
      return errno(error);
    }
  }
  removePath(path: ResolvedPath, directory: boolean): number {
    try {
      return this.call("removePath", [path, directory]);
    } catch (error) {
      return errno(error);
    }
  }
  rename(from: ResolvedPath, to: ResolvedPath): number {
    try {
      return this.call("rename", [from, to]);
    } catch (error) {
      return errno(error);
    }
  }
  lookup(path: string): any {
    return this.call("lookup", [path]);
  }
  writeFile(path: string, value: string | Uint8Array, mode: WriteFileMode = false): void {
    const { append, exclusive } = resolveWriteFileMode(mode);
    this.call(
      "writeFile",
      [path, append, exclusive],
      typeof value === "string" ? new TextEncoder().encode(value) : value,
    );
  }
}
