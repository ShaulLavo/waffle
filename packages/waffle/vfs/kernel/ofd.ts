import { Errno, VfsErrnoError } from "../errno.js";
import type { LockIdentity, VfsLockManager } from "../locks.js";
import { allocateFdSlotId, type VfsOpenFile } from "../ofd.js";
import { PollEvent, ReadinessNotifier } from "./readiness.js";
import {
  MAX_OPEN_FDS_PER_PROCESS,
  STATUS_FLAG_APPEND,
  STATUS_FLAG_NONBLOCK,
  STATUS_FLAG_SYNC,
  SlotAccess,
  SlotKind,
  rightsToSlotAccess,
  sameSlotTableBacking,
  type PinWordRegistry,
  type SharedSlotTableWriter,
  type SlotKindValue,
} from "./slot-table.js";
export { MAX_OPEN_FDS_PER_PROCESS, STATUS_FLAG_APPEND, STATUS_FLAG_NONBLOCK, STATUS_FLAG_SYNC };

/** Default full monotonic descriptor rights bitmask (Fuchsia/WASI-style attenuation). */
export const FD_RIGHT_READ = 1n << 0n;
export const FD_RIGHT_WRITE = 1n << 1n;
export const FD_RIGHT_SEEK = 1n << 2n;
export const FD_RIGHT_STAT = 1n << 3n;
export const FD_RIGHT_SYNC = 1n << 4n;
export const FD_RIGHT_LOCK = 1n << 5n;
export const FD_RIGHT_IOCTL = 1n << 6n;
export const FD_RIGHT_POLL = 1n << 7n;
export const FD_RIGHT_SOCK = 1n << 8n;
const FD_RIGHTS_ALL =
  FD_RIGHT_READ |
  FD_RIGHT_WRITE |
  FD_RIGHT_SEEK |
  FD_RIGHT_STAT |
  FD_RIGHT_SYNC |
  FD_RIGHT_LOCK |
  FD_RIGHT_IOCTL |
  FD_RIGHT_POLL |
  FD_RIGHT_SOCK;

export const FD_FLAG_CLOEXEC = 1;
const STATUS_FLAG_RDONLY = 0x0;
const STATUS_FLAG_WRONLY = 0x1;
const STATUS_FLAG_RDWR = 0x2;

export const PIPE_BUF = 4096;

/** Structural interface implemented by canonical AF_UNIX socket resources (avoids cycles). */
export interface KernelSocketResource {
  readonly socketId: bigint;
  readonly socketType: "stream" | "dgram";
  read(
    into: Uint8Array,
    options?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
  ): Promise<number>;
  write(
    bytes: Uint8Array,
    options?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
  ): Promise<number>;
  readiness(): number;
  subscribeReadiness(listener: () => void): () => void;
  bindOwnerOfd?(ofd: CanonicalOfd): void;
  collectCycles?(): Promise<void>;
  close(): Promise<void>;
}

const DEFAULT_PIPE_CAPACITY = 65_536;

class SharedKernelPipe {
  readonly buf = new Uint8Array(DEFAULT_PIPE_CAPACITY);
  readonly readiness = new ReadinessNotifier();
  head = 0;
  len = 0;
  readers = 1;
  writers = 1;
}

/** Canonical kernel pipe endpoint with atomic `PIPE_BUF` writes, readiness, and EOF/EPIPE semantics. */
export class KernelPipeEnd {
  private closed = false;

  constructor(
    private readonly pipe: SharedKernelPipe,
    readonly role: "read" | "write",
  ) {}

  readiness(): number {
    if (this.closed) return PollEvent.POLLHUP;
    if (this.role === "read") {
      let mask = 0;
      if (this.pipe.len > 0) mask |= PollEvent.POLLIN;
      if (this.pipe.writers === 0) mask |= PollEvent.POLLHUP | PollEvent.POLLIN;
      return mask;
    }
    if (this.pipe.readers === 0) return PollEvent.POLLERR | PollEvent.POLLHUP;
    return this.pipe.len < DEFAULT_PIPE_CAPACITY ? PollEvent.POLLOUT : 0;
  }

  subscribeReadiness(listener: () => void): () => void {
    return this.pipe.readiness.subscribe(listener);
  }

  async read(
    into: Uint8Array,
    options?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
  ): Promise<number> {
    if (this.closed || this.role !== "read") {
      throw new VfsErrnoError(Errno.EBADF, "Pipe endpoint not open for reading");
    }
    if (into.byteLength === 0) return 0;

    const tryPop = (): number | undefined => {
      if (this.closed) return 0;
      if (this.pipe.len > 0) {
        const take = Math.min(into.byteLength, this.pipe.len);
        for (let i = 0; i < take; i++) {
          into[i] = this.pipe.buf[this.pipe.head]!;
          this.pipe.head = (this.pipe.head + 1) % DEFAULT_PIPE_CAPACITY;
          this.pipe.len--;
        }
        this.pipe.readiness.notify();
        return take;
      }
      if (this.pipe.writers === 0) return 0;
      return undefined;
    };

    const immediate = tryPop();
    if (immediate !== undefined) return immediate;
    if (options?.nonBlock) throw new VfsErrnoError(Errno.EAGAIN, "Pipe read would block");

    const waited = await this.pipe.readiness.waitUntil(
      tryPop,
      options?.signal ? { signal: options.signal } : undefined,
    );
    return waited ?? 0;
  }

  async write(
    bytes: Uint8Array,
    options?: { readonly nonBlock?: boolean; readonly signal?: AbortSignal },
  ): Promise<number> {
    if (this.closed || this.role !== "write") {
      throw new VfsErrnoError(Errno.EBADF, "Pipe endpoint not open for writing");
    }
    if (bytes.byteLength === 0) return 0;
    const atomic = bytes.byteLength <= PIPE_BUF;

    const tryPush = (): number | undefined => {
      if (this.closed) throw new VfsErrnoError(Errno.EBADF, "Pipe endpoint closed");
      if (this.pipe.readers === 0) throw new VfsErrnoError(Errno.EPIPE, "Broken pipe");
      const space = DEFAULT_PIPE_CAPACITY - this.pipe.len;
      if (atomic ? space < bytes.byteLength : space <= 0) return undefined;
      const take = Math.min(bytes.byteLength, space);
      for (let i = 0; i < take; i++) {
        this.pipe.buf[(this.pipe.head + this.pipe.len) % DEFAULT_PIPE_CAPACITY] = bytes[i]!;
        this.pipe.len++;
      }
      this.pipe.readiness.notify();
      return take;
    };

    const immediate = tryPush();
    if (immediate !== undefined) return immediate;
    if (options?.nonBlock) throw new VfsErrnoError(Errno.EAGAIN, "Pipe write would block");

    const waited = await this.pipe.readiness.waitUntil(
      tryPush,
      options?.signal ? { signal: options.signal } : undefined,
    );
    if (waited === undefined) throw new VfsErrnoError(Errno.EAGAIN, "Pipe write timed out");
    return waited;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.role === "read") this.pipe.readers = Math.max(0, this.pipe.readers - 1);
    else this.pipe.writers = Math.max(0, this.pipe.writers - 1);
    this.pipe.readiness.notify();
  }
}

export function createKernelPipe(): {
  readonly read: KernelPipeEnd;
  readonly write: KernelPipeEnd;
} {
  const shared = new SharedKernelPipe();
  return { read: new KernelPipeEnd(shared, "read"), write: new KernelPipeEnd(shared, "write") };
}

export type CanonicalOfdResource =
  | { readonly kind: "vfs"; readonly file: VfsOpenFile }
  | { readonly kind: "pipe"; readonly end: KernelPipeEnd }
  | { readonly kind: "socket"; readonly socket: KernelSocketResource }
  | {
      readonly kind: "pipe-end";
      readonly endpointId: number;
      readonly direction: "read" | "write";
    }
  | { readonly kind: "socket-end"; readonly endpointId: number }
  | { readonly kind: "tty"; readonly endpointId: number; readonly role: "master" | "slave" }
  | { readonly kind: "device"; readonly deviceKind: number };

type DirectPlaneResourceKind = "pipe-end" | "socket-end" | "tty" | "device";

export interface LastRefDrop {
  readonly kind: DirectPlaneResourceKind;
  readonly endpointId: number;
  readonly descriptionId: bigint;
  readonly slotDescId: number;
}

export interface CanonicalOfdOptions {
  readonly label?: string;
  readonly nonBlock?: boolean;
  readonly pinRegistry?: PinWordRegistry;
  readonly onLastRef?: (drop: LastRefDrop) => void;
}

const MAX_SLOT_DESC_ID = 0x7fffffff;
const SLOT_ACCESS_ALL =
  SlotAccess.READ |
  SlotAccess.WRITE |
  SlotAccess.SEEK |
  SlotAccess.STAT |
  SlotAccess.DUP |
  SlotAccess.IOCTL |
  SlotAccess.CONNECT |
  SlotAccess.SYNC |
  SlotAccess.POLL |
  SlotAccess.LOCK;

let nextCanonicalOfdId = 1n;
let nextSlotDescId = 1;

function allocateSlotDescId(): number {
  const id = nextSlotDescId;
  nextSlotDescId = id >= MAX_SLOT_DESC_ID ? 1 : id + 1;
  return id;
}

function isDirectPlaneResource(
  resource: CanonicalOfdResource,
): resource is Extract<CanonicalOfdResource, { readonly kind: DirectPlaneResourceKind }> {
  return (
    resource.kind === "pipe-end" ||
    resource.kind === "socket-end" ||
    resource.kind === "tty" ||
    resource.kind === "device"
  );
}

function buildLastRefDrop(ofd: CanonicalOfd): LastRefDrop | undefined {
  const res = ofd.resource;
  if (!isDirectPlaneResource(res)) return undefined;
  const endpointId = res.kind === "device" ? res.deviceKind : res.endpointId;
  return {
    kind: res.kind,
    endpointId,
    descriptionId: ofd.id,
    slotDescId: ofd.slotDescId,
  };
}

function accessMaskForDirection(direction: "read" | "write"): number {
  if (direction === "read") return SLOT_ACCESS_ALL & ~SlotAccess.WRITE;
  return SLOT_ACCESS_ALL & ~SlotAccess.READ;
}

function accessMaskForVfs(access: VfsOpenFile["access"]): number {
  if (access === "read") return SLOT_ACCESS_ALL & ~SlotAccess.WRITE;
  if (access === "write") return SLOT_ACCESS_ALL & ~SlotAccess.READ;
  return SLOT_ACCESS_ALL;
}

function slotMetaForResource(resource: CanonicalOfdResource): {
  readonly kind: SlotKindValue;
  readonly endpointId: number;
  readonly append: boolean;
  readonly accessMask: number;
} {
  switch (resource.kind) {
    case "vfs":
      return {
        kind: SlotKind.VFS,
        endpointId: 0,
        append: resource.file.append,
        accessMask: accessMaskForVfs(resource.file.access),
      };
    case "pipe":
      // Kernel-lane-only pipe end: keep out of direct-plane resolution so its immediate
      // close-wakeup path cannot race with direct-plane hazard-pointer pins (I1/I3).
      return {
        kind: SlotKind.VFS,
        endpointId: 0,
        append: false,
        accessMask: accessMaskForDirection(resource.end.role),
      };
    case "pipe-end":
      return {
        kind: SlotKind.PIPE,
        endpointId: resource.endpointId,
        append: false,
        accessMask: accessMaskForDirection(resource.direction),
      };
    case "socket":
      // Kernel-lane-only Unix socket: keep out of direct-plane resolution (I1/I3).
      return {
        kind: SlotKind.VFS,
        endpointId: 0,
        append: false,
        accessMask: SLOT_ACCESS_ALL,
      };
    case "socket-end":
      return {
        kind: SlotKind.SOCKET,
        endpointId: resource.endpointId,
        append: false,
        accessMask: SLOT_ACCESS_ALL,
      };
    case "tty":
      return {
        kind: SlotKind.TTY,
        endpointId: resource.endpointId,
        append: false,
        accessMask: SLOT_ACCESS_ALL,
      };
    case "device":
      return {
        kind: SlotKind.DEVICE,
        endpointId: resource.deviceKind,
        append: false,
        accessMask: SLOT_ACCESS_ALL,
      };
  }
}

/**
 * Refcounted kernel Open File Description (OFD) shared across `dup`, `fork`, and `SCM_RIGHTS`
 * transfers (Spec §14 K7). Dropping the final reference tears down the underlying resource.
 */
export class CanonicalOfd {
  readonly id: bigint = nextCanonicalOfdId++;
  readonly slotDescId: number = allocateSlotDescId();
  readonly resource: CanonicalOfdResource;
  readonly label: string;
  nonBlock: boolean;

  private refs = 1;
  private inflightRefs = 0;
  private ioPins = 0;
  private dropped = false;
  private resourceClosed = false;
  private pinRegistry: PinWordRegistry | undefined;
  private onLastRef: ((drop: LastRefDrop) => void) | undefined;
  private ioPinsZeroResolvers: (() => void)[] = [];
  private directPlaneClosePromise: Promise<void> | undefined;
  private readonly boundTables = new Map<ProcessFdTable, number>();

  constructor(resource: CanonicalOfdResource, options?: CanonicalOfdOptions) {
    this.resource = resource;
    this.label = options?.label ?? `${resource.kind}:${this.id.toString(16)}`;
    this.nonBlock = Boolean(options?.nonBlock);
    this.pinRegistry = options?.pinRegistry;
    this.onLastRef = options?.onLastRef;
    if (resource.kind === "socket") {
      resource.socket.bindOwnerOfd?.(this);
    }
  }

  /** Attach default pin registry and last-reference callback when installed into a context table. */
  attachDropHooks(
    pinRegistry: PinWordRegistry | undefined,
    onLastRef: ((drop: LastRefDrop) => void) | undefined,
  ): void {
    if (!this.pinRegistry && pinRegistry) this.pinRegistry = pinRegistry;
    if (!this.onLastRef && onLastRef) this.onLastRef = onLastRef;
  }

  /** Track a slot-table-backed descriptor entry referencing this OFD for shared flag updates. */
  bindSlotTable(table: ProcessFdTable): void {
    if (!table.slotTable) return;
    this.boundTables.set(table, (this.boundTables.get(table) ?? 0) + 1);
  }

  /** Untrack a slot-table-backed descriptor entry when closed, replaced, or detached. */
  unbindSlotTable(table: ProcessFdTable): void {
    const count = this.boundTables.get(table);
    if (count === undefined) return;
    if (count <= 1) {
      this.boundTables.delete(table);
      return;
    }
    this.boundTables.set(table, count - 1);
  }

  /** Republish every shared slot referencing this OFD across all bound context tables. */
  syncBoundSlotTables(): void {
    for (const table of this.boundTables.keys()) {
      table.syncAllSlotsForOfd(this);
    }
  }

  get refCount(): number {
    return this.refs;
  }

  get inflightRefCount(): number {
    return this.inflightRefs;
  }

  get isClosed(): boolean {
    return this.dropped;
  }

  /** Retain an ownership reference (FD slot or queued `SCM_RIGHTS` transfer). */
  retain(): void {
    if (this.dropped) throw new VfsErrnoError(Errno.EBADF, "Cannot retain dropped OFD");
    this.refs++;
  }

  /** Track references held inside unread `SCM_RIGHTS` socket queues for cycle collection. */
  markInflight(): void {
    this.inflightRefs++;
  }

  unmarkInflight(): void {
    if (this.inflightRefs > 0) this.inflightRefs--;
  }

  /** Pin an in-flight syscall without blocking stream/listener close wakeups on last FD drop. */
  pinIo(): void {
    if (this.dropped) throw new VfsErrnoError(Errno.EBADF, "Cannot pin dropped OFD");
    this.ioPins++;
  }

  async unpinIo(): Promise<void> {
    if (this.ioPins > 0) this.ioPins--;
    if (this.ioPins === 0 && this.ioPinsZeroResolvers.length > 0) {
      const resolvers = this.ioPinsZeroResolvers;
      this.ioPinsZeroResolvers = [];
      for (const resolve of resolvers) resolve();
    }
    if (!this.dropped || this.ioPins !== 0 || this.resourceClosed) return;
    if (isDirectPlaneResource(this.resource)) {
      await this.finishDirectPlaneClose();
      return;
    }
    await this.closeResource();
  }

  async drop(options?: { readonly skipCycleGc?: boolean }): Promise<void> {
    if (this.dropped) return;
    this.refs--;
    if (this.refs > 0) {
      if (
        !options?.skipCycleGc &&
        this.resource.kind === "socket" &&
        this.inflightRefs > 0 &&
        this.refs === this.inflightRefs
      ) {
        await this.resource.socket.collectCycles?.();
      }
      return;
    }
    this.dropped = true;
    // Blocking stream/listener endpoints must close immediately on last FD drop to wake parked waits.
    if (this.resource.kind === "pipe" || this.resource.kind === "socket") {
      await this.closeResource();
      return;
    }
    if (this.resource.kind === "vfs") {
      const pty = this.resource.file.ptyHandle;
      if (pty) await pty.close().catch(() => {});
      if (this.ioPins === 0) {
        await this.closeResource();
      }
      return;
    }
    await this.finishDirectPlaneClose();
  }

  private waitForIoPinsZero(): Promise<void> {
    if (this.ioPins === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.ioPinsZeroResolvers.push(resolve);
    });
  }

  private finishDirectPlaneClose(): Promise<void> {
    if (this.directPlaneClosePromise) return this.directPlaneClosePromise;
    this.directPlaneClosePromise = this.awaitAndEmitLastRef();
    return this.directPlaneClosePromise;
  }

  private async awaitAndEmitLastRef(): Promise<void> {
    if (this.ioPins > 0) {
      await this.waitForIoPinsZero();
    }
    if (this.pinRegistry) {
      await this.pinRegistry.waitUntilUnpinned(this.slotDescId);
    }
    if (this.resourceClosed) return;
    this.resourceClosed = true;
    const drop = buildLastRefDrop(this);
    if (drop) this.onLastRef?.(drop);
  }

  private async closeResource(): Promise<void> {
    if (this.resourceClosed) return;
    this.resourceClosed = true;
    if (this.resource.kind === "vfs") {
      await this.resource.file.close({ skipPosixRelease: true }).catch(() => {});
      return;
    }
    if (this.resource.kind === "pipe") {
      await this.resource.end.close().catch(() => {});
      return;
    }
    if (this.resource.kind === "socket") {
      await this.resource.socket.close().catch(() => {});
    }
  }

  readiness(): number {
    if (this.dropped) return PollEvent.POLLNVAL;
    if (this.resource.kind === "vfs") {
      const pty = this.resource.file.ptyHandle;
      if (pty?.readiness) return pty.readiness();
      return PollEvent.POLLIN | PollEvent.POLLOUT;
    }
    if (this.resource.kind === "pipe") return this.resource.end.readiness();
    if (this.resource.kind === "socket") return this.resource.socket.readiness();
    return PollEvent.POLLIN;
  }

  subscribeReadiness(listener: () => void): () => void {
    if (this.dropped) return () => {};
    if (this.resource.kind === "vfs") {
      const pty = this.resource.file.ptyHandle;
      if (pty?.subscribeReadiness) return pty.subscribeReadiness(listener);
      return () => {};
    }
    if (this.resource.kind === "pipe") return this.resource.end.subscribeReadiness(listener);
    if (this.resource.kind === "socket") return this.resource.socket.subscribeReadiness(listener);
    return () => {};
  }
}

export interface ProcessFdEntry {
  readonly fd: number;
  readonly slotId: bigint;
  readonly ofd: CanonicalOfd;
  cloexec: boolean;
  rights: bigint;
}

/** Retained descriptor transferred across `SCM_RIGHTS` preserving monotonic rights attenuation. */
export interface AncillaryDescriptor {
  readonly ofd: CanonicalOfd;
  readonly rights: bigint;
}

/** Pre-reserved FD slot that commits atomically without stranding accepted resources on EMFILE. */
export interface FdSlotReservation {
  readonly fd: number;
  commit(
    ofd: CanonicalOfd,
    options?: {
      readonly cloexec?: boolean;
      readonly rights?: bigint;
      readonly retain?: boolean;
    },
  ): number;
  release(): void;
}

function accessStatusBits(ofd: CanonicalOfd): number {
  const res = ofd.resource;
  if (res.kind === "pipe") {
    return res.end.role === "read" ? STATUS_FLAG_RDONLY : STATUS_FLAG_WRONLY;
  }
  if (res.kind === "pipe-end") {
    return res.direction === "read" ? STATUS_FLAG_RDONLY : STATUS_FLAG_WRONLY;
  }
  if (res.kind !== "vfs") return STATUS_FLAG_RDWR;
  if (res.file.access === "read") return STATUS_FLAG_RDONLY;
  if (res.file.access === "write") return STATUS_FLAG_WRONLY;
  return STATUS_FLAG_RDWR;
}

/** Non-zero 32-bit slot incarnation derived from a monotonic 64-bit `ProcessFdEntry.slotId`. */
function slotIncarnationOf(slotId: bigint): number {
  return Number(((slotId - 1n) % 0xffff_ffffn) + 1n);
}

export interface ProcessFdTableOptions {
  readonly lockOwnerPid?: number;
  readonly slotTable?: SharedSlotTableWriter;
  readonly pinRegistry?: PinWordRegistry;
  readonly onLastRef?: (drop: LastRefDrop) => void;
}

/**
 * Per-process canonical descriptor table shared across all threads of one process (Spec §14 K5/K7).
 * Separates per-FD `cloexec`, monotonic `rights`, and unique `slotId` lock-wait identity from
 * refcounted OFDs, enforces POSIX close-any record-lock release, and supports atomic `fork`/`SCM_RIGHTS`.
 */
const EMPTY_DIRTY_SLOTS: ReadonlySet<number> = new Set();

export class ProcessFdTable {
  readonly lockOwnerPid: number;

  private readonly entries = new Map<number, ProcessFdEntry>();
  private readonly reserved = new Set<number>();
  private readonly locks: VfsLockManager | undefined;
  private readonly pinRegistry: PinWordRegistry | undefined;
  private readonly onLastRef: ((drop: LastRefDrop) => void) | undefined;
  private _slotTable: SharedSlotTableWriter | undefined;
  private dirtySlots: Set<number> | undefined;
  private maxFds: number;
  private staged = false;
  /** Deferred POSIX lock release targets recorded while `staged === true` and flushed on commit. */
  private readonly deferredLockReleases = new Map<string, LockIdentity>();
  private exited = false;

  constructor(pid: number, locks?: VfsLockManager, options?: ProcessFdTableOptions) {
    this.lockOwnerPid = options?.lockOwnerPid ?? pid;
    this.locks = locks;
    this._slotTable = options?.slotTable;
    this.pinRegistry = options?.pinRegistry;
    this.onLastRef = options?.onLastRef;
    this.maxFds = this._slotTable
      ? Math.min(MAX_OPEN_FDS_PER_PROCESS, this._slotTable.capacity)
      : MAX_OPEN_FDS_PER_PROCESS;
  }

  get slotTable(): SharedSlotTableWriter | undefined {
    return this._slotTable;
  }

  /**
   * Mark this table as belonging to a staged (unpublished) context so staging file actions and
   * staged rollback never release live `taskPid` POSIX record locks owned by the active context.
   */
  setStaged(staged: boolean): void {
    this.staged = staged;
    if (!staged) this.deferredLockReleases.clear();
  }

  /** Commit a staged descriptor table: clear staged mode and flush deferred POSIX lock releases. */
  commitStaged(): void {
    this.staged = false;
    if (this.deferredLockReleases.size === 0) return;
    const targets = Array.from(this.deferredLockReleases.values());
    this.deferredLockReleases.clear();
    if (!this.locks) return;
    for (let i = 0; i < targets.length; i++) {
      this.locks.releaseProcessLocksOnInode(targets[i]!, this.lockOwnerPid);
    }
  }

  private assertSlotTableFits(writer: SharedSlotTableWriter): void {
    if (this.exited) {
      throw new VfsErrnoError(Errno.ESRCH, "Process has exited");
    }
    for (const entry of this.entries.values()) {
      if (entry.fd >= writer.capacity) {
        throw new VfsErrnoError(Errno.EMFILE, "Slot table capacity smaller than open descriptors");
      }
    }
    for (const fd of this.reserved) {
      if (fd >= writer.capacity) {
        throw new VfsErrnoError(
          Errno.EMFILE,
          "Slot table capacity smaller than reserved descriptors",
        );
      }
    }
  }

  /**
   * Attach a shared slot table to a process table created before its lane arrived (e.g. staged
   * spawn/exec) and hydrate every existing descriptor into it before acknowledging attach.
   */
  attachSlotTable(writer: SharedSlotTableWriter): void {
    if (this._slotTable !== undefined) {
      if (sameSlotTableBacking(this._slotTable, writer)) return;
      throw new VfsErrnoError(
        Errno.EEXIST,
        "Process FD table already has a different slot table attached",
      );
    }
    this.assertSlotTableFits(writer);
    this._slotTable = writer;
    this.maxFds = Math.min(MAX_OPEN_FDS_PER_PROCESS, writer.capacity);
    writer.clearAll();
    for (const entry of this.entries.values()) {
      entry.ofd.bindSlotTable(this);
      this.syncSlot(entry);
    }
  }

  /**
   * Detach the shared slot table without clearing its SAB cells (used when transferring an
   * already-mapped parent slot table into Phase 1 fork child mode and back).
   */
  detachSlotTable(): {
    readonly writer: SharedSlotTableWriter | undefined;
    readonly dirtySlots: ReadonlySet<number>;
  } {
    const writer = this._slotTable;
    const dirty = this.dirtySlots ?? EMPTY_DIRTY_SLOTS;
    for (const entry of this.entries.values()) {
      entry.ofd.unbindSlotTable(this);
    }
    this._slotTable = undefined;
    this.dirtySlots = undefined;
    return { writer, dirtySlots: dirty };
  }

  /**
   * Attach the parent's already-mapped slot table in place for Phase 1 fork child mode (I7/I13),
   * syncing open child slots with odd/even `SLOT_GEN` updates and tracking dirty slots.
   */
  attachSlotTableInPlace(writer: SharedSlotTableWriter): void {
    if (this._slotTable !== undefined) {
      throw new VfsErrnoError(Errno.EEXIST, "Process FD table already has a slot table attached");
    }
    this.assertSlotTableFits(writer);
    this._slotTable = writer;
    this.maxFds = Math.min(MAX_OPEN_FDS_PER_PROCESS, writer.capacity);
    this.dirtySlots = new Set<number>();
    for (const entry of this.entries.values()) {
      entry.ofd.bindSlotTable(this);
      this.syncSlot(entry);
    }
  }

  /**
   * Reattach a borrowed slot table back to the parent context on Phase 1 fork child exit:
   * clears child-only dirty slots and re-hydrates every open parent slot (bumping `SLOT_GEN`
   * and picking up any shared-OFD status-flag changes made while detached).
   */
  reattachSlotTable(writer: SharedSlotTableWriter, dirtySlots: ReadonlySet<number>): void {
    if (this._slotTable !== undefined) {
      if (sameSlotTableBacking(this._slotTable, writer)) return;
      throw new VfsErrnoError(
        Errno.EEXIST,
        "Process FD table already has a different slot table attached",
      );
    }
    this.assertSlotTableFits(writer);
    this._slotTable = writer;
    this.maxFds = Math.min(MAX_OPEN_FDS_PER_PROCESS, writer.capacity);
    for (const fd of dirtySlots) {
      if (!this.entries.has(fd) && fd >= 0 && fd < writer.capacity) {
        writer.clearSlot(fd);
      }
    }
    for (const entry of this.entries.values()) {
      entry.ofd.bindSlotTable(this);
      this.syncSlot(entry);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get(fd: number): ProcessFdEntry | undefined {
    return this.entries.get(fd);
  }

  require(fd: number, requiredRight?: bigint): ProcessFdEntry {
    const entry = this.entries.get(fd);
    if (!entry || entry.ofd.isClosed) {
      throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${fd}`);
    }
    if (requiredRight !== undefined && (entry.rights & requiredRight) !== requiredRight) {
      throw new VfsErrnoError(Errno.EACCES, `Descriptor ${fd} lacks required right`);
    }
    return entry;
  }

  listEntries(): readonly ProcessFdEntry[] {
    return Array.from(this.entries.values()).sort((a, b) => a.fd - b.fd);
  }

  /** Reserve one free descriptor slot >= `minFd` synchronously before dequeueing/creating resources. */
  reserveSlot(minFd = 0): FdSlotReservation {
    if (this.exited) {
      throw new VfsErrnoError(Errno.ESRCH, "Process has exited");
    }
    const fd = this.findFreeFd(minFd);
    this.reserved.add(fd);
    let active = true;
    return {
      fd,
      commit: (ofd, options) => {
        if (!active) throw new VfsErrnoError(Errno.EINVAL, "FD reservation already finalized");
        active = false;
        if (this.exited || !this.reserved.has(fd)) {
          this.reserved.delete(fd);
          throw new VfsErrnoError(Errno.ESRCH, "Process exited before descriptor commit");
        }
        this.reserved.delete(fd);
        if (options?.retain) ofd.retain();
        ofd.attachDropHooks(this.pinRegistry, this.onLastRef);
        const entry: ProcessFdEntry = {
          fd,
          slotId: allocateFdSlotId(),
          ofd,
          cloexec: Boolean(options?.cloexec),
          rights: options?.rights ?? FD_RIGHTS_ALL,
        };
        this.entries.set(fd, entry);
        ofd.bindSlotTable(this);
        this.syncSlot(entry);
        return fd;
      },
      release: () => {
        if (!active) return;
        active = false;
        this.reserved.delete(fd);
      },
    };
  }

  /** Install a newly created (already refcount=1) or retained OFD at the lowest free fd >= minFd. */
  install(
    ofd: CanonicalOfd,
    options?: {
      readonly minFd?: number;
      readonly cloexec?: boolean;
      readonly rights?: bigint;
      readonly retain?: boolean;
    },
  ): number {
    const slot = this.reserveSlot(options?.minFd ?? 0);
    try {
      return slot.commit(ofd, options);
    } catch (err) {
      slot.release();
      throw err;
    }
  }

  /** Atomically reserve two free descriptor slots, throwing `EMFILE` when fewer than 2 exist. */
  reservePair(): readonly [FdSlotReservation, FdSlotReservation] {
    if (this.entries.size + this.reserved.size + 2 > this.maxFds) {
      throw new VfsErrnoError(Errno.EMFILE, "Insufficient descriptor slots for pair");
    }
    const slotA = this.reserveSlot(0);
    if (slotA.fd + 1 >= this.maxFds) {
      slotA.release();
      throw new VfsErrnoError(Errno.EMFILE, "Insufficient descriptor slots for pair");
    }
    try {
      const slotB = this.reserveSlot(slotA.fd + 1);
      return [slotA, slotB];
    } catch (err) {
      slotA.release();
      throw err;
    }
  }

  /** Atomically install two new OFDs (e.g. `pipe`, `socketpair`), preventing partial FD leaks on `EMFILE`. */
  installPair(
    ofdA: CanonicalOfd,
    ofdB: CanonicalOfd,
    options?: { readonly cloexec?: boolean; readonly rights?: bigint },
  ): readonly [number, number] {
    const [slotA, slotB] = this.reservePair();
    const cloexec = Boolean(options?.cloexec);
    const rights = options?.rights ?? FD_RIGHTS_ALL;
    return [slotA.commit(ofdA, { cloexec, rights }), slotB.commit(ofdB, { cloexec, rights })];
  }

  /** Install at an exact fd number (used for stdio 0/1/2 or dup2/dup3). */
  async installAt(
    targetFd: number,
    ofd: CanonicalOfd,
    options?: {
      readonly cloexec?: boolean;
      readonly rights?: bigint;
      readonly retain?: boolean;
    },
  ): Promise<number> {
    if (!Number.isInteger(targetFd) || targetFd < 0 || targetFd >= this.maxFds) {
      throw new VfsErrnoError(Errno.EBADF, `Invalid target descriptor ${targetFd}`);
    }
    if (this.reserved.has(targetFd)) {
      throw new VfsErrnoError(Errno.EBUSY, `Descriptor ${targetFd} is currently reserved`);
    }
    if (options?.retain) ofd.retain();
    ofd.attachDropHooks(this.pinRegistry, this.onLastRef);
    const prev = this.entries.get(targetFd);
    const next: ProcessFdEntry = {
      fd: targetFd,
      slotId: allocateFdSlotId(),
      ofd,
      cloexec: Boolean(options?.cloexec),
      rights: options?.rights ?? FD_RIGHTS_ALL,
    };
    this.entries.set(targetFd, next);
    if (prev) prev.ofd.unbindSlotTable(this);
    ofd.bindSlotTable(this);
    this.syncSlot(next);
    if (prev) {
      await this.releaseEntry(prev);
    }
    return targetFd;
  }

  /** `dup` / `F_DUPFD` / `F_DUPFD_CLOEXEC`: share OFD with independent per-FD cloexec flag. */
  dup(oldFd: number, options?: { readonly minFd?: number; readonly cloexec?: boolean }): number {
    const src = this.require(oldFd);
    return this.install(src.ofd, {
      minFd: options?.minFd ?? 0,
      cloexec: options?.cloexec ?? false,
      rights: src.rights,
      retain: true,
    });
  }

  /** `dup2` / `dup3`: atomically replace `newFd` sharing `oldFd`'s OFD. */
  async dup2(
    oldFd: number,
    newFd: number,
    options?: {
      readonly cloexec?: boolean;
      readonly isDup3?: boolean;
      readonly expectedDestIncarnation?: number;
    },
  ): Promise<number> {
    const src = this.require(oldFd);
    if (oldFd === newFd) {
      if (options?.isDup3) {
        throw new VfsErrnoError(Errno.EINVAL, "dup3 forbids oldFd === newFd");
      }
      return newFd;
    }
    const expectedDest = options?.expectedDestIncarnation;
    if (expectedDest !== undefined && expectedDest !== 0) {
      const prev = this.entries.get(newFd);
      if (!prev || slotIncarnationOf(prev.slotId) !== expectedDest) {
        throw new VfsErrnoError(
          Errno.ESTALE,
          `Target descriptor ${newFd} slot incarnation mismatch`,
        );
      }
    }
    return this.installAt(newFd, src.ofd, {
      cloexec: options?.cloexec ?? false,
      rights: src.rights,
      retain: true,
    });
  }

  /** POSIX `posix_spawn_file_actions_adddup2`: clears `FD_CLOEXEC` even when `oldFd === newFd`. */
  async dup2ForSpawn(oldFd: number, newFd: number): Promise<ProcessFdEntry> {
    const src = this.require(oldFd);
    if (oldFd === newFd) {
      src.cloexec = false;
      this.syncSlot(src);
      return src;
    }
    await this.dup2(oldFd, newFd, { cloexec: false });
    return this.require(newFd);
  }

  /** Monotonically attenuate descriptor rights (Zircon/WASI rule: never escalate). */
  attenuateRights(fd: number, keepMask: bigint): bigint {
    const entry = this.require(fd);
    entry.rights = entry.rights & keepMask;
    this.syncSlot(entry);
    return entry.rights;
  }

  getFdFlags(fd: number): number {
    return this.require(fd).cloexec ? FD_FLAG_CLOEXEC : 0;
  }

  setFdFlags(fd: number, flags: number): void {
    const entry = this.require(fd);
    entry.cloexec = (flags & FD_FLAG_CLOEXEC) !== 0;
    this.syncSlot(entry);
  }

  getStatusFlags(fd: number): number {
    const ofd = this.require(fd).ofd;
    let flags = accessStatusBits(ofd);
    if (ofd.nonBlock) flags |= STATUS_FLAG_NONBLOCK;
    if (ofd.resource.kind === "vfs") {
      if (ofd.resource.file.append) flags |= STATUS_FLAG_APPEND;
      if (ofd.resource.file.syncOnWrite) flags |= STATUS_FLAG_SYNC;
    }
    return flags;
  }

  setStatusFlags(fd: number, flags: number): void {
    const ofd = this.require(fd).ofd;
    ofd.nonBlock = (flags & STATUS_FLAG_NONBLOCK) !== 0;
    if (ofd.resource.kind === "vfs") {
      ofd.resource.file.setAppend((flags & STATUS_FLAG_APPEND) !== 0);
    }
    ofd.syncBoundSlotTables();
  }

  /** Retain OFDs and their attenuated rights for `SCM_RIGHTS` sendmsg before enqueueing. */
  exportAncillary(fds: readonly number[]): AncillaryDescriptor[] {
    const out: AncillaryDescriptor[] = [];
    for (const fd of fds) {
      const entry = this.require(fd);
      out.push({ ofd: entry.ofd, rights: entry.rights });
    }
    for (const item of out) item.ofd.retain();
    return out;
  }

  /**
   * Atomically reserve slots and install received `SCM_RIGHTS` OFDs preserving shared OFD
   * identity and attenuated rights. Zero awaits occur while mutating the table; on EMFILE,
   * every received OFD is dropped cleanly.
   */
  async importAncillary(
    items: readonly AncillaryDescriptor[],
    options?: { readonly cloexec?: boolean },
  ): Promise<number[]> {
    const slots: FdSlotReservation[] = [];
    try {
      let nextMin = 0;
      for (let i = 0; i < items.length; i++) {
        const slot = this.reserveSlot(nextMin);
        slots.push(slot);
        nextMin = slot.fd + 1;
      }
    } catch (err) {
      for (const slot of slots) slot.release();
      for (const item of items) await item.ofd.drop().catch(() => {});
      throw err;
    }
    const cloexec = Boolean(options?.cloexec);
    const installed: number[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      installed.push(
        slots[i]!.commit(item.ofd, {
          cloexec,
          rights: item.rights,
          retain: false,
        }),
      );
    }
    return installed;
  }

  /**
   * Synchronously snapshot & clone table for `fork()` (retains shared OFDs, cloexec, and rights;
   * POSIX record locks are NOT inherited, while OFD/flock locks and status flags stay shared).
   */
  cloneForFork(childPid: number, options?: ProcessFdTableOptions): ProcessFdTable {
    return this.retainInto(childPid, this.listEntries(), false, {
      lockOwnerPid: options?.lockOwnerPid ?? childPid,
      slotTable: options?.slotTable,
      pinRegistry: options?.pinRegistry ?? this.pinRegistry,
      onLastRef: options?.onLastRef ?? this.onLastRef,
    });
  }

  /**
   * Synchronously clone all non-`FD_CLOEXEC` descriptors across every resource kind into a new
   * exec successor context sharing `childLockOwnerPid` (I5).
   */
  cloneForExec(
    childPid: number,
    childLockOwnerPid: number,
    childSlotTable?: SharedSlotTableWriter,
  ): ProcessFdTable {
    const kept = this.listEntries().filter((entry) => !entry.cloexec);
    return this.retainInto(childPid, kept, false, {
      lockOwnerPid: childLockOwnerPid,
      slotTable: childSlotTable,
      pinRegistry: this.pinRegistry,
      onLastRef: this.onLastRef,
    });
  }

  /**
   * Spawn: a fresh table holding the listed file and directory descriptors at fds 0..n-1,
   * keeping each entry's own rights. Every entry is checked before any OFD is retained.
   */
  cloneSelected(
    childPid: number,
    fds: readonly number[],
    options?: ProcessFdTableOptions,
  ): ProcessFdTable {
    const limit = options?.slotTable
      ? Math.min(MAX_OPEN_FDS_PER_PROCESS, options.slotTable.capacity)
      : MAX_OPEN_FDS_PER_PROCESS;
    if (fds.length > limit) {
      throw new VfsErrnoError(Errno.EMFILE, "Process file descriptor limit reached");
    }
    const entries = fds.map((fd) => {
      const entry = this.require(fd);
      if (entry.ofd.resource.kind !== "vfs") {
        throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${fd}`);
      }
      return entry;
    });
    return this.retainInto(childPid, entries, true, {
      lockOwnerPid: options?.lockOwnerPid ?? childPid,
      slotTable: options?.slotTable,
      pinRegistry: options?.pinRegistry ?? this.pinRegistry,
      onLastRef: options?.onLastRef ?? this.onLastRef,
    });
  }

  /** Retain each entry's OFD into a new table: fork/exec keep fd numbers, spawn renumbers. */
  private retainInto(
    childPid: number,
    entries: readonly ProcessFdEntry[],
    renumber: boolean,
    options?: ProcessFdTableOptions,
  ): ProcessFdTable {
    const child = new ProcessFdTable(childPid, this.locks, options);
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      const fd = renumber ? index : entry.fd;
      if (fd >= child.maxFds) {
        throw new VfsErrnoError(Errno.EMFILE, "Process file descriptor limit reached");
      }
    }
    entries.forEach((entry, index) => {
      entry.ofd.retain();
      entry.ofd.attachDropHooks(child.pinRegistry, child.onLastRef);
      const fd = renumber ? index : entry.fd;
      const cloned: ProcessFdEntry = {
        fd,
        slotId: allocateFdSlotId(),
        ofd: entry.ofd,
        cloexec: !renumber && entry.cloexec,
        rights: entry.rights,
      };
      child.entries.set(fd, cloned);
      entry.ofd.bindSlotTable(child);
      child.syncSlot(cloned);
    });
    return child;
  }

  /** Synchronously detach every `FD_CLOEXEC` entry for `exec()`; release them with `releaseDetachedEntries`. */
  detachCloexec(): ProcessFdEntry[] {
    const detached = Array.from(this.entries.values()).filter((entry) => entry.cloexec);
    for (const entry of detached) {
      this.entries.delete(entry.fd);
      entry.ofd.unbindSlotTable(this);
      this.dirtySlots?.add(entry.fd);
      this.slotTable?.clearSlot(entry.fd);
    }
    return detached;
  }

  /** Close every open descriptor >= `lowFd` (`posix_spawn_file_actions_addclosefrom_np`). */
  async closeFrom(lowFd: number): Promise<void> {
    if (!Number.isInteger(lowFd) || lowFd < 0) {
      throw new VfsErrnoError(Errno.EBADF, `Invalid closefrom descriptor ${lowFd}`);
    }
    const detached = this.listEntries().filter((entry) => entry.fd >= lowFd);
    if (detached.length === 0) return;
    for (const entry of detached) {
      this.entries.delete(entry.fd);
      entry.ofd.unbindSlotTable(this);
      this.dirtySlots?.add(entry.fd);
      this.slotTable?.clearSlot(entry.fd);
    }
    await this.releaseDetachedEntries(detached);
  }

  /** Release entries detached by `detachCloexec()` (cancels ALL detached waiters BEFORE releasing locks or awaiting drops). */
  async releaseDetachedEntries(entries: readonly ProcessFdEntry[]): Promise<void> {
    // Pass 1: cancel waiters for the entire detached batch BEFORE any POSIX lock release can wake them!
    for (const entry of entries) {
      this.cancelWaitersForEntry(entry);
    }
    // Pass 2: synchronously release POSIX locks for every detached entry BEFORE the first await!
    for (const entry of entries) {
      this.releasePosixLocksForEntry(entry);
    }
    for (const entry of entries) {
      await entry.ofd.drop();
    }
  }

  /** Close a single descriptor, enforcing POSIX close-any record lock release for this task. */
  async close(fd: number, expectedIncarnation?: number): Promise<void> {
    const entry = this.entries.get(fd);
    if (!entry) throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${fd}`);
    if (
      expectedIncarnation !== undefined &&
      expectedIncarnation !== 0 &&
      slotIncarnationOf(entry.slotId) !== expectedIncarnation
    ) {
      throw new VfsErrnoError(Errno.EBADF, `Descriptor ${fd} slot incarnation mismatch`);
    }
    this.entries.delete(fd);
    entry.ofd.unbindSlotTable(this);
    this.dirtySlots?.add(fd);
    this.slotTable?.clearSlot(fd);
    await this.releaseEntry(entry);
  }

  /** Synchronously detach all descriptors and release task-scoped POSIX locks when exiting the last live context. */
  detachAllForExit(options?: { readonly releaseTaskLocks?: boolean }): ProcessFdEntry[] {
    this.exited = true;
    this.deferredLockReleases.clear();
    const all = Array.from(this.entries.values());
    this.entries.clear();
    this.reserved.clear();
    this._slotTable?.clearAll();
    for (const entry of all) {
      entry.ofd.unbindSlotTable(this);
      this.cancelWaitersForEntry(entry);
    }
    this._slotTable = undefined;
    this.dirtySlots = undefined;
    const releaseTaskLocks = options?.releaseTaskLocks ?? !this.staged;
    if (releaseTaskLocks) this.locks?.releaseAllForProcess(this.lockOwnerPid);
    return all;
  }

  /**
   * Synchronously detach all descriptors when retiring a superseded context (e.g. exec predecessor).
   * Cancels pending lock waiters for all detached slots; when `releaseCloexecLocks` is set (exec
   * commit), releases POSIX record locks for `FD_CLOEXEC` descriptors while preserving locks held
   * through inherited descriptors (I5).
   */
  detachAllForContextRetire(options?: {
    readonly releaseCloexecLocks?: boolean;
  }): ProcessFdEntry[] {
    this.exited = true;
    this.deferredLockReleases.clear();
    const all = Array.from(this.entries.values());
    this.entries.clear();
    this.reserved.clear();
    this._slotTable?.clearAll();
    for (const entry of all) {
      entry.ofd.unbindSlotTable(this);
      this.cancelWaitersForEntry(entry);
    }
    this._slotTable = undefined;
    this.dirtySlots = undefined;
    if (options?.releaseCloexecLocks && !this.staged) {
      for (const entry of all) {
        if (entry.cloexec) this.releasePosixLocksForEntry(entry);
      }
    }
    return all;
  }

  /** Retire this context without releasing task-owned POSIX record locks on inherited descriptors (I5). */
  async retireContext(options?: { readonly releaseCloexecLocks?: boolean }): Promise<void> {
    const all = this.detachAllForContextRetire(options);
    for (const entry of all) {
      await entry.ofd.drop();
    }
  }

  /** Close all descriptors on process exit and release all POSIX record locks held by this task. */
  async closeAll(): Promise<void> {
    const all = this.detachAllForExit();
    for (const entry of all) {
      await entry.ofd.drop();
    }
  }

  /** Republish every slot in this table that references `ofd` after shared status flags change. */
  syncAllSlotsForOfd(ofd: CanonicalOfd): void {
    if (!this.slotTable) return;
    for (const entry of this.entries.values()) {
      if (entry.ofd === ofd) this.syncSlot(entry);
    }
  }

  private syncSlot(entry: ProcessFdEntry): void {
    if (!this.slotTable) return;
    this.dirtySlots?.add(entry.fd);
    const meta = slotMetaForResource(entry.ofd.resource);
    this.slotTable.writeSlot(entry.fd, {
      descId: entry.ofd.slotDescId,
      kind: meta.kind,
      cloexec: entry.cloexec,
      nonBlock: entry.ofd.nonBlock,
      append: meta.append,
      access: rightsToSlotAccess(entry.rights) & meta.accessMask,
      endpointId: meta.kind === SlotKind.VFS ? slotIncarnationOf(entry.slotId) : meta.endpointId,
    });
  }

  private findFreeFd(minFd: number): number {
    if (!Number.isInteger(minFd) || minFd < 0 || minFd >= this.maxFds) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid minimum descriptor ${minFd}`);
    }
    if (this.entries.size + this.reserved.size >= this.maxFds) {
      throw new VfsErrnoError(Errno.EMFILE, "Process file descriptor limit reached");
    }
    let fd = minFd;
    while (fd < this.maxFds && (this.entries.has(fd) || this.reserved.has(fd))) {
      fd++;
    }
    if (fd >= this.maxFds) {
      throw new VfsErrnoError(Errno.EMFILE, "No available descriptor >= minFd");
    }
    return fd;
  }

  private cancelWaitersForEntry(entry: ProcessFdEntry): void {
    if (this.locks && entry.ofd.resource.kind === "vfs") {
      const f = entry.ofd.resource.file;
      this.locks.cancelWaitersForFdSlot(
        { fsId: f.fsId, ino: f.inode },
        { pid: this.lockOwnerPid, ofdId: f.ofdId, fdId: entry.slotId },
      );
    }
  }

  private releasePosixLocksForEntry(entry: ProcessFdEntry): void {
    if (!this.locks || entry.ofd.resource.kind !== "vfs") return;
    const f = entry.ofd.resource.file;
    if (this.staged) {
      this.deferredLockReleases.set(`${f.fsId}:${f.inode}`, { fsId: f.fsId, ino: f.inode });
      return;
    }
    // POSIX rule: closing ANY fd referencing an inode releases ALL POSIX record locks of this task on that inode,
    // and cancels any blocked waiter registered by this exact FD slot!
    this.locks.releaseOnFdClose(
      { fsId: f.fsId, ino: f.inode },
      { pid: this.lockOwnerPid, ofdId: f.ofdId, fdId: entry.slotId },
    );
  }

  private async releaseEntry(entry: ProcessFdEntry): Promise<void> {
    this.releasePosixLocksForEntry(entry);
    await entry.ofd.drop();
  }
}
