import { RootWatchAccount, type WatchResourceLimits } from "./watch-account.js";
import type { WalkStep } from "./walk.js";
import { truncateBoundaryEnd } from "./shared-version-pages.js";
import type { ReaderMetadataBudget } from "./storage.js";
import type { ReadBacking } from "./workspace-read.js";
import type { MemoryBudget } from "./memory-budget.js";
import {
  mapPublicationFiles,
  type FileKey,
  mutationIntent,
  mutationValue,
  type MutationIntent,
  type MutationResult,
  type PublicationEffect,
} from "./publication.js";
import {
  type FileIdentity,
  type FileId,
  type FileVersion,
  type IdentityReservation,
  IdentityAllocator,
} from "./file-identity.js";
import type { PublicationBuffers } from "./publication-internal.js";
import { type FileHandle, type FileStat, type ResolvedPath } from "../core/index.js";
import {
  cooperativeResolveOptions,
  fileTimeMs,
  fileTimeNow,
  msFileTime,
  PROBE_PATH_LIMIT,
  type FileTime,
  type ProbeKind,
} from "../core/filesystem.js";
import { MemFS, type FileNode, type Node, type NamespacePlan } from "./memory.js";
import { FilesystemError, PAGE, type FilesystemIdentity } from "./protocol.js";
import { machineIdFromWorkspace, SharedFilesystemState, type SharedSegment } from "./shared.js";
import { validateMachineId } from "../core/devices.js";

/** Maximum chunk size for revision-bound executable reads; fits inline and below MultiTab frames. */
export const EXECUTABLE_CHUNK_BYTES = PAGE;

export type ExecutablePathMetadata =
  | {
      readonly path: string;
      readonly kind: "file";
      readonly mode: number;
      readonly size: number;
      readonly id: FileId;
      readonly version: FileVersion;
    }
  | {
      readonly path: string;
      readonly kind: "dir" | "socket";
    };

/** Storage boundary. 3b can add asynchronous loading/commit without changing guest transport. */
export interface FilesystemBackend {
  execute(
    operation: string,
    args: any[],
    data: Uint8Array,
    cancelled?: () => boolean,
  ): unknown | Promise<unknown>;
  retain(handle: FileHandle): void;
  release(handle: FileHandle): void;
  resources?(): Record<string, number>;
  revokeOwner?(owner: number, epoch?: Int32Array): void;
  takeSharedSegments?(): SharedSegment[];
  sharedSegments?(): SharedSegment[];
  /** Called by FilesystemService when attaching a connection's shared root buffer. */
  attachShared?(shared: SharedArrayBuffer): void;
  /** Version tag checked on cold-read preparation re-entry alongside the session epoch. */
  readVersion?(): string;
  /** Current dirty-admission change counter for backpressure waits on non-MemoryBackend owners. */
  dirtyChange?(): number | undefined;
  /** Backend-owned watch hooks (used by MultiTabBackend). */
  watchOpen?(
    owner: number,
    handle: FileHandle,
    recursive: boolean,
    cancelled: () => boolean,
  ): number | Promise<number>;
  watchRead?(
    owner: number,
    watchId: number,
    cancelled: () => boolean,
  ):
    | import("./watch-subscriptions.js").HeldWatchBatch
    | Promise<import("./watch-subscriptions.js").HeldWatchBatch>;
  watchDrain?(
    owner: number,
    cancelled: () => boolean,
  ):
    | import("./watch-service.js").HeldWatchDrain
    | Promise<import("./watch-service.js").HeldWatchDrain>;
  watchClose?(owner: number, watchId: number): void;
  closeWatchOwner?(owner: number): void;
  /** Called in FilesystemService.request() finally after finishResult() to settle provisional pins. */
  settleResult?(operation: string, value: unknown): void;
  /** Latched disposal notification posted before Runtime.dispose() awaits filesystem.drain(). */
  beginDispose?(): void;
  /** Synchronous shutdown hook called by FilesystemService.shutdown() before draining work. */
  beginShutdown?(): void;
  /** Whether this backend supports Unix domain socket scope attachment (defaults to true for MemoryBackend). */
  readonly supportsSockets?: boolean;
  /** Whether this backend supports advisory file locks (defaults to true for single-owner backends). */
  readonly supportsLocks?: boolean;
  /** Whether async execute/flush/watch rejections are handled client results rather than fatal service shutdown failures. */
  readonly asyncErrorsAreClientResults?: boolean;
  /** Re-verify lease / terminal state before publishing a prepared cold descriptor read. */
  isPreparedReadValid?(): boolean;
  /** Whether a handle is unlinked (used by service capability trimming when not MemoryBackend). */
  isUnlinked?(handle: FileHandle): boolean;
  /** Changes whenever `isUnlinked` may have become true for some handle, so capability trimming
   * can skip rescanning while nothing was unlinked. Without it every trim rescans. */
  unlinkGeneration?(): number;
  /** Select a bounded cold descriptor range before asynchronous storage work. */
  prepareDescriptorRead?(
    handle: FileHandle,
    offset: number,
    length: number,
    cancelled: () => boolean,
  ): Promise<Uint8Array> | undefined;
  /** Select a bounded cold revision-checked executable chunk before asynchronous storage work. */
  prepareExecutableChunk?(
    path: string,
    id: bigint,
    version: bigint,
    offset: number,
    length: number,
    cancelled: () => boolean,
  ): Promise<Uint8Array | undefined> | undefined;
  /** Verify a canonical executable path still resolves to the exact admitted revision and +x mode. */
  matchesExecutableSnapshot?(path: string, id: bigint, version: bigint): boolean;
  /** Lazy storage reads finish before the service acquires its mutation lock. */
  prepare?(operation: string, args: any[], data: Uint8Array): void | Promise<void>;
  waitForDirtyCapacity?(changed: number, cancelled: () => boolean): Promise<void>;
  /** File identity/path limits explicit durability to that file; omitted flushes the workspace. */
  flush?(target?: FileHandle | string): Promise<void>;
  /** Release startup resources when cancellation races backend creation. */
  close?(): Promise<void>;
}
/** A `probe` request's pathnames: an array of at most PROBE_PATH_LIMIT strings, or EINVAL. */
function probePaths(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > PROBE_PATH_LIMIT) throw new FilesystemError(28);
  for (const path of value) if (typeof path !== "string") throw new FilesystemError(28);
  return value as string[];
}
function probeKind(value: unknown): ProbeKind {
  if (value !== "file" && value !== "directory") throw new FilesystemError(28);
  return value;
}
type DirectoryTimes = Pick<FileStat, "atime" | "mtime" | "ctime">;
function sameTimes(left: DirectoryTimes | undefined, right: DirectoryTimes): boolean {
  return (
    left !== undefined &&
    left.atime === right.atime &&
    left.mtime === right.mtime &&
    left.ctime === right.ctime
  );
}
interface NamespaceAction {
  readonly kind: "namespace";
  readonly plan: NamespacePlan;
  readonly registered: readonly FileHandle[];
  readonly removed: readonly { node: Node; handle: FileHandle }[];
  readonly preopen?: string;
}
type LocalMutationAction =
  | { readonly kind: "none" }
  | {
      readonly kind: "write";
      readonly handle: FileHandle;
      readonly offset: number;
      readonly data: Uint8Array;
      /** The new mtime and ctime. */
      readonly time: FileTime;
    }
  | {
      readonly kind: "resize";
      readonly handle: FileHandle;
      readonly size: number;
      readonly truncate: boolean;
      readonly time: FileTime;
    }
  | {
      readonly kind: "setMode";
      readonly handle: FileHandle;
      readonly mode: number;
      readonly time: FileTime;
    }
  | {
      readonly kind: "setTimes";
      readonly handle: FileHandle;
      readonly atime: FileTime | null;
      readonly mtime: FileTime | null;
      readonly ctime: FileTime;
    }
  | { readonly kind: "preopen"; readonly path: string }
  | NamespaceAction
  | {
      readonly kind: "writeFile";
      readonly namespace: NamespaceAction;
      readonly handle: FileHandle;
      readonly append: boolean;
      readonly data: Uint8Array;
      readonly offset: number;
      readonly time: FileTime;
      readonly mode?: number;
    };
interface MutationPlan {
  readonly backing?: { rollback(): void; commit(): void };
  readonly action: LocalMutationAction;
  readonly result: MutationResult;
  readonly changes: readonly PublicationEffect<FileKey>[];
}
export interface LocalMutationPlan extends Omit<MutationPlan, "changes"> {
  readonly allocation: IdentityAllocator;
  readonly identities: readonly { node: Node; handle: FileHandle; identity: FileIdentity }[];
  readonly changes: readonly PublicationEffect[];
}
export interface WatchMutationObserver {
  beforeMutation(): void;
  committed(plan: LocalMutationPlan): void;
}
export type MemoryBackendSharedRoot = Pick<FilesystemIdentity, "shared" | "maxBytes" | "segments">;

export class MemoryBackend implements FilesystemBackend {
  private readonly watchOwner: { observer?: WatchMutationObserver };
  /** The shared slot table's unlink count, so wrappers over the same table share it. */
  unlinkGeneration(): number {
    return this.shared.unlinkGeneration();
  }
  installWatchObserver(observer: WatchMutationObserver): void {
    if (this.watchOwner.observer && this.watchOwner.observer !== observer)
      throw new Error("filesystem root already has a watch owner");
    this.watchOwner.observer = observer;
  }
  identity(handle: FileHandle, revoked?: () => boolean): FileIdentity {
    const node = this.fs.nodeForHandle(handle);
    const shared = this.mayHaveSharedMetadata(handle, node)
      ? this.shared.identity(handle, revoked)
      : undefined;
    return shared ?? this.ensureIdentity(node);
  }
  ensureIdentity(node: Node): FileIdentity {
    return (node.identity ??= this.shared.identities.create());
  }
  readonly workspaceId: string;
  readonly machineId: string;
  readonly fs: MemFS;
  readonly watchAccount: RootWatchAccount;
  constructor(
    fs = new MemFS(),
    reservation: IdentityReservation = { workspace: crypto.randomUUID(), era: 1n },
    startupRoot?: MemoryBudget | MemoryBackend,
    watchLimits?: WatchResourceLimits,
    sharedRoot?: MemoryBackendSharedRoot,
    machineId?: string,
  ) {
    if (sharedRoot && startupRoot)
      throw new TypeError("an imported root cannot also own a startup root");
    if (startupRoot instanceof MemoryBackend) {
      if (watchLimits) throw new TypeError("a backend wrapper borrows its watch account");
      this.watchOwner = startupRoot.watchOwner;
      this.watchAccount = startupRoot.watchAccount;
      this.fs = startupRoot.fs;
      this.workspaceId = startupRoot.workspaceId;
      this.machineId = startupRoot.machineId;
      this.shared = startupRoot.shared;
      this.startupRoot = startupRoot.startupRoot;
      this.sharedPhase = startupRoot.sharedPhase;
      this.directoryTimes = startupRoot.directoryTimes;
      return;
    }
    this.watchOwner = {};
    this.watchAccount = new RootWatchAccount(watchLimits, startupRoot);
    this.shared = new SharedFilesystemState(
      sharedRoot?.shared,
      sharedRoot?.maxBytes,
      undefined,
      sharedRoot?.segments,
      undefined,
      undefined,
      startupRoot,
    );
    if (this.shared.startupMemoryBudget) this.startupRoot = this.shared;
    if (sharedRoot) this.sharedPhase = "imported";
    this.fs = fs;
    this.workspaceId = reservation.workspace;
    this.machineId =
      machineId !== undefined
        ? validateMachineId(machineId)
        : machineIdFromWorkspace(reservation.workspace);
    this.shared.identities.configure(reservation);
    this.shared.setMachineId(this.machineId);
    const seen = new Set<Node>();
    const pending: Node[] = [fs.root];
    while (pending.length) {
      const node = pending.pop()!;
      if (seen.has(node)) continue;
      seen.add(node);
      this.ensureIdentity(node);
      if (node.kind === "dir") pending.push(...node.children.values());
    }
  }
  shared: SharedFilesystemState;
  private readonly startupRoot?: SharedFilesystemState;
  private sharedPhase: "standalone" | "imported" | "attached" = "standalone";
  /** Directory times last copied into the shared table; files keep theirs there. */
  private directoryTimes = new Map<FileHandle, DirectoryTimes>();
  private mayHaveSharedMetadata(handle: FileHandle, node: Node): boolean {
    // Non-file metadata enters the shared table only through sync, which records it here.
    return node.kind === "file" || this.directoryTimes.has(handle);
  }
  attachShared(
    buffer: SharedArrayBuffer,
    maxBytes?: number,
    segments: readonly SharedArrayBuffer[] = [],
    publication?: PublicationBuffers,
  ): void {
    if (this.sharedPhase !== "standalone" || this.startupRoot) {
      if (
        this.sharedPhase === "attached" &&
        (!!this.shared.publication !== !!publication ||
          (publication && this.shared.publication?.buffers.history !== publication.history))
      )
        throw new FilesystemError(58, "filesystem publication root mismatch");
      // SAB wrappers change identity when cloned through a port. Probe a reserved header word
      // instead; connect runs synchronously on the sole service thread and guests never use it.
      const incoming = new Int32Array(buffer, 0, 16);
      const previous = Atomics.load(this.shared.cells, 6);
      const probe = previous ^ -1;
      Atomics.store(this.shared.cells, 6, probe);
      const same = Atomics.load(incoming, 6) === probe;
      Atomics.store(this.shared.cells, 6, previous);
      if (!same) throw new Error("filesystem service cannot attach a second shared tree");
      if (this.sharedPhase === "attached") return;
    }
    const previous = this.shared;
    this.shared = new SharedFilesystemState(
      buffer,
      maxBytes,
      undefined,
      segments,
      undefined,
      publication,
    );
    if (this.sharedPhase !== "imported") this.shared.identities.copyFrom(previous.identities);
    this.shared.setMachineId(this.machineId);
    this.shared.continueUnlinks(previous);
    this.sharedPhase = "attached";
  }
  /** revoked ends a wait for another owner's shared lock when the caller's request is cancelled. */
  readMetadata(node: Node, revoked?: () => boolean) {
    const handle = this.fs.handleForNode(node);
    return {
      ...this.fs.stat(handle),
      ...this.shared.stat(handle, revoked),
      ...this.identity(handle, revoked),
    };
  }
  selectReadBacking(
    node: Extract<Node, { kind: "file" }>,
    offset: number,
    length: number,
    full = false,
    _metadata?: ReaderMetadataBudget,
  ): ReadBacking {
    const handle = this.fs.handleForNode(node);
    if (!length) return { kind: "empty" };
    if (this.shared.hasFile(handle)) {
      return { kind: "resident", pages: this.shared.retainVersionPages(handle, offset, length) };
    }
    return {
      kind: "seed",
      bytes: full ? node.data : new Uint8Array(node.data.subarray(offset, offset + length)),
      offset: full ? 0 : offset,
      length,
    };
  }
  protected sync(handle: FileHandle): void {
    const node = this.fs.nodeForHandle(handle);
    const stat = this.fs.stat(handle);
    if (node.kind === "file")
      this.shared.register(handle, stat, node.data, true, this.ensureIdentity(node));
    else if (
      !sameTimes(this.directoryTimes.get(handle), stat) ||
      this.shared.stat(handle)?.mode !== stat.mode ||
      this.shared.stat(handle)?.nlink !== stat.nlink
    ) {
      this.shared.register(handle, stat, undefined, true, this.ensureIdentity(node));
      this.directoryTimes.set(handle, stat);
    }
  }
  protected identityChanged(_node: Node): void {}
  protected isLinked(node: Node): boolean {
    return this.fs.hasNode(node);
  }
  retain(handle: number): void {
    this.check(handle);
    this.fs.retain(handle);
    this.shared.retain(handle);
  }
  release(handle: number): void {
    const node =
      this.directoryTimes.has(handle) && this.handleAlive(handle)
        ? this.fs.nodeForHandle(handle)
        : undefined;
    this.shared.release(handle);
    this.fs.release(handle);
    if (node) this.pruneDirectoryTimes(handle, node);
  }
  /** Drops the copied times of an unlinked directory once its handle is gone. A released but
   * linked directory keeps its shared slot, and its entry keeps later edits refreshing that
   * slot's times and identity. Reads only MemFS: release can run while publication stops. */
  private pruneDirectoryTimes(handle: FileHandle, node: Node): void {
    if (!this.handleAlive(handle) && !this.isLinked(node)) this.directoryTimes.delete(handle);
  }
  private handleAlive(handle: FileHandle): boolean {
    try {
      this.fs.nodeForHandle(handle);
      return true;
    } catch {
      return false;
    }
  }
  private check(handle: number, kind?: "file" | "directory"): void {
    let stat;
    try {
      stat = this.fs.stat(handle);
    } catch {
      throw new FilesystemError(8);
    }
    this.sync(handle);
    if (kind && stat.kind !== kind)
      throw new FilesystemError(kind === "directory" ? 54 : stat.kind === "socket" ? 60 : 31);
  }
  private path(path: ResolvedPath): void {
    if (path.parent === undefined || path.terminalDot) return;
    this.check(path.parent, "directory");
    const current = this.fs.resolve(path.parent, path.name);
    if (typeof current === "number") throw new FilesystemError(current);
    if (current.node !== path.node) throw new FilesystemError(current.node === undefined ? 44 : 20);
  }
  private existing(
    path: string,
  ): { handle: FileHandle; node: Extract<Node, { kind: "file" }> } | undefined {
    let node: Node | undefined = this.fs.lookup(path);
    if (!node && path.startsWith("/")) {
      const resolved = this.fs.resolveAbsolute(path, true);
      if (typeof resolved !== "number" && resolved.node !== undefined)
        node = this.fs.nodeForHandle(resolved.node);
    }
    if (!node || node.kind !== "file") return undefined;
    const handle = this.fs.handleForNode(node);
    this.sync(handle);
    return { handle, node };
  }
  execute(operation: string, args: any[], data: Uint8Array): unknown {
    // A namespace edit syncs exactly the directories it changed in applyNamespace. Syncing
    // every known directory after each edit made creating a file cost O(directories).
    const intent = mutationIntent(operation, args);
    if (!intent) return this.executeOperation(operation, args, data);
    return this.shared.mutate(undefined, undefined, () => this.executePublication(intent, data));
  }
  private executePublication(intent: MutationIntent, data: Uint8Array): unknown {
    const plan = this.planPublication(intent, data);
    try {
      this.prepareMutation(plan);
      this.applyPublication(plan);
    } catch (error) {
      this.discardPublication(plan);
      throw error;
    }
    return mutationValue(plan.result);
  }
  private checkMissingParent(path: string): void {
    const parts = path.split("/").filter((part) => part.length > 0);
    for (let index = 0; index < parts.length; index++) {
      const prefix = `/${parts.slice(0, index + 1).join("/")}`;
      const resolved = this.fs.resolveAbsolute(prefix);
      if (typeof resolved === "number") throw new FilesystemError(resolved);
      if (resolved.node !== undefined) continue;
      if (parts.slice(index + 1).some((part) => part === "." || part === ".."))
        throw new FilesystemError(44);
      return;
    }
    throw new FilesystemError(44);
  }
  walkLookup(root: number, steps: readonly WalkStep[]) {
    this.check(root, "directory");
    let node = this.fs.nodeForHandle(root);
    for (const step of steps) {
      if (node.kind !== "dir") throw new FilesystemError(44);
      if (((node.mode >>> 6) & 5) !== 5) throw new FilesystemError(2);
      const child = node.children.get(step.name);
      if (!child || child.ino !== step.ino) throw new FilesystemError(44);
      node = child;
    }
    const handle = this.fs.handleForNode(node);
    this.check(handle);
    if (node.kind === "dir" && ((node.mode >>> 6) & 5) !== 5) throw new FilesystemError(2);
    if (node.kind === "file" && !(this.fs.permissions(handle).access & 4))
      throw new FilesystemError(2);
    const stat = this.shared.stat(handle)!;
    return { handle, kind: stat.kind, size: stat.size };
  }
  walkSnapshot(root: number, steps: readonly WalkStep[]) {
    const node = this.walkLookup(root, steps);
    if (node.kind !== "directory") throw new FilesystemError(54);
    return this.fs
      .readdir(node.handle)
      .filter((entry) => entry.name !== "." && entry.name !== "..");
  }
  private executeOperation(operation: string, args: any[], _data: Uint8Array): unknown {
    const [a, b, c] = args;
    switch (operation) {
      case "flush":
        return;
      case "sync":
        this.check(a);
        return 0;
      case "connectSocket":
        this.check(a, "directory");
        return this.fs.connectSocket(a, b);
      case "resolve":
        this.check(a, "directory");
        if (typeof args[3] === "object")
          return this.fs.lookupCooperative(a, b, c === true, cooperativeResolveOptions(args[3]));
        return this.fs.resolve(a, b, c === true, args[3] === true);
      case "realpath":
        this.check(a, "directory");
        return this.fs.realpath(a, b, c === true);
      case "probe":
        this.check(a, "directory");
        return this.fs.probe(a, probePaths(b), probeKind(c), args[3] === true);
      case "readlink":
        this.check(a);
        return this.fs.readlink(a);
      case "stat":
        this.check(a);
        return this.shared.stat(a)!;
      case "permissions":
        this.check(a);
        return this.fs.permissions(a);
      case "read": {
        this.check(a, "file");
        const bytes = new Uint8Array(b);
        return bytes.subarray(0, this.shared.read(a, [bytes], c));
      }
      case "grow":
        this.publicationFile(a);
        this.shared.grow(a, b);
        return;
      case "readdirPage":
        this.check(a, "directory");
        return this.fs.readdirPage(a, b, c);
      case "readdir":
        this.check(a, "directory");
        return this.fs.readdir(a);
      case "resolvePath": {
        if (!a.startsWith("/"))
          throw new FilesystemError(28, "path resolution requires an absolute path");
        const resolved = this.fs.resolveAbsolute(a);
        if (typeof resolved === "number") throw new FilesystemError(resolved);
        if (resolved.node === undefined) return;
        const node = this.fs.nodeForHandle(resolved.node);
        const path = resolved.canonicalPath;
        return node.kind === "symlink"
          ? { path, kind: node.kind, target: node.target }
          : { path, kind: node.kind };
      }
      case "resolveExecutable":
        return this.resolveExecutable(a);
      case "readExecutableChunk":
        return this.readExecutableChunk(a, b, c, args[3], args[4]);
      case "lookup":
        return this.lookup(a);
      case "statPath":
        return this.statPath(a, b !== false);
      case "readFile": {
        const existing = this.existing(a);
        if (!existing) return;
        const bytes = new Uint8Array(this.shared.info(existing.handle)!.size);
        return bytes.subarray(0, this.shared.read(existing.handle, [bytes], 0));
      }
      case "listFiles":
        return this.fs.listFiles(a);
      default:
        throw new FilesystemError(52, `unknown filesystem operation ${operation}`);
    }
  }
  resolveExecutable(path: unknown): ExecutablePathMetadata | undefined {
    if (typeof path !== "string" || !path.startsWith("/"))
      throw new FilesystemError(28, "executable resolution requires an absolute path");
    const resolved = this.fs.resolveAbsolute(path, true);
    if (typeof resolved === "number") throw new FilesystemError(resolved);
    if (resolved.node === undefined) return undefined;
    const node = this.fs.nodeForHandle(resolved.node);
    if (node.kind === "dir" || node.kind === "socket")
      return { path: resolved.canonicalPath, kind: node.kind };
    if (node.kind !== "file") return undefined;
    const shared = this.shared.hasFile(resolved.node)
      ? this.shared.executableMetadata(resolved.node)
      : undefined;
    if (shared) {
      return {
        path: resolved.canonicalPath,
        kind: "file",
        mode: shared.mode,
        size: shared.size,
        id: shared.id,
        version: shared.version,
      };
    }
    const meta = this.readMetadata(node);
    return {
      path: resolved.canonicalPath,
      kind: "file",
      mode: meta.mode ?? node.mode,
      size: meta.size,
      id: meta.id,
      version: meta.version,
    };
  }
  matchesExecutableSnapshot(path: string, id: bigint, version: bigint): boolean {
    if (!path.startsWith("/")) return false;
    const resolved = this.fs.resolveAbsolute(path, true);
    if (typeof resolved === "number" || resolved.node === undefined) return false;
    const node = this.fs.nodeForHandle(resolved.node);
    if (node.kind !== "file") return false;
    const shared = this.shared.hasFile(resolved.node)
      ? this.shared.executableMetadata(resolved.node)
      : undefined;
    if (shared)
      return shared.id === id && shared.version === version && (shared.mode & 0o100) !== 0;
    const meta = this.readMetadata(node);
    const mode = meta.mode ?? node.mode;
    return meta.id === id && meta.version === version && (mode & 0o100) !== 0;
  }
  readExecutableChunk(
    path: unknown,
    id: unknown,
    version: unknown,
    offset: unknown,
    length: unknown,
  ): Uint8Array<ArrayBuffer> | undefined {
    if (
      typeof path !== "string" ||
      !path.startsWith("/") ||
      typeof id !== "bigint" ||
      typeof version !== "bigint" ||
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof length !== "number" ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > EXECUTABLE_CHUNK_BYTES
    )
      throw new FilesystemError(28, "invalid executable chunk read arguments");
    const resolved = this.fs.resolveAbsolute(path, true);
    if (typeof resolved === "number" || resolved.node === undefined) return undefined;
    const node = this.fs.nodeForHandle(resolved.node);
    if (node.kind !== "file") return undefined;
    if (this.shared.hasFile(resolved.node)) {
      return this.shared.readExecutableRange(
        resolved.node,
        id as FileId,
        version as FileVersion,
        offset,
        length,
      );
    }
    const identity = this.ensureIdentity(node);
    if (identity.id !== id || identity.version !== version) return undefined;
    if ((node.mode & 0o100) === 0) return undefined;
    if (offset > node.data.byteLength || length > node.data.byteLength - offset) return undefined;
    return new Uint8Array(node.data.subarray(offset, offset + length));
  }
  private statPath(path: string, follow: boolean): unknown {
    const node = this.fs.lookup(path, follow);
    if (!node) return;
    const handle = this.fs.handleForNode(node);
    const fsStat = this.fs.stat(handle);
    const stat = this.shared.stat(handle);
    return {
      kind: node.kind,
      size: stat ? stat.size : fsStat.size,
      ino: node.ino,
      mtime: fileTimeMs(stat ? stat.mtime : fsStat.mtime),
      ctime: fileTimeMs(stat ? stat.ctime : fsStat.ctime),
      atime: fileTimeMs(stat ? stat.atime : fsStat.atime),
      mode: stat ? stat.mode : fsStat.mode,
      nlink: stat ? stat.nlink : fsStat.nlink,
      ...(node.kind === "symlink" ? { target: node.target } : {}),
    };
  }
  private lookup(path: string): unknown {
    const node = this.fs.lookup(path, false);
    if (!node) return;
    const metadata = (entry: Node) => {
      const times = this.shared.stat(this.fs.handleForNode(entry)) ?? entry;
      return {
        kind: entry.kind,
        ino: entry.ino,
        mtime: fileTimeMs(times.mtime),
        ctime: fileTimeMs(times.ctime),
        ...(entry.kind === "symlink" ? { target: entry.target } : {}),
      };
    };
    if (node.kind !== "dir") return metadata(node);
    this.fs.readdir(this.fs.handleForNode(node));
    return {
      ...metadata(node),
      children: new Map(Array.from(node.children, ([name, child]) => [name, metadata(child)])),
    };
  }
  /** Preflight runs under the existing global lock after all storage waits. It does not
   * change namespace, logical size or revision. Unsupported plans fail before any effect. */
  planPublication(intent: MutationIntent, data: Uint8Array): LocalMutationPlan {
    const allocation = this.shared.identities.stage();
    const plan = this.planMutation(intent, data, allocation);
    try {
      const identities = this.planIdentities(plan, allocation);
      const byInode = new Map(identities.map(({ node, identity }) => [node.ino, identity]));
      const reference = (key: FileKey) => {
        const identity = byInode.get(key.ino);
        if (!identity) throw new FilesystemError(29, "missing planned identity");
        return { ...key, ...identity };
      };
      let result = plan.result;
      if (result.kind === "published-file" && plan.changes.length && "handle" in plan.action) {
        const committed = byInode.get(this.fs.nodeForHandle(plan.action.handle).ino);
        if (!committed) throw new FilesystemError(29, "missing published file identity");
        result = {
          kind: "published-file",
          outcome: result.outcome,
          id: committed.id.toString(),
          version: committed.version.toString(),
        };
      }
      return {
        ...plan,
        result,
        allocation,
        identities,
        changes: plan.changes.map((effect) => mapPublicationFiles(effect, reference)),
        backing: this.preparePublicationBacking(plan.action),
      };
    } catch (error) {
      this.discardPublication(plan);
      throw error;
    }
  }
  private preparePublicationBacking(action: LocalMutationAction) {
    if (action.kind !== "write" && action.kind !== "resize" && action.kind !== "writeFile") return;
    const old = this.shared.stat(action.handle)!.size;
    if (action.kind === "resize") {
      const length =
        action.truncate && action.size < old
          ? truncateBoundaryEnd(action.size, old) - action.size
          : 0;
      return this.shared.prepareVersionWrite(action.handle, action.size, length, action.size);
    }
    const length =
      action.kind === "writeFile" && !action.append
        ? Math.max(old, action.data.length)
        : action.data.length;
    return this.shared.prepareVersionWrite(
      action.handle,
      action.offset,
      length,
      action.offset + action.data.length,
    );
  }
  private planIdentities(
    plan: MutationPlan,
    allocation: IdentityAllocator,
  ): { node: Node; handle: FileHandle; identity: FileIdentity }[] {
    if (!plan.changes.length) return [];
    const action = plan.action.kind === "writeFile" ? plan.action.namespace : plan.action;
    const nodes = new Set<Node>();
    if (action.kind === "namespace") this.namespaceIdentityNodes(action.plan, nodes);
    if ("handle" in plan.action) nodes.add(this.fs.nodeForHandle(plan.action.handle));
    const existing = Array.from(nodes).filter(
      (node) => action.kind !== "namespace" || !action.plan.created.includes(node),
    );
    const versions = allocation.versions(existing.length);
    const updated = new Map(existing.map((node, index) => [node, versions[index]!]));
    return Array.from(nodes, (node) => {
      const handle = this.fs.handleForNode(node),
        identity = this.identity(handle);
      return {
        node,
        handle,
        identity: { id: identity.id, version: updated.get(node) ?? identity.version },
      };
    });
  }
  private namespaceIdentityNodes(plan: NamespacePlan, nodes: Set<Node>): void {
    for (const node of plan.parents) nodes.add(node);
    for (const node of plan.created) nodes.add(node);
    for (const edge of plan.edges) {
      if (edge.before) nodes.add(edge.before);
      if (edge.after) nodes.add(edge.after);
    }
  }
  private get effectBound(): number {
    return this.shared.publication?.limits.effects ?? Number.MAX_SAFE_INTEGER;
  }
  private planMutation(
    intent: MutationIntent,
    data: Uint8Array,
    allocation: IdentityAllocator,
  ): MutationPlan {
    const domain = this.shared.publication;
    domain?.assertLive();
    switch (intent.kind) {
      case "write":
      case "append":
        return this.planPublicationWrite(intent, data);
      case "resize":
        return this.planPublicationResize(intent);
      case "setMode":
        return this.planPublicationMode(intent);
      case "setTimes":
        return this.planPublicationTimes(intent);
      case "preopen":
      case "mkdirp": {
        const prepared = this.fs.planMkdirp(intent.path, this.effectBound);
        const handle = this.fs.handleForNode(prepared.node);
        return this.planNamespace(
          prepared.plan,
          intent.kind === "preopen" ? { kind: "number", value: handle } : { kind: "void" },
          allocation,
          intent.kind === "preopen" ? intent.path : undefined,
        );
      }
      case "bindSocketPath": {
        this.check(intent.directory, "directory");
        const prepared = this.fs.planBindSocketPath(
          intent.directory,
          intent.path,
          intent.lease,
          this.effectBound,
        );
        return this.planNamespace(
          prepared.plan,
          "error" in prepared.result
            ? { kind: "create-error", errno: prepared.result.error }
            : { kind: "socket-path-binding", ...prepared.result },
          allocation,
        );
      }
      case "bindSocket": {
        this.check(intent.parent, "directory");
        const prepared = this.fs.planBindSocket(
          intent.parent,
          intent.name,
          intent.lease,
          this.effectBound,
        );
        return this.planNamespace(
          prepared.plan,
          "error" in prepared.result
            ? { kind: "create-error", errno: prepared.result.error }
            : { kind: "socket-binding", binding: prepared.result },
          allocation,
        );
      }
      case "unbindSocket": {
        const prepared = this.fs.planUnbindSocket(
          intent.binding,
          intent.name,
          intent.lease,
          intent.unlink,
          this.effectBound,
        );
        return this.planNamespace(
          prepared.plan,
          { kind: "number", value: prepared.result },
          allocation,
        );
      }
      case "create": {
        if (intent.path.parent !== undefined) this.check(intent.path.parent, "directory");
        const prepared = this.fs.planCreate(
          intent.path,
          intent.nodeKind,
          intent.exclusive,
          this.effectBound,
        );
        return this.planNamespace(
          prepared.plan,
          typeof prepared.result === "number"
            ? { kind: "number", value: prepared.result }
            : { kind: "create-error", errno: prepared.result.error },
          allocation,
        );
      }
      case "symlink": {
        this.path(intent.path);
        const prepared = this.fs.planSymlink(intent.path, intent.target, this.effectBound);
        return this.planNamespace(
          prepared.plan,
          { kind: "number", value: prepared.result },
          allocation,
        );
      }
      case "link":
      case "rename": {
        this.path(intent.from);
        this.path(intent.to);
        const prepared =
          intent.kind === "link"
            ? this.fs.planLink(intent.from, intent.to, this.effectBound)
            : this.fs.planRename(intent.from, intent.to, this.effectBound);
        return this.planNamespace(
          prepared.plan,
          { kind: "number", value: prepared.result },
          allocation,
        );
      }
      case "removePath": {
        this.path(intent.path);
        const prepared = this.fs.planRemovePath(intent.path, intent.directory, this.effectBound);
        return this.planNamespace(
          prepared.plan,
          { kind: "number", value: prepared.result },
          allocation,
        );
      }
      case "remove": {
        if (!intent.ifContent && data.length) throw new FilesystemError(28);
        if (intent.ifIdentity) {
          const expectedId = BigInt(intent.ifIdentity.id);
          const expectedVersion = BigInt(intent.ifIdentity.version);
          const expectedBytes = intent.ifContent ? data : undefined;
          const prepared = this.fs.planCanonicalRemove(intent.path, this.effectBound, (node) =>
            this.matchesRemovalTarget(node, expectedId, expectedVersion, expectedBytes),
          );
          return this.planNamespace(
            prepared.plan,
            { kind: "boolean", value: prepared.result },
            allocation,
          );
        }
        const accept = intent.ifContent ? (node: Node) => this.hasContent(node, data) : undefined;
        const prepared = this.fs.planRemove(intent.path, this.effectBound, accept);
        return this.planNamespace(
          prepared.plan,
          { kind: "boolean", value: prepared.result },
          allocation,
        );
      }
      case "move": {
        const root = this.fs.preopen("/");
        const from = this.fs.resolve(root, intent.from.replace(/^\//, "")),
          to = this.fs.resolve(root, intent.to.replace(/^\//, ""));
        if (typeof from === "number" || typeof to === "number")
          return {
            action: { kind: "none" },
            result: {
              kind: "number",
              value: typeof from === "number" ? from : typeof to === "number" ? to : 28,
            },
            changes: [],
          };
        const prepared = this.fs.planRename(from, to, this.effectBound);
        return this.planNamespace(
          prepared.plan,
          { kind: "number", value: prepared.result },
          allocation,
        );
      }
      case "writeFile":
        return this.planPublicationHostWrite(intent, data, allocation);
      case "publishFile":
        return this.planPublicationPublishFile(intent, data, allocation);
      default: {
        const exhaustive: never = intent;
        return exhaustive;
      }
    }
  }
  private planNamespace(
    plan: NamespacePlan,
    result: MutationResult,
    allocation: IdentityAllocator,
    preopen?: string,
  ): MutationPlan {
    const changes: PublicationEffect<FileKey>[] = [];
    const mtime = fileTimeMs(plan.time);
    for (const node of plan.created)
      changes.push({
        kind: "inode",
        file: this.publicationKey(node.ino),
        ...(node.kind === "symlink"
          ? { nodeKind: "symlink", target: node.target }
          : { nodeKind: node.kind === "dir" ? "directory" : node.kind }),
        mode: node.mode,
        mtime,
      });
    for (const edge of plan.edges)
      changes.push({
        kind: "entry",
        parent: this.publicationKey(edge.parent.ino),
        name: edge.name,
        before: edge.before ? this.publicationKey(edge.before.ino) : null,
        after: edge.after ? this.publicationKey(edge.after.ino) : null,
      });
    for (const parent of plan.parents)
      changes.push({
        kind: "metadata",
        file: this.publicationKey(parent.ino),
        mode: parent.mode,
        mtime,
      });
    const registered: FileHandle[] = [];
    try {
      for (const node of plan.created) {
        node.identity ??= allocation.create();
        const handle = this.fs.handleForNode(node);
        registered.push(handle);
        this.sync(handle);
      }
      const removed = plan.edges.flatMap((edge) =>
        edge.before ? [{ node: edge.before, handle: this.fs.handleForNode(edge.before) }] : [],
      );
      return {
        action: { kind: "namespace", plan, registered, removed, ...(preopen ? { preopen } : {}) },
        result,
        changes,
      };
    } catch (error) {
      this.discardRegistered(registered);
      this.fs.discardNamespace(plan);
      throw error;
    }
  }
  /** Nodes a discarded plan created never existed outside it: drop their slots and times. */
  private discardRegistered(registered: readonly FileHandle[]): void {
    for (const handle of registered) {
      this.shared.unlink(handle);
      this.directoryTimes.delete(handle);
    }
  }
  discardPublication(plan: Pick<MutationPlan, "action" | "backing">): void {
    plan.backing?.rollback();
    const action = plan.action.kind === "writeFile" ? plan.action.namespace : plan.action;
    if (action.kind !== "namespace") return;
    this.discardRegistered(action.registered);
    this.fs.discardNamespace(action.plan);
  }
  /** One file-lock snapshot while planning holds the global lock: a page or service write lands
   * wholly before or after this check, and a guest write through an already open descriptor
   * that lands later goes to the unlinked file, as it would after any remove. */
  private hasContent(node: Node, expected: Uint8Array): boolean {
    if (node.kind !== "file") return false;
    const handle = this.fs.handleForNode(node);
    this.sync(handle);
    const snapshot = this.shared.snapshot(handle);
    // Without resident bytes nothing can be compared; refuse rather than remove unchecked.
    if (!snapshot) throw new FilesystemError(58, "conditional remove needs the file's bytes");
    const bytes = snapshot.data;
    return bytes.length === expected.length && bytes.every((byte, i) => byte === expected[i]);
  }
  private matchesRemovalTarget(
    node: Node,
    expectedId: bigint,
    expectedVersion: bigint,
    expectedBytes?: Uint8Array,
  ): boolean {
    if (node.kind !== "file") return false;
    const handle = this.fs.handleForNode(node);
    const current = this.identity(handle);
    if (current.id !== expectedId || current.version !== expectedVersion) return false;
    return expectedBytes === undefined || this.hasContent(node, expectedBytes);
  }
  private planPublicationPublishFile(
    intent: Extract<MutationIntent, { kind: "publishFile" }>,
    data: Uint8Array,
    allocation: IdentityAllocator,
  ): MutationPlan {
    const prepared = this.fs.planCanonicalPublishFile(intent.path, this.effectBound);
    if (prepared.kind === "existing") {
      if (!intent.adoptExisting || prepared.node.kind !== "file") throw new FilesystemError(20);
      if (!this.hasContent(prepared.node, data)) throw new FilesystemError(20);
      return this.planAdoptedFile(prepared.node, intent.mode);
    }
    const namespace = this.planNamespace(prepared.plan, { kind: "void" }, allocation);
    if (namespace.action.kind !== "namespace") throw new FilesystemError(29);
    try {
      const handle = this.fs.handleForNode(prepared.node);
      const info = this.publicationFile(handle);
      const size = data.length;
      if (!Number.isSafeInteger(size)) throw new FilesystemError(28);
      const file = this.publicationKey(info.ino);
      const version = this.shared.publication?.nextContentVersion(info.ino) ?? 0;
      const time = prepared.plan.time;
      const mtime = fileTimeMs(time);
      const changes = namespace.changes.map((effect) =>
        effect.kind === "inode" && effect.file.ino === info.ino
          ? { ...effect, mode: intent.mode }
          : effect,
      );
      if (size !== info.size) changes.push({ kind: "resize", file, size, version });
      if (data.length) changes.push({ kind: "bytes", file, offset: 0, bytes: data, size, version });
      if (info.mode !== intent.mode || fileTimeMs(info.mtime) !== mtime)
        changes.push({ kind: "metadata", file, mode: intent.mode, mtime });
      const identity = this.identity(handle);
      return {
        action: {
          kind: "writeFile",
          namespace: namespace.action,
          handle,
          append: false,
          data,
          offset: 0,
          time,
          mode: intent.mode,
        },
        result: {
          kind: "published-file",
          outcome: "created",
          id: identity.id.toString(),
          version: identity.version.toString(),
        },
        changes,
      };
    } catch (error) {
      this.discardPublication(namespace);
      throw error;
    }
  }
  private planAdoptedFile(node: FileNode, requiredMode: number): MutationPlan {
    const handle = this.fs.handleForNode(node);
    this.sync(handle);
    const identity = this.identity(handle);
    const stat = this.shared.stat(handle)!;
    const currentMode = stat.mode ?? node.mode;
    const nextMode = (currentMode | (requiredMode & 0o700)) & 0o777;
    const result: MutationResult = {
      kind: "published-file",
      outcome: "adopted",
      id: identity.id.toString(),
      version: identity.version.toString(),
    };
    if (nextMode === currentMode) return { action: { kind: "none" }, result, changes: [] };
    return {
      action: { kind: "setMode", handle, mode: nextMode, time: fileTimeNow() },
      result,
      changes: [
        {
          kind: "metadata",
          file: this.publicationKey(stat.ino),
          mode: nextMode,
          mtime: fileTimeMs(stat.mtime),
        },
      ],
    };
  }
  private planPublicationHostWrite(
    intent: Extract<MutationIntent, { kind: "writeFile" }>,
    data: Uint8Array,
    allocation: IdentityAllocator,
  ): MutationPlan {
    if (intent.append && intent.exclusive) throw new FilesystemError(28);
    const resolved = this.fs.resolveAbsolute(intent.path, false);
    if (typeof resolved === "number" && resolved !== 44) throw new FilesystemError(resolved);
    if (typeof resolved === "number") this.checkMissingParent(intent.path);
    if (typeof resolved !== "number" && resolved.node !== undefined && intent.exclusive)
      throw new FilesystemError(20);
    if (intent.path.endsWith("/")) throw new FilesystemError(54);
    const prepared = this.fs.planHostFile(intent.path, intent.exclusive, this.effectBound);
    const namespace = this.planNamespace(prepared.plan, { kind: "void" }, allocation);
    if (namespace.action.kind !== "namespace") throw new FilesystemError(29);
    try {
      const handle = this.fs.handleForNode(prepared.node);
      const info = this.publicationFile(handle),
        offset = intent.append ? info.size : 0;
      const size = offset + data.length;
      if (!Number.isSafeInteger(size)) throw new FilesystemError(28);
      const file = this.publicationKey(info.ino),
        version = this.shared.publication?.nextContentVersion(info.ino) ?? 0;
      const time = prepared.plan.time,
        mtime = fileTimeMs(time),
        changes = namespace.changes.slice();
      if (intent.append && !data.length && !changes.length)
        return { action: { kind: "none" }, result: { kind: "void" }, changes: [] };
      if (!intent.append && size !== info.size)
        changes.push({ kind: "resize", file, size, version });
      if (data.length) changes.push({ kind: "bytes", file, offset, bytes: data, size, version });
      if (info.mode !== prepared.node.mode || fileTimeMs(info.mtime) !== mtime)
        changes.push({ kind: "metadata", file, mode: prepared.node.mode, mtime });
      if (!changes.length) return { action: { kind: "none" }, result: { kind: "void" }, changes };
      return {
        action: {
          kind: "writeFile",
          namespace: namespace.action,
          handle,
          append: intent.append,
          data,
          offset,
          time,
        },
        result: { kind: "void" },
        changes,
      };
    } catch (error) {
      this.discardPublication(namespace);
      throw error;
    }
  }
  private applyNamespace(action: NamespaceAction): void {
    this.fs.applyNamespace(action.plan);
    const changed = new Set<Node>();
    for (const edge of action.plan.edges) {
      if (edge.before) changed.add(edge.before);
      if (edge.after) changed.add(edge.after);
    }
    const time = action.plan.time;
    for (const node of changed) {
      const handle = this.fs.existingHandle(node);
      if (handle !== undefined) this.shared.setNlink(handle, this.fs.linkCount(node), time);
    }
    for (const link of action.plan.links) {
      if (link.delta > 0) this.shared.relink(this.fs.handleForNode(link.node));
    }
    for (const handle of action.registered) this.shared.setTimes(handle, time, time, time);
    for (const parent of action.plan.parents) {
      const handle = this.fs.handleForNode(parent);
      if (this.directoryTimes.has(handle) && this.shared.stat(handle)) this.sync(handle);
    }
    for (const entry of action.removed) {
      if (this.isLinked(entry.node)) continue;
      this.shared.unlink(entry.handle);
      this.pruneDirectoryTimes(entry.handle, entry.node);
      if (this.shared.revision(entry.handle) === undefined)
        this.shared.publication?.forgetContent(entry.node.ino);
    }
    if (action.preopen) this.sync(this.fs.preopen(action.preopen));
  }
  private publicationFile(handle: FileHandle) {
    this.check(handle, "file");
    const info = this.shared.info(handle)!;
    if (info.mode !== undefined && !(info.mode & 0o200)) throw new FilesystemError(2);
    return info;
  }
  private publicationKey(ino: number) {
    return { birthHistory: this.shared.publication?.buffers.history ?? this.workspaceId, ino };
  }
  private planPublicationWrite(
    intent: Extract<MutationIntent, { kind: "write" | "append" }>,
    data: Uint8Array,
  ): MutationPlan {
    const info = this.publicationFile(intent.handle);
    const offset = intent.kind === "append" ? info.size : intent.offset;
    const end = offset + data.length;
    if (!Number.isSafeInteger(end)) throw new FilesystemError(28);
    const result: MutationResult =
      intent.kind === "append"
        ? { kind: "append", written: data.length, offset: end }
        : { kind: "number", value: data.length };
    if (!data.length) return { action: { kind: "none" }, result, changes: [] };
    this.shared.checkDirtyGrowth(intent.handle, Math.max(info.size, end));
    const file = this.publicationKey(info.ino),
      mtime = Date.now();
    return {
      action: { kind: "write", handle: intent.handle, offset, data, time: msFileTime(mtime) },
      result,
      changes: [
        {
          kind: "bytes",
          file,
          offset,
          bytes: data,
          size: Math.max(info.size, end),
          version: this.shared.publication?.nextContentVersion(info.ino) ?? 0,
        },
        { kind: "metadata", file, mode: info.mode ?? 0o600, mtime },
      ],
    };
  }
  private planPublicationResize(intent: Extract<MutationIntent, { kind: "resize" }>): MutationPlan {
    const info = this.publicationFile(intent.handle);
    const size = intent.truncate ? intent.size : Math.max(info.size, intent.size);
    const file = this.publicationKey(info.ino),
      time = intent.truncate ? fileTimeNow() : info.mtime,
      mtime = fileTimeMs(time);
    const changes: PublicationEffect<FileKey>[] = [];
    if (size !== info.size)
      changes.push({
        kind: "resize",
        file,
        size,
        version: this.shared.publication?.nextContentVersion(info.ino) ?? 0,
      });
    if (mtime !== fileTimeMs(info.mtime))
      changes.push({ kind: "metadata", file, mode: info.mode ?? 0o600, mtime });
    return {
      action: {
        kind: "resize",
        handle: intent.handle,
        size: intent.size,
        truncate: intent.truncate,
        time,
      },
      result: { kind: "number", value: 0 },
      changes,
    };
  }
  private planPublicationMode(intent: Extract<MutationIntent, { kind: "setMode" }>): MutationPlan {
    this.check(intent.handle);
    const supported = this.fs.permissions(intent.handle).modeSupported;
    if (intent.mode > 0xffffffff)
      return { action: { kind: "none" }, result: { kind: "number", value: 28 }, changes: [] };
    if (intent.mode & ~supported)
      return { action: { kind: "none" }, result: { kind: "number", value: 58 }, changes: [] };
    const stat = this.shared.stat(intent.handle)!;
    const changes: PublicationEffect<FileKey>[] =
      stat.mode === intent.mode
        ? []
        : [
            {
              kind: "metadata",
              file: this.publicationKey(stat.ino),
              mode: intent.mode,
              mtime: fileTimeMs(stat.mtime),
            },
          ];
    return {
      action: { kind: "setMode", handle: intent.handle, mode: intent.mode, time: fileTimeNow() },
      result: { kind: "number", value: 0 },
      changes,
    };
  }
  private planPublicationTimes(
    intent: Extract<MutationIntent, { kind: "setTimes" }>,
  ): MutationPlan {
    // No write-permission check: the owner may set times on a read-only file, as on Linux.
    this.check(intent.handle);
    const stat = this.shared.stat(intent.handle)!;
    const mtime = intent.mtime === null ? undefined : fileTimeMs(intent.mtime);
    // The workspace sees whole-millisecond mtimes; atime and sub-millisecond changes stay local.
    const changes: PublicationEffect<FileKey>[] =
      mtime === undefined || mtime === fileTimeMs(stat.mtime)
        ? []
        : [
            {
              kind: "metadata",
              file: this.publicationKey(stat.ino),
              mode: stat.mode ?? 0o600,
              mtime,
            },
          ];
    return {
      action: {
        kind: "setTimes",
        handle: intent.handle,
        atime: intent.atime,
        mtime: intent.mtime,
        ctime: fileTimeNow(),
      },
      result: { kind: "number", value: 0 },
      changes,
    };
  }
  protected admitMutation(_plan: LocalMutationPlan): void {}
  prepareMutation(plan: LocalMutationPlan): void {
    this.admitMutation(plan);
  }
  /** Only this synchronous typed switch applies a publication-aware service mutation. */
  applyPublication(plan: LocalMutationPlan): void {
    this.watchOwner.observer?.beforeMutation();
    this.shared.identityGroup = true;
    try {
      plan.backing?.commit();
      this.shared.identities.copyFrom(plan.allocation);
      this.applyMutation(plan);
      for (const { node, handle, identity } of plan.identities) {
        node.identity = identity;
        this.identityChanged(node);
        if (this.mayHaveSharedMetadata(handle, node)) this.shared.updateIdentity(handle, identity);
      }
      if (this.watchOwner.observer) this.watchOwner.observer.committed(plan);
      else this.shared.watch.effects(plan.changes);
    } finally {
      this.shared.identityGroup = false;
    }
  }
  private applyMutation(plan: LocalMutationPlan): void {
    const action = plan.action;
    switch (action.kind) {
      case "none":
        return;
      case "write":
        this.shared.write(action.handle, [action.data], action.offset);
        this.setModified(action.handle, action.time);
        return;
      case "resize":
        this.shared.resize(action.handle, action.size, action.truncate);
        if (action.truncate) this.shared.setTimes(action.handle, null, action.time, action.time);
        if (action.truncate) this.shared.reclaimLocked(action.handle);
        return;
      case "setMode":
        this.shared.setMode(action.handle, action.mode, action.time);
        this.fs.setMode(action.handle, action.mode, action.time);
        return;
      case "setTimes":
        this.fs.setTimes(action.handle, action.atime, action.mtime, action.ctime);
        this.shared.setTimes(action.handle, action.atime, action.mtime, action.ctime);
        if (this.directoryTimes.has(action.handle))
          this.directoryTimes.set(action.handle, this.fs.stat(action.handle));
        return;
      case "preopen":
        this.sync(this.fs.preopen(action.path));
        return;
      case "namespace":
        this.applyNamespace(action);
        return;
      case "writeFile":
        this.applyNamespace(action.namespace);
        if (!action.append) this.shared.resize(action.handle, 0, true);
        if (action.data.length) this.shared.write(action.handle, [action.data], action.offset);
        this.setModified(action.handle, action.time);
        if (!action.append) this.shared.reclaimLocked(action.handle);
        if (action.mode !== undefined) {
          this.shared.setMode(action.handle, action.mode, action.time);
          this.fs.setMode(action.handle, action.mode, action.time);
        }
        return;
      default: {
        const exhaustive: never = action;
        return exhaustive;
      }
    }
  }
  private setModified(handle: FileHandle, time: FileTime): void {
    this.shared.setTimes(handle, null, time, time);
    this.fs.setTimes(handle, null, time, time);
  }
  revokeOwner(owner: number, epoch?: Int32Array): void {
    this.shared.revokeOwner(owner, epoch);
  }
  takeSharedSegments(): SharedSegment[] {
    return this.shared.takeNewSegments();
  }
  sharedSegments(): SharedSegment[] {
    return this.shared.segments
      .slice(1)
      .flatMap((buffer, index) => (buffer.byteLength ? [{ buffer, index: index + 1 }] : []));
  }
  resources(): Record<string, number> {
    const watch = this.watchAccount.resources();
    const shared = this.shared.resources();
    return {
      ...shared,
      bytes: shared.bytes + watch.backingBytes,
      metadataBytes: shared.metadataBytes + watch.backingBytes,
      watchBackingBytes: watch.backingBytes,
      watchLiveBytes: watch.liveBytes,
      watchReservedBytes: watch.reservedBytes,
      watchReusableBytes: watch.reusableBytes,
      watchPaddingBytes: watch.paddingBytes,
      watchControlUnits: watch.controlUnits,
      watchEventBytes: watch.eventBytes,
      watchWorkBytes: watch.workBytes,
      watchPeakBackingBytes: watch.peakBackingBytes,
      watchPeakControlUnits: watch.peakControlUnits,
      watchPeakWorkBytes: watch.peakWorkBytes,
      watchPeakEventBytes: watch.peakEventBytes,
      startupRootBackingBytes: this.startupRoot?.buffer.byteLength ?? 0,
    };
  }
}
