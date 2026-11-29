import { allocateSharedControl } from "../memory/control.js";
import type { OperationWriter } from "../browser/operations/writer.js";
import type { WalkPlan, WalkCursor, WalkPage, WalkPageOptions } from "./walk.js";
import { FilesystemWatch, detachFilesystemWatch, type WatchOptions } from "./watch.js";
import { checkDirectoryPage } from "./directory-pages.js";
import { DirtyCapacityError } from "./dirty-admission.js";
import { ResidentAttachment, stopWorkspaceBridge } from "./publication-attachment.js";
import { localPublication } from "./publication-internal.js";
import { EpochCache } from "./epoch-cache.js";
import { takeResolveObservation, type ResolveObservation } from "./resolve-observation.js";
import {
  FilesystemRequestAllocator,
  FilesystemTransportError,
  FilesystemTransportSection,
  requestMemoryRetired,
  requestMemoryRetirementError,
  requestMemorySections,
  requestCells,
  requestBytes,
  requestCancelled,
  cancelRequestBuffer,
  releaseRequestBuffer,
  requestTransportError,
  closeRequestMemory,
  requestMemoryExhausted,
  REQUEST_CLIENT,
  REQUEST_INLINE_BYTES,
  REQUEST_SERVICE,
  type FilesystemRequestBuffer,
} from "./request-memory.js";
import {
  mutationIntent,
  type PublicationAdmission,
  type MutationIntent,
  type MutationId,
  type AdmissionResult,
} from "./publication.js";
import {
  fileTimeNow,
  isCooperativePath,
  isFileTime,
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
  atomicsNotify,
  atomicsWait,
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
  ArrayBufferConstructor,
  RangeErrorConstructor,
  Uint8ArrayConstructor,
  symbolIterator,
  PromiseConstructor,
  scheduleTimeout,
  cancelTimeout,
  atomicsWaitAsync,
  afterNativePromise,
  typedArraySet,
  typedArraySubarray,
  SetConstructor,
  mapClear,
  setAdd,
  setHas,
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
  HEADER,
  PAGE,
  TRANSIENT_HANDLES,
  State,
  FilesystemError,
  FilesystemSection,
  createFilesystemIdentity,
  errno,
  isRevoked,
  pack,
  reapFilesystem,
  unpack,
  wake,
  wakeTransport,
  SIGNAL_TRANSPORT,
  releaseFilesystemReservation,
  type FilesystemIdentity,
  type FilesystemReservation,
  type FilesystemConnection,
} from "./protocol.js";
import {
  MissingDataError,
  MissingSegmentError,
  SharedFilesystemState,
  fixedWriteSources,
  sharedRevoked,
} from "./shared.js";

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

/** Physical response room is at most one page; a larger result completes through overflow. */
const mathMin = Math.min;
const mathMax = Math.max;
const numberIsSafeInteger = Number.isSafeInteger;

function validateResponseCapacity(capacity: number): number {
  if (!numberIsSafeInteger(capacity) || capacity < 0) throw new FilesystemError(28);
  return capacity;
}
function privateInput(
  length: number,
  input: Uint8Array,
  data: Uint8Array,
  inputLength: number,
): ArrayBuffer {
  let payload: ArrayBuffer;
  try {
    payload = new ArrayBufferConstructor(length);
  } catch (error) {
    if (error instanceof RangeErrorConstructor) throw requestMemoryExhausted();
    throw error;
  }
  const bytes = new Uint8ArrayConstructor(payload);
  typedArraySet(bytes, input);
  typedArraySet(bytes, data, inputLength);
  return payload;
}
/** A transfer list whose conversion never reaches a guest-replaceable array iterator. */
function transferList(payload: ArrayBuffer): Transferable[] {
  let done = false;
  const iterator = {
    __proto__: null,
    next() {
      const value = done ? undefined : payload;
      const result = { __proto__: null, done, value };
      done = true;
      return result;
    },
  };
  return { __proto__: null, [symbolIterator]: () => iterator } as unknown as Transferable[];
}

type WaitCancellation = { error?: FilesystemError };
let waitForObservedResolve: (
  completion: FilesystemCompletion,
  cancellation: WaitCancellation,
) => ResolvedPath | number;

export interface DirectDisabledIOControl {
  checkFatal(): void;
  pending(): boolean;
  wait(milliseconds: number, word: Int32Array, expected: number): void;
  commitWrite?(result: { written: number; offset: number } | number): void;
  deferWrite?(completion: FilesystemCompletion): void;
}

/** Operations whose inline replies the service keeps nothing for. */
const PLAIN_REPLIES = new SetConstructor([
  "stat",
  "create",
  "write",
  "append",
  "grow",
  "resize",
  "setTimes",
  "setMode",
  "read",
  "readlink",
  "probe",
]);
export class FilesystemCompletion {
  static {
    waitForObservedResolve = (completion, cancellation) => completion.#wait(cancellation);
  }

  readonly cells: Int32Array;
  private changed: (() => void)[] = [];
  private backendWaiters: (() => void)[] = [];
  private cancellations = new SetConstructor<() => void>();
  private decoded: unknown;
  private loading?: Promise<unknown>;
  private consumed = false;
  private released = false;
  /** Whether the service may keep state for this reply until its discard. */
  retained = true;
  constructor(
    readonly id: number,
    readonly buffer: FilesystemRequestBuffer,
    private client: FilesystemClient,
    readonly publication?: PublicationAdmission,
  ) {
    this.cells = requestCells(buffer);
  }
  get ready(): boolean {
    return (
      !!this.client.transportError() ||
      isRevoked(this.client.connection) ||
      requestCancelled(this.buffer) ||
      atomicsLoad(this.cells, 0) !== State.Pending
    );
  }
  get backendSettled(): boolean {
    if (atomicsLoad(this.cells, 0) !== State.Pending) return true;
    const failure = this.client.transportError();
    if (failure?.reason === "stale") return true;
    try {
      return (
        requestMemoryRetired(this.client.connection.requests) &&
        requestMemoryRetirementError(this.client.connection.requests) === 0
      );
    } catch {
      return true;
    }
  }
  get hasBackendWaiters(): boolean {
    return this.backendWaiters.length > 0;
  }
  get epoch(): number {
    return this.cells[5]!;
  }
  notify(): void {
    const changed = this.changed;
    this.changed = [];
    for (let index = 0; index < changed.length; index++) changed[index]!();
    if (this.backendSettled && this.backendWaiters.length) {
      const waiters = this.backendWaiters;
      this.backendWaiters = [];
      for (let index = 0; index < waiters.length; index++) waiters[index]!();
    }
  }
  cancel(): void {
    if (this.publication) this.client.cancelPublication(this.publication);
    if (requestCancelled(this.buffer)) {
      this.notify();
      return;
    }
    cancelRequestBuffer(this.buffer);
    atomicsNotify(this.cells, 0);
    wake(this.client.connection);
    this.client.connection.port.postMessage({ discard: this.id });
    setForEach(this.cancellations, (cancel) => cancel());
    this.cancellations = new SetConstructor();
    this.notify();
  }
  release(): void {
    if (this.released) return;
    this.released = true;
    // Shared state can be ready before its port notification wakes value(). An unconsumed
    // release cancels that value and notifies its waiters before removing the completion.
    if (!this.consumed) this.cancel();
    else {
      // The service keeps nothing for a plain inline reply, so its discard would do nothing.
      if (this.retained || atomicsLoad(this.cells, 0) !== State.Complete)
        this.client.connection.port.postMessage({ discard: this.id });
      this.notify();
    }
    mapDelete(this.client.completions, this.id);
    releaseRequestBuffer(this.buffer, REQUEST_CLIENT);
    if (!mapSize(this.client.completions)) wake(this.client.connection);
  }
  /** Register a guest-safe callback invoked once the backend itself publishes a terminal state
   * (not early on local revocation or cancellation while the service is still executing). */
  onBackendSettled(callback: () => void): void {
    if (this.backendSettled) {
      callback();
      return;
    }
    arrayAppend(this.backendWaiters, callback);
    this.client.watchRevocation();
    this.client.watchBackendSettlement();
    if (this.backendSettled) this.notify();
  }
  /** If the service already published State.Complete, decode and return the inline result even
   * if local revocation raced after completion. Returns undefined otherwise. */
  tryConsumeCommitted(): any {
    if (this.consumed) return this.decoded;
    if (atomicsLoad(this.cells, 0) !== State.Complete) return undefined;
    const bytes = this.inlineBytes();
    this.decoded = this.decode(bytes);
    this.consumed = true;
    return this.decoded;
  }
  /** Consume a ready inline response without waiting or touching Promise globals. */
  consumeInline(): any {
    this.check();
    if (this.consumed) return this.decoded;
    const bytes = this.inlineBytes();
    this.check();
    this.decoded = this.decode(bytes);
    this.consumed = true;
    return this.decoded;
  }
  /** Release a ready result that the caller does not need, while still delivering failures.
   * This never waits, decodes bytes or requests an overflow transfer. */
  releaseReady(): void {
    if (!this.ready) throw new FilesystemError(6);
    try {
      this.check();
      this.consumed = true;
    } finally {
      this.release();
    }
  }
  /** Release a staged write after this client committed it. Committing is the only use of that
   * completion, and the discard posted here asks the owner to apply the write. */
  releaseCommitted(): void {
    this.consumed = true;
    this.release();
  }
  private check(cancellation?: WaitCancellation): void {
    const failure = this.client.transportError();
    if (failure) throw failure;
    if (
      isRevoked(this.client.connection) ||
      requestCancelled(this.buffer) ||
      this.cells[0] === State.Cancelled
    ) {
      const error = new FilesystemError(11);
      if (cancellation) cancellation.error = error;
      throw error;
    }
    if (this.cells[0] === State.Failed) throw new FilesystemError(this.cells[3]!);
  }
  private decode(bytes: Uint8Array): unknown {
    return this.cells[4] ? bytes : unpack(bytes);
  }
  private inlineBytes(): Uint8Array {
    const size = this.cells[2]!;
    const available = mathMin(size, this.buffer.length - HEADER);
    return new Uint8ArrayConstructor(typedArraySubarray(requestBytes(this.buffer), 0, available));
  }
  wait(): any {
    return this.#wait();
  }
  waitInterruptible(control?: LockWaitControl): any {
    return this.#wait(undefined, control);
  }
  private checkWaitControl(control: LockWaitControl | undefined): void {
    if (!control) return;
    try {
      control.checkActive?.();
    } catch (error) {
      this.cancel();
      throw error;
    }
    if (!control.interruptPending?.()) return;
    this.cancel();
    throw new FilesystemError(27);
  }
  private parkWait(signal: Int32Array, observed: number, control?: LockWaitControl): void {
    if (control?.wait) {
      try {
        control.wait(signal, observed, 10);
      } catch (error) {
        this.cancel();
        throw error;
      }
      return;
    }
    atomicsWait(signal, 0, observed, control?.interruptPending ? 10 : undefined);
  }
  #wait(cancellation?: WaitCancellation, control?: LockWaitControl): any {
    const signal = this.client.signal;
    while (!this.ready) {
      const observed = atomicsLoad(signal, 0);
      this.check(cancellation);
      this.checkWaitControl(control);
      if (!this.ready) this.parkWait(signal, observed, control);
    }
    this.check(cancellation);
    if (this.consumed) return this.decoded;
    const size = this.cells[2]!;
    let bytes = this.inlineBytes();
    if (this.cells[0] === State.Overflow) {
      bytes = new Uint8ArrayConstructor(size);
      for (let at = 0; at < size; at += PAGE) {
        const args = [this.id, at, PAGE];
        const part = cancellation
          ? this.#takeObserved(args, cancellation)
          : this.client.call("take", args);
        bytes.set(part, at);
      }
    }
    this.check(cancellation);
    this.decoded = this.decode(bytes);
    this.consumed = true;
    return this.decoded;
  }
  #takeObserved(args: number[], cancellation: WaitCancellation): Uint8Array {
    const part = this.client.submit("take", args);
    try {
      return part.#wait(cancellation);
    } finally {
      part.release();
    }
  }
  async value(): Promise<any> {
    if (!this.ready)
      await new Promise<void>((resolve) => {
        arrayAppend(this.changed, resolve);
        this.client.watchRevocation();
        // The response may have arrived between the check and registration.
        if (this.ready) this.notify();
      });
    this.check();
    if (this.consumed) return this.decoded;
    // All waiters consume the same overflow transfer; the final take deletes the stored bytes.
    return (this.loading ??= this.load());
  }
  private async load(): Promise<unknown> {
    const size = this.cells[2]!;
    let bytes = this.inlineBytes();
    if (this.cells[0] === State.Overflow) {
      bytes = new Uint8ArrayConstructor(size);
      for (let at = 0; at < size; at += PAGE) {
        const part = this.client.submit("take", [this.id, at, PAGE]);
        const cancel = () => part.cancel();
        setAdd(this.cancellations, cancel);
        try {
          this.check();
          bytes.set(await part.value(), at);
        } finally {
          setDelete(this.cancellations, cancel);
          part.release();
        }
      }
    }
    this.check();
    this.decoded = this.decode(bytes);
    this.consumed = true;
    return this.decoded;
  }
}
/** A write the owner is holding for this client. `bytes` is the client's own copy: a retry
 * commits the stage only when it still carries exactly these bytes for the same place. */
interface StagedPreparation {
  kind: "write";
  completion: FilesystemCompletion;
  offset: number;
  append: boolean;
  bytes: Uint8Array;
}
function chunkLength(chunks: readonly Uint8Array[]): number {
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += typedArrayLength(chunks[i]!);
  return total;
}
function copyWriteChunks(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const bytes = new Uint8ArrayConstructor(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}
function copyBoundedWriteChunks(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const limit = Math.min(length, 1024 * 1024);
  const bytes = new Uint8ArrayConstructor(limit);
  let at = 0;
  for (let i = 0; i < chunks.length && at < limit; i++) {
    const chunk = chunks[i]!;
    const count = Math.min(typedArrayLength(chunk), limit - at);
    if (count > 0) typedArraySet(bytes, typedArraySubarray(chunk, 0, count), at);
    at += count;
  }
  return bytes;
}
/** A private copy of the first bytes of a write, at most one transport page. */
function stagedBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (let i = 0; i < chunks.length; i++) length = Math.min(PAGE, length + chunks[i]!.length);
  const bytes = new Uint8ArrayConstructor(length);
  let at = 0;
  for (let i = 0; i < chunks.length && at < length; i++) {
    const chunk = chunks[i]!;
    const count = Math.min(chunk.length, length - at);
    typedArraySet(bytes, new Uint8ArrayConstructor(chunk.buffer, chunk.byteOffset, count), at);
    at += count;
  }
  return bytes;
}
function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  const length = typedArrayLength(left);
  if (length !== typedArrayLength(right)) return false;
  for (let index = 0; index < length; index++) if (left[index] !== right[index]) return false;
  return true;
}
/** Copies `bytes` into the iovecs, starting `skip` bytes into their combined range. */
function copyReadAt(chunks: readonly Uint8Array[], bytes: Uint8Array, skip: number): void {
  let source = 0;
  for (let i = 0; i < chunks.length && source < bytes.length; i++) {
    const chunk = chunks[i]!;
    const start = Math.min(skip, chunk.length);
    skip -= start;
    const count = Math.min(chunk.length - start, bytes.length - source);
    if (count > 0) typedArraySet(chunk, bytes.subarray(source, source + count), start);
    source += Math.max(0, count);
  }
}
function preparationFailed(completion: FilesystemCompletion | undefined): boolean {
  const state = completion?.cells[0];
  return state === State.Failed || state === State.Cancelled;
}
/** Blocking watch calls for a synchronous guest; each one is a service round trip. */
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

function observeResolveWait(
  completion: FilesystemCompletion,
  writer: OperationWriter,
): ResolvedPath | number {
  const cancellation: WaitCancellation = {};
  writer.begin(completion.id);
  let value: ResolvedPath | number;
  try {
    value = waitForObservedResolve(completion, cancellation);
  } catch (error) {
    if (isInstance(error, FilesystemTransportError)) writer.settle("transportError");
    else if (cancellation.error && error === cancellation.error)
      writer.settle("filesystemCancelled");
    else writer.settle("resolveError");
    throw error;
  }
  writer.settle(
    value && typeof value === "object" && typeof value.parent === "number"
      ? "completed"
      : "resolveError",
  );
  return value;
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
  private readonly requests: FilesystemRequestAllocator;
  private reads = new Map<number, { offset: number; bytes: Uint8Array; epoch: number }>();
  // A missing-path probe adds no handle, so module resolution can hold thousands of valid
  // answers within one epoch. Bound each epoch's set; the epoch itself invalidates them.
  private stats = new EpochCache<number, FileStat>(4096);
  private paths = new EpochCache<string, ResolvedPath | number>(4096);
  private readdirs = new EpochCache<number, DirectoryEntry[]>(64);
  private openHandles = new MapConstructor<number, number>();
  // Shared slots of open regular files: a live handle never changes slot, and direct I/O
  // rechecks the slot's handle under its file lock.
  private fileSlots = new MapConstructor<number, number>();
  // Preparation owns no guest buffers and never writes file bytes. Only a successful try* retry
  // commits I/O; preparation selects cold bytes or reserves write capacity.
  private ioPreparations = new MapConstructor<
    number,
    | { kind: "prepare"; completion: FilesystemCompletion }
    | {
        kind: "read";
        completion: FilesystemCompletion;
        offset: number;
        length: number;
        revision: number | undefined;
      }
  >();
  // One staged write per handle, apart from ioPreparations: a read or a readiness probe on the
  // same handle consumes or replaces those, and must never withdraw a write waiting to commit.
  private stagedWrites = new MapConstructor<number, StagedPreparation>();
  // Handles whose last immediate write had to be staged. Right after such a write commits, the
  // file waits one owner turn for its apply. The next write then stages at once, instead of
  // first asking for growth and staging on the retry after that. Only a hint: a wrong one costs
  // a stage the direct path then makes unnecessary.
  private stagedHandles = new SetConstructor<number>();
  private capabilityEntries = new MapConstructor<number, number>();
  private capabilities: Int32Array;
  private epoch: Int32Array;
  /** Shared wake counter, viewed once: a blocking wait reads it on every loop. */
  /** Word 0 of the shared signal, one word long, as poll's wake-word checks require. */
  readonly signal: Int32Array;
  private readonly transportSignal: Int32Array;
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
  private watchingRevocation = false;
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
    this.requests = new FilesystemRequestAllocator(connection.requests);
    this.capabilities = new Int32ArrayConstructor(connection.capabilities, 0, CAPABILITY_LENGTH);
    this.epoch = new Int32ArrayConstructor(connection.epoch);
    this.signal = new Int32ArrayConstructor(connection.signal, 0, 1);
    this.transportSignal = new Int32ArrayConstructor(connection.signal, SIGNAL_TRANSPORT * 4, 1);
    const revoked = sharedRevoked(connection);
    this.revoked = () => this.disposed || revoked() || !!this.transportError();
    if (connection.residentPublication)
      this.resident = new ResidentAttachment(connection.residentPublication, this.revoked);
    this.section = new FilesystemTransportSection(connection, this.requests.memory, this.revoked);
    this.shared = new SharedFilesystemState(
      connection.shared,
      connection.maxBytes,
      connection.owner,
      connection.segments,
      this.section,
      connection.publication?.buffers,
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
    connection.port.onmessage = ({ data }) => {
      if (data.segment) this.attachSegment(data.segment, data.buffer);
      else mapGet(this.completions, data.completed)?.notify();
    };
    connection.port.onmessageerror = () => {
      closeRequestMemory(this.requests.memory);
      wakeTransport(connection);
      mapForEach(this.completions, (completion) => completion.notify());
      connection.port.postMessage({ transportClosed: true });
      connection.port.close();
    };
    connection.port.start();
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
    return requestTransportError(this.requests.memory);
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
  /** A single shared-signal waiter handles service death without a port completion message.
   * Normal replies still use the port. The waiter parks on the transport word, or on word 0
   * while a deferred write waits for its backend, and is checked again on each wake; one left
   * parked after the last completion is released serves the next request.
   */
  private disposed = false;
  private finishedDispose = false;
  private deferredWriteCount = 0;
  private deferredWaiters = new SetConstructor<() => void>();
  trackDeferredWrite(completion: FilesystemCompletion, onSettled: () => void): void {
    let done = false;
    this.deferredWriteCount++;
    completion.onBackendSettled(() => {
      if (done) return;
      done = true;
      this.deferredWriteCount--;
      try {
        onSettled();
      } finally {
        if (this.deferredWriteCount === 0) {
          this.notifyDeferredWaiters();
          if (this.disposed) this.finishDispose();
        }
      }
    });
  }
  private notifyDeferredWaiters(): void {
    const waiters = this.deferredWaiters;
    this.deferredWaiters = new SetConstructor();
    setForEach(waiters, (waiter) => waiter());
  }
  hasDeferredWrites(): boolean {
    return this.deferredWriteCount > 0;
  }
  /** Wait for deferred direct-disabled writes to settle authoritatively at the backend.
   * With no timeout, waits until every deferred write settles; with a finite timeout, returns
   * true if all settled in time or false if deferred writes are still pending. */
  settleDeferredWrites(timeoutMs?: number): Promise<boolean> {
    if (this.deferredWriteCount === 0)
      return new PromiseConstructor<boolean>((resolve) => resolve(true));
    return new PromiseConstructor<boolean>((resolve) => {
      let finished = false;
      let timer: ReturnType<typeof scheduleTimeout> | undefined;
      const onSettled = () => done(true);
      const done = (settled: boolean) => {
        if (finished) return;
        finished = true;
        if (timer !== undefined) cancelTimeout(timer);
        setDelete(this.deferredWaiters, onSettled);
        resolve(settled);
      };
      if (timeoutMs !== undefined)
        timer = scheduleTimeout(() => done(false), mathMax(1, timeoutMs));
      setAdd(this.deferredWaiters, onSettled);
      if (this.deferredWriteCount === 0) done(true);
    });
  }
  private sweepRevokedCompletions(): boolean {
    let waitingBackend = false;
    mapForEach(this.completions, (completion) => {
      if (!completion.hasBackendWaiters) completion.cancel();
      else if (completion.backendSettled) completion.notify();
      else waitingBackend = true;
    });
    return waitingBackend;
  }
  private notifySettledBackendWaiters(): void {
    mapForEach(this.completions, (completion) => {
      if (completion.hasBackendWaiters && completion.backendSettled) completion.notify();
    });
  }
  watchRevocation(): void {
    if (this.watchingRevocation) return;
    this.watchingRevocation = true;
    this.monitorRevocation();
  }
  /** A deferred write needs the backend's terminal state even if its port reply is lost, and
   * that state wakes word 0 only. Move a waiter parked on the transport word over to it. */
  watchBackendSettlement(): void {
    this.backendWaiterVersion++;
    if (this.revocationWord === this.transportSignal) atomicsNotify(this.transportSignal, 0);
  }
  /** The word the monitor is parked on, or undefined while it runs or is stopped. */
  private revocationWord: Int32Array | undefined;
  /** Bumped by every backend-waiter registration. A pass that saw it change, for example a
   * settlement callback registering the next deferred write, chooses its word again. */
  private backendWaiterVersion = 0;
  private unsettledBackendWaiter(): boolean {
    let found = false;
    mapForEach(this.completions, (completion) => {
      if (completion.hasBackendWaiters && !completion.backendSettled) found = true;
    });
    return found;
  }
  /** Completions arrive as port messages, so the waiter needs only revocation, reap, retirement
   * and transport failure, which all wake SIGNAL_TRANSPORT. Two cases keep word 0: a deferred
   * write's backend settlement publishes only there, and a publication domain's stop wakes
   * nothing itself. */
  private revocationSignal(): Int32Array {
    return this.connection.publication || this.unsettledBackendWaiter()
      ? this.signal
      : this.transportSignal;
  }
  private monitorRevocation(): void {
    const stop = () => {
      this.revocationWord = undefined;
      this.watchingRevocation = false;
    };
    const step = () => {
      this.revocationWord = undefined;
      try {
        while (mapSize(this.completions)) {
          const version = this.backendWaiterVersion;
          const signal = this.revocationSignal();
          const observed = atomicsLoad(signal, 0);
          let waiting = true;
          if (this.revoked()) waiting = this.sweepRevokedCompletions();
          else this.notifySettledBackendWaiters();
          // Callbacks run above can register waiters; neither park nor stop on a stale choice.
          if (version !== this.backendWaiterVersion) continue;
          if (!waiting || !mapSize(this.completions)) break;
          const parked = atomicsWaitAsync(signal, 0, observed);
          if (parked.async) {
            this.revocationWord = signal;
            afterNativePromise(parked.value, step, stop);
            return;
          }
        }
      } catch {
        // Stop watching if the signal backing is retired or unavailable.
      }
      stop();
    };
    step();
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
        mapDelete(this.fileSlots, reservation.handle);
        this.closeIO(reservation.handle);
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
      return this.submitPrepared(operation, args, data, capacity, publication);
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
  private submitPrepared(
    operation: string,
    args: unknown[],
    data: Uint8Array,
    capacity: number,
    publication?: PublicationAdmission,
  ): FilesystemCompletion {
    // An absent admission stays absent: encoding undefined would tag the envelope and send every
    // request down the service's tagged-value decode.
    const input = pack(publication ? { operation, args, publication } : { operation, args });
    this.section.enter();
    try {
      const completion = this.postRequest(input, data, capacity, publication);
      completion.retained = this.retainsReply(operation);
      return completion;
    } finally {
      this.section.exit();
    }
  }
  /** The service keeps a reply until its discard for a resolve (its held references), a stage,
   * a walk, a watch, a workspace read and any overflowing reply. Only these operations are known
   * to keep nothing for an inline reply; the caller still checks overflow from the reply state. */
  private retainsReply(operation: string): boolean {
    return (
      !setHas(PLAIN_REPLIES, operation) ||
      this.connection.residentPublication !== undefined ||
      this.shared.publication !== undefined
    );
  }
  private postRequest(
    input: Uint8Array,
    data: Uint8Array,
    capacity: number,
    publication?: PublicationAdmission,
  ): FilesystemCompletion {
    const inputLength = typedArrayLength(input);
    const total = inputLength + typedArrayLength(data);
    const privateLength = total > REQUEST_INLINE_BYTES ? total : 0;
    const room = mathMin(validateResponseCapacity(capacity), PAGE);
    const buffer = this.requests.allocate(
      privateLength ? room : mathMax(total, room),
      privateLength,
    );
    try {
      const completion = new FilesystemCompletion(buffer.id, buffer, this, publication);
      completion.cells[1] = inputLength;
      completion.cells[2] = total - inputLength;
      const descriptor = {
        id: completion.id,
        generation: buffer.memory.generation,
        offset: buffer.offset,
        length: buffer.length,
      };
      if (!privateLength) {
        typedArraySet(requestBytes(buffer), input);
        typedArraySet(requestBytes(buffer), data, inputLength);
        mapSet(this.completions, completion.id, completion);
        this.connection.port.postMessage(descriptor);
        return completion;
      }
      const payload = privateInput(privateLength, input, data, inputLength);
      mapSet(this.completions, completion.id, completion);
      this.connection.port.postMessage({ ...descriptor, payload }, transferList(payload));
      return completion;
    } catch (error) {
      mapDelete(this.completions, buffer.id);
      releaseRequestBuffer(buffer, REQUEST_CLIENT);
      releaseRequestBuffer(buffer, REQUEST_SERVICE);
      throw error;
    }
  }

  cancelPublication(admission: PublicationAdmission): void {
    const connection = this.connection.publication;
    if (connection) this.shared.publication!.cancel(connection.session, admission);
  }
  readiness(id: number): { kind: 3; id: number; ready: boolean } | undefined {
    const completion = mapGet(this.completions, id);
    return completion && { kind: 3, id, ready: completion.ready };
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
    mapClear(this.ioPreparations);
    mapClear(this.stagedWrites);
    this.stagedHandles = new SetConstructor();
    this.reads.clear();
    this.stats.clear();
    this.paths.clear();
    this.readdirs.clear();
    mapClear(this.openHandles);
    mapClear(this.fileSlots);
    mapClear(this.capabilityEntries);
  }
  private finishDispose(): void {
    if (this.finishedDispose) return;
    this.finishedDispose = true;
    this.disposed = true;
    // The disposing agent is quiescent: no synchronous file operation or deferred write is active.
    reapFilesystem(this.connection);
    this.clearDisposedCaches();
    mapForEach(this.completions, (completion) => completion.release());
    mapClear(this.completions);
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
    if (this.deferredWriteCount > 0) {
      this.clearDisposedCaches();
      mapForEach(this.completions, (completion) => {
        if (!completion.hasBackendWaiters) completion.release();
      });
      this.watchRevocation();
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
      mapDelete(this.fileSlots, handle);
      this.closeIO(handle);
      return;
    }
    try {
      const count = mapGet(this.openHandles, handle) ?? 0;
      if (!count) throw new FilesystemError(8);
      const key = mapGet(this.capabilityEntries, handle)!;
      if (count > 1) mapSet(this.openHandles, handle, count - 1);
      else {
        mapDelete(this.openHandles, handle);
        mapDelete(this.fileSlots, handle);
        this.closeIO(handle);
      }
      // Keep linked zero-reference capabilities as a bounded cache. dropReference queues any
      // needed detached-file/budget trim without waiting for a worker acknowledgment.
      this.dropReference(key);
    } finally {
      this.section.exit();
    }
  }
  /** The shared slot of a regular file this connection holds open, or 0. */
  private directSlot(handle: FileHandle): number {
    if (this.shared.isDirectDisabled()) return 0;
    const cached = mapGet(this.fileSlots, handle);
    if (cached !== undefined) return cached;
    if (!mapHas(this.openHandles, handle)) return 0;
    const slot = this.shared.fileSlot(handle);
    if (slot) mapSet(this.fileSlots, handle, slot);
    return slot;
  }
  private directFailure(handle: FileHandle, error: unknown): number {
    if (error instanceof FilesystemError && error.errno === 8) mapDelete(this.fileSlots, handle);
    return errno(error);
  }
  private cancelIO(handle: FileHandle): void {
    const pending = mapGet(this.ioPreparations, handle);
    if (!pending) return;
    mapDelete(this.ioPreparations, handle);
    pending.completion.release();
  }
  /** The last local reference to a handle is gone: nothing prepared for it may outlive it. */
  private closeIO(handle: FileHandle): void {
    this.cancelIO(handle);
    this.cancelStage(handle);
    setDelete(this.stagedHandles, handle);
  }
  /** Withdraws an uncommitted staged write. The owner drops its copy and nothing changed. */
  private cancelStage(handle: FileHandle): void {
    const stage = mapGet(this.stagedWrites, handle);
    if (!stage) return;
    mapDelete(this.stagedWrites, handle);
    stage.completion.release();
  }
  private preparedIO(handle: FileHandle): boolean {
    const pending = mapGet(this.ioPreparations, handle);
    if (!pending) return true;
    if (pending.kind === "read") {
      this.cancelIO(handle);
      return true;
    }
    const completion = pending.completion;
    if (!completion.ready) return false;
    mapDelete(this.ioPreparations, handle);
    // Inspect shared completion state even while poll owns the worker, before the port callback
    // can run. No wait(), async continuation or overflow transfer is needed for preparation.
    completion.releaseReady();
    return true;
  }
  /** The writer's view of both preparations. False means one is still running: EAGAIN, and
   * nothing new is submitted. A staged write that finished stays for the retry to commit; one
   * that failed or was cancelled is cleared here and throws its errno once. */
  private preparedWrite(handle: FileHandle): boolean {
    if (!this.preparedIO(handle)) return false;
    const stage = mapGet(this.stagedWrites, handle);
    if (!stage) return true;
    if (!stage.completion.ready) return false;
    if (atomicsLoad(stage.completion.cells, 0) === State.Complete) return true;
    mapDelete(this.stagedWrites, handle);
    stage.completion.releaseReady();
    return true;
  }
  private submitStage(handle: FileHandle, offset: number, append: boolean, bytes: Uint8Array) {
    this.cancelStage(handle);
    const completion = this.submit("stageWrite", [handle, offset, append], bytes);
    mapSet(this.stagedWrites, handle, { kind: "write", completion, offset, append, bytes });
  }
  /** An immediate write whose target pages are in a segment this agent lacks. The first call
   * hands a private copy to the owner and returns EAGAIN with nothing changed and no iovec kept.
   * A retry that still carries the same bytes for the same place commits that stage itself, in
   * attached metadata, and returns its count. Anything else prepares again: other bytes, or a
   * commit that found the file waiting for the owner, not loaded, too small or reader-pinned. */
  private stagedIO(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    append: boolean,
    admission?: PublicationAdmission,
  ): { written: number; offset: number } | number {
    const bytes = stagedBytes(chunks);
    const stage = mapGet(this.stagedWrites, handle);
    const matches =
      stage !== undefined &&
      stage.append === append &&
      (append || stage.offset === offset) &&
      sameBytes(stage.bytes, bytes);
    const end = matches
      ? this.shared.commitStagedWrite(
          slot,
          handle,
          stage.completion.cells,
          stage.bytes,
          append,
          offset,
          this.epoch,
          this.revoked,
          this.connection.owner,
          admission,
        )
      : undefined;
    if (stage && end !== undefined) {
      mapDelete(this.stagedWrites, handle);
      stage.completion.releaseCommitted();
      return append ? { written: bytes.length, offset: end } : bytes.length;
    }
    setAdd(this.stagedHandles, handle);
    this.submitStage(handle, offset, append, bytes);
    return -6;
  }
  /** A direct immediate write found the file not resident or too small. With a staged write
   * outstanding the owner does both jobs in one preparation; otherwise capacity is reserved. */
  private prepareWriteIO(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    append: boolean,
    size: number,
  ): number {
    if (mapHas(this.stagedWrites, handle) || setHas(this.stagedHandles, handle))
      this.submitStage(handle, offset, append, stagedBytes(chunks));
    else this.prepareIO(handle, { kind: "grow", size });
    return -6;
  }
  /** A direct immediate write was accepted, so a stage for this handle is no longer needed. */
  private wroteDirectly(handle: FileHandle): void {
    this.cancelStage(handle);
    setDelete(this.stagedHandles, handle);
  }
  /** EAGAIN keeps a staged write for the next retry. Any other failure withdraws it. */
  private immediateFailure(handle: FileHandle, error: unknown): number {
    const code = this.directFailure(handle, error);
    if (code !== 6) this.cancelStage(handle);
    return code;
  }
  private prepareIO(handle: FileHandle, intent: { kind: "grow"; size: number }): void {
    if (mapHas(this.ioPreparations, handle)) return;
    const completion = this.submit("grow", [handle, intent.size]);
    mapSet(this.ioPreparations, handle, { kind: "prepare", completion });
  }
  private prepareReadIO(handle: FileHandle, offset: number, length: number): void {
    if (mapHas(this.ioPreparations, handle)) return;
    const revision = this.shared.revision(handle, true, this.revoked, this.connection.owner);
    const completion = this.submit("read", [handle, Math.min(PAGE, length), offset]);
    mapSet(this.ioPreparations, handle, {
      kind: "read",
      completion,
      offset,
      length: Math.min(PAGE, length),
      revision,
    });
  }
  private preparedRead(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
  ): number | undefined {
    const pending = mapGet(this.ioPreparations, handle);
    if (pending?.kind !== "read") return;
    const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    if (pending.offset !== offset || pending.length < Math.min(PAGE, length)) {
      this.cancelIO(handle);
      return;
    }
    const completion = pending.completion;
    // While the reply is outstanding this touches no shared state. Sampling the revision enters
    // a counted section, and leaving one bumps the very signal an event-loop caller awaits: it
    // would wake at once, retry, and never let the reply be delivered.
    if (!completion.ready) return -6;
    if (
      pending.revision !== this.shared.revision(handle, true, this.revoked, this.connection.owner)
    ) {
      this.cancelIO(handle);
      return;
    }
    mapDelete(this.ioPreparations, handle);
    try {
      const count = completion.cells[2]!;
      if (completion.cells[0] !== State.Complete || !completion.cells[4] || count > pending.length)
        throw new FilesystemError(29);
      const bytes: Uint8Array = completion.wait();
      return this.copyReadResult(chunks, bytes.subarray(0, Math.min(count, length)));
    } finally {
      completion.release();
    }
  }
  private copyReadResult(chunks: readonly Uint8Array[], bytes: Uint8Array): number {
    let at = 0;
    const total = typedArrayLength(bytes);
    for (let i = 0; i < chunks.length && at < total; i++) {
      const chunk = chunks[i]!;
      const count = Math.min(typedArrayLength(chunk), total - at);
      if (count <= 0) continue;
      typedArraySet(chunk, typedArraySubarray(bytes, at, at + count));
      at += count;
    }
    return at;
  }
  /** Blocking read of bytes this agent cannot reach, in owner requests of one transport page.
   * The file's revision only moves forward, so a reply taken between two equal samples is that
   * revision's content. Only such a reply is copied out, which makes the returned prefix one
   * revision's bytes:
   * - a change before any progress asks again, so a race is never reported as end of file;
   * - a change or an error after progress returns the bytes already delivered;
   * - an error before progress returns that errno with every destination unchanged;
   * - a reply shorter than its request is the end of the file. */
  private readThroughOwner(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
  ): number {
    let wanted = 0;
    for (let i = 0; i < chunks.length; i++) wanted += chunks[i]!.length;
    let delivered = 0;
    try {
      let revision = this.shared.revision(handle, false, this.revoked, this.connection.owner);
      while (delivered < wanted) {
        const requested = Math.min(PAGE, wanted - delivered);
        const bytes: Uint8Array = this.call("read", [handle, requested, offset + delivered]);
        const current = this.shared.revision(handle, false, this.revoked, this.connection.owner);
        if (current !== revision && delivered) return delivered;
        if (current !== revision) {
          revision = current;
          continue;
        }
        copyReadAt(chunks, bytes, delivered);
        delivered += bytes.length;
        if (bytes.length < requested) return delivered;
      }
      return delivered;
    } catch (error) {
      return delivered || -errno(error);
    }
  }
  /** A file whose bytes are not resident: one bounded owner read, under one file lock at the
   * owner. A cold file is read as a range and is not loaded whole, so this stays a short read. */
  private readUnloaded(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    try {
      const requested = chunkLength(chunks);
      const bytes: Uint8Array = this.call("read", [handle, Math.min(PAGE, requested), offset]);
      return this.copyReadResult(chunks, bytes);
    } catch (failure) {
      return -errno(failure);
    }
  }
  private residentIO<T>(action: () => T): T | number {
    try {
      this.section.enter();
    } catch (error) {
      return -errno(error);
    }
    try {
      return action();
    } catch (error) {
      return -errno(error);
    } finally {
      this.section.exit();
    }
  }
  /** True when the backend disables direct shared-memory file I/O (e.g. multi-tab attach). */
  get directDisabled(): boolean {
    return this.shared.isDirectDisabled();
  }
  private submitDirectDisabledIO(
    operation: "read" | "write" | "append",
    handle: FileHandle,
    bytes: Uint8Array,
    offset: number,
    count: number,
  ): FilesystemCompletion {
    if (operation === "read") return this.submit("read", [handle, count, offset]);
    if (operation === "append")
      return this.submit("append", [handle], typedArraySubarray(bytes, 0, count));
    return this.submit("write", [handle, offset], typedArraySubarray(bytes, 0, count));
  }
  /** Bounded (<= PAGE) regular-file RPC used by ProcessABI when direct shared-memory I/O is
   * disabled. Yields immediately on pending signals before dispatch, interrupts in-flight reads on
   * handled signals, and checks fatal liveness on every wait slice. */
  directDisabledIO(
    operation: "read" | "write" | "append",
    handle: FileHandle,
    bytes: Uint8Array,
    offset: number,
    control: DirectDisabledIOControl,
  ): { written: number; offset: number } | number {
    if (operation !== "append" && (!numberIsSafeInteger(offset) || offset < 0)) return -28;
    control.checkFatal();
    if (control.pending()) return -6;
    const count = mathMin(PAGE, typedArrayLength(bytes));
    if (count === 0) return operation === "append" ? { written: 0, offset } : 0;
    const completion = this.submitDirectDisabledIO(operation, handle, bytes, offset, count);
    let handedOff = false;
    try {
      while (!completion.ready) {
        const observed = atomicsLoad(this.signal, 0);
        if (operation !== "read" && atomicsLoad(completion.cells, 0) === State.Complete) break;
        control.checkFatal();
        if (operation === "read" && control.pending()) {
          completion.cancel();
          return -6;
        }
        if (completion.ready) break;
        control.wait(10, this.signal, observed);
      }
      if (operation === "read") {
        control.checkFatal();
        const data = completion.consumeInline() as Uint8Array;
        typedArraySet(bytes, data, 0);
        return typedArrayLength(data);
      }
      const committed = completion.tryConsumeCommitted();
      if (committed !== undefined) return committed as { written: number; offset: number } | number;
      return completion.consumeInline() as { written: number; offset: number } | number;
    } catch (error) {
      if (operation !== "read") {
        const committed = completion.tryConsumeCommitted();
        if (committed !== undefined) {
          control.commitWrite?.(committed as { written: number; offset: number } | number);
        } else if (control.deferWrite) {
          handedOff = true;
          control.deferWrite(completion);
        }
      }
      if (isInstance(error, FilesystemError)) {
        control.checkFatal();
        return -error.errno;
      }
      throw error;
    } finally {
      if (!handedOff) completion.release();
    }
  }
  /** Nonblocking runtime_proc I/O. Never retain an iovec across an EAGAIN boundary. */
  tryRead(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    if (this.shared.isDirectDisabled()) return -58;
    if (this.resident)
      return this.residentIO(() => this.resident?.client?.tryRead(handle, chunks, offset) ?? -6);
    if (!Number.isSafeInteger(offset) || offset < 0) return -28;
    try {
      const prepared = this.preparedRead(handle, chunks, offset);
      if (prepared !== undefined) return prepared;
      if (!this.preparedIO(handle)) return -6;
      const slot = this.directSlot(handle);
      if (!slot) return -8;
      return this.shared.directRead(
        slot,
        handle,
        chunks,
        offset,
        this.revoked,
        this.connection.owner,
        true,
      );
    } catch (error) {
      if (error instanceof MissingDataError || error instanceof MissingSegmentError) {
        try {
          this.prepareReadIO(
            handle,
            offset,
            chunks.reduce((sum, chunk) => sum + chunk.length, 0),
          );
          return -6;
        } catch (failure) {
          return -errno(failure);
        }
      }
      return -this.directFailure(handle, error);
    }
  }
  tryWrite(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    if (this.shared.isDirectDisabled()) return -58;
    if (this.resident)
      return this.residentIO(() => this.resident?.client?.tryWrite(handle, chunks, offset) ?? -6);
    if (this.shared.publication) return this.publishedWrite(handle, chunks, offset, true);
    if (!Number.isSafeInteger(offset) || offset < 0) return -28;
    try {
      if (!this.preparedWrite(handle)) return -6;
      const slot = this.directSlot(handle);
      if (!slot) return -8;
      chunks = fixedWriteSources(chunks);
      const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
      const written = this.immediateWrite(slot, handle, chunks, offset, total);
      if (written === "missing")
        return this.stagedIO(slot, handle, chunks, offset, false) as number;
      if (written === undefined)
        return this.prepareWriteIO(handle, chunks, offset, false, offset + total);
      // The segment arrived in the meantime, so a stage for this write is no longer needed.
      this.wroteDirectly(handle);
      return written;
    } catch (error) {
      return -this.immediateFailure(handle, error);
    }
  }
  /** The direct attempt of an immediate write. "missing" means a target page is in a segment
   * this agent lacks and nothing changed; undefined asks for the owner, as directWrite does. */
  private immediateWrite(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    total: number,
  ): number | undefined | "missing" {
    try {
      return this.shared.directWrite(
        slot,
        handle,
        chunks,
        offset,
        total,
        this.epoch,
        this.revoked,
        this.connection.owner,
        true,
      );
    } catch (error) {
      if (error instanceof MissingSegmentError) return "missing";
      throw error;
    }
  }
  tryAppend(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number {
    if (this.shared.isDirectDisabled()) return -58;
    if (this.resident)
      return this.residentIO(() => this.resident?.client?.tryAppend(handle, chunks) ?? -6);
    if (this.shared.publication) return this.publishedAppend(handle, chunks, true);
    try {
      if (!this.preparedWrite(handle)) return -6;
      const slot = this.directSlot(handle);
      if (!slot) return -8;
      chunks = fixedWriteSources(chunks);
      const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
      const result = this.immediateAppend(slot, handle, chunks, total);
      if (result === "missing") return this.stagedIO(slot, handle, chunks, 0, true);
      if (typeof result === "number") return this.prepareWriteIO(handle, chunks, 0, true, result);
      this.wroteDirectly(handle);
      return result;
    } catch (error) {
      return -this.immediateFailure(handle, error);
    }
  }
  private immediateAppend(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    total: number,
  ): { written: number; offset: number } | number | "missing" {
    try {
      return this.shared.directAppend(
        slot,
        handle,
        chunks,
        total,
        this.epoch,
        this.revoked,
        this.connection.owner,
        true,
      );
    } catch (error) {
      if (error instanceof MissingSegmentError) return "missing";
      throw error;
    }
  }
  private publicationInput(chunks: readonly Uint8Array[], bound: number): Uint8Array {
    chunks = fixedWriteSources(chunks);
    let length = 0;
    for (const chunk of chunks) length = Math.min(bound, length + chunk.length);
    const bytes = new Uint8ArrayConstructor(length);
    let at = 0;
    for (const chunk of chunks) {
      const count = Math.min(chunk.length, length - at);
      if (!count) break;
      typedArraySet(bytes, new Uint8ArrayConstructor(chunk.buffer, chunk.byteOffset, count), at);
      at += count;
    }
    return bytes;
  }
  private publishedAppend(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    nonblocking: boolean,
  ): { written: number; offset: number } | number {
    const result = this.publicationIO(handle, chunks, 0, true, nonblocking);
    return result;
  }
  private publishedWrite(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    nonblocking: boolean,
  ): number {
    const result = this.publicationIO(handle, chunks, offset, false, nonblocking);
    return typeof result === "number" ? result : result.written;
  }
  private publicationIO(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    append: boolean,
    nonblocking: boolean,
  ): { written: number; offset: number } | number {
    const domain = this.shared.publication!,
      connection = this.connection.publication!;
    let admission: PublicationAdmission | undefined;
    try {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new FilesystemError(28);
      if (nonblocking && !this.preparedWrite(handle)) return -6;
      const slot = this.directSlot(handle);
      if (!slot && nonblocking) return -8;
      // The admission covers exactly the bytes that commit. A retry of a staged write commits
      // the staged prefix, so it admits no more than that.
      const staged = nonblocking && mapHas(this.stagedWrites, handle);
      const bytes = this.publicationInput(
        chunks,
        staged ? Math.min(PAGE, domain.limits.inputBytes) : domain.limits.inputBytes,
      );
      const intent = append
        ? ({ kind: "append", handle } as const)
        : ({ kind: "write", handle, offset } as const);
      const admitted = domain.admit(
        connection.session,
        domain.next(connection.session),
        intent,
        bytes,
      );
      if (admitted.kind !== "admitted") throw new FilesystemError(29);
      admission = admitted.admission;
      return this.executePublicationIO(
        slot,
        handle,
        admitted.input,
        offset,
        append,
        nonblocking,
        admission,
      );
    } catch (error) {
      return -(nonblocking
        ? this.immediateFailure(handle, error)
        : this.directFailure(handle, error));
    } finally {
      if (admission) domain.cancel(connection.session, admission);
    }
  }
  private executePublicationIO(
    slot: number,
    handle: FileHandle,
    input: Uint8Array,
    offset: number,
    append: boolean,
    nonblocking: boolean,
    admission: PublicationAdmission,
  ): { written: number; offset: number } | number {
    if (!slot) return this.publicationFallback(handle, input, offset, append, admission);
    for (;;) {
      const result = this.blockingPublicationAttempt(
        slot,
        handle,
        input,
        offset,
        append,
        nonblocking,
        admission,
      );
      if (result === "missing")
        return this.stagedIO(slot, handle, [input], offset, append, admission);
      if (typeof result !== "number" || result >= 0) {
        if (nonblocking) this.wroteDirectly(handle);
        return result;
      }
      const size = -result;
      if (nonblocking) return this.prepareWriteIO(handle, [input], offset, append, size);
      this.call("grow", [handle, size]);
    }
  }
  private blockingPublicationAttempt(
    slot: number,
    handle: FileHandle,
    input: Uint8Array,
    offset: number,
    append: boolean,
    nonblocking: boolean,
    admission: PublicationAdmission,
  ): { written: number; offset: number } | number | "missing" {
    try {
      return this.attemptPublicationIO(slot, handle, input, offset, append, nonblocking, admission);
    } catch (error) {
      // An immediate caller never waits for the owner here: it stages the write instead.
      if (nonblocking && error instanceof MissingSegmentError) return "missing";
      if (!(error instanceof DirtyCapacityError) || error.permanent || nonblocking) throw error;
      return this.publicationFallback(handle, input, offset, append, admission);
    }
  }
  private attemptPublicationIO(
    slot: number,
    handle: FileHandle,
    input: Uint8Array,
    offset: number,
    append: boolean,
    nonblocking: boolean,
    admission: PublicationAdmission,
  ): { written: number; offset: number } | number {
    try {
      if (append) {
        const result = this.shared.directAppend(
          slot,
          handle,
          [input],
          input.length,
          this.epoch,
          this.revoked,
          this.connection.owner,
          nonblocking,
          admission,
        );
        return typeof result === "number" ? -result : result;
      }
      const result = this.shared.directWrite(
        slot,
        handle,
        [input],
        offset,
        input.length,
        this.epoch,
        this.revoked,
        this.connection.owner,
        nonblocking,
        admission,
      );
      return result === undefined ? -Math.max(1, offset + input.length) : result;
    } catch (error) {
      if (!(error instanceof MissingSegmentError) || nonblocking) throw error;
      return this.publicationFallback(handle, input, offset, append, admission);
    }
  }
  private publicationFallback(
    handle: FileHandle,
    input: Uint8Array,
    offset: number,
    append: boolean,
    admission: PublicationAdmission,
  ): { written: number; offset: number } | number {
    const completion = this.submit(
      append ? "append" : "write",
      append ? [handle] : [handle, offset],
      input,
      1024,
      admission,
    );
    try {
      return completion.wait();
    } finally {
      completion.release();
    }
  }
  ioReadiness(
    handle: FileHandle,
    writing: boolean,
  ): { readable: boolean; writable: boolean; hangup: boolean } {
    const pending = mapGet(this.ioPreparations, handle);
    // Only a writer waits for a staged write. A reader of the same handle never sees it.
    const stage = writing ? mapGet(this.stagedWrites, handle) : undefined;
    // A failed preparation is ready too: retrying the syscall delivers its errno, rather than
    // leaving poll asleep forever. Preserve that completion until the syscall consumes it.
    if (this.revoked()) return { readable: true, writable: true, hangup: true };
    if (this.shared.isDirectDisabled())
      return { readable: !writing, writable: writing, hangup: false };
    if (pending?.kind === "read")
      return { readable: pending.completion.ready, writable: false, hangup: false };
    if ((pending && !pending.completion.ready) || (stage && !stage.completion.ready))
      return { readable: false, writable: false, hangup: false };
    if (preparationFailed(pending?.completion) || preparationFailed(stage?.completion))
      return { readable: true, writable: true, hangup: false };
    try {
      if (!this.preparedIO(handle)) return { readable: false, writable: false, hangup: false };
      const slot = this.directSlot(handle);
      if (!slot) return { readable: true, writable: true, hangup: false };
      const ready = this.shared.directReadiness(
        slot,
        handle,
        writing,
        this.revoked,
        this.connection.owner,
      );
      // A finished staged write is consumed by its retry, which also prepares again when the
      // file is not resident. Report it writable unless a lock is busy right now.
      if (stage) return { readable: false, writable: ready !== false, hangup: false };
      // Cold polling selects a bounded range. Only the next syscall consumes its bytes.
      if (ready === undefined && writing) this.prepareIO(handle, { kind: "grow", size: 0 });
      if (ready === undefined && !writing) this.prepareReadIO(handle, 0, PAGE);
      return {
        readable: !writing && ready === true,
        writable: writing && ready === true,
        hangup: false,
      };
    } catch {
      return { readable: true, writable: true, hangup: false };
    }
  }
  /** True while a nonblocking filesystem preparation or staged write is still in flight. */
  ioPending(handle: FileHandle, writing: boolean): boolean {
    if (this.shared.isDirectDisabled()) return false;
    const preparation = mapGet(this.ioPreparations, handle);
    if (preparation && !preparation.completion.ready)
      return preparation.kind === "read" ? !writing : true;
    if (!writing) return false;
    const stage = mapGet(this.stagedWrites, handle);
    return stage !== undefined && !stage.completion.ready;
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
  private cachedRead(handle: FileHandle, position: number) {
    const epoch = this.version();
    const cacheable =
      !this.resident && !this.shared.publication && !this.shared.isClientCacheDisabled();
    let cached = cacheable ? this.reads.get(handle) : undefined;
    if (
      !cacheable ||
      epoch & 1 ||
      cached?.epoch !== epoch ||
      position < cached.offset ||
      position >= cached.offset + cached.bytes.length
    ) {
      const completion = this.submit("read", [handle, PAGE, position]);
      try {
        cached = { offset: position, bytes: completion.wait(), epoch: completion.epoch };
        if (!cacheable) return cached;
        if (this.reads.size >= 16) this.reads.clear();
        this.reads.set(handle, cached);
      } finally {
        completion.release();
      }
    }
    return cached;
  }
  private workspaceRead(handle: number, chunks: readonly Uint8Array[], offset: number): number {
    try {
      let requested = 0;
      for (const chunk of chunks) requested += chunk.length;
      if (requested > PAGE) throw new FilesystemError(6);
      const bytes: Uint8Array = this.call("read", [handle, requested, offset]);
      let at = 0;
      for (const chunk of chunks) {
        const count = Math.min(chunk.length, bytes.length - at);
        if (count > 0) typedArraySet(chunk, bytes.subarray(at, at + count));
        at += count;
      }
      return bytes.length;
    } catch (error) {
      return -errno(error);
    }
  }
  private workspaceWrite(
    handle: number,
    chunks: readonly Uint8Array[],
    offset: number,
    append: false,
  ): number;
  private workspaceWrite(
    handle: number,
    chunks: readonly Uint8Array[],
    offset: number,
    append: true,
  ): number | { written: number; offset: number };
  private workspaceWrite(
    handle: number,
    chunks: readonly Uint8Array[],
    offset: number,
    append: boolean,
  ): number | { written: number; offset: number } {
    try {
      chunks = fixedWriteSources(chunks);
      let length = 0;
      for (const chunk of chunks) length += typedArrayLength(chunk);
      if (length > PAGE) throw new FilesystemError(6);
      const bytes = new Uint8ArrayConstructor(length);
      let at = 0;
      for (const chunk of chunks) {
        typedArraySet(bytes, chunk, at);
        at += typedArrayLength(chunk);
      }
      return this.call(append ? "append" : "write", append ? [handle] : [handle, offset], bytes);
    } catch (error) {
      return -errno(error);
    }
  }
  read(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    if (this.connection.residentPublication?.kind === "file")
      return this.tryRead(handle, chunks, offset);
    if (this.resident) return this.workspaceRead(handle, chunks, offset);
    if (!Number.isSafeInteger(offset) || offset < 0) return -28; // EINVAL: positions are never negative.
    if (this.shared.isDirectDisabled()) return this.readUnloaded(handle, chunks, offset);
    const slot = this.directSlot(handle);
    if (slot) {
      try {
        return this.shared.directRead(
          slot,
          handle,
          chunks,
          offset,
          this.revoked,
          this.connection.owner,
        );
      } catch (error) {
        // Either way the direct read refused before it changed any destination byte.
        if (error instanceof MissingSegmentError)
          return this.readThroughOwner(handle, chunks, offset);
        if (!(error instanceof MissingDataError)) return -this.directFailure(handle, error);
        return this.readUnloaded(handle, chunks, offset);
      }
    }
    const progress = { total: 0 };
    try {
      for (const chunk of chunks) {
        if (this.readCachedChunk(handle, chunk, offset, progress)) break;
      }
      return progress.total;
    } catch (error) {
      return progress.total || -errno(error);
    }
  }
  private readCachedChunk(
    handle: FileHandle,
    chunk: Uint8Array,
    offset: number,
    progress: { total: number },
  ): boolean {
    let at = 0;
    while (at < chunk.length) {
      const position = offset + progress.total;
      const cached = this.cachedRead(handle, position);
      const start = position - cached.offset;
      const count = Math.min(chunk.length - at, cached.bytes.length - start);
      if (this.version() !== cached.epoch) continue;
      chunk.set(cached.bytes.subarray(start, start + count), at);
      at += count;
      progress.total += count;
      if (!count || (cached.bytes.length < PAGE && start + count === cached.bytes.length))
        return true;
    }
    return false;
  }
  write(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    if (this.connection.residentPublication?.kind === "file")
      return this.tryWrite(handle, chunks, offset);
    if (this.resident) return this.workspaceWrite(handle, chunks, offset, false);
    if (this.shared.publication) return this.publishedWrite(handle, chunks, offset, false);
    if (!Number.isSafeInteger(offset) || offset < 0) return -28; // EINVAL: positions are never negative.
    chunks = fixedWriteSources(chunks);
    if (this.shared.isDirectDisabled()) {
      try {
        const data = copyBoundedWriteChunks(chunks, chunkLength(chunks));
        return this.call("write", [handle, offset], data);
      } catch (error) {
        return -errno(error);
      }
    }
    const slot = this.directSlot(handle);
    if (slot) return this.writeToSlot(slot, handle, chunks, offset);
    let total = 0;
    try {
      for (const chunk of chunks)
        for (let at = 0; at < chunk.length; at += PAGE)
          total += this.call("write", [handle, offset + total], chunk.subarray(at, at + PAGE));
      return total;
    } catch (error) {
      return total || -errno(error);
    }
  }
  private writeToSlot(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
  ): number {
    let total = 0;
    for (let i = 0; i < chunks.length; i++) total += chunks[i]!.length;
    try {
      if (!total) {
        if (this.revoked()) throw new FilesystemError(11);
        return 0;
      }
      return this.blockingDirectWrite(slot, handle, chunks, offset, total);
    } catch (error) {
      if (!(error instanceof MissingSegmentError)) return -this.directFailure(handle, error);
      try {
        const data = copyWriteChunks(chunks, total);
        return this.call("write", [handle, offset], data);
      } catch (failure) {
        return -errno(failure);
      }
    }
  }
  private blockingDirectWrite(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    total: number,
  ): number {
    for (;;) {
      // Capacity is rechecked under the file lock. A truncate can reclaim pages between
      // retries, so grow only after both locks exit.
      let written: number | undefined;
      const changed = this.shared.dirtyAdmission.change;
      try {
        written = this.shared.directWrite(
          slot,
          handle,
          chunks,
          offset,
          total,
          this.epoch,
          this.revoked,
          this.connection.owner,
        );
      } catch (error) {
        if (!(error instanceof DirtyCapacityError) || error.permanent) throw error;
        this.call("dirtyWait", [handle, changed]);
        continue;
      }
      if (written !== undefined) return written;
      this.call("grow", [handle, offset + total]);
    }
  }
  append(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number {
    if (this.connection.residentPublication?.kind === "file") return this.tryAppend(handle, chunks);
    if (this.resident) return this.workspaceWrite(handle, chunks, 0, true);
    if (this.shared.publication) return this.publishedAppend(handle, chunks, false);
    chunks = fixedWriteSources(chunks);
    let total = 0;
    for (let i = 0; i < chunks.length; i++) total += chunks[i]!.length;
    if (this.shared.isDirectDisabled()) {
      try {
        const data = copyBoundedWriteChunks(chunks, total);
        return this.call("append", [handle], data);
      } catch (error) {
        return -errno(error);
      }
    }
    const fallback = () => {
      const data = copyWriteChunks(chunks, total);
      return this.call("append", [handle], data);
    };
    const slot = this.directSlot(handle);
    try {
      if (!slot) return fallback();
      return this.blockingDirectAppend(slot, handle, chunks, total);
    } catch (error) {
      if (error instanceof MissingSegmentError) {
        try {
          return fallback();
        } catch (failure) {
          return -errno(failure);
        }
      }
      return -this.directFailure(handle, error);
    }
  }
  private blockingDirectAppend(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    total: number,
  ): { written: number; offset: number } {
    for (;;) {
      let result: ReturnType<SharedFilesystemState["directAppend"]>;
      const changed = this.shared.dirtyAdmission.change;
      try {
        result = this.shared.directAppend(
          slot,
          handle,
          chunks,
          total,
          this.epoch,
          this.revoked,
          this.connection.owner,
        );
      } catch (error) {
        if (!(error instanceof DirtyCapacityError) || error.permanent) throw error;
        this.call("dirtyWait", [handle, changed]);
        continue;
      }
      if (typeof result !== "number") return result;
      this.call("grow", [handle, result]);
    }
  }
  private publishedMetadata(
    intent: Extract<MutationIntent, { kind: "resize" | "setTimes" }>,
  ): number {
    const domain = this.shared.publication!,
      session = this.connection.publication!.session;
    let admission: PublicationAdmission | undefined;
    try {
      if (intent.kind === "resize" && (!Number.isSafeInteger(intent.size) || intent.size < 0))
        throw new FilesystemError(28);
      const input = new Uint8ArrayConstructor();
      const admitted = domain.admit(session, domain.next(session), intent, input);
      if (admitted.kind !== "admitted") throw new FilesystemError(29);
      admission = admitted.admission;
      const result = this.attemptMetadata(intent, admission);
      if (result !== undefined) return result;
      const args =
        intent.kind === "resize"
          ? [intent.handle, intent.size, intent.truncate]
          : [intent.handle, intent.atime, intent.mtime];
      const completion = this.submit(intent.kind, args, input, 1024, admission);
      try {
        return completion.wait();
      } finally {
        completion.release();
      }
    } catch (error) {
      return errno(error);
    } finally {
      if (admission) domain.cancel(session, admission);
    }
  }
  private attemptMetadata(
    intent: Extract<MutationIntent, { kind: "resize" | "setTimes" }>,
    admission: PublicationAdmission,
  ): number | undefined {
    if (!mapHas(this.openHandles, intent.handle) || !this.shared.hasFile(intent.handle))
      return undefined;
    try {
      return this.shared.mutate(
        this.epoch,
        this.revoked,
        () => {
          if (intent.kind === "setTimes")
            return this.shared.setTimes(
              intent.handle,
              intent.atime,
              intent.mtime,
              fileTimeNow(),
              this.revoked,
              this.connection.owner,
              admission,
            );
          const info = this.shared.info(intent.handle, this.revoked);
          if (!info) throw new FilesystemError(8);
          if ((intent.truncate && intent.size < info.size) || intent.size > info.capacity)
            return undefined;
          return this.shared.resize(
            intent.handle,
            intent.size,
            intent.truncate,
            this.revoked,
            this.connection.owner,
            admission,
          );
        },
        this.connection.owner,
      );
    } catch (error) {
      if (
        error instanceof MissingSegmentError ||
        error instanceof MissingDataError ||
        error instanceof DirtyCapacityError
      )
        return undefined;
      throw error;
    }
  }
  private callMetadata(operation: "resize" | "setTimes", args: unknown[]): number {
    try {
      return this.call(operation, args);
    } catch (error) {
      return errno(error);
    }
  }
  resize(handle: FileHandle, size: number, truncate: boolean): number {
    if (this.shared.publication)
      return this.publishedMetadata({ kind: "resize", handle, size, truncate });
    if (
      !this.shared.publication &&
      !this.shared.isDirectDisabled() &&
      mapHas(this.openHandles, handle) &&
      this.shared.hasFile(handle)
    ) {
      try {
        const result = this.shared.mutate(
          this.epoch,
          this.revoked,
          () => {
            const info = this.shared.info(handle, this.revoked);
            if (!info) throw new FilesystemError(8);
            if (info.mode !== undefined && !(info.mode & 0o200)) throw new FilesystemError(2);
            // Recheck under the global lock: an append may have turned this into a shrink,
            // or a service shrink may have reclaimed the capacity sampled by the caller.
            if ((truncate && size < info.size) || size > info.capacity) return undefined;
            return this.shared.resize(handle, size, truncate, this.revoked, this.connection.owner);
          },
          this.connection.owner,
        );
        return result === undefined ? this.call("resize", [handle, size, truncate]) : result;
      } catch (error) {
        if (
          error instanceof DirtyCapacityError ||
          error instanceof MissingSegmentError ||
          error instanceof MissingDataError
        )
          return this.callMetadata("resize", [handle, size, truncate]);
        return errno(error);
      }
    }
    return this.callMetadata("resize", [handle, size, truncate]);
  }
  setTimes(handle: FileHandle, atime: FileTime | null, mtime: FileTime | null): number {
    if ((atime !== null && !isFileTime(atime)) || (mtime !== null && !isFileTime(mtime))) return 28;
    if (this.shared.publication)
      return this.publishedMetadata({ kind: "setTimes", handle, atime, mtime });
    if (
      !this.shared.publication &&
      !this.shared.isDirectDisabled() &&
      mapHas(this.openHandles, handle) &&
      this.shared.hasFile(handle)
    ) {
      try {
        return this.shared.mutate(
          this.epoch,
          this.revoked,
          () =>
            this.shared.setTimes(
              handle,
              atime,
              mtime,
              fileTimeNow(),
              this.revoked,
              this.connection.owner,
            ),
          this.connection.owner,
        );
      } catch (error) {
        if (error instanceof DirtyCapacityError)
          return this.callMetadata("setTimes", [handle, atime, mtime]);
        return errno(error);
      }
    }
    return this.callMetadata("setTimes", [handle, atime, mtime]);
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
