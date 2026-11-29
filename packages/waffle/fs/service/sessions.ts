import { WalkTable, type WalkTransaction } from "../traversal/walk.js";
import { LockTable, type OfdLiveness } from "../locks.js";
import { readSharedOfdBuffer } from "../../core/open-file.js";
import {
  captureRequestMemory,
  requestBytes,
  requestCancelled,
  requestTransportError,
  type FilesystemRequestMemory,
  type FilesystemRequestBuffer,
} from "../request-memory.js";
import { checkDirectoryPage } from "../traversal/directory-pages.js";
import type { SocketBinding } from "../../core/filesystem.js";
import type { WorkspaceReadAuthority } from "../workspace/workspace-read.js";
import { MemoryBackend, type FilesystemBackend } from "../backend.js";
import { POSIX_LOCK_COUNT, type SharedFilesystemState, type StagedWrite } from "../shared.js";
import { HEADER_WORDS } from "../storage/storage-geometry.js";
import {
  CAPABILITY_HEADER,
  CAPABILITY_LENGTH,
  CAPABILITY_SLOTS,
  CAPABILITY_WORDS,
  TRANSIENT_HANDLES,
  FilesystemError,
  isRevoked,
  pack,
  type FilesystemIdentity,
  type FilesystemConnection,
  type FilesystemReservation,
} from "../protocol.js";
import type { NamespaceAuthority } from "./namespace.js";

interface SocketScopeState {
  readonly root: number;
  readonly leases: Map<number, { binding: SocketBinding; name: string }>;
}
interface WatchTransaction {
  readonly cancel: () => void;
  readonly release: (() => void) | undefined;
}
interface LockSettlement {
  readonly rollback: () => void;
  readonly settle?: () => void;
}
type ResponsePayload =
  | { kind: "pending" }
  | { kind: "inline" }
  | { kind: "overflow"; bytes: Uint8Array };
type Response =
  | { kind: "bytes"; bytes: Uint8Array }
  | { kind: "resolve"; references: Map<number, number>; payload: ResponsePayload };
/** A write staged for a client that lacks the target segment, keyed by its request id. The
 * request block stays held by the service while the entry exists, because the stage's state and
 * committed position live in that block's header. */
interface SessionStage {
  readonly shared: SharedFilesystemState;
  readonly stage: StagedWrite;
  /** Refunds the owner's private copy to the connection's retained-bytes budget. */
  readonly release: () => void;
}
export interface Session {
  watchTransactions: Map<number, WatchTransaction>;
  watchResponses: Map<number, WatchTransaction>;
  lockTransactions: Map<number, LockSettlement>;
  lockResponses: Map<number, LockSettlement>;
  lockWaiters: Map<number, () => void>;
  pendingOfdAdoptions: Set<Promise<void>>;
  locksReleased?: boolean;
  walks?: WalkTable;
  walkTransactions: Map<number, WalkTransaction>;
  walkResponses: Map<number, () => void>;
  socketScope?: SocketScopeState;
  connection: FilesystemConnection;
  requests: FilesystemRequestMemory;
  transportRetirement?: Promise<void>;
  transportJoined?: Set<Promise<unknown>>;
  transportFailed?: boolean;
  handles: Map<number, number>;
  capabilities: Int32Array;
  /** One view for the connection's lifetime: every request reads and bumps it. */
  readonly epoch: Int32Array;
  freeEntries: number[];
  preopens: Set<number>;
  transient: Map<number, true>;
  references: Map<number, number>;
  responses: Map<number, Response>;
  responseMemory: Map<number, () => void>;
  stages: Map<number, SessionStage>;
  retainedRequests: Map<number, FilesystemRequestBuffer>;
  pending: Map<number, FilesystemRequestBuffer>;
  /** Scalar write/append requests already dispatched to backend execution. */
  inFlightWrites: Set<number>;
  /** Transferred inputs by request id. Removed only when that request's work settles. */
  privateInputs: Map<number, Uint8Array>;
  preparingHandles: Map<number, number>;
  preparations: Set<Promise<void>>;
  /** The backend's unlink generation when a trim last proved no transient capability was
   * unlinked. Undefined while one may still become detached, so every trim rescans. */
  trimmedUnlinks?: number;
  quiescing?: Promise<void>;
  releaseState?: { kind: "running" } | { kind: "failed"; error: unknown };
  closed?: boolean;
  retirement?: ReturnType<typeof setTimeout>;
  publicationPins?: Set<number>;
  namespace?: NamespaceAuthority;
  reader?: WorkspaceReadAuthority;
  readerClosing?: Promise<void>;
}
export function sessionRevoked(session: Session): boolean {
  return isRevoked(session.connection) || !!requestTransportError(session.requests);
}

/** A backend without shared state marks its mutations on the epoch alone, and only this
 * service changes that epoch. Requests mutate one at a time through the queue and evictions
 * are synchronous, so an epoch already odd belongs to an open mutation that outlives this one,
 * such as the creating request around an eviction. The nested one joins it and the epoch stays
 * odd until the outer one ends. The shared value decides, so every session's view of the same
 * memory agrees, including structured-cloned wrappers. Returns whether this call opened it. */
export function beginEpochMutation(epoch: Int32Array): boolean {
  if (Atomics.load(epoch, 0) & 1) return false;
  Atomics.add(epoch, 0, 1);
  return true;
}
export function endEpochMutation(epoch: Int32Array, opened: boolean): void {
  if (opened) Atomics.add(epoch, 0, 1);
}

interface SessionHost {
  trackWork<T>(session: Session, done: Promise<T>): Promise<T>;
  trackRequestWork<T>(session: Session, done: Promise<T>): Promise<T>;
  sweep(): void;
}

export class FilesystemSessions {
  private readonly registered = new Set<Session>();
  private readonly sessionsByOwner = new Map<number, Session>();
  private readonly sessionsByPosixOwner = new Map<number, Set<Session>>();
  private readonly pendingPosixSuccessors = new Map<number, Set<number>>();
  private sharedCells?: Int32Array;
  private ownerStates?: Int32Array;
  private lockTable?: LockTable;
  constructor(
    private readonly backend: FilesystemBackend,
    private readonly host: SessionHost,
  ) {}

  all() {
    return this.registered.values();
  }
  get size(): number {
    return this.registered.size;
  }
  has(session: Session): boolean {
    return this.registered.has(session);
  }
  find(matches: (session: Session) => boolean): Session | undefined {
    return Array.from(this.registered).find(matches);
  }
  remove(session: Session): void {
    this.registered.delete(session);
    this.sessionsByOwner.delete(session.connection.owner);
  }
  register(connection: FilesystemConnection): Session {
    const session: Session = {
      connection,
      walkTransactions: new Map(),
      walkResponses: new Map(),
      watchTransactions: new Map(),
      watchResponses: new Map(),
      lockTransactions: new Map(),
      lockResponses: new Map(),
      lockWaiters: new Map(),
      pendingOfdAdoptions: new Set(),
      requests: captureRequestMemory(connection.requests),
      handles: new Map(),
      capabilities: new Int32Array(connection.capabilities, 0, CAPABILITY_LENGTH),
      epoch: new Int32Array(connection.epoch),
      freeEntries: Array.from(
        { length: CAPABILITY_SLOTS },
        (_, index) => CAPABILITY_HEADER + (CAPABILITY_SLOTS - index - 1) * CAPABILITY_WORDS,
      ),
      preopens: new Set(),
      transient: new Map(),
      references: new Map(),
      responses: new Map(),
      responseMemory: new Map(),
      stages: new Map(),
      retainedRequests: new Map(),
      pending: new Map(),
      inFlightWrites: new Set(),
      privateInputs: new Map(),
      preparingHandles: new Map(),
      preparations: new Set(),
      ...(connection.publication?.observer ? { publicationPins: new Set<number>() } : {}),
    };
    this.registered.add(session);
    this.sessionsByOwner.set(connection.owner, session);
    this.sharedCells ??= new Int32Array(connection.shared, 0, HEADER_WORDS);
    this.ownerStates ??= new Int32Array(connection.ownerStates);
    const posixOwner = this.sessionPosixOwner(session);
    let group = this.sessionsByPosixOwner.get(posixOwner);
    if (!group) {
      group = new Set();
      this.sessionsByPosixOwner.set(posixOwner, group);
    }
    group.add(session);
    const pendingSuccessors = this.pendingPosixSuccessors.get(posixOwner);
    if (pendingSuccessors) {
      pendingSuccessors.delete(connection.owner);
      if (pendingSuccessors.size === 0) this.pendingPosixSuccessors.delete(posixOwner);
    }
    this.clearMismatchedPosixSuccessor(connection.owner, posixOwner);
    for (const reservation of connection.reservations) this.adoptReservation(session, reservation);
    return session;
  }
  recheckLocks(): void {
    this.reapPendingPosixSuccessors();
    this.lockTable?.reapOfds(this.ofdLiveness());
  }
  disposeLocks(): void {
    this.lockTable?.dispose();
  }
  discardWalkAndLock(session: Session, id: number, cancelled: boolean | undefined): void {
    const cancelWalk = session.walkResponses.get(id);
    session.walkResponses.delete(id);
    if (cancelled) cancelWalk?.();
    const lockSettlement = session.lockResponses.get(id);
    session.lockResponses.delete(id);
    if (lockSettlement) {
      if (cancelled) lockSettlement.rollback();
      else lockSettlement.settle?.();
    }
  }
  clearHandles(session: Session): void {
    for (const key of session.handles.values()) Atomics.store(session.capabilities, key + 1, -1);
    for (const handle of Array.from(session.handles.keys())) {
      if (Atomics.load(session.capabilities, session.handles.get(handle)! + 2) > 0) continue;
      this.backend.release(handle);
      session.handles.delete(handle);
    }
    Atomics.store(session.capabilities, 0, 0);
    for (const lease of session.socketScope?.leases.values() ?? []) {
      this.backend.release(lease.binding.node);
      this.backend.release(lease.binding.parent);
    }
    session.socketScope?.leases.clear();
    session.preopens.clear();
    session.transient.clear();
    session.references.clear();
  }
  releaseWalks(session: Session): void {
    for (const id of session.walkTransactions.keys()) this.settleWalk(session, id, false);
    session.walks?.dispose();
    session.walkResponses.clear();
  }
  private adoptReservation(
    session: Session,
    reservation: FilesystemIdentity["reservations"][number],
  ): void {
    const state = new Int32Array(reservation.state);
    if (Atomics.compareExchange(state, 1, 0, 1) !== 0) return;
    let releaseOfdTransfer = reservation.ofd;
    try {
      if (!this.adoptReservationHandle(session, reservation)) return;
      if (!releaseOfdTransfer) return;
      this.adoptReservationOfd(session, reservation.handle, releaseOfdTransfer, reservation.state);
      releaseOfdTransfer = undefined;
    } finally {
      if (releaseOfdTransfer && releaseOfdTransfer.byteLength >= 32)
        Atomics.sub(new Int32Array(releaseOfdTransfer), 6, 1);
      Atomics.sub(
        new Int32Array(reservation.source, 0, CAPABILITY_LENGTH),
        reservation.sourceKey + 2,
        1,
      );
    }
  }
  private adoptReservationHandle(
    session: Session,
    reservation: FilesystemIdentity["reservations"][number],
  ): boolean {
    const { connection } = session;
    if (!isRevoked(connection) && !session.handles.has(reservation.handle)) {
      this.backend.retain(reservation.handle);
      if (isRevoked(connection) || !this.registered.has(session)) {
        this.backend.release(reservation.handle);
        Atomics.store(session.capabilities, reservation.targetKey + 1, -1);
        return false;
      }
      session.handles.set(reservation.handle, reservation.targetKey);
      session.transient.set(reservation.handle, true);
      const index = session.freeEntries.indexOf(reservation.targetKey);
      if (index >= 0) session.freeEntries.splice(index, 1);
      return true;
    }
    if (!isRevoked(connection)) return true;
    Atomics.store(session.capabilities, reservation.targetKey + 1, -1);
    return false;
  }
  adoptWorkspace(connection: FilesystemConnection, reservation: FilesystemReservation): void {
    const target = this.find((peer) => peer.connection.capabilities === connection.capabilities);
    const source = this.find((peer) => peer.connection.capabilities === reservation.source);
    if (
      !target ||
      !source ||
      isRevoked(source.connection) ||
      isRevoked(connection) ||
      reservation.target !== connection.capabilities ||
      reservation.targetOwner !== connection.owner ||
      source.handles.get(reservation.handle) !== reservation.sourceKey ||
      Atomics.load(source.capabilities, reservation.sourceKey + 2) <= 0
    )
      throw new FilesystemError(8);
    const state = new Int32Array(reservation.state);
    if (Atomics.load(state, 0) || Atomics.compareExchange(state, 1, 0, 1))
      throw new FilesystemError(11);
    let releaseOfdTransfer = reservation.ofd;
    try {
      if (!target.handles.has(reservation.handle)) {
        this.backend.retain(reservation.handle);
        target.handles.set(reservation.handle, reservation.targetKey);
        target.transient.set(reservation.handle, true);
        const free = target.freeEntries.indexOf(reservation.targetKey);
        if (free >= 0) target.freeEntries.splice(free, 1);
      }
      if (releaseOfdTransfer) {
        this.adoptReservationOfd(target, reservation.handle, releaseOfdTransfer, reservation.state);
        releaseOfdTransfer = undefined;
      }
    } finally {
      if (releaseOfdTransfer && releaseOfdTransfer.byteLength >= 32)
        Atomics.sub(new Int32Array(releaseOfdTransfer), 6, 1);
      Atomics.sub(source.capabilities, reservation.sourceKey + 2, 1);
    }
  }
  holdResponseReference(session: Session, references: Map<number, number>, handle: number): void {
    this.pin(session, handle);
    const key = session.handles.get(handle);
    if (key === undefined) throw new FilesystemError(11);
    for (;;) {
      if (sessionRevoked(session) || !this.registered.has(session)) throw new FilesystemError(11);
      const count = Atomics.load(session.capabilities, key + 1);
      if (count < 0) throw new FilesystemError(8);
      if (count === 0x7fffffff) throw new FilesystemError(33);
      if (Atomics.compareExchange(session.capabilities, key + 1, count, count + 1) !== count)
        continue;
      references.set(handle, key);
      return;
    }
  }
  dropResponseReference(session: Session, handle: number, key: number): void {
    for (;;) {
      if (session.handles.get(handle) !== key || Atomics.load(session.capabilities, key) !== handle)
        return;
      const count = Atomics.load(session.capabilities, key + 1);
      if (count <= 0) return;
      if (Atomics.compareExchange(session.capabilities, key + 1, count, count - 1) === count)
        return;
    }
  }
  pin(session: Session, handle: number | undefined, preopen = false): void {
    if (handle === undefined) return;
    if (!session.handles.has(handle)) {
      const key = session.freeEntries.pop();
      if (key === undefined) throw new FilesystemError(51, "session capability table exhausted");
      try {
        this.backend.retain(handle);
        // Contention can run sweep() and close a cancelled session before retain returns.
        if (sessionRevoked(session) || !this.registered.has(session)) {
          this.backend.release(handle);
          throw new FilesystemError(11);
        }
      } catch (error) {
        session.freeEntries.push(key);
        throw error;
      }
      session.handles.set(handle, key);
      Atomics.store(session.capabilities, key, handle);
      Atomics.store(session.capabilities, key + 2, 0);
      // Publish only after the backend pin and identity are ready.
      Atomics.store(session.capabilities, key + 1, 0);
    }
    if (preopen) session.preopens.add(handle);
    session.transient.delete(handle);
    if (!session.preopens.has(handle)) session.transient.set(handle, true);
    Atomics.store(session.capabilities, 0, session.transient.size);
  }
  private forget(session: Session, handle: number, key: number): void {
    // The caller has atomically revoked the entry. Drop ownership before backend.release,
    // whose allocator contention hook can reenter sweep().
    session.handles.delete(handle);
    session.preopens.delete(handle);
    session.transient.delete(handle);
    session.references.delete(handle);
    session.freeEntries.push(key);
    Atomics.store(session.capabilities, 0, session.transient.size);
    this.backend.release(handle);
  }
  private responseReferenceCounts(session: Session): Map<number, number> {
    const responseHeld = new Map<number, number>();
    for (const response of session.responses.values()) {
      if (response.kind !== "resolve") continue;
      for (const handle of response.references.keys())
        responseHeld.set(handle, (responseHeld.get(handle) ?? 0) + 1);
    }
    return responseHeld;
  }
  /** NaN, which never equals a recorded value, when the backend cannot say. */
  private unlinkGeneration(): number {
    if (this.backend instanceof MemoryBackend) return this.backend.unlinkGeneration();
    if (!this.backend.isUnlinked) return 0;
    return this.backend.unlinkGeneration?.() ?? NaN;
  }
  trim(session: Session): void {
    // Only an unlink makes a capability detachable, and idle capabilities exceed the bound only
    // when the whole set does. Until either changes, a previous scan's answer still holds.
    const unlinks = this.unlinkGeneration();
    if (session.trimmedUnlinks === unlinks && session.transient.size <= TRANSIENT_HANDLES) return;
    session.trimmedUnlinks = undefined;
    let idle = 0,
      unlinked = 0,
      detached = false;
    const shared = this.backend instanceof MemoryBackend ? this.backend.shared : undefined;
    const isUnlinked = (handle: number) =>
      shared ? shared.isUnlinked(handle) : (this.backend.isUnlinked?.(handle) ?? false);
    const responseHeld = this.responseReferenceCounts(session);
    for (const handle of session.transient.keys()) {
      const gone = isUnlinked(handle);
      if (gone) unlinked++;
      const references = Atomics.load(session.capabilities, session.handles.get(handle)! + 1);
      if (session.preparingHandles.has(handle) || references !== (responseHeld.get(handle) ?? 0))
        continue;
      idle++;
      if (references === 0 && gone) detached = true;
    }
    if (idle <= TRANSIENT_HANDLES && !detached) {
      if (!unlinked) session.trimmedUnlinks = unlinks;
      return;
    }
    // Over the bound, evict the least recently used down to half of it. Each eviction bumps the
    // namespace epoch and so drops every client's cached answers; one handle per new path
    // would do that on every resolve of a build that touches more paths than the bound.
    const keep = idle > TRANSIENT_HANDLES ? TRANSIENT_HANDLES / 2 : TRANSIENT_HANDLES;
    // Eviction is a capability mutation, serialized against direct guest mutations too.
    const epoch = session.epoch;
    const invalidate = !shared?.ownsServiceMutation;
    let opened = false;
    if (invalidate) {
      if (shared) shared.beginServiceMutation(epoch);
      else opened = beginEpochMutation(epoch);
    }
    try {
      for (const handle of session.transient.keys()) {
        if (session.preparingHandles.has(handle)) continue;
        if (idle <= keep && !isUnlinked(handle)) continue;
        const key = session.handles.get(handle)!;
        // A local retain racing this CAS either owns a live pin or sees a revoked entry.
        if (Atomics.compareExchange(session.capabilities, key + 1, 0, -1) !== 0) continue;
        if (Atomics.load(session.capabilities, key + 2) > 0) {
          Atomics.store(session.capabilities, key + 1, 0);
          continue;
        }
        if (isUnlinked(handle)) unlinked--;
        this.forget(session, handle, key);
        idle--;
      }
      if (!unlinked) session.trimmedUnlinks = unlinks;
    } finally {
      if (invalidate) {
        if (shared) shared.endServiceMutation(epoch);
        else endEpochMutation(epoch, opened);
      }
    }
  }
  check(session: Session, handle: number | undefined, held?: number[]): void {
    if (handle === undefined) return;
    if (!session.handles.has(handle)) throw new FilesystemError(8);
    if (session.transient.delete(handle)) session.transient.set(handle, true);
    if (held && !held.includes(handle)) {
      held.push(handle);
      session.preparingHandles.set(handle, (session.preparingHandles.get(handle) ?? 0) + 1);
    }
  }
  private checkSocketRequest(
    session: Session,
    operation: string,
    args: any[],
    held?: number[],
  ): void {
    const [a, b] = args;
    const scope = session.socketScope;
    if (
      scope &&
      ![
        "resolve",
        "bindSocket",
        "bindSocketPath",
        "unbindSocket",
        "connectSocket",
        "stat",
        "permissions",
        "retain",
        "release",
        "take",
      ].includes(operation)
    )
      throw new FilesystemError(76);
    if (["bindSocket", "bindSocketPath", "unbindSocket", "connectSocket"].includes(operation)) {
      if (this.backend.supportsSockets === false) throw new FilesystemError(58);
      if (!scope) throw new FilesystemError(76);
    }
    if (
      scope &&
      (operation === "resolve" ||
        operation === "connectSocket" ||
        operation === "bindSocketPath") &&
      a !== scope.root
    )
      throw new FilesystemError(76);
    if (operation === "bindSocket" || operation === "bindSocketPath") {
      this.check(session, a, held);
      if (scope!.leases.has(args[2])) throw new FilesystemError(28);
      if (scope!.leases.size >= 128) throw new FilesystemError(42);
      if (session.freeEntries.length < 2) throw new FilesystemError(51);
    }
    if (operation === "unbindSocket") {
      const owned = scope!.leases.get(args[2]);
      if (
        !owned ||
        owned.name !== b ||
        owned.binding.node !== a.node ||
        owned.binding.parent !== a.parent ||
        owned.binding.ino !== a.ino ||
        owned.binding.parentIno !== a.parentIno
      )
        throw new FilesystemError(76);
    }
    if (operation === "connectSocket") this.check(session, a, held);
  }
  checkRequest(session: Session, operation: string, args: any[], held?: number[]): void {
    const [a, b] = args;
    this.checkSocketRequest(session, operation, args, held);
    if (operation === "watchOpen") {
      if (typeof a !== "number" || !Number.isSafeInteger(a) || typeof b !== "boolean")
        throw new FilesystemError(28);
      this.check(session, a, held);
    }
    this.checkWalkRoot(session, operation, a, held);
    if (operation === "readdirPage") checkDirectoryPage(b, args[2]);
    if (operation === "publicationPin") {
      const grant = session.connection.publication?.observer;
      if (!grant || a !== grant) throw new FilesystemError(2);
      if (typeof b !== "number" || !Number.isSafeInteger(b) || b < 0) throw new FilesystemError(28);
      this.check(session, b, held);
    }
    if (
      [
        "dirtyWait",
        "retain",
        "release",
        "sync",
        "stat",
        "readlink",
        "permissions",
        "setMode",
        "read",
        "write",
        "append",
        "grow",
        "stageWrite",
        "resize",
        "setTimes",
        "readdir",
        "readdirPage",
        "resolve",
        "realpath",
        "probe",
        "lockFlock",
        "lockRange",
        "lockGetRange",
        "lockReleaseOfd",
        "lockReleasePosix",
      ].includes(operation)
    )
      this.check(session, a, held);
    if (["create", "symlink", "link", "removePath", "rename"].includes(operation)) {
      this.check(session, a.parent, held);
      this.check(session, a.node, held);
      if (operation === "link" || operation === "rename") {
        this.check(session, b.parent, held);
        this.check(session, b.node, held);
      }
    }
  }
  private checkWalkRoot(
    session: Session,
    operation: string,
    directory: unknown,
    held?: number[],
  ): void {
    if (operation !== "walkOpen") return;
    if (typeof directory !== "number" || !Number.isSafeInteger(directory))
      throw new FilesystemError(28);
    this.check(session, directory, held);
  }
  private walkReference(session: Session, handle: number): () => void {
    const references = new Map<number, number>();
    this.holdResponseReference(session, references, handle);
    const key = references.get(handle)!;
    return () => {
      this.dropResponseReference(session, handle, key);
      if (session.handles.get(handle) !== key || session.preopens.has(handle)) return;
      if (Atomics.compareExchange(session.capabilities, key + 1, 0, -1) !== 0) return;
      if (Atomics.load(session.capabilities, key + 2) > 0) {
        Atomics.store(session.capabilities, key + 1, 0);
        return;
      }
      this.forget(session, handle, key);
    };
  }
  walkRequest(session: Session, id: number, operation: string, args: unknown[]): unknown {
    if (!(this.backend instanceof MemoryBackend)) throw new FilesystemError(58);
    const backend = this.backend;
    const execute = () => {
      if (sessionRevoked(session)) throw new FilesystemError(11);
      const table = (session.walks ??= new WalkTable(backend, (handle) =>
        this.walkReference(session, handle),
      ));
      if (operation === "walkRelease") return table.release(args[0]);
      if (operation === "walkClose") return table.close(args[0]);
      const pending = session.pending.get(id);
      if (!pending) throw new FilesystemError(11);
      const capacity = requestBytes(pending).length;
      const transaction = this.beginWalkTransaction(table, operation, args, capacity);
      session.walkTransactions.set(id, transaction);
      if (pack(transaction.value).length > capacity) throw new FilesystemError(28);
      return transaction.value;
    };
    return backend.shared.ownsServiceMutation
      ? execute()
      : backend.shared.mutate(undefined, () => sessionRevoked(session), execute);
  }
  private beginWalkTransaction(
    table: WalkTable,
    operation: string,
    args: unknown[],
    capacity: number,
  ): WalkTransaction {
    if (operation === "walkOpen") {
      const directory = args[0];
      if (typeof directory !== "number") throw new FilesystemError(28);
      return table.open(directory, args[1]);
    }
    if (operation === "walkPage") return table.page(args[0], args[1], capacity);
    throw new FilesystemError(52);
  }
  cancelLockWaiter(session: Session, id: number): void {
    const cancel = session.lockWaiters.get(id);
    if (!cancel) return;
    session.lockWaiters.delete(id);
    cancel();
  }
  private resolveLockIno(handle: number): number | Promise<number> {
    if (this.backend instanceof MemoryBackend) return this.backend.fs.stat(handle).ino;
    const result = this.backend.execute("stat", [handle], new Uint8Array());
    if (result instanceof Promise)
      return result.then((stat) => (stat as { readonly ino: number }).ino);
    return (result as { readonly ino: number }).ino;
  }
  private ensureLockTable(): LockTable {
    if (this.lockTable) return this.lockTable;
    this.lockTable = new LockTable({
      onPosixLockCountChange: (count) => {
        if (this.sharedCells) Atomics.store(this.sharedCells, POSIX_LOCK_COUNT, count);
      },
    });
    return this.lockTable;
  }
  private sessionPosixOwner(session: Session): number {
    const candidate = session.connection.posixOwner;
    if (
      candidate !== undefined &&
      Number.isInteger(candidate) &&
      candidate > 0 &&
      (!this.ownerStates || candidate < this.ownerStates.length)
    ) {
      return candidate;
    }
    return session.connection.owner;
  }
  private hasLivePosixSession(posixOwner: number): boolean {
    const group = this.sessionsByPosixOwner.get(posixOwner);
    if (!group) return false;
    for (const member of group) {
      if (!member.closed && !member.locksReleased && !sessionRevoked(member)) return true;
    }
    return false;
  }
  private hasLivePendingPosixSuccessor(posixOwner: number): boolean {
    const pending = this.pendingPosixSuccessors.get(posixOwner);
    if (!pending) return false;
    for (const owner of Array.from(pending)) {
      if (this.isSessionLive(owner)) continue;
      if (this.ownerStates && Atomics.load(this.ownerStates, owner) === 0) continue;
      pending.delete(owner);
    }
    if (pending.size > 0) return true;
    this.pendingPosixSuccessors.delete(posixOwner);
    return false;
  }
  private isPosixOwnerAlive(posixOwner: number): boolean {
    return this.hasLivePosixSession(posixOwner) || this.hasLivePendingPosixSuccessor(posixOwner);
  }
  private clearMismatchedPosixSuccessor(connectedOwner: number, actualPosixOwner: number): void {
    if (this.pendingPosixSuccessors.size === 0) return;
    let removed = false;
    for (const [posixOwner, pending] of Array.from(this.pendingPosixSuccessors.entries())) {
      if (posixOwner === actualPosixOwner) continue;
      if (!pending.delete(connectedOwner)) continue;
      removed = true;
      if (pending.size === 0) this.pendingPosixSuccessors.delete(posixOwner);
    }
    if (removed) this.reapPendingPosixSuccessors();
  }
  private reapPendingPosixSuccessors(): void {
    if (this.pendingPosixSuccessors.size === 0) return;
    for (const posixOwner of Array.from(this.pendingPosixSuccessors.keys())) {
      if (this.isPosixOwnerAlive(posixOwner)) continue;
      this.lockTable?.releasePosixOwner(posixOwner);
    }
  }
  private adoptReservationOfd(
    session: Session,
    handle: number,
    ofdBuffer: SharedArrayBuffer,
    reservationState: SharedArrayBuffer,
  ): void {
    const ofd = readSharedOfdBuffer(ofdBuffer);
    if (!ofd) {
      if (ofdBuffer.byteLength >= 32) Atomics.sub(new Int32Array(ofdBuffer), 6, 1);
      return;
    }
    const finish = (ino: number) => {
      try {
        this.ensureLockTable().adoptReservation(
          ino,
          handle,
          ofd.id,
          ofd.originOwner,
          ofdBuffer,
          session.connection.owner,
          reservationState,
        );
      } finally {
        Atomics.sub(new Int32Array(ofdBuffer), 6, 1);
      }
    };
    const resolved = this.resolveLockIno(handle);
    if (resolved instanceof Promise) {
      const pending = resolved
        .then(
          (ino) => {
            finish(ino);
            this.host.sweep();
          },
          () => {
            Atomics.sub(new Int32Array(ofdBuffer), 6, 1);
            this.host.sweep();
          },
        )
        .finally(() => {
          session.pendingOfdAdoptions.delete(pending);
        });
      session.pendingOfdAdoptions.add(pending);
      this.host.trackWork(session, pending);
      return;
    }
    finish(resolved);
  }
  private isSessionLive(owner: number): boolean {
    const session = this.sessionsByOwner.get(owner);
    if (!session) return false;
    return !session.closed && !session.locksReleased && !sessionRevoked(session);
  }
  private hasPendingHandleTransfer(owner: number, handle: number): boolean {
    const session = this.sessionsByOwner.get(owner);
    if (!session) return false;
    const key = session.handles.get(handle);
    return key !== undefined && Atomics.load(session.capabilities, key + 2) > 0;
  }
  private ofdLiveness(): OfdLiveness {
    return {
      isSessionLive: (owner) => this.isSessionLive(owner),
      hasPendingTransfer: (owner, handle) => this.hasPendingHandleTransfer(owner, handle),
    };
  }
  private applyLockOperation(
    session: Session,
    id: number,
    operation: string,
    args: any[],
    ino: number,
  ): unknown {
    const table = this.ensureLockTable();
    const owner = session.connection.owner;
    const posixOwner = this.sessionPosixOwner(session);
    const handle = args[0] as number;
    if (operation === "lockFlock") {
      const [, ofdId, op] = args;
      if (typeof ofdId !== "string" || typeof op !== "number") throw new FilesystemError(28);
      const commit = table.flock(ino, ofdId, owner, op, true, handle);
      if (commit.rollback)
        session.lockTransactions.set(id, { rollback: commit.rollback, settle: commit.settle });
      return commit.errno;
    }
    if (operation === "lockRange") {
      const [, ofdRaw, pid, type, start, len, blocking] = args;
      const ofdId = ofdRaw === null ? undefined : ofdRaw;
      if (
        (ofdId !== undefined && typeof ofdId !== "string") ||
        typeof pid !== "number" ||
        !Number.isInteger(pid) ||
        typeof type !== "number" ||
        typeof start !== "number" ||
        typeof len !== "number" ||
        typeof blocking !== "boolean"
      )
        throw new FilesystemError(28);
      const commit = table.setRangeLock(
        ino,
        ofdId,
        owner,
        pid,
        { type: type as 0 | 1 | 2, start, len },
        blocking,
        true,
        handle,
        posixOwner,
      );
      if (commit.rollback)
        session.lockTransactions.set(id, { rollback: commit.rollback, settle: commit.settle });
      return commit.errno;
    }
    if (operation === "lockGetRange") {
      const [, ofdRaw, type, start, len] = args;
      const ofdId = ofdRaw === null ? undefined : ofdRaw;
      if (
        (ofdId !== undefined && typeof ofdId !== "string") ||
        typeof type !== "number" ||
        typeof start !== "number" ||
        typeof len !== "number"
      )
        throw new FilesystemError(28);
      return table.getRangeLock(
        ino,
        ofdId,
        owner,
        { type: type as 0 | 1 | 2, start, len },
        posixOwner,
      );
    }
    if (operation === "lockReleaseOfd") {
      if (typeof args[1] !== "string") throw new FilesystemError(28);
      table.releaseOfd(ino, args[1], owner, this.ofdLiveness(), args[2] === true);
      return 0;
    }
    if (operation === "lockReleasePosix") {
      table.releasePosix(ino, posixOwner);
      return 0;
    }
    throw new FilesystemError(58);
  }
  lockRequest(
    session: Session,
    id: number,
    operation: string,
    args: any[],
  ): unknown | Promise<unknown> {
    if (this.backend.supportsLocks === false) throw new FilesystemError(58);
    if (operation === "lockHandoffPosix") {
      const successorOwner = args[0];
      if (
        typeof successorOwner !== "number" ||
        !Number.isInteger(successorOwner) ||
        successorOwner <= 0 ||
        successorOwner === session.connection.owner ||
        (this.ownerStates && successorOwner >= this.ownerStates.length)
      ) {
        throw new FilesystemError(28);
      }
      const posixOwner = this.sessionPosixOwner(session);
      const existing = this.sessionsByOwner.get(successorOwner);
      if (existing) {
        if (this.sessionPosixOwner(existing) !== posixOwner) throw new FilesystemError(2);
        return 0;
      }
      if (!this.ownerStates || Atomics.load(this.ownerStates, successorOwner) === 0) {
        let pending = this.pendingPosixSuccessors.get(posixOwner);
        if (!pending) {
          pending = new Set();
          this.pendingPosixSuccessors.set(posixOwner, pending);
        }
        pending.add(successorOwner);
      }
      return 0;
    }
    const handle = args[0];
    if (typeof handle !== "number") throw new FilesystemError(28);
    if (session.pendingOfdAdoptions.size > 0) {
      return this.host
        .trackRequestWork(session, Promise.all(Array.from(session.pendingOfdAdoptions)))
        .then(() => {
          if (sessionRevoked(session) || !this.registered.has(session))
            throw new FilesystemError(11);
          return this.lockRequest(session, id, operation, args);
        });
    }
    const resolved = this.resolveLockIno(handle);
    if (resolved instanceof Promise)
      return this.host.trackRequestWork(session, resolved).then((ino) => {
        if (sessionRevoked(session) || !this.registered.has(session)) throw new FilesystemError(11);
        return this.applyLockOperation(session, id, operation, args, ino);
      });
    return this.applyLockOperation(session, id, operation, args, resolved);
  }
  settleLock(session: Session, id: number, success: boolean): void {
    const settlement = session.lockTransactions.get(id);
    if (!settlement) return;
    session.lockTransactions.delete(id);
    if (!success) {
      settlement.rollback();
      return;
    }
    session.lockResponses.set(id, settlement);
  }
  settleWalk(session: Session, id: number, success: boolean): void {
    const transaction = session.walkTransactions.get(id);
    if (!transaction) return;
    session.walkTransactions.delete(id);
    if (success) {
      transaction.commit();
      session.walkResponses.set(id, transaction.cancel);
    } else transaction.rollback();
  }
  retainReference(session: Session, handle: number): void {
    const key = session.handles.get(handle)!;
    for (;;) {
      const count = Atomics.load(session.capabilities, key + 1);
      if (count < 0) throw new FilesystemError(8);
      if (count === 0x7fffffff) throw new FilesystemError(33);
      if (Atomics.compareExchange(session.capabilities, key + 1, count, count + 1) === count) break;
    }
    session.references.set(handle, (session.references.get(handle) ?? 0) + 1);
  }
  releaseReference(session: Session, handle: number): void {
    const owned = session.references.get(handle) ?? 0;
    if (!owned) throw new FilesystemError(8);
    const key = session.handles.get(handle)!;
    for (;;) {
      const count = Atomics.load(session.capabilities, key + 1);
      if (count <= 0) throw new FilesystemError(8);
      const forget = count === 1 && Atomics.load(session.capabilities, key + 2) === 0;
      if (
        Atomics.compareExchange(session.capabilities, key + 1, count, forget ? -1 : count - 1) !==
        count
      )
        continue;
      // A synchronous reservation publishes while holding a temporary ordinary reference.
      // Recheck after revocation before dropping the backend's last pin.
      if (forget && Atomics.load(session.capabilities, key + 2) > 0)
        Atomics.store(session.capabilities, key + 1, 0);
      if (owned > 1) session.references.set(handle, owned - 1);
      else session.references.delete(handle);
      if (forget && Atomics.load(session.capabilities, key + 1) === -1)
        this.forget(session, handle, key);
      return;
    }
  }
  trimLiveSessions(): void {
    for (const peer of this.registered) if (!isRevoked(peer.connection)) this.trim(peer);
  }
  checkSocketTree(session: Session, operation: string, args: any[]): void {
    if (
      operation !== "bindSocket" ||
      !session.socketScope ||
      !(this.backend instanceof MemoryBackend)
    )
      return;
    const error = this.backend.fs.socketParentAccess(session.socketScope.root, args[0]);
    if (error) throw new FilesystemError(error);
  }
  finishSocketOperation(session: Session, operation: string, result: any, args: any[]): void {
    const scope = session.socketScope;
    if (!scope) return;
    if (
      (operation === "bindSocket" || operation === "bindSocketPath") &&
      result &&
      !("error" in result)
    ) {
      const binding = operation === "bindSocketPath" ? result.binding : result;
      const name = operation === "bindSocketPath" ? result.name : args[1];
      this.backend.retain(binding.parent);
      this.backend.retain(binding.node);
      scope.leases.set(args[2], { binding, name });
      this.pin(session, binding.parent);
      this.pin(session, binding.node);
    }
    if (operation !== "unbindSocket" || (result !== 0 && result !== 44)) return;
    const owned = scope.leases.get(args[2]);
    if (!owned) return;
    scope.leases.delete(args[2]);
    this.backend.release(owned.binding.node);
    this.backend.release(owned.binding.parent);
  }
  releaseSessionLocks(session: Session): void {
    session.locksReleased = true;
    const posixOwner = this.sessionPosixOwner(session);
    const posixGroup = this.sessionsByPosixOwner.get(posixOwner);
    if (posixGroup) {
      posixGroup.delete(session);
      if (posixGroup.size === 0) this.sessionsByPosixOwner.delete(posixOwner);
    }
    for (const cancel of Array.from(session.lockWaiters.values())) cancel();
    session.lockWaiters.clear();
    for (const id of Array.from(session.lockTransactions.keys()))
      this.settleLock(session, id, false);
    for (const [id, settlement] of Array.from(session.lockResponses.entries())) {
      const retained = session.retainedRequests.get(id);
      if (retained && requestCancelled(retained)) settlement.rollback();
      else settlement.settle?.();
    }
    session.lockResponses.clear();
    this.lockTable?.releaseSession(
      session.connection.owner,
      this.ofdLiveness(),
      posixOwner,
      !this.isPosixOwnerAlive(posixOwner),
    );
  }
}
