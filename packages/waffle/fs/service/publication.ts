import { MemoryBackend, type FilesystemBackend } from "../backend.js";
import { WRITE_FILE_DURABLE } from "../durable-write.js";
import {
  encodeEffects,
  mutationIntent,
  mutationValue,
  publicationCut,
  type PublicationAdmission,
} from "../publication.js";
import { ReaderLifetime } from "../workspace/workspace-protocol.js";
import { WorkspaceReadAuthority, WorkspaceReadBudget } from "../workspace/workspace-read.js";
import { FilesystemError } from "../protocol.js";
import { NamespaceAuthority } from "./namespace.js";
import type { FilesystemSessions, Session } from "./sessions.js";

interface PublicationHost {
  retainResidentGrant(
    backend: MemoryBackend,
    session: Session,
    handle: number,
    workspace: string,
    kind: "workspace" | "file",
  ): unknown;
  trackWork<T>(session: Session, done: Promise<T>): Promise<T>;
  sweep(): void;
}

interface PublicationExecution {
  execute(
    session: Session,
    id: number,
    operation: string,
    args: unknown[],
    data: Uint8Array,
  ): unknown;
  finishResult(
    session: Session,
    id: number,
    operation: string,
    result: unknown,
    args: unknown[],
  ): unknown;
}

export class FilesystemPublication {
  private readBudget?: WorkspaceReadBudget;
  constructor(
    private readonly backend: FilesystemBackend,
    private readonly sessions: FilesystemSessions,
    private readonly host: PublicationHost,
  ) {}
  readerResources() {
    return this.backend instanceof MemoryBackend
      ? (this.readBudget?.resources(this.backend) ?? {})
      : {};
  }
  cancelReader(session: Session, id: number): void {
    session.reader?.cancel(id);
  }
  releasePins(session: Session): void {
    if (this.backend instanceof MemoryBackend)
      for (const id of session.publicationPins ?? [])
        this.backend.shared.publication?.releasePin(id);
    session.publicationPins?.clear();
  }

  releaseStopped(): void {
    if (
      !this.sessions.size &&
      this.backend instanceof MemoryBackend &&
      this.backend.shared.publication?.stopped
    )
      this.backend.shared.publication.releaseStopped();
  }
  prepareRead(session: Session, id: number, operation: string, args: unknown[]): Promise<unknown> {
    if (
      !(this.backend instanceof MemoryBackend) ||
      !session.connection.publication?.observer ||
      args[0] !== session.connection.publication.observer
    )
      throw new FilesystemError(2);
    session.reader ??= new WorkspaceReadAuthority(
      this.backend,
      (this.readBudget ??= new WorkspaceReadBudget(
        session.connection.publication.buffers.readerLifetimes?.byteLength,
      )),
      new ReaderLifetime(session.connection.publication),
    );
    return session.reader.invoke(operation, args, id);
  }
  cancel(session: Session, admission?: PublicationAdmission): void {
    if (!admission || !session.connection.publication || !(this.backend instanceof MemoryBackend))
      return;
    this.backend.shared.publication?.cancel(session.connection.publication.session, admission);
  }
  execute(
    execution: PublicationExecution,
    session: Session,
    id: number,
    operation: string,
    args: unknown[],
    data: Uint8Array,
    admission?: PublicationAdmission,
  ): unknown {
    const durable = operation === WRITE_FILE_DURABLE;
    const captureDurable = durable ? this.backend.captureDurableMutation : undefined;
    if (!(this.backend instanceof MemoryBackend)) throw new FilesystemError(58);
    const backend = this.backend,
      domain = backend.shared.publication!,
      connection = session.connection.publication;
    if (!connection) throw new FilesystemError(2);
    if (durable && !captureDurable) throw new FilesystemError(58);
    backend.shared.beginServiceMutation(session.epoch);
    try {
      domain.assertLive();
      this.sessions.checkSocketTree(session, operation, args);
      if (operation.startsWith("publication"))
        return this.publicationControl(session, operation, args);
      const intent = mutationIntent(durable ? "writeFile" : operation, args);
      if (!intent) {
        const value = execution.execute(session, id, operation, args, data);
        if (value instanceof Promise)
          throw new FilesystemError(58, "publication execute must be synchronous");
        return value;
      }
      if (!admission) throw new FilesystemError(28, "publication admission required");
      domain.verify(connection.session, admission, intent, data);
      if (intent.kind === "preopen" && !session.freeEntries.length) throw new FilesystemError(51);
      const plan = backend.planPublication(intent, data);
      let publication: import("../publication.js").PreparedPublication;
      try {
        if (
          (intent.kind === "create" || intent.kind === "preopen") &&
          plan.result.kind === "number" &&
          !session.handles.has(plan.result.value) &&
          !session.freeEntries.length
        )
          throw new FilesystemError(51);
        backend.prepareMutation(plan);
        publication = domain.prepare(admission, plan.result, plan.changes);
      } catch (error) {
        backend.discardPublication(plan);
        throw error;
      }
      const result = this.applyPublication(
        execution,
        session,
        id,
        operation,
        plan,
        publication,
        args,
      );
      return captureDurable ? captureDurable.call(backend, result) : result;
    } finally {
      backend.shared.endServiceMutation(session.epoch);
    }
  }
  private applyPublication(
    execution: PublicationExecution,
    session: Session,
    id: number,
    operation: string,
    plan: import("../backend.js").LocalMutationPlan,
    publication: import("../publication.js").PreparedPublication,
    args: any[],
  ): unknown {
    if (!(this.backend instanceof MemoryBackend)) throw new FilesystemError(58);
    const domain = this.backend.shared.publication!;
    try {
      domain.assertLive();
      this.backend.applyPublication(plan);
      domain.commit(publication);
    } catch (error) {
      domain.stop();
      throw error;
    }
    return execution.finishResult(session, id, operation, mutationValue(plan.result), args);
  }
  private namespaceControl(
    backend: MemoryBackend,
    session: Session,
    operation: string,
    args: unknown[],
  ): unknown {
    const domain = backend.shared.publication!;
    switch (operation) {
      case "publicationNamespaceNext": {
        const serial = args[1],
          options = args[2];
        if (
          typeof serial !== "number" ||
          !Number.isSafeInteger(serial) ||
          serial < 1 ||
          !options ||
          typeof options !== "object" ||
          !("prefix" in options) ||
          typeof options.prefix !== "string" ||
          !("includeDirs" in options) ||
          typeof options.includeDirs !== "boolean"
        )
          throw new FilesystemError(28);
        session.namespace ??= new NamespaceAuthority(backend);
        return session.namespace.next(serial, {
          prefix: options.prefix,
          includeDirs: options.includeDirs,
        });
      }
      case "publicationNamespaceClose": {
        const serial = args[1];
        if (
          serial !== undefined &&
          (typeof serial !== "number" || !Number.isSafeInteger(serial) || serial < 1)
        )
          throw new FilesystemError(28);
        session.namespace ??= new NamespaceAuthority(backend);
        session.namespace.close(serial);
        return;
      }
      case "publicationNamespaceChanges": {
        const after = publicationCut(args[1]);
        const available = domain.availability();
        const page = domain.changes(after, domain.limits.effectBytes);
        return {
          workspace: backend.workspaceId,
          ...available,
          kind: page.kind,
          publications:
            page.kind === "changes"
              ? page.publications.map((group) =>
                  encodeEffects(group.receipt, group.changes, domain.limits.effectBytes),
                )
              : [],
          next: page.kind === "changes" ? page.next : available.current,
        };
      }
      default:
        throw new FilesystemError(58);
    }
  }
  private publicationControl(session: Session, operation: string, args: unknown[]): unknown {
    if (!(this.backend instanceof MemoryBackend)) throw new FilesystemError(58);
    const grant = session.connection.publication?.observer;
    if (!grant || args[0] !== grant) throw new FilesystemError(2);
    const domain = this.backend.shared.publication!;
    if (operation.startsWith("publicationNamespace"))
      return this.namespaceControl(this.backend, session, operation, args);
    switch (operation) {
      case "publicationWorkspace":
      case "publicationResident": {
        const handle = args[1],
          workspace = args[2];
        if (typeof handle !== "number" || typeof workspace !== "string" || !workspace.length)
          throw new FilesystemError(28);
        this.sessions.check(session, handle);
        const descriptor = this.host.retainResidentGrant(
          this.backend,
          session,
          handle,
          workspace,
          operation === "publicationWorkspace" ? "workspace" : "file",
        );
        domain.excludeDirect();
        return descriptor;
      }
      case "publicationCut":
        return domain.cut();
      case "publicationChanges": {
        const limit = args[2];
        if (
          typeof limit !== "number" ||
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > domain.limits.logBytes
        )
          throw new FilesystemError(28);
        return domain.changes(publicationCut(args[1]), limit);
      }
      case "publicationReceipt": {
        const identity = args[1];
        if (
          !identity ||
          typeof identity !== "object" ||
          !("session" in identity) ||
          !("sequence" in identity) ||
          typeof identity.session !== "number" ||
          typeof identity.sequence !== "number"
        )
          throw new FilesystemError(28);
        return domain.lookupAny({ session: identity.session, sequence: identity.sequence });
      }
      case "publicationPin":
        return this.publicationPin(session, args);
      case "publicationReleasePin": {
        const id = args[1];
        if (typeof id !== "number" || !session.publicationPins?.delete(id))
          throw new FilesystemError(28);
        domain.releasePin(id);
        return;
      }
      case "publicationDiagnostics":
        return domain.diagnostics();
      case "publicationStop":
        domain.stop();
        return;
      default:
        throw new FilesystemError(52);
    }
  }
  private publicationPin(session: Session, args: readonly unknown[]): unknown {
    if (!(this.backend instanceof MemoryBackend)) throw new FilesystemError(58);
    const [, handle, offset, length] = args;
    const shared = this.backend.shared,
      domain = shared.publication!;
    if (
      typeof handle !== "number" ||
      typeof offset !== "number" ||
      typeof length !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > Math.floor(domain.limits.pinBytes / domain.limits.pins)
    )
      throw new FilesystemError(28);
    this.sessions.check(session, handle);
    const stat = shared.info(handle);
    if (!stat || stat.kind !== "file") throw new FilesystemError(8);
    const read = this.backend.execute("read", [handle, length, offset], new Uint8Array());
    if (!(read instanceof Uint8Array)) throw new FilesystemError(29);
    const pin = domain.pin(
      { birthHistory: domain.buffers.history, ino: stat.ino },
      domain.contentVersion(stat.ino),
      read,
    );
    session.publicationPins!.add(pin.id);
    return { ...pin, bytes: Array.from(pin.bytes) };
  }
  stopSessionReader(session: Session): void {
    if (session.reader && !session.readerClosing) {
      session.readerClosing = this.host.trackWork(session, session.reader.stop());
      void session.readerClosing.then(
        () => this.host.sweep(),
        () => {},
      );
    }
  }
  retirePublication(session: Session): boolean {
    if (session.reader && !session.reader.lifetime.drained) return false;
    if (!(this.backend instanceof MemoryBackend)) return true;
    const domain = this.backend.shared.publication,
      connection = session.connection.publication;
    if (!domain || !connection || domain.stopped) return true;
    try {
      domain.closeSession(connection.session);
    } catch (error) {
      if (!(error instanceof FilesystemError) || error.errno !== 6) throw error;
      session.retirement ??= setTimeout(() => {
        session.retirement = undefined;
        this.host.sweep();
      }, 0);
      return false;
    }
    if (session.retirement) clearTimeout(session.retirement);
    session.retirement = undefined;
    return true;
  }
}
