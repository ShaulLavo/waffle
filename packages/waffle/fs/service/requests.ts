import { LockContentionError } from "../locks.js";
import { typedArrayBuffer } from "../../proc/intrinsics/core.js";
import { atomicsWaitAsync } from "../../proc/intrinsics/host.js";
import { WRITE_FILE_DURABLE } from "../durable-write.js";
import type { ResolvedPath } from "../../core/filesystem.js";
import {
  requestBudgetBytes,
  assertRequestBudget,
  waitForRequestQuiescence,
  requestMemoryRetired,
  closeRequestMemory,
  requestTransportError,
  retireRequestMemory,
  requestLengths,
  requestCells,
  requestBytes,
  requestCancelled,
  receiveRequestBuffer,
  releaseRequestBuffer,
  retainResponseBytes,
  requestMemoryExhausted,
  REQUEST_SERVICE,
  type FilesystemRequestBuffer,
} from "../request-memory.js";
import { DirtyCapacityError } from "../storage/dirty-admission.js";
import { publicationAdmission, type PublicationAdmission } from "../publication.js";
import { FileSizeLimitError, READ_FILE_LIMIT_EXCEEDED } from "../read-file.js";
import { MemoryBackend, type FilesystemBackend } from "../backend.js";
import {
  PAGE,
  SIGNAL_TRANSPORT,
  State,
  FilesystemError,
  errno,
  isRevoked,
  pack,
  unpack,
  wake,
  wakeTransport,
  type FilesystemConnection,
  type RequestMessage,
} from "../protocol.js";
import type { FilesystemPublication } from "./publication.js";
import {
  beginEpochMutation,
  endEpochMutation,
  sessionRevoked,
  type FilesystemSessions,
  type Session,
} from "./sessions.js";

const mutations = new Set([
  "preopen",
  "bindSocket",
  "bindSocketPath",
  "unbindSocket",
  "release",
  "write",
  "append",
  "resize",
  "setTimes",
  "setMode",
  "create",
  "symlink",
  "link",
  "removePath",
  "rename",
  "writeFile",
  "mkdirp",
  "remove",
  "move",
]);
function isFlush(operation: string | undefined): boolean {
  return operation === "flush" || operation === "sync";
}
/** Largest request, in encoded bytes, whose decoded form stays with it while it is queued. */
const RETAINED_DECODE_BYTES = 512;
function isCommittedScalarWrite(operation: string, state: State): boolean {
  return (operation === "write" || operation === "append") && state === State.Complete;
}

function requestInput(session: Session, id: number, response: Uint8Array): Uint8Array {
  return session.privateInputs.get(id) ?? response;
}
/** A retained reply must not keep a refunded private input reachable through a shared backing.
 * An inline input cannot alias an overflowing result: it fits the response room by construction. */
function independentResponse(
  result: Uint8Array,
  input: Uint8Array,
  release: () => void,
): Uint8Array {
  if (typedArrayBuffer(result) !== typedArrayBuffer(input)) return result;
  try {
    return result.slice();
  } catch (error) {
    release();
    if (error instanceof RangeError) throw requestMemoryExhausted();
    throw error;
  }
}
interface PreparedRequest {
  handles: number[];
  failure?: { error: unknown };
  read?: { value: unknown; startEpoch?: number; startVersion?: string };
}

interface RequestHost {
  isStopping(): boolean;
  sweep(): void;
  sweepAfterCompletion(): void;
  close(session: Session): void;
  announceSegments(segments: readonly { buffer: SharedArrayBuffer; index: number }[]): void;
  watchRequest(session: Session, id: number, operation: string, args: unknown[]): unknown;
  settleWatch(session: Session, id: number, success: boolean): void;
}

/** Owns the serial request queue and the work that can leave and rejoin it. */
export class FilesystemRequests {
  private budget?: SharedArrayBuffer;
  private queue = Promise.resolve();
  private readonly runningRequests = new Set<Promise<void>>();
  private readonly preparingSessions = new Set<Session>();
  private readonly work = new Map<Promise<unknown>, Session>();
  constructor(
    private readonly backend: FilesystemBackend,
    private readonly sessions: FilesystemSessions,
    private readonly publication: FilesystemPublication,
    private readonly host: RequestHost,
  ) {}

  attachBudget(connection: FilesystemConnection): void {
    if (this.budget) assertRequestBudget(this.budget, connection.requestBudget);
    else this.budget = connection.requestBudget;
    assertRequestBudget(connection.requestBudget, connection.requests.budget);
  }
  budgetBytes(): number {
    return this.budget ? requestBudgetBytes(this.budget) : 0;
  }
  idle(): Promise<void> {
    return this.queue;
  }
  snapshotOwners(registered: Iterable<Session>, includeWork = false): Session[] {
    const owners = Array.from(registered).concat(Array.from(this.preparingSessions));
    return Array.from(
      new Set(includeWork ? owners.concat(Array.from(this.work.values())) : owners),
    );
  }
  running(): Promise<void>[] {
    return Array.from(this.runningRequests);
  }
  hasRunning(): boolean {
    return this.runningRequests.size > 0;
  }
  bindTransport(session: Session): void {
    if (!session.closed) this.trackWork(session, this.watchTransport(session));
  }
  settleStages(session: Session): void {
    for (const id of Array.from(session.stages.keys())) this.settleStage(session, id);
  }
  clearReplies(session: Session): void {
    for (const retained of session.retainedRequests.values())
      releaseRequestBuffer(retained, REQUEST_SERVICE);
    session.retainedRequests.clear();
    for (const release of session.responseMemory.values()) release();
    session.responseMemory.clear();
    session.responses.clear();
    session.preparingHandles.clear();
  }
  observeAcceptedResolve(
    session: Session,
    data: RequestMessage,
    accept: (id: number) => void,
  ): void {
    try {
      if (!("id" in data)) return;
      if (requestTransportError(session.requests)) return;
      const buffer = session.pending.get(data.id);
      if (!buffer) return;
      const bytes = requestInput(session, data.id, requestBytes(buffer));
      const { inputLength } = requestLengths(buffer, bytes);
      if (unpack(bytes.subarray(0, inputLength)).operation === "resolve") accept(data.id);
    } catch {
      // Receipt observation cannot fail the transport or affect the queued request.
    }
  }
  signalTransportFailure(
    session: Session,
    reason: "messageerror" | "protocol" = "messageerror",
  ): void {
    closeRequestMemory(session.requests, reason);
    wakeTransport(session.connection);
  }
  private async watchTransport(session: Session): Promise<void> {
    const signal = new Int32Array(session.connection.signal);
    // Revocation, reap and transport failure all wake SIGNAL_TRANSPORT. A publication domain's
    // stop wakes nothing itself, so a publishing session keeps watching every change.
    const word = session.connection.publication ? 0 : SIGNAL_TRANSPORT;
    while (!session.closed) {
      const observed = Atomics.load(signal, word);
      if (sessionRevoked(session)) {
        if (requestTransportError(session.requests)) session.transportFailed = true;
        this.host.close(session);
        return;
      }
      const waiting = atomicsWaitAsync(signal, word, observed);
      if (waiting.async) await waiting.value;
    }
  }
  receive(session: Session, data: RequestMessage): void {
    if (requestTransportError(session.requests) || "transportClosed" in data) {
      this.signalTransportFailure(session);
      return;
    }
    if ("sweep" in data) {
      this.host.sweep();
      this.enqueueMaintenance(session, () => {
        this.sessions.trimLiveSessions();
      });
      return;
    }
    if ("discard" in data) {
      this.publication.cancelReader(session, data.discard);
      this.sessions.cancelLockWaiter(session, data.discard);
      this.enqueueMaintenance(session, () => this.discardResponse(session, data.discard));
      return;
    }
    if ("trim" in data) {
      this.enqueueMaintenance(session, () => {
        if (this.sessions.has(session) && !isRevoked(session.connection))
          this.sessions.trim(session);
      });
      return;
    }
    const buffer = receiveRequestBuffer(
      session.requests,
      data.id,
      data.generation,
      data.offset,
      data.length,
      data.payload,
    );
    if (this.host.isStopping()) {
      this.cancelRequest(session, data.id, buffer);
      return;
    }
    if (session.pending.has(data.id) || session.retainedRequests.has(data.id))
      throw new FilesystemError(28, "duplicate filesystem request");
    session.pending.set(data.id, buffer);
    if (data.payload) session.privateInputs.set(data.id, new Uint8Array(data.payload));
    this.enqueue(session, data.id, buffer);
  }
  retireTransport(session: Session): void {
    if (session.transportRetirement) return;
    const joined = (session.transportJoined ??= new Set());
    const pending = Array.from(this.work)
      .filter((entry) => entry[1] === session && !joined.has(entry[0]))
      .map((entry) => entry[0]);
    if (!pending.length) {
      retireRequestMemory(session.requests);
      wakeTransport(session.connection);
      return;
    }
    session.transportRetirement = Promise.allSettled(pending).then(() => {
      for (const done of pending) joined.add(done);
      session.transportRetirement = undefined;
      this.retireTransport(session);
    });
    void session.transportRetirement.catch(() => {});
  }
  private enqueue(
    session: Session,
    id: number,
    buffer: FilesystemRequestBuffer,
    prepared?: PreparedRequest,
  ): void {
    // Barriers capture their checkpoint in queue order without holding the mutation lock
    // while storage commits. Cold preparation likewise rejoins the queue only when ready.
    let barrier = false;
    // A small request runs on this decode, so an ordinary queue turn decodes it once. A queued
    // request can wait behind a blocked backend, so the decoded form is kept only when it is
    // small; a larger one is decoded again at its turn instead of staying in memory meanwhile.
    let input: { operation: string; args: unknown[]; publication?: unknown } | undefined;
    try {
      const length = requestCells(buffer)[1]!;
      const decoded = unpack(requestInput(session, id, requestBytes(buffer)).subarray(0, length));
      barrier = isFlush(decoded?.operation) || decoded?.operation === WRITE_FILE_DURABLE;
      if (length <= RETAINED_DECODE_BYTES) input = decoded;
    } catch {
      /* request() reports malformed input through its completion */
    }
    const previous = this.queue;
    const request = this.trackWork(
      session,
      previous.then(() => this.request(session, id, buffer, prepared, input)),
    );
    this.runningRequests.add(request);
    void request.then(
      () => this.runningRequests.delete(request),
      () => this.runningRequests.delete(request),
    );
    this.queue = barrier
      ? previous.then(() => {})
      : request.then(
          () => {},
          () => {},
        );
  }
  trackWork<T>(session: Session, done: Promise<T>): Promise<T> {
    this.work.set(done, session);
    void done.then(
      () => this.work.delete(done),
      () => {},
    );
    return done;
  }
  trackRequestWork<T>(session: Session, done: Promise<T>): Promise<T> {
    return this.backend.asyncErrorsAreClientResults ? done : this.trackWork(session, done);
  }
  private enqueueMaintenance(session: Session, run: () => void): void {
    const done = this.trackWork(session, this.queue.then(run));
    this.queue = done.then(
      () => {},
      () => {},
    );
  }
  private cancelRequest(session: Session, id: number, buffer: FilesystemRequestBuffer): void {
    const cells = requestCells(buffer);
    Atomics.store(cells, 6, 1);
    Atomics.store(cells, 3, 11);
    Atomics.store(cells, 0, State.Cancelled);
    Atomics.notify(cells, 0);
    wake(session.connection);
    releaseRequestBuffer(buffer, REQUEST_SERVICE);
    session.pending.delete(id);
    this.discardResponse(session, id);
    session.connection.port.postMessage({ completed: id });
  }
  private holdResolvedResponse(session: Session, id: number, path: ResolvedPath): void {
    const references = new Map<number, number>();
    session.responses.set(id, { kind: "resolve", references, payload: { kind: "pending" } });
    try {
      for (const handle of [path.parent, path.node]) {
        if (handle === undefined || references.has(handle)) continue;
        this.sessions.holdResponseReference(session, references, handle);
      }
    } catch (error) {
      this.discardResponse(session, id);
      throw error;
    }
  }
  private releaseResponseMemory(session: Session, id: number): void {
    session.responseMemory.get(id)?.();
    session.responseMemory.delete(id);
  }
  /** Ends a staged write: applied when its client committed it, withdrawn otherwise. The shared
   * state settles each stage once, so a repeated discard or a late one does nothing. */
  private settleStage(session: Session, id: number): void {
    const staged = session.stages.get(id);
    if (!staged) return;
    session.stages.delete(id);
    try {
      staged.shared.settleStagedWrite(staged.stage);
    } finally {
      staged.release();
    }
  }
  private stageWrite(
    session: Session,
    id: number,
    handle: unknown,
    offset: unknown,
    append: unknown,
    data: Uint8Array,
  ): unknown {
    if (!(this.backend instanceof MemoryBackend)) throw new FilesystemError(58);
    if (
      typeof handle !== "number" ||
      typeof offset !== "number" ||
      typeof append !== "boolean" ||
      !data.length ||
      data.length > PAGE
    )
      throw new FilesystemError(28);
    const pending = session.pending.get(id);
    if (!pending) throw new FilesystemError(11);
    // The same checks as growth: a regular file this session may write.
    this.backend.execute("grow", [handle, 0], new Uint8Array());
    const shared = this.backend.shared;
    const release = retainResponseBytes(session.requests, data.length);
    try {
      // The request's bytes belong to the transport. The stage keeps its own private copy.
      const stage = shared.stageWrite(handle, offset, append, data.slice(), requestCells(pending));
      session.stages.set(id, { shared, stage, release });
    } catch (error) {
      release();
      throw error;
    }
    return this.finishResult(session, id, "stageWrite", undefined);
  }
  private discardResponse(session: Session, id: number): void {
    this.settleStage(session, id);
    const watch = session.watchResponses.get(id);
    session.watchResponses.delete(id);
    const request = session.retainedRequests.get(id);
    if (watch) {
      if (
        sessionRevoked(session) ||
        !this.sessions.has(session) ||
        (request && requestCancelled(request))
      )
        watch.cancel();
      else watch.release?.();
    }
    this.releaseResponseMemory(session, id);
    const retained = session.retainedRequests.get(id);
    this.sessions.discardWalkAndLock(session, id, retained && requestCancelled(retained));
    if (retained) releaseRequestBuffer(retained, REQUEST_SERVICE);
    session.retainedRequests.delete(id);
    const response = session.responses.get(id);
    session.responses.delete(id);
    if (response?.kind !== "resolve") return;
    for (const [handle, key] of response.references)
      this.sessions.dropResponseReference(session, handle, key);
    if (this.sessions.has(session) && !sessionRevoked(session)) this.sessions.trim(session);
  }
  /** Offer the segments a request built, then close its mutation even if the offer fails, so a
   * failure can neither strand the epoch odd nor keep the service mutation lock. */
  private finishRequestMutation(
    epoch: Int32Array,
    mutation: boolean,
    opened: boolean,
  ): { error: unknown } | undefined {
    try {
      // A segment that was built stays, even when the request that needed it was cancelled or
      // failed afterwards. Offer every one exactly once, indexed so a peer that connected in
      // between can take both its snapshot and this broadcast.
      this.host.announceSegments(this.backend.takeSharedSegments?.() ?? []);
      return undefined;
    } catch (error) {
      return { error };
    } finally {
      if (mutation && this.backend instanceof MemoryBackend)
        this.backend.shared.endServiceMutation(epoch);
      else if (mutation) endEpochMutation(epoch, opened);
    }
  }
  private releasePrepared(session: Session, prepared: PreparedRequest | undefined): void {
    for (const handle of prepared?.handles ?? []) {
      const count = session.preparingHandles.get(handle) ?? 0;
      if (count > 1) session.preparingHandles.set(handle, count - 1);
      else session.preparingHandles.delete(handle);
    }
    if (prepared) prepared.handles.length = 0;
  }
  private requestInactive(session: Session, buffer: FilesystemRequestBuffer): boolean {
    return (
      this.host.isStopping() ||
      sessionRevoked(session) ||
      !this.sessions.has(session) ||
      requestCancelled(buffer)
    );
  }
  private holdRetryHandles(
    session: Session,
    bytes: Uint8Array,
    inputLength: number,
    prepared: PreparedRequest | undefined,
  ): PreparedRequest {
    const next = prepared ?? { handles: [] };
    const input = unpack(bytes.subarray(0, inputLength));
    this.sessions.checkRequest(session, input.operation, input.args, next.handles);
    return next;
  }
  private prepareRequestRetry(
    session: Session,
    bytes: Uint8Array,
    cells: Int32Array,
    prepared: PreparedRequest | undefined,
    failure: unknown,
  ):
    | {
        readonly ok: true;
        readonly prepared: PreparedRequest;
        readonly lockRetry: LockContentionError | undefined;
        readonly dirtyRetry: number | undefined;
      }
    | { readonly ok: false; readonly error: unknown } {
    const dirtyRetry = this.dirtyRetryChange(failure);
    const lockRetry = failure instanceof LockContentionError ? failure : undefined;
    if (!lockRetry && dirtyRetry === undefined) return { ok: false, error: failure };
    const inputLength = cells[1]!;
    try {
      return {
        ok: true,
        prepared: this.holdRetryHandles(session, bytes, inputLength, prepared),
        lockRetry,
        dirtyRetry,
      };
    } catch (error) {
      lockRetry?.cancel();
      return { ok: false, error };
    }
  }
  private scheduleRetry(
    session: Session,
    id: number,
    buffer: FilesystemRequestBuffer,
    prepared: PreparedRequest,
    lockRetry: LockContentionError | undefined,
    dirtyRetry: number | undefined,
  ): void {
    if (lockRetry !== undefined) {
      if (this.requestInactive(session, buffer)) lockRetry.cancel();
      session.lockWaiters.set(id, lockRetry.cancel);
      const wait = lockRetry.wait.then(() => {
        session.lockWaiters.delete(id);
      });
      this.joinPreparation(session, id, buffer, prepared, wait);
      return;
    }
    if (dirtyRetry !== undefined) {
      const wait = this.backend.waitForDirtyCapacity!(
        dirtyRetry,
        () => sessionRevoked(session) || requestCancelled(buffer),
      );
      this.joinPreparation(session, id, buffer, prepared, wait);
    }
  }
  private settleRequestTransactions(session: Session, id: number, state: State): void {
    const complete = state === State.Complete;
    this.sessions.settleWalk(session, id, complete);
    this.host.settleWatch(session, id, complete || state === State.Overflow);
    this.sessions.settleLock(session, id, complete);
  }
  private takeResponseChunk(session: Session, a: number, b: number, c: number): Uint8Array {
    const response = session.responses.get(a);
    if (!response) throw new FilesystemError(11);
    const payload = response.kind === "resolve" ? response.payload : response;
    if (payload.kind !== "bytes" && payload.kind !== "overflow") throw new FilesystemError(11);
    const bytes = payload.bytes;
    const part = bytes.slice(b, b + c);
    if (b + c < bytes.length) return part;
    this.releaseResponseMemory(session, a);
    if (response.kind === "resolve") response.payload = { kind: "inline" };
    else if (session.watchResponses.has(a)) session.responses.delete(a);
    else this.discardResponse(session, a);
    return part;
  }
  execute(
    session: Session,
    id: number,
    operation: string,
    args: any[],
    data: Uint8Array,
  ): unknown | Promise<unknown> {
    const [a, b, c] = args;
    this.sessions.checkSocketTree(session, operation, args);
    if (operation.startsWith("walk"))
      return this.sessions.walkRequest(session, id, operation, args);
    if (operation.startsWith("watch")) return this.host.watchRequest(session, id, operation, args);
    if (operation.startsWith("lock"))
      return this.sessions.lockRequest(session, id, operation, args);
    if (operation === "stageWrite") return this.stageWrite(session, id, a, b, c, data);
    if (operation === "take") return this.takeResponseChunk(session, a, b, c);
    if (operation === "retain") return this.sessions.retainReference(session, a);
    if (operation === "release") return this.sessions.releaseReference(session, a);
    if (operation === "flush" || operation === "sync") {
      const target = operation === "sync" || typeof a === "string" ? a : undefined;
      if (operation === "sync") this.backend.retain(a);
      let flushing: Promise<void> | undefined;
      try {
        flushing = this.backend.flush?.(target);
      } catch (error) {
        if (operation === "sync") this.backend.release(a);
        throw error;
      }
      return this.trackRequestWork(session, Promise.resolve(flushing)).then(
        () => {
          if (operation === "sync") this.backend.release(a);
          return this.finishResult(session, id, operation, operation === "sync" ? 0 : undefined);
        },
        (error) => {
          if (operation === "sync") this.backend.release(a);
          throw error;
        },
      );
    }
    if (operation === "resolve" && session.socketScope && this.backend instanceof MemoryBackend) {
      if (typeof args[3] === "object") throw new FilesystemError(58);
      const result = this.backend.fs.resolveSocket(a, b, c === true);
      return this.finishResult(session, id, operation, result, args);
    }
    const isCancelled = () => {
      const pending = session.pending.get(id);
      return (
        !pending ||
        sessionRevoked(session) ||
        !this.sessions.has(session) ||
        requestCancelled(pending)
      );
    };
    const result = this.backend.execute(operation, args, data, isCancelled);
    if (result instanceof Promise) {
      // The durable write completes through this tracked request, including its own failure.
      const work =
        operation === WRITE_FILE_DURABLE ? result : this.trackRequestWork(session, result);
      return work.then((value) => this.finishResult(session, id, operation, value, args));
    }
    return this.finishResult(session, id, operation, result, args);
  }
  finishResult(
    session: Session,
    id: number,
    operation: string,
    result: any,
    args: any[] = [],
  ): unknown {
    try {
      this.sessions.finishSocketOperation(session, operation, result, args);
      const pending = session.pending.get(id);
      const scalarWrite = operation === "write" || operation === "append";
      if (
        !pending ||
        (!scalarWrite &&
          (sessionRevoked(session) || !this.sessions.has(session) || requestCancelled(pending)))
      )
        throw new FilesystemError(11);
      if (operation === "preopen" || (operation === "create" && typeof result === "number"))
        this.sessions.pin(session, result, operation === "preopen");
      // Touch every returned identity before choosing an eviction victim: a new parent may point
      // to a hard-linked node that was previously the oldest transient capability.
      if (operation === "resolve" && typeof result !== "number")
        this.holdResolvedResponse(session, id, result);
      if (mutations.has(operation) || operation === WRITE_FILE_DURABLE)
        this.sessions.trimLiveSessions();
      else this.sessions.trim(session);
      return result;
    } finally {
      this.backend.settleResult?.(operation, result);
    }
  }
  private preparedReadInvalidated(
    prepared: PreparedRequest | undefined,
    epoch: Int32Array,
  ): boolean {
    const read = prepared?.read;
    if (!read) return false;
    if (read.startEpoch !== undefined && Atomics.load(epoch, 0) !== read.startEpoch) return true;
    return read.startVersion !== undefined && this.backend.readVersion?.() !== read.startVersion;
  }
  private usablePreparedRead(prepared: PreparedRequest | undefined): PreparedRequest["read"] {
    if (!prepared?.read) return undefined;
    if (this.backend.isPreparedReadValid && !this.backend.isPreparedReadValid()) return undefined;
    return prepared.read;
  }
  private dirtyRetryChange(error: unknown): number | undefined {
    if (
      !(error instanceof DirtyCapacityError) ||
      error.permanent ||
      !this.backend.waitForDirtyCapacity
    )
      return undefined;
    return (
      this.backend.dirtyChange?.() ??
      (this.backend instanceof MemoryBackend
        ? this.backend.shared.dirtyAdmission.change
        : undefined)
    );
  }
  private assertBackendAccess(): void {
    if (this.backend instanceof MemoryBackend) this.backend.shared.publication?.assertAccess();
  }
  private failRequest(cells: Int32Array, error: unknown): State {
    const code = errno(error);
    cells[3] = code;
    return code === 11 ? State.Cancelled : State.Failed;
  }
  private isReadFileLimitError(operation: string | undefined, error: unknown): boolean {
    return operation === "readFile" && error instanceof FileSizeLimitError;
  }
  private async request(
    session: Session,
    id: number,
    buffer: FilesystemRequestBuffer,
    prepared?: PreparedRequest,
    decoded?: { operation: string; args: unknown[]; publication?: unknown },
  ): Promise<void> {
    const cells = requestCells(buffer);
    const response = requestBytes(buffer);
    const bytes = requestInput(session, id, response);
    let state = State.Complete;
    let mutation = false;
    let opened = false;
    let preparing = false;
    let staging = false;
    let committedWrite = false;
    let admission: PublicationAdmission | undefined;
    let dirtyRetry: number | undefined;
    let lockRetry: LockContentionError | undefined;
    let requestOperation: string | undefined;
    const epoch = session.epoch;
    try {
      if (this.requestInactive(session, buffer)) throw new FilesystemError(11);
      const { inputLength, dataLength } = requestLengths(buffer, bytes);
      const input = decoded ?? unpack(bytes.subarray(0, inputLength));
      const { operation, args } = input;
      requestOperation = operation;
      if (session.connection.publication && input.publication)
        admission = publicationAdmission(input.publication);
      this.sessions.checkRequest(session, operation, args);
      if (prepared?.failure) throw prepared.failure.error;
      if (this.preparedReadInvalidated(prepared, epoch)) {
        this.releasePrepared(session, prepared);
        prepared = undefined;
      }
      this.assertBackendAccess();
      const continuation = this.prepareRequest(
        session,
        id,
        buffer,
        operation,
        args,
        bytes.subarray(inputLength, inputLength + dataLength),
        prepared,
      );
      if (continuation) {
        prepared = continuation;
        preparing = true;
        return;
      }
      // From here to completion the serial execute queue owns the request again.
      this.releasePrepared(session, prepared);
      const local = this.backend instanceof MemoryBackend && this.backend.shared.publication;
      mutation = mutations.has(operation) && !local;
      if (mutation) {
        if (this.backend instanceof MemoryBackend) this.backend.shared.beginServiceMutation(epoch);
        else opened = beginEpochMutation(epoch);
      }
      const payload = bytes.subarray(inputLength, inputLength + dataLength);
      const preparedRead = this.usablePreparedRead(prepared);
      if (operation === "write" || operation === "append") session.inFlightWrites.add(id);
      let value: unknown;
      if (preparedRead) value = this.finishResult(session, id, operation, preparedRead.value);
      else if (local && !isFlush(operation)) {
        value = this.publication.execute(this, session, id, operation, args, payload, admission);
        if (value instanceof Promise) value = await value;
      } else value = await this.execute(session, id, operation, args, payload);
      this.host.announceSegments(this.backend.takeSharedSegments?.() ?? []);
      state = this.writeResponse(session, id, cells, response, value, bytes);
      staging = operation === "stageWrite";
      committedWrite = isCommittedScalarWrite(operation, state);
    } catch (error) {
      this.discardResponse(session, id);
      if (this.isReadFileLimitError(requestOperation, error)) {
        state = this.writeResponse(session, id, cells, response, READ_FILE_LIMIT_EXCEEDED, bytes);
      } else {
        const retry = this.prepareRequestRetry(session, bytes, cells, prepared, error);
        if (retry.ok) {
          prepared = retry.prepared;
          lockRetry = retry.lockRetry;
          dirtyRetry = retry.dirtyRetry;
          preparing = true;
        } else {
          state = this.failRequest(cells, retry.error);
        }
      }
    } finally {
      const offered = this.finishRequestMutation(epoch, mutation, opened);
      // A failed offer fails the request rather than leaving it pending.
      if (offered && !preparing && state !== State.Failed && state !== State.Cancelled) {
        this.discardResponse(session, id);
        cells[3] = errno(offered.error);
        state = State.Failed;
      }
      if (!preparing) {
        this.publication.cancel(session, admission);
        this.releasePrepared(session, prepared);
        cells[5] = Atomics.load(epoch, 0);
        state = this.settleCancelledState(session, id, buffer, state, staging, committedWrite);
        this.settleRequestTransactions(session, id, state);
        Atomics.store(cells, 0, state);
        Atomics.notify(cells, 0);
        wake(session.connection);
        session.inFlightWrites.delete(id);
        session.pending.delete(id);
        session.privateInputs.delete(id);
        this.retainRequestReply(session, id, buffer);
        session.connection.port.postMessage({ completed: id });
        this.host.sweepAfterCompletion();
      } else {
        session.inFlightWrites.delete(id);
      }
    }
    if (prepared) this.scheduleRetry(session, id, buffer, prepared, lockRetry, dirtyRetry);
  }
  private settleCancelledState(
    session: Session,
    id: number,
    buffer: FilesystemRequestBuffer,
    state: State,
    staging: boolean,
    committedWrite: boolean,
  ): State {
    if (sessionRevoked(session) || requestCancelled(buffer)) {
      this.discardResponse(session, id);
      // Preserve inline committed write/append results so shared-offset leases observe
      // an already-landed mutation before releasing the offset lock.
      if (!committedWrite) state = State.Cancelled;
    }
    // Complete is what lets the client commit a stage. Never publish it for a stage the
    // owner no longer holds, or that commit would have nothing to apply.
    if (staging && !session.stages.has(id)) return State.Cancelled;
    return state;
  }
  private holdResponseMemory(session: Session, id: number, release: () => void): void {
    const prior = session.responseMemory.get(id);
    session.responseMemory.set(id, () => {
      try {
        prior?.();
      } finally {
        release();
      }
    });
  }
  private retainRequestReply(session: Session, id: number, buffer: FilesystemRequestBuffer): void {
    if (
      session.responses.has(id) ||
      session.walkResponses.has(id) ||
      session.watchResponses.has(id) ||
      session.lockResponses.has(id) ||
      session.stages.has(id)
    ) {
      session.retainedRequests.set(id, buffer);
      return;
    }
    releaseRequestBuffer(buffer, REQUEST_SERVICE);
  }
  private writeResponse(
    session: Session,
    id: number,
    cells: Int32Array,
    bytes: Uint8Array,
    value: unknown,
    input: Uint8Array,
  ): State {
    const binary = value instanceof Uint8Array;
    const result = binary ? value : pack(value);
    cells[2] = result.length;
    cells[4] = binary ? 1 : 0;
    const response = session.responses.get(id);
    if (result.length > bytes.length) {
      const release = retainResponseBytes(session.requests, result.length);
      const stored = independentResponse(result, input, release);
      this.holdResponseMemory(session, id, release);
      if (response?.kind === "resolve") response.payload = { kind: "overflow", bytes: stored };
      else session.responses.set(id, { kind: "bytes", bytes: stored });
      return State.Overflow;
    }
    if (response?.kind === "resolve") response.payload = { kind: "inline" };
    bytes.set(result);
    return State.Complete;
  }
  private joinPreparation<T>(
    session: Session,
    id: number,
    buffer: FilesystemRequestBuffer,
    continuation: PreparedRequest,
    preparation: Promise<T>,
    capture?: (value: T) => void,
  ): void {
    const original = this.trackWork(session, preparation);
    const joined = original.then(
      (value) => {
        capture?.(value);
        this.enqueue(session, id, buffer, continuation);
      },
      (error) => {
        continuation.failure = { error };
        this.enqueue(session, id, buffer, continuation);
      },
    );
    this.trackWork(session, joined);
    session.preparations.add(joined);
    this.preparingSessions.add(session);
    void joined.then(
      () => this.releasePreparation(session, joined),
      () => this.releasePreparation(session, joined),
    );
  }
  private prepareRequest(
    session: Session,
    id: number,
    buffer: FilesystemRequestBuffer,
    operation: string,
    args: Parameters<NonNullable<FilesystemBackend["prepare"]>>[1],
    payload: Uint8Array,
    prepared?: PreparedRequest,
  ): PreparedRequest | undefined {
    if (operation === "flush" || operation === "sync" || prepared?.read) return;
    if (operation.startsWith("publicationRead")) {
      const read = this.publication.prepareRead(session, id, operation, args);
      const continuation: PreparedRequest = { handles: [] };
      this.joinPreparation(session, id, buffer, continuation, read, (value) => {
        continuation.read = { value };
      });
      return continuation;
    }
    if (operation === "dirtyWait" && prepared) return;
    if (operation === "read") {
      const read = this.backend.prepareDescriptorRead?.(
        args[0],
        args[2],
        args[1],
        () => sessionRevoked(session) || requestCancelled(buffer),
      );
      if (read) return this.prepareDescriptorRead(session, id, buffer, operation, args, read);
    }
    const preparation =
      operation === "dirtyWait"
        ? this.backend.waitForDirtyCapacity?.(
            args[1],
            () => sessionRevoked(session) || requestCancelled(buffer),
          )
        : this.prepareBackend(operation, args, payload);
    if (!preparation) return;
    const continuation = prepared ?? { handles: [] };
    this.sessions.checkRequest(session, operation, args, continuation.handles);
    this.joinPreparation(session, id, buffer, continuation, preparation);
    return continuation;
  }
  /** Storage work a backend finishes before the request owns the queue. A pin reads its file,
   * and a staged write needs its file loaded and writable, exactly as growth does. */
  private prepareBackend(
    operation: string,
    args: Parameters<NonNullable<FilesystemBackend["prepare"]>>[1],
    payload: Uint8Array,
  ): void | Promise<void> {
    if (operation === "publicationPin") return this.backend.prepare?.("read", [args[1]], payload);
    if (operation === "stageWrite") return this.backend.prepare?.("grow", [args[0], 0], payload);
    return this.backend.prepare?.(operation, args, payload);
  }
  private prepareDescriptorRead(
    session: Session,
    id: number,
    buffer: FilesystemRequestBuffer,
    operation: string,
    args: unknown[],
    read: Promise<Uint8Array>,
  ): PreparedRequest {
    const startEpoch = Atomics.load(session.epoch, 0);
    const startVersion = this.backend.readVersion?.();
    const continuation: PreparedRequest = { handles: [] };
    this.sessions.checkRequest(session, operation, args, continuation.handles);
    const capture = read.then((value) => {
      continuation.read = { value, startEpoch, startVersion };
    });
    this.joinPreparation(session, id, buffer, continuation, capture);
    return continuation;
  }
  private releasePreparation(session: Session, joined: Promise<void>): void {
    session.preparations.delete(joined);
    if (!session.preparations.size) this.preparingSessions.delete(session);
  }
  cancelPendingRequests(session: Session): void {
    for (const [id, buffer] of session.pending) {
      const cells = requestCells(buffer);
      Atomics.store(cells, 6, 1);
      Atomics.store(cells, 0, State.Cancelled);
      Atomics.notify(cells, 0);
      session.connection.port.postMessage({ completed: id });
    }
    session.pending.clear();
  }
  async drainFailedSessionRequests(session: Session): Promise<void> {
    // A transport error stops receive() from accepting new descriptors. Drain every already-
    // accepted request (including flush/sync barriers kept outside this.queue) and preparation
    // first, then retire transport memory so undelivered client writes can release their leases.
    await waitForRequestQuiescence(session.connection, session.requests);
    for (;;) {
      const queue = this.queue;
      await queue;
      const pending = Array.from(this.runningRequests).filter(
        (done) => this.work.get(done) === session,
      );
      if (pending.length) await Promise.allSettled(pending);
      if (session.preparations.size) await Promise.allSettled(Array.from(session.preparations));
      const stillRunning = Array.from(this.runningRequests).some(
        (done) => this.work.get(done) === session,
      );
      if (
        queue === this.queue &&
        !stillRunning &&
        !session.preparations.size &&
        !session.inFlightWrites.size
      )
        break;
    }
    this.cancelPendingRequests(session);
    const failure = requestTransportError(session.requests);
    if (failure?.reason !== "stale" && !requestMemoryRetired(session.requests))
      retireRequestMemory(session.requests);
    wakeTransport(session.connection);
  }
  async drainShutdownWork(failures: unknown[]): Promise<void> {
    const joined = new Set<Promise<unknown>>();
    for (;;) {
      const queue = this.queue;
      await queue;
      const work = Array.from(this.work.keys()).filter((done) => !joined.has(done));
      for (const done of work) joined.add(done);
      collectFailures(await Promise.allSettled(work), failures);
      if (queue !== this.queue) continue;
      if (Array.from(this.work.keys()).some((done) => !joined.has(done))) continue;
      return;
    }
  }
}

export function collectFailures(
  results: readonly PromiseSettledResult<unknown>[],
  failures: unknown[],
): void {
  for (const result of results) if (result.status === "rejected") failures.push(result.reason);
}
