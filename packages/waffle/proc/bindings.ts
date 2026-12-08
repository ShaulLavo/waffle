import { normalizeHostPathKey, type ContentVersion, type FileIdentity } from "../vfs/types.js";

export interface ExecutableRevisionKey {
  readonly fileIdentity: FileIdentity;
  readonly contentVersion: ContentVersion;
}

export interface HostWriteObservation {
  readonly path: string;
  readonly writeId: number;
  readonly promise: Promise<ExecutableRevisionKey | undefined>;
}

export interface ExecutableBindingHost {
  statFileIdentity(path: string): Promise<ExecutableRevisionKey | undefined>;
  inFlightHostWrite(
    path: string,
  ):
    | { readonly id: number; readonly promise: Promise<ExecutableRevisionKey | undefined> }
    | undefined;
  setHostWriteObserver(observer: ((event: HostWriteObservation) => void) | undefined): void;
}

export interface ExecutableBindingToken {
  readonly path: string;
  readonly ownerGroupId: symbol;
  bind(revision: ExecutableRevisionKey): void;
  dispose(): void;
}

export class ExecutableBindingConflictError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(message);
    this.name = "ExecutableBindingConflictError";
    this.path = path;
  }
}

const DirectBindState = {
  ResolvingExisting: "resolving-existing",
  AwaitingWrite: "awaiting-write",
  Bound: "bound",
  Disposed: "disposed",
} as const;

type DirectBindStateValue = (typeof DirectBindState)[keyof typeof DirectBindState];

interface PathSlot<TDef> {
  readonly path: string;
  readonly ownerGroupId: symbol;
  definition: TDef;
  boundKey?: string;
  disposed: boolean;
  directState?: DirectBindStateValue;
  claimedWriteId?: number;
  candidateWrite?: HostWriteObservation;
}

interface RevisionSlot<TDef> {
  readonly key: string;
  readonly ownerGroupId: symbol;
  readonly definition: TDef;
  readonly refs: Set<PathSlot<TDef>>;
}

function executableRevisionKey(fileIdentity: FileIdentity, contentVersion: ContentVersion): string {
  return `${fileIdentity}\0${contentVersion}`;
}

const MAX_SCOPED_EPOCH_ENTRIES = 1024;

function recordScopedEpoch<K>(
  map: Map<K, number>,
  key: K,
  epoch: number,
  raiseFloor: (evicted: number) => void,
): void {
  map.delete(key);
  map.set(key, epoch);
  while (map.size > MAX_SCOPED_EPOCH_ENTRIES) {
    const oldest = map.entries().next().value as [K, number] | undefined;
    if (!oldest) break;
    map.delete(oldest[0]);
    raiseFloor(oldest[1]);
  }
}

/**
 * Single runtime owner of VFS lease-identity executable bindings, path reservations,
 * alias-grouped installer revisions, and scoped per-file/per-path publication fences.
 */
export class ExecutableBindingStore<TDef> {
  private readonly reservedByPath = new Map<string, PathSlot<TDef>>();
  private readonly boundByRevision = new Map<string, RevisionSlot<TDef>>();
  private readonly pendingByPath = new Map<string, Set<Promise<void>>>();
  private readonly pendingByFileId = new Map<FileIdentity, Set<Promise<void>>>();
  private readonly awaitingWriteByPath = new Map<string, PathSlot<TDef>>();
  private readonly lastFileChangeEpoch = new Map<FileIdentity, number>();
  private readonly lastPathChangeEpoch = new Map<string, number>();
  private evictedFileEpoch = 0;
  private evictedPathEpoch = 0;
  private readonly host: ExecutableBindingHost;
  private _rebindEpoch = 0;

  constructor(host: ExecutableBindingHost) {
    this.host = host;
    this.host.setHostWriteObserver((event) => this.onHostWriteStarted(event));
  }

  get rebindEpoch(): number {
    return this._rebindEpoch;
  }

  hasPath(path: string): boolean {
    return this.reservedByPath.has(normalizeHostPathKey(path));
  }

  pathDirectories(): string[] {
    const dirs = new Set<string>();
    for (const path of this.reservedByPath.keys()) {
      dirs.add(path.slice(0, path.lastIndexOf("/")) || "/");
    }
    return Array.from(dirs);
  }

  lookup(fileIdentity: FileIdentity, contentVersion: ContentVersion): TDef | undefined {
    return this.boundByRevision.get(executableRevisionKey(fileIdentity, contentVersion))
      ?.definition;
  }

  hasPendingFence(fileIdentity: FileIdentity, path: string): boolean {
    return (
      (this.pendingByFileId.get(fileIdentity)?.size ?? 0) > 0 ||
      (this.pendingByPath.get(normalizeHostPathKey(path))?.size ?? 0) > 0
    );
  }

  /**
   * True when a publication affecting `(fileIdentity, path)` is currently fenced OR settled
   * strictly after `epochBefore`. Unrelated publications never mark this snapshot unstable.
   */
  isSnapshotUnstable(fileIdentity: FileIdentity, path: string, epochBefore: number): boolean {
    const key = normalizeHostPathKey(path);
    if (this.hasPendingFence(fileIdentity, key)) return true;
    if (this._rebindEpoch === epochBefore) return false;
    const fileEpoch = this.lastFileChangeEpoch.get(fileIdentity) ?? this.evictedFileEpoch;
    if (fileEpoch > epochBefore) return true;
    const pathEpoch = this.lastPathChangeEpoch.get(key) ?? this.evictedPathEpoch;
    return pathEpoch > epochBefore;
  }

  awaitPendingFence(fileIdentity: FileIdentity, path: string): Promise<void> | undefined {
    const fileSet = this.pendingByFileId.get(fileIdentity);
    const pathSet = this.pendingByPath.get(normalizeHostPathKey(path));
    if (!fileSet?.size && !pathSet?.size) return undefined;
    const waits: Promise<void>[] = [];
    if (fileSet) for (const p of fileSet) waits.push(p);
    if (pathSet) for (const p of pathSet) waits.push(p);
    return Promise.allSettled(waits).then(() => undefined);
  }

  /**
   * Reserve `path` without granting exec authority yet. Call `token.bind(revision)` only after
   * verified file creation or adoption. Multiple aliases sharing `ownerGroupId` may bind to the
   * same `(fileIdentity, contentVersion)`.
   */
  reservePath(
    path: string,
    definition: TDef,
    ownerGroupId: symbol = Symbol(path),
  ): ExecutableBindingToken {
    const key = normalizeHostPathKey(path);
    if (this.reservedByPath.has(key)) {
      throw new ExecutableBindingConflictError(key, `Program already registered: ${key}`);
    }
    const slot: PathSlot<TDef> = { path: key, ownerGroupId, definition, disposed: false };
    this.reservedByPath.set(key, slot);
    return {
      path: key,
      ownerGroupId,
      bind: (revision) => this.attachRevision(slot, revision),
      dispose: () => this.disposeSlot(slot),
    };
  }

  /**
   * Direct `runtime.registerProgram(path, def)` binding: mutually exclusive between existing-file
   * adoption and claiming one specific trusted host write receipt.
   */
  registerDirect(path: string, definition: TDef): () => void {
    const key = normalizeHostPathKey(path);
    if (this.reservedByPath.has(key)) {
      throw new ExecutableBindingConflictError(key, `Program already registered: ${key}`);
    }
    const slot: PathSlot<TDef> = {
      path: key,
      ownerGroupId: Symbol(key),
      definition,
      disposed: false,
      directState: DirectBindState.ResolvingExisting,
    };
    this.reservedByPath.set(key, slot);
    const inFlight = this.host.inFlightHostWrite(key);
    if (inFlight) {
      this.claimWriteForSlot(slot, inFlight.id, inFlight.promise);
    } else {
      this.startExistingStatForSlot(slot);
    }
    return () => this.disposeSlot(slot);
  }

  /**
   * Fence concurrent executable admissions targeting `fileIdentity` while `prepareScript`
   * materializes a new revision and rebinds the group.
   */
  beginFileRebind(fileIdentity: FileIdentity): () => void {
    this.touchFileEpoch(fileIdentity);
    const gate = Promise.withResolvers<void>();
    const set = this.getOrCreateSet(this.pendingByFileId, fileIdentity);
    set.add(gate.promise);
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      set.delete(gate.promise);
      if (set.size === 0) this.pendingByFileId.delete(fileIdentity);
      this.touchFileEpoch(fileIdentity);
      gate.resolve();
    };
  }

  /**
   * Atomically move every path reservation in `ownerGroupId` bound to `oldRevision` onto
   * `nextRevision`, retiring the old revision key.
   */
  rebindGroupRevision(
    ownerGroupId: symbol,
    oldRevision: ExecutableRevisionKey,
    nextRevision: ExecutableRevisionKey,
  ): void {
    const oldKey = executableRevisionKey(oldRevision.fileIdentity, oldRevision.contentVersion);
    const oldSlot = this.boundByRevision.get(oldKey);
    if (!oldSlot || oldSlot.ownerGroupId !== ownerGroupId) return;
    const nextKey = executableRevisionKey(nextRevision.fileIdentity, nextRevision.contentVersion);
    if (oldKey === nextKey) return;
    const existingNext = this.boundByRevision.get(nextKey);
    if (existingNext && existingNext.ownerGroupId !== ownerGroupId) {
      throw new ExecutableBindingConflictError(
        nextRevision.fileIdentity,
        `Executable revision already bound by another program`,
      );
    }
    this.boundByRevision.delete(oldKey);
    const target: RevisionSlot<TDef> = existingNext ?? {
      key: nextKey,
      ownerGroupId,
      definition: oldSlot.definition,
      refs: new Set(),
    };
    for (const ref of oldSlot.refs) {
      if (ref.disposed) continue;
      ref.boundKey = nextKey;
      target.refs.add(ref);
    }
    oldSlot.refs.clear();
    if (target.refs.size > 0) this.boundByRevision.set(nextKey, target);
    this.touchFileEpoch(oldRevision.fileIdentity);
    if (nextRevision.fileIdentity !== oldRevision.fileIdentity) {
      this.touchFileEpoch(nextRevision.fileIdentity);
    }
  }

  clear(): void {
    this.host.setHostWriteObserver(undefined);
    for (const slot of this.reservedByPath.values()) {
      slot.disposed = true;
      slot.directState = DirectBindState.Disposed;
    }
    this.reservedByPath.clear();
    this.boundByRevision.clear();
    this.awaitingWriteByPath.clear();
    this.pendingByPath.clear();
    this.pendingByFileId.clear();
    this.lastFileChangeEpoch.clear();
    this.lastPathChangeEpoch.clear();
    this.evictedFileEpoch = 0;
    this.evictedPathEpoch = 0;
  }

  private attachRevision(slot: PathSlot<TDef>, revision: ExecutableRevisionKey): void {
    if (slot.disposed) return;
    const key = executableRevisionKey(revision.fileIdentity, revision.contentVersion);
    if (slot.boundKey === key) return;
    const existing = this.boundByRevision.get(key);
    if (existing && existing.ownerGroupId !== slot.ownerGroupId) {
      throw new ExecutableBindingConflictError(
        slot.path,
        `Executable revision at ${slot.path} is already bound by another program`,
      );
    }
    if (slot.boundKey !== undefined) this.detachRevision(slot);
    const target: RevisionSlot<TDef> = existing ?? {
      key,
      ownerGroupId: slot.ownerGroupId,
      definition: slot.definition,
      refs: new Set(),
    };
    target.refs.add(slot);
    this.boundByRevision.set(key, target);
    slot.boundKey = key;
  }

  private detachRevision(slot: PathSlot<TDef>): void {
    const key = slot.boundKey;
    if (key === undefined) return;
    slot.boundKey = undefined;
    const revSlot = this.boundByRevision.get(key);
    if (!revSlot) return;
    revSlot.refs.delete(slot);
    if (revSlot.refs.size === 0) this.boundByRevision.delete(key);
  }

  private disposeSlot(slot: PathSlot<TDef>): void {
    if (slot.disposed) return;
    slot.disposed = true;
    slot.directState = DirectBindState.Disposed;
    slot.candidateWrite = undefined;
    if (this.reservedByPath.get(slot.path) === slot) this.reservedByPath.delete(slot.path);
    if (this.awaitingWriteByPath.get(slot.path) === slot)
      this.awaitingWriteByPath.delete(slot.path);
    this.detachRevision(slot);
  }

  private startExistingStatForSlot(slot: PathSlot<TDef>): void {
    const pending = this.host
      .statFileIdentity(slot.path)
      .then((rev) => this.finishExistingStat(slot, rev))
      .catch(() => this.finishExistingStat(slot, undefined));
    this.trackPendingPath(slot.path, pending);
  }

  private finishExistingStat(slot: PathSlot<TDef>, rev: ExecutableRevisionKey | undefined): void {
    if (slot.disposed || slot.directState !== DirectBindState.ResolvingExisting) return;
    if (rev) {
      slot.candidateWrite = undefined;
      slot.directState = DirectBindState.Bound;
      this.tryAttachDirect(slot, rev);
      return;
    }
    const candidate = slot.candidateWrite;
    slot.candidateWrite = undefined;
    if (candidate) {
      this.claimWriteForSlot(slot, candidate.writeId, candidate.promise);
      return;
    }
    slot.directState = DirectBindState.AwaitingWrite;
    this.awaitingWriteByPath.set(slot.path, slot);
  }

  private onHostWriteStarted(event: HostWriteObservation): void {
    const key = normalizeHostPathKey(event.path);
    const awaiting = this.awaitingWriteByPath.get(key);
    if (awaiting && !awaiting.disposed && awaiting.directState === DirectBindState.AwaitingWrite) {
      this.awaitingWriteByPath.delete(key);
      this.claimWriteForSlot(awaiting, event.writeId, event.promise);
      return;
    }
    const resolving = this.reservedByPath.get(key);
    if (
      resolving &&
      !resolving.disposed &&
      resolving.directState === DirectBindState.ResolvingExisting &&
      resolving.candidateWrite === undefined
    ) {
      resolving.candidateWrite = event;
    }
  }

  private claimWriteForSlot(
    slot: PathSlot<TDef>,
    writeId: number,
    promise: Promise<ExecutableRevisionKey | undefined>,
  ): void {
    slot.directState = DirectBindState.AwaitingWrite;
    slot.claimedWriteId = writeId;
    const settled = promise.then(
      (rev) => {
        if (slot.disposed || slot.claimedWriteId !== writeId) return;
        slot.directState = DirectBindState.Bound;
        if (rev) this.tryAttachDirect(slot, rev);
      },
      () => {
        if (slot.disposed || slot.claimedWriteId !== writeId) return;
        slot.directState = DirectBindState.Bound;
      },
    );
    this.trackPendingPath(slot.path, settled);
  }

  private tryAttachDirect(slot: PathSlot<TDef>, rev: ExecutableRevisionKey): void {
    try {
      this.attachRevision(slot, rev);
    } catch {
      // Conflicting revision on direct registerProgram leaves the existing binding intact.
    }
  }

  private trackPendingPath(path: string, promise: Promise<void>): void {
    this.touchPathEpoch(path);
    const set = this.getOrCreateSet(this.pendingByPath, path);
    set.add(promise);
    void promise.finally(() => {
      set.delete(promise);
      if (set.size === 0) this.pendingByPath.delete(path);
      this.touchPathEpoch(path);
    });
  }

  private touchFileEpoch(fileIdentity: FileIdentity): void {
    this._rebindEpoch++;
    recordScopedEpoch(this.lastFileChangeEpoch, fileIdentity, this._rebindEpoch, (evicted) => {
      if (evicted > this.evictedFileEpoch) this.evictedFileEpoch = evicted;
    });
  }

  private touchPathEpoch(path: string): void {
    this._rebindEpoch++;
    recordScopedEpoch(this.lastPathChangeEpoch, path, this._rebindEpoch, (evicted) => {
      if (evicted > this.evictedPathEpoch) this.evictedPathEpoch = evicted;
    });
  }

  private getOrCreateSet<K>(map: Map<K, Set<Promise<void>>>, key: K): Set<Promise<void>> {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    return set;
  }
}
