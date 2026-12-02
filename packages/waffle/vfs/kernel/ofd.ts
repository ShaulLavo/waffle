import { Errno, VfsErrnoError } from "../errno.js";
import type { VfsLockManager } from "../locks.js";
import { allocateFdSlotId, type VfsOpenFile } from "../ofd.js";
import type { ReadOnlyResourceRoot } from "../rooted.js";
import { PollEvent, ReadinessNotifier } from "./readiness.js";
import type { KernelMemfd } from "./shm.js";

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
export const FD_RIGHTS_ALL =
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
export const STATUS_FLAG_RDONLY = 0x0;
export const STATUS_FLAG_WRONLY = 0x1;
export const STATUS_FLAG_RDWR = 0x2;
export const STATUS_FLAG_APPEND = 0x400;
export const STATUS_FLAG_NONBLOCK = 0x800;
export const STATUS_FLAG_SYNC = 0x101000;

export const MAX_OPEN_FDS_PER_PROCESS = 4096;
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
  | { readonly kind: "memfd"; readonly memfd: KernelMemfd }
  | {
      readonly kind: "dir_cap";
      readonly root: ReadOnlyResourceRoot;
      readonly preopenName: string;
      readonly onClose?: () => Promise<void>;
    };

let nextCanonicalOfdId = 1n;

/**
 * Refcounted kernel Open File Description (OFD) shared across `dup`, `fork`, and `SCM_RIGHTS`
 * transfers (Spec §14 K7). Dropping the final reference tears down the underlying resource.
 */
export class CanonicalOfd {
  readonly id: bigint = nextCanonicalOfdId++;
  readonly resource: CanonicalOfdResource;
  readonly label: string;
  nonBlock: boolean;

  private refs = 1;
  private inflightRefs = 0;
  private ioPins = 0;
  private dropped = false;
  private resourceClosed = false;

  constructor(
    resource: CanonicalOfdResource,
    options?: { readonly label?: string; readonly nonBlock?: boolean },
  ) {
    this.resource = resource;
    this.label = options?.label ?? `${resource.kind}:${this.id.toString(16)}`;
    this.nonBlock = Boolean(options?.nonBlock);
    if (resource.kind === "socket") {
      resource.socket.bindOwnerOfd?.(this);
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
    if (this.dropped && this.ioPins === 0 && !this.resourceClosed) {
      await this.closeResource();
    }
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
    if (this.resource.kind !== "vfs") {
      await this.closeResource();
      return;
    }
    const pty = this.resource.file.ptyHandle;
    if (pty) await pty.close().catch(() => {});
    if (this.ioPins === 0) {
      await this.closeResource();
    }
  }

  private async closeResource(): Promise<void> {
    if (this.resourceClosed) return;
    this.resourceClosed = true;
    if (this.resource.kind === "vfs") {
      await this.resource.file.close({ skipPosixRelease: true }).catch(() => {});
    } else if (this.resource.kind === "pipe") {
      await this.resource.end.close().catch(() => {});
    } else if (this.resource.kind === "socket") {
      await this.resource.socket.close().catch(() => {});
    } else if (this.resource.kind === "memfd") {
      await this.resource.memfd.close().catch(() => {});
    } else if (this.resource.onClose) {
      await this.resource.onClose().catch(() => {});
    } else {
      await this.resource.root.close().catch(() => {});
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
    if (this.resource.kind === "memfd") return this.resource.memfd.readiness();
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
    if (this.resource.kind === "memfd") return this.resource.memfd.subscribeReadiness(listener);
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
  if (ofd.resource.kind === "pipe") {
    return ofd.resource.end.role === "read" ? STATUS_FLAG_RDONLY : STATUS_FLAG_WRONLY;
  }
  if (ofd.resource.kind === "socket" || ofd.resource.kind === "memfd") return STATUS_FLAG_RDWR;
  if (ofd.resource.kind === "dir_cap") return STATUS_FLAG_RDONLY;
  const access = ofd.resource.file.access;
  if (access === "read") return STATUS_FLAG_RDONLY;
  if (access === "write") return STATUS_FLAG_WRONLY;
  return STATUS_FLAG_RDWR;
}

/**
 * Per-process canonical descriptor table shared across all threads of one process (Spec §14 K5/K7).
 * Separates per-FD `cloexec`, monotonic `rights`, and unique `slotId` lock-wait identity from
 * refcounted OFDs, enforces POSIX close-any record-lock release, and supports atomic `fork`/`SCM_RIGHTS`.
 */
export class ProcessFdTable {
  private readonly entries = new Map<number, ProcessFdEntry>();
  private readonly reserved = new Set<number>();
  private readonly locks: VfsLockManager | undefined;
  private readonly pid: number;
  private exited = false;

  constructor(pid: number, locks?: VfsLockManager) {
    this.pid = pid;
    this.locks = locks;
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
        this.entries.set(fd, {
          fd,
          slotId: allocateFdSlotId(),
          ofd,
          cloexec: Boolean(options?.cloexec),
          rights: options?.rights ?? FD_RIGHTS_ALL,
        });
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
    if (this.entries.size + this.reserved.size + 2 > MAX_OPEN_FDS_PER_PROCESS) {
      throw new VfsErrnoError(Errno.EMFILE, "Insufficient descriptor slots for pair");
    }
    const slotA = this.reserveSlot(0);
    if (slotA.fd + 1 >= MAX_OPEN_FDS_PER_PROCESS) {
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
    if (!Number.isInteger(targetFd) || targetFd < 0 || targetFd >= MAX_OPEN_FDS_PER_PROCESS) {
      throw new VfsErrnoError(Errno.EBADF, `Invalid target descriptor ${targetFd}`);
    }
    if (this.reserved.has(targetFd)) {
      throw new VfsErrnoError(Errno.EBUSY, `Descriptor ${targetFd} is currently reserved`);
    }
    if (options?.retain) ofd.retain();
    const prev = this.entries.get(targetFd);
    this.entries.set(targetFd, {
      fd: targetFd,
      slotId: allocateFdSlotId(),
      ofd,
      cloexec: Boolean(options?.cloexec),
      rights: options?.rights ?? FD_RIGHTS_ALL,
    });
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
    options?: { readonly cloexec?: boolean; readonly isDup3?: boolean },
  ): Promise<number> {
    const src = this.require(oldFd);
    if (oldFd === newFd) {
      if (options?.isDup3) {
        throw new VfsErrnoError(Errno.EINVAL, "dup3 forbids oldFd === newFd");
      }
      return newFd;
    }
    return this.installAt(newFd, src.ofd, {
      cloexec: options?.cloexec ?? false,
      rights: src.rights,
      retain: true,
    });
  }

  /** Monotonically attenuate descriptor rights (Zircon/WASI rule: never escalate). */
  attenuateRights(fd: number, keepMask: bigint): bigint {
    const entry = this.require(fd);
    entry.rights = entry.rights & keepMask;
    return entry.rights;
  }

  getFdFlags(fd: number): number {
    return this.require(fd).cloexec ? FD_FLAG_CLOEXEC : 0;
  }

  setFdFlags(fd: number, flags: number): void {
    const entry = this.require(fd);
    entry.cloexec = (flags & FD_FLAG_CLOEXEC) !== 0;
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
  cloneForFork(childPid: number): ProcessFdTable {
    const child = new ProcessFdTable(childPid, this.locks);
    const snapshot = this.listEntries();
    for (const entry of snapshot) {
      entry.ofd.retain();
      child.entries.set(entry.fd, {
        fd: entry.fd,
        slotId: allocateFdSlotId(),
        ofd: entry.ofd,
        cloexec: entry.cloexec,
        rights: entry.rights,
      });
    }
    return child;
  }

  /**
   * Synchronously commit `exec()` descriptor table changes all-or-nothing:
   * checks post-CLOEXEC capacity and reserves `installResource` BEFORE mutating any slot,
   * removes `FD_CLOEXEC` entries and any exact prior `removeOfd` match (by OFD identity, never
   * FD number), installs the optional new resource OFD, and returns detached entries for async drop.
   */
  commitExecFds(options?: {
    readonly removeOfd?: CanonicalOfd;
    readonly installResource?: {
      readonly ofd: CanonicalOfd;
      readonly minFd: number;
      readonly rights: bigint;
    };
  }): { readonly detached: ProcessFdEntry[]; readonly installedFd: number | undefined } {
    const toDetach: ProcessFdEntry[] = [];
    const detachingFds = new Set<number>();
    for (const entry of this.entries.values()) {
      const isPriorResource = options?.removeOfd !== undefined && entry.ofd === options.removeOfd;
      if (!entry.cloexec && !isPriorResource) continue;
      toDetach.push(entry);
      detachingFds.add(entry.fd);
    }
    let installedFd: number | undefined;
    if (options?.installResource) {
      const postCount = this.entries.size - toDetach.length + this.reserved.size;
      if (postCount >= MAX_OPEN_FDS_PER_PROCESS) {
        throw new VfsErrnoError(
          Errno.EMFILE,
          "No descriptor slot available for exec resource root",
        );
      }
      let fd = options.installResource.minFd;
      while (
        fd < MAX_OPEN_FDS_PER_PROCESS &&
        (this.reserved.has(fd) || (this.entries.has(fd) && !detachingFds.has(fd)))
      ) {
        fd++;
      }
      if (fd >= MAX_OPEN_FDS_PER_PROCESS) {
        throw new VfsErrnoError(Errno.EMFILE, "No descriptor slot >= minFd for exec resource root");
      }
      installedFd = fd;
    }
    for (const entry of toDetach) {
      this.entries.delete(entry.fd);
    }
    if (options?.installResource && installedFd !== undefined) {
      this.entries.set(installedFd, {
        fd: installedFd,
        slotId: allocateFdSlotId(),
        ofd: options.installResource.ofd,
        cloexec: false,
        rights: options.installResource.rights,
      });
    }
    return { detached: toDetach, installedFd };
  }

  /** Release entries detached by `commitExecFds()` (cancels ALL detached waiters BEFORE releasing locks or awaiting drops). */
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

  /** `exec()` semantics: atomically close every descriptor with `FD_CLOEXEC` set. */
  async applyExecCloexec(): Promise<void> {
    const { detached } = this.commitExecFds();
    await this.releaseDetachedEntries(detached);
  }

  /** Close a single descriptor, enforcing POSIX close-any record lock release for this pid. */
  async close(fd: number): Promise<void> {
    const entry = this.entries.get(fd);
    if (!entry) throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${fd}`);
    this.entries.delete(fd);
    await this.releaseEntry(entry);
  }

  /** Synchronously detach all descriptors and release all PID-scoped POSIX locks before yielding on exit. */
  detachAllForExit(): ProcessFdEntry[] {
    this.exited = true;
    const all = Array.from(this.entries.values());
    this.entries.clear();
    this.reserved.clear();
    this.locks?.releaseAllForProcess(this.pid);
    return all;
  }

  /** Close all descriptors on process exit and release all POSIX record locks held by this pid. */
  async closeAll(): Promise<void> {
    const all = this.detachAllForExit();
    for (const entry of all) {
      await entry.ofd.drop();
    }
  }

  private findFreeFd(minFd: number): number {
    if (!Number.isInteger(minFd) || minFd < 0 || minFd >= MAX_OPEN_FDS_PER_PROCESS) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid minimum descriptor ${minFd}`);
    }
    if (this.entries.size + this.reserved.size >= MAX_OPEN_FDS_PER_PROCESS) {
      throw new VfsErrnoError(Errno.EMFILE, "Process file descriptor limit reached");
    }
    let fd = minFd;
    while (fd < MAX_OPEN_FDS_PER_PROCESS && (this.entries.has(fd) || this.reserved.has(fd))) {
      fd++;
    }
    if (fd >= MAX_OPEN_FDS_PER_PROCESS) {
      throw new VfsErrnoError(Errno.EMFILE, "No available descriptor >= minFd");
    }
    return fd;
  }

  private cancelWaitersForEntry(entry: ProcessFdEntry): void {
    if (this.locks && entry.ofd.resource.kind === "vfs") {
      const f = entry.ofd.resource.file;
      this.locks.cancelWaitersForFdSlot(
        { fsId: f.fsId, ino: f.inode },
        { pid: this.pid, ofdId: f.ofdId, fdId: entry.slotId },
      );
    }
  }

  private releasePosixLocksForEntry(entry: ProcessFdEntry): void {
    // POSIX rule: closing ANY fd referencing an inode releases ALL POSIX record locks of this pid on that inode,
    // and cancels any blocked waiter registered by this exact FD slot!
    if (this.locks && entry.ofd.resource.kind === "vfs") {
      const f = entry.ofd.resource.file;
      this.locks.releaseOnFdClose(
        { fsId: f.fsId, ino: f.inode },
        { pid: this.pid, ofdId: f.ofdId, fdId: entry.slotId },
      );
    }
  }

  private async releaseEntry(entry: ProcessFdEntry): Promise<void> {
    this.releasePosixLocksForEntry(entry);
    await entry.ofd.drop();
  }
}
