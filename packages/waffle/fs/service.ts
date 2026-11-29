import type { OperationBinding } from "../browser/operations/protocol.js";
import {
  requestMemorySections,
  waitForRequestQuiescence,
  captureRequestMemory,
  retireRequestMemory,
  requestTransportError,
  requestCancelled,
} from "./request-memory.js";
import { atomicsWaitAsync } from "../proc/intrinsics/host.js";
import { WatchService } from "./watch/watch-service.js";
import { ResidentGrantAuthority } from "./publication-grant.js";
import { reportRuntimeStartup, type RuntimeStartupObserver } from "./startup.js";
import { MemoryBackend, type FilesystemBackend } from "./backend.js";
import {
  FilesystemError,
  errno,
  isRevoked,
  revokeFilesystem,
  revokeFilesystemService,
  waitForFilesystemQuiescence,
  wake,
  sameFilesystemIdentity,
  reserveIdentityCapability,
  releaseFilesystemReservation,
  type FilesystemIdentity,
  type FilesystemConnection,
  type RequestMessage,
  type SegmentAnnouncement,
} from "./protocol.js";
import { FilesystemRequests, collectFailures } from "./service/requests.js";
import { FilesystemSessions, sessionRevoked, type Session } from "./service/sessions.js";
import { FilesystemPublication } from "./service/publication.js";

let connectObserved: (
  owner: FilesystemService,
  connection: FilesystemConnection,
  acceptResolve: (id: number) => void,
) => void;
interface ShutdownOwner {
  readonly done: Promise<void>;
  readonly sessions: readonly Session[];
}
/** One serial owner of the tree. No request ever waits for a guest acknowledgment. */
export class FilesystemService {
  static {
    connectObserved = (owner, connection, acceptResolve) =>
      owner.#connect(connection, acceptResolve);
  }

  private readonly sessions: FilesystemSessions;
  private readonly requests: FilesystemRequests;
  private readonly publication: FilesystemPublication;
  private sweeping = false;
  private ownerStopping = false;
  private ownerDraining: Promise<void> | undefined;
  private shutdownOwner: ShutdownOwner | undefined;
  private refusedConnections = new Set<FilesystemConnection>();
  residentPublication: ResidentGrantAuthority | undefined;
  private watchService?: WatchService;
  private disposingWatches = false;
  constructor(private backend: FilesystemBackend) {
    this.sessions = new FilesystemSessions(backend, {
      trackWork: (session, work) => this.requests.trackWork(session, work),
      trackRequestWork: (session, work) => this.requests.trackRequestWork(session, work),
      sweep: () => this.sweep(),
    });
    this.publication = new FilesystemPublication(backend, this.sessions, {
      retainResidentGrant: (backend, session, handle, workspace, kind) =>
        this.retainResidentGrant(backend, session, handle, workspace, kind),
      trackWork: (session, work) => this.requests.trackWork(session, work),
      sweep: () => this.sweep(),
    });
    this.requests = new FilesystemRequests(backend, this.sessions, this.publication, {
      isStopping: () => this.ownerStopping,
      sweep: () => this.sweep(),
      sweepAfterCompletion: () => this.sweepSessions(false),
      close: (session) => this.close(session),
      announceSegments: (segments) => this.announceSegments(segments),
      watchRequest: (session, id, operation, args) =>
        this.watchRequest(session, id, operation, args),
      settleWatch: (session, id, success) => this.settleWatch(session, id, success),
    });
  }
  attachSocketScope(
    guest: Pick<FilesystemIdentity, "owner" | "sections">,
    directory: number,
    connection: FilesystemConnection,
  ) {
    const source = this.sessions.find((session) =>
      sameFilesystemIdentity(session.connection, guest),
    );
    if (!source) throw new FilesystemError(76);
    if (sessionRevoked(source)) throw new FilesystemError(11);
    if (!source.handles.has(directory)) throw new FilesystemError(76);
    this.sessions.check(source, directory);
    if (this.backend.supportsSockets === false) throw new FilesystemError(58);
    if (
      !(this.backend instanceof MemoryBackend) ||
      this.backend.fs.stat(directory).kind !== "directory"
    )
      throw new FilesystemError(76);
    if (isRevoked(connection)) throw new FilesystemError(11);
    if (connection.revocations.length !== 1) throw new FilesystemError(76);
    if (!(this.backend.fs.permissions(directory).access & 1)) throw new FilesystemError(2);
    const reservation = reserveIdentityCapability(source.connection, directory, connection);
    try {
      this.connect(connection);
      const target = this.sessions.find((session) => session.connection === connection);
      if (!target) throw new FilesystemError(11);
      target.socketScope = { root: directory, leases: new Map() };
      return { root: directory, rootIno: this.backend.fs.stat(directory).ino, reservation };
    } catch (error) {
      releaseFilesystemReservation(reservation);
      revokeFilesystem(connection);
      this.sweep();
      throw error;
    }
  }
  connect(connection: FilesystemConnection): void {
    this.#connect(connection);
  }
  #connect(connection: FilesystemConnection, acceptResolve?: (id: number) => void): void {
    if (this.ownerStopping) {
      this.refuseConnection(connection);
      throw new FilesystemError(11);
    }
    if (connection.publication && !(this.backend instanceof MemoryBackend))
      throw new FilesystemError(58, "publication requires a synchronous memory backend");
    if (this.backend instanceof MemoryBackend) {
      this.backend.attachServiceRoot(connection, connection.publication?.buffers, () =>
        this.sweep(),
      );
    } else {
      this.backend.attachShared?.(connection.shared);
    }
    this.requests.attachBudget(connection);
    const session = this.sessions.register(connection);
    Atomics.store(session.capabilities, 0, session.transient.size);
    this.sweep();
    // Adopting a child pin can make the live parent's final detached pin collectible.
    this.sessions.trimLiveSessions();
    // The launch snapshot can be older than the tree. Every segment that exists now is offered
    // again, so an agent that reaches its event loop attaches what its snapshot lacked.
    this.announceSegments(this.backend.sharedSegments?.() ?? [], [session]);
    const receive = ({ data }: MessageEvent<RequestMessage>) => {
      try {
        this.requests.receive(session, data);
      } catch {
        this.requests.signalTransportFailure(session, "protocol");
      }
    };
    connection.port.onmessage = acceptResolve
      ? (event: MessageEvent<RequestMessage>) => {
          receive(event);
          this.requests.observeAcceptedResolve(session, event.data, acceptResolve);
        }
      : receive;
    connection.port.onmessageerror = () => this.requests.signalTransportFailure(session);
    connection.port.start();
    this.requests.bindTransport(session);
  }
  /** Offers segments by index. Delivery is never awaited or acknowledged: a blocked agent
   * cannot receive it, and reaches those pages through the owner until it can. */
  private announceSegments(
    segments: readonly { buffer: SharedArrayBuffer; index: number }[],
    sessions?: readonly Session[],
  ): void {
    if (!segments.length) return;
    const announcements = segments.map(({ index, buffer }): SegmentAnnouncement => ({
      segment: index,
      buffer,
    }));
    for (const peer of sessions ?? this.sessions.all()) {
      if (peer.closed || sessionRevoked(peer)) continue;
      for (const announcement of announcements) peer.connection.port.postMessage(announcement);
    }
  }
  private async closeWorkspace(connection: FilesystemConnection): Promise<void> {
    const session = this.sessions.find(
      (peer) => peer.connection.capabilities === connection.capabilities,
    );
    if (!session) return;
    await waitForFilesystemQuiescence(session.connection);
    await this.requests.idle();
    await Promise.all(Array.from(session.preparations));
    await this.requests.idle();
    this.close(session);
    if (this.sessions.has(session)) throw new FilesystemError(6);
  }
  private refuseConnection(connection: FilesystemConnection): void {
    if (
      connection.reservations.some(
        (reservation) => Atomics.load(new Int32Array(reservation.state), 1) === 0,
      )
    )
      this.refusedConnections.add(connection);
    revokeFilesystem(connection);
    connection.port.close();
  }
  private watchRequest(
    session: Session,
    requestId: number,
    operation: string,
    args: any[],
  ): unknown {
    const [a, b] = args;
    const request = session.pending.get(requestId);
    const cancelled = () =>
      sessionRevoked(session) ||
      !this.sessions.has(session) ||
      !request ||
      requestCancelled(request);
    if (operation === "watchOpen") {
      if (this.backend.watchOpen) {
        const register = (id: number) => {
          if (cancelled()) {
            this.backend.watchClose?.(session.connection.owner, id);
            throw new FilesystemError(11);
          }
          session.watchTransactions.set(requestId, {
            cancel: () => this.backend.watchClose?.(session.connection.owner, id),
            release: undefined,
          });
          return id;
        };
        const opening = this.backend.watchOpen(session.connection.owner, a, b, cancelled);
        return opening instanceof Promise
          ? this.requests.trackRequestWork(session, opening).then(register)
          : register(opening);
      }
      if (!(this.backend instanceof MemoryBackend)) throw new FilesystemError(58);
      this.watchService ??= new WatchService(this.backend);
      const id = this.watchService.open(session.connection.owner, a, b, cancelled);
      session.watchTransactions.set(requestId, {
        cancel: () => this.watchService?.close(session.connection.owner, id),
        release: undefined,
      });
      return id;
    }
    if (operation === "watchRead") {
      if (this.backend.watchRead) {
        const register = (held: import("./watch/watch-subscriptions.js").HeldWatchBatch) => {
          if (cancelled()) {
            held.rollback();
            throw new FilesystemError(11);
          }
          if (held.needsSettlement)
            session.watchTransactions.set(requestId, {
              cancel: held.rollback,
              release: held.release,
            });
          else held.release();
          return held.batch;
        };
        const reading = this.backend.watchRead(session.connection.owner, a, cancelled);
        return reading instanceof Promise
          ? this.requests.trackRequestWork(session, reading).then(register)
          : register(reading);
      }
      if (!this.watchService) throw new FilesystemError(8);
      const held = this.watchService.readHeld(session.connection.owner, a);
      if (held.needsSettlement)
        session.watchTransactions.set(requestId, { cancel: held.rollback, release: held.release });
      else held.release();
      return held.batch;
    }
    if (operation === "watchDrain") {
      if (this.backend.watchDrain) {
        const register = (held: import("./watch/watch-service.js").HeldWatchDrain) => {
          if (cancelled()) {
            held.rollback();
            throw new FilesystemError(11);
          }
          if (held.needsSettlement)
            session.watchTransactions.set(requestId, {
              cancel: held.rollback,
              release: held.release,
            });
          else held.release();
          return { entries: held.entries, more: held.more };
        };
        const draining = this.backend.watchDrain(session.connection.owner, cancelled);
        return draining instanceof Promise
          ? this.requests.trackRequestWork(session, draining).then(register)
          : register(draining);
      }
      if (!this.watchService) return { entries: [], more: false };
      const held = this.watchService.drainHeld(session.connection.owner);
      if (held.needsSettlement)
        session.watchTransactions.set(requestId, { cancel: held.rollback, release: held.release });
      else held.release();
      return { entries: held.entries, more: held.more };
    }
    if (operation === "watchClose") {
      if (this.backend.watchClose) {
        const closing = this.backend.watchClose(session.connection.owner, a);
        if (closing) return this.requests.trackRequestWork(session, closing);
        return undefined;
      }
      this.watchService?.close(session.connection.owner, a);
      return;
    }
    throw new FilesystemError(58);
  }
  private cancelSessionWatchResponses(session: Session): void {
    for (const [id, watch] of session.watchResponses) {
      session.watchResponses.delete(id);
      watch.cancel();
    }
  }
  private settleWatch(session: Session, id: number, success: boolean): void {
    const transaction = session.watchTransactions.get(id);
    if (!transaction) return;
    session.watchTransactions.delete(id);
    if (!success) {
      transaction.cancel();
      return;
    }
    session.watchResponses.set(id, {
      cancel: transaction.cancel,
      release: transaction.release,
    });
  }
  sweep(): void {
    this.sweepSessions(true);
  }
  private sweepSessions(reapOfds: boolean): void {
    if (this.shutdownOwner) return;
    // A close can itself wait for a holder that dies later. Recover dead owners even
    // on reentry, while keeping session close and release bookkeeping non-reentrant.
    for (const session of this.sessions.all())
      if (Atomics.load(new Int32Array(session.connection.revocations[0]!), 0) === 2)
        this.backend.revokeOwner?.(session.connection.owner, session.epoch);
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      for (const session of this.sessions.all()) if (sessionRevoked(session)) this.close(session);
      if (reapOfds) this.sessions.recheckLocks();
    } finally {
      this.sweeping = false;
    }
  }
  private close(session: Session): void {
    if (this.shutdownOwner) return;
    if (requestTransportError(session.requests)) session.transportFailed = true;
    this.releaseSession(session);
  }
  private releaseSession(session: Session): void {
    if (session.releaseState?.kind === "running") return;
    if (session.releaseState?.kind === "failed") throw session.releaseState.error;
    session.releaseState = { kind: "running" };
    try {
      this.releaseSessionPins(session);
      session.releaseState = undefined;
    } catch (error) {
      session.releaseState = { kind: "failed", error };
      throw error;
    }
  }
  private releaseSessionPins(session: Session): void {
    this.cancelSessionWatchResponses(session);
    this.watchService?.closeOwner(session.connection.owner);
    this.backend.closeWatchOwner?.(session.connection.owner);
    this.sessions.releaseSessionLocks(session);
    session.namespace?.close();
    this.publication.stopSessionReader(session);
    if (!session.transportFailed) revokeFilesystem(session.connection);
    const ownRevocation = Atomics.load(new Int32Array(session.connection.revocations[0]!), 0);
    if (session.quiescing) return;
    // Revocation precedes the admission-count observation. Looking only at held locks misses
    // an entrant between admission and acquisition, which may still be touching a pin or page.
    if (session.transportFailed && ownRevocation !== 2 && requestMemorySections(session.requests)) {
      session.quiescing ??= this.requests.trackWork(
        session,
        waitForRequestQuiescence(session.connection, session.requests).then(() => {
          session.quiescing = undefined;
          this.sweep();
        }),
      );
      return;
    }
    if (
      !session.transportFailed &&
      ownRevocation !== 2 &&
      Atomics.load(new Int32Array(session.connection.sections), 0)
    ) {
      session.quiescing ??= this.requests.trackWork(
        session,
        waitForFilesystemQuiescence(session.connection).then(() => {
          // The field controls rearming; work retains this original outcome after it clears.
          session.quiescing = undefined;
          this.sweep();
        }),
      );
      return;
    }
    // Keep the session open until every already-dispatched write/append publishes its
    // authoritative commit or abort state; request()'s finally calls sweep() on completion.
    if (session.inFlightWrites.size) return;
    if (ownRevocation === 2) this.backend.revokeOwner?.(session.connection.owner, session.epoch);
    // A discard can be lost when a port closes. Retirement settles what remains, before this
    // session's file pins and request blocks go: a committed write is applied, never dropped.
    this.requests.settleStages(session);
    this.requests.cancelPendingRequests(session);
    wake(session.connection);
    this.sessions.releaseWalks(session);
    for (const id of session.watchTransactions.keys()) this.settleWatch(session, id, false);
    this.cancelSessionWatchResponses(session);
    session.watchResponses.clear();
    this.sessions.clearHandles(session);
    this.requests.clearReplies(session);
    this.publication.releasePins(session);
    session.connection.port.close();
    session.closed = true;
    this.requests.retireTransport(session);
    if (!session.handles.size) {
      const publication = session.connection.publication;
      if (publication && !this.publication.retirePublication(session)) return;
      this.sessions.remove(session);
    }
    this.closeDisposedWatchAccount();
    this.publication.releaseStopped();
  }
  resources() {
    const backend = this.backend.resources?.() ?? {};
    let socketLeases = 0,
      socketScopes = 0;
    let workspaceCursors = 0,
      walks = 0,
      walkGrants = 0;
    let retained = 0,
      transient = 0,
      responses = 0,
      capabilityBytes = 0;
    for (const session of this.sessions.all()) {
      socketScopes += session.socketScope ? 1 : 0;
      socketLeases += session.socketScope?.leases.size ?? 0;
      workspaceCursors += session.namespace?.size ?? 0;
      walks += session.walks?.size ?? 0;
      walkGrants += session.walks?.liveGrants ?? 0;
      retained += session.handles.size;
      responses += session.responses.size;
      capabilityBytes += session.connection.capabilities.byteLength;
      for (const handle of session.transient.keys())
        if (Atomics.load(session.capabilities, session.handles.get(handle)! + 1) === 0) transient++;
    }
    const ownerStateBytes =
      this.sessions.all().next().value?.connection.ownerStates.byteLength ?? 0;
    const readers = this.publication.readerResources();
    const requestTransportBytes = this.requests.budgetBytes();
    return Object.assign(
      {
        ...backend,
        requestTransportBytes,
        workspaceCursors,
        walks,
        walkGrants,
        socketLeases,
        socketScopes,
        ownerStateBytes,
        clients: this.sessions.size,
        retained,
        transient,
        responses,
        capabilityBytes,
        metadataBytes: (backend.metadataBytes ?? 0) + capabilityBytes + ownerStateBytes,
        bytes: (backend.bytes ?? 0) + capabilityBytes + ownerStateBytes + requestTransportBytes,
      },
      readers,
    );
  }
  drainForOwner(): Promise<void> {
    if (this.ownerDraining) return this.ownerDraining;
    this.ownerStopping = true;
    // Keep actual records before revocation can sweep them out of the service set.
    const sessions = this.requests.snapshotOwners(this.sessions.all());
    const quiescence = sessions.flatMap((session) =>
      session.quiescing ? [session.quiescing] : [],
    );
    const waits = quiescence.concat(
      sessions.map((session) => waitForFilesystemQuiescence(session.connection)),
    );
    return (this.ownerDraining = this.drainOwnerWork(sessions, waits));
  }
  private async drainOwnerWork(sessions: Session[], quiescence: Promise<void>[]): Promise<void> {
    await Promise.all(quiescence);
    await Promise.all(
      sessions.flatMap((session) => (session.reader ? [session.reader.stop()] : [])),
    );
    await this.requests.idle();
    await Promise.all(sessions.flatMap((session) => Array.from(session.preparations)));
    await this.requests.idle();
    await Promise.all(this.requests.running());
    await this.requests.idle();
    this.sweep();
    if (
      this.requests.hasRunning() ||
      sessions.some((session) => session.preparations.size || session.pending.size)
    )
      throw new FilesystemError(6, "filesystem owner still has pending work");
  }
  private closeDisposedWatchAccount(): void {
    if (this.disposingWatches && !this.sessions.size && this.backend instanceof MemoryBackend)
      this.backend.watchAccount.close();
  }
  beginDispose(): void {
    this.backend.beginDispose?.();
  }
  dispose(): void {
    if (this.shutdownOwner) return;
    this.disposingWatches = true;
    this.sessions.disposeLocks();
    this.residentPublication?.dispose();
    for (const session of this.sessions.all()) this.close(session);
    this.closeDisposedWatchAccount();
  }
  shutdown(): Promise<void> {
    if (this.shutdownOwner) return this.shutdownOwner.done;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const done = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const sessions = this.requests.snapshotOwners(this.sessions.all(), true);
    const owner = { done, sessions };
    this.shutdownOwner = owner;
    this.ownerStopping = true;
    this.sessions.disposeLocks();
    this.backend.beginShutdown?.();
    for (const session of sessions) this.publication.stopSessionReader(session);
    const fences = sessions.map((session) => this.shutdownFence(session));
    void this.drainShutdown(owner, fences).then(resolve, reject);
    return done;
  }
  private async shutdownFence(session: Session): Promise<void> {
    revokeFilesystemService(session.connection);
    const quiesced = waitForFilesystemQuiescence(session.connection);
    let done = false;
    void quiesced.finally(() => {
      done = true;
      wake(session.connection);
    });
    const signal = new Int32Array(session.connection.signal);
    while (!done) {
      const observed = Atomics.load(signal, 0);
      if (requestTransportError(session.requests)) {
        session.transportFailed = true;
        await this.requests.drainFailedSessionRequests(session);
        break;
      }
      const waiting = atomicsWaitAsync(signal, 0, observed);
      if (waiting.async) await waiting.value;
    }
    await quiesced;
  }
  private async drainShutdown(owner: ShutdownOwner, fences: Promise<void>[]): Promise<void> {
    const failures: unknown[] = [];
    collectFailures(await Promise.allSettled(fences), failures);
    await this.requests.drainShutdownWork(failures);
    if (
      this.residentPublication ||
      owner.sessions.some(
        (session) =>
          session.connection.residentPublication ||
          (session.connection.publication && !session.connection.publication.buffers.pageReaders),
      )
    )
      failures.push(new FilesystemError(6, "ordinary shutdown cannot finalize publication owners"));
    this.throwShutdownFailures(failures);
    this.recoverShutdownOwners(owner.sessions, failures);
    this.throwShutdownFailures(failures);
    for (const session of owner.sessions) {
      try {
        await this.releaseShutdownSession(session);
      } catch (error) {
        failures.push(error);
      }
    }
    if (
      !failures.length &&
      Array.from(this.refusedConnections).some((connection) =>
        connection.reservations.some(
          (reservation) => Atomics.load(new Int32Array(reservation.state), 1) === 0,
        ),
      )
    )
      failures.push(new FilesystemError(6, "filesystem has unresolved refused transfers"));
    this.throwShutdownFailures(failures);
    await this.backend.close?.();
    if (this.backend instanceof MemoryBackend) this.backend.watchAccount.close();
  }
  private recoverShutdownOwners(sessions: readonly Session[], failures: unknown[]): void {
    for (const session of sessions) {
      if (Atomics.load(new Int32Array(session.connection.revocations[0]!), 0) !== 2) continue;
      try {
        this.backend.revokeOwner?.(session.connection.owner, session.epoch);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  private async releaseShutdownSession(session: Session): Promise<void> {
    for (;;) {
      await this.shutdownFence(session);
      this.releaseSession(session);
      if (!session.quiescing) break;
    }
    if (this.sessions.has(session))
      throw new FilesystemError(6, "filesystem session retains unresolved transfers");
  }
  private throwShutdownFailures(failures: readonly unknown[]): void {
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "filesystem shutdown failed");
  }
  private retainResidentGrant(
    backend: MemoryBackend,
    session: Session,
    handle: number,
    workspace: string,
    kind: "workspace" | "file",
  ) {
    this.residentPublication ??= new ResidentGrantAuthority(backend, session.epoch, workspace, {
      root: session.connection,
      connect: (connection) => this.connect(connection),
      adopt: (connection, reservation) => this.sessions.adoptWorkspace(connection, reservation),
      close: (connection) => this.closeWorkspace(connection),
    });
    if (this.residentPublication.workspace !== workspace) throw new FilesystemError(28);
    return this.residentPublication.retain(handle, kind);
  }
}
function attachSocketScopeControl(
  owner: FilesystemService,
  data: {
    connect: FilesystemConnection;
    socketScope: { guest: Pick<FilesystemIdentity, "owner" | "sections">; directory: number };
    reply: MessagePort;
  },
): void {
  try {
    data.reply.postMessage({
      value: owner.attachSocketScope(
        data.socketScope.guest,
        data.socketScope.directory,
        data.connect,
      ),
    });
  } catch (error) {
    revokeFilesystem(data.connect);
    data.connect.port.close();
    retireRequestMemory(captureRequestMemory(data.connect.requests));
    data.reply.postMessage({ error: errno(error) });
  }
  // The page closes its receiving port after delivery; closing this sender can discard replies.
}

function failureDiagnostic(error: unknown) {
  let message = "Unknown filesystem worker error";
  let stack: string | undefined;
  try {
    message = String(error) || message;
  } catch {
    /* Rejection reasons need not be printable. */
  }
  try {
    const value = error && typeof error === "object" && "stack" in error ? error.stack : undefined;
    if (typeof value === "string") stack = value;
  } catch {
    /* A stack getter can throw too. */
  }
  const detail = {
    name: diagnosticField(error, "name"),
    code: diagnosticField(error, "code"),
    vfs: diagnosticField(error, "vfs"),
  };
  if (detail.name === "VfsError") message = diagnosticField(error, "message") ?? message;
  const released = diagnosticReleased(error);
  return {
    type: "filesystem-error",
    message,
    stack,
    ...detail,
    ...(released !== undefined ? { released } : {}),
  };
}
function diagnosticField(error: unknown, key: string): string | undefined {
  try {
    if (!error || typeof error !== "object") return;
    const value: unknown = Reflect.get(error, key);
    return typeof value === "string" ? value : undefined;
  } catch {
    /* Diagnostics must survive hostile property getters. */
    return;
  }
}
function diagnosticReleased(error: unknown): boolean | undefined {
  try {
    if (!error || typeof error !== "object") return undefined;
    const value: unknown = Reflect.get(error, "released");
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}
function isCancellationError(error: unknown): boolean {
  if (error instanceof FilesystemError && error.errno === 11) return true;
  const name = diagnosticField(error, "name");
  return name === "AbortError";
}

export interface FilesystemWorkerCallbacks {
  readonly onState?: (status: "waiting" | "ready") => void;
  readonly onOwnershipLost?: () => void;
  readonly onFatalError?: (error: unknown, released: boolean) => void;
}

async function prepareAcceptance(binding: OperationBinding) {
  try {
    const { captureAcceptance } = await import("../browser/operations/writer.js");
    return captureAcceptance(binding);
  } catch {
    return undefined;
  }
}

function backendOptions(data: Record<string, unknown>): Record<string, unknown> {
  if (data.operations === undefined) return data;
  const options = { ...data };
  delete options.operations;
  return options;
}

/** Installs the service in a browser/Bun worker without importing any app code. */
export function installFilesystemWorker(
  scope: {
    onmessage: ((event: MessageEvent<any>) => void) | null;
    postMessage: (message: unknown) => void;
  },
  backendFactory: (
    options: any,
    onStartupStage?: RuntimeStartupObserver,
    signal?: AbortSignal,
    onWaiting?: () => void,
    callbacks?: FilesystemWorkerCallbacks,
  ) => FilesystemBackend | Promise<FilesystemBackend> = (options) =>
    new MemoryBackend(undefined, undefined, undefined, undefined, options.connect),
): void {
  // Selection belongs to the controller, never to guest filesystem requests.
  let service: Promise<FilesystemService> | undefined;
  let resolvedService: FilesystemService | undefined;
  let errorReported = false;
  let onStartupStage: RuntimeStartupObserver | undefined;
  const startupAbort = new AbortController();
  let disposing = false;
  let beginDisposeRequested = false;
  const callbacks: FilesystemWorkerCallbacks = {
    onState(status) {
      if (!disposing) scope.postMessage({ type: "filesystem-state", status });
    },
    onOwnershipLost() {
      scope.postMessage({ type: "filesystem-ownership-lost" });
    },
    onFatalError(error, released) {
      if (disposing || errorReported) return;
      errorReported = true;
      try {
        scope.postMessage({ ...failureDiagnostic(error), released });
      } catch {
        /* Diagnostic delivery failure is non-fatal when retaining locks. */
      }
    },
  };
  scope.onmessage = ({ data }) => {
    if (data?.beginDispose === true) {
      beginDisposeRequested = true;
      if (resolvedService) resolvedService.beginDispose();
      else
        void service?.then(
          (owner) => owner.beginDispose(),
          () => {},
        );
      return;
    }
    if (data?.dispose === true) {
      if (disposing) return;
      disposing = true;
      startupAbort.abort();
      void (service ?? Promise.resolve(undefined))
        .then(
          (owner) =>
            owner
              ? owner
                  .shutdown()
                  .then(() => ({ released: true as boolean, error: undefined as unknown }))
              : { released: true as boolean, error: undefined as unknown },
          (error) => {
            const released = diagnosticReleased(error);
            if (released === false) return { released: false, error };
            if (released === true) {
              return isCancellationError(error)
                ? { released: true, error: undefined }
                : { released: true, error };
            }
            return { released: true, error: undefined };
          },
        )
        .then(
          ({ released, error }) => {
            if (error !== undefined) {
              scope.postMessage({
                type: "filesystem-disposed",
                error: failureDiagnostic(error).message,
                released,
              });
            } else {
              scope.postMessage({ type: "filesystem-disposed", released });
            }
          },
          (error) => {
            const released = diagnosticReleased(error);
            scope.postMessage({
              type: "filesystem-disposed",
              error: failureDiagnostic(error).message,
              ...(released !== undefined ? { released } : {}),
            });
          },
        );
      return;
    }
    if (disposing) {
      data.connect?.port.close();
      return;
    }
    service ??= Promise.resolve()
      .then(() => {
        const connection = data.connect;
        const options = backendOptions(data);
        if (connection) {
          onStartupStage = filesystemStartupReporter(scope, data.observeStartup === true, options);
          reportRuntimeStartup(
            data.observeStartup ? onStartupStage : undefined,
            "filesystem-connected",
          );
        }
        return backendFactory(
          options,
          onStartupStage,
          startupAbort.signal,
          () => {
            if (!disposing) scope.postMessage({ type: "filesystem-state", status: "waiting" });
          },
          callbacks,
        );
      })
      .then((backend) => {
        const owner = new FilesystemService(backend);
        resolvedService = owner;
        if (beginDisposeRequested) owner.beginDispose();
        return owner;
      });
    void service
      .then(async (owner) => {
        if (disposing) {
          data.connect?.port.close();
          return;
        }
        if (data.socketScope && data.connect && data.reply) {
          attachSocketScopeControl(owner, data);
        } else if (data.connect) {
          const acceptResolve = data.operations
            ? await prepareAcceptance(data.operations)
            : undefined;
          if (disposing) return data.connect.port.close();
          if (acceptResolve) connectObserved(owner, data.connect, acceptResolve);
          else owner.connect(data.connect);
          scope.postMessage({ type: "filesystem-state", status: "ready" });
          reportRuntimeStartup(onStartupStage, "filesystem-ready");
          onStartupStage = undefined;
        } else if (data.sweep) owner.sweep();
      })
      .catch((error) => {
        if (disposing) {
          data.connect?.port.close();
          return;
        }
        if (errorReported) return;
        errorReported = true;
        try {
          scope.postMessage(failureDiagnostic(error));
        } catch {
          /* The worker error below also covers a failed diagnostic transfer. */
        } finally {
          // A rejected async message handler alone does not dispatch a worker error event.
          if (diagnosticReleased(error) !== false) {
            setTimeout(() => {
              throw error;
            }, 0);
          }
        }
      });
  };
}

function filesystemStartupReporter(
  scope: { postMessage(message: unknown): void },
  observe: boolean,
  options: ReturnType<typeof backendOptions>,
): RuntimeStartupObserver | undefined {
  if (!observe && options.mode === "memory") return;
  return (stage, timestamp) => {
    if (observe || stage === "filesystem-lock-acquired")
      scope.postMessage({ type: "filesystem-startup", stage, timestamp });
  };
}
