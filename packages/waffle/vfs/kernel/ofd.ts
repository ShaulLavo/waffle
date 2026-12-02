import { Errno, VfsErrnoError } from "../errno.js";
import type { VfsLockManager } from "../locks.js";
import type { VfsOpenFile } from "../ofd.js";
import type { VfsRootedFilesystem } from "../rooted.js";
import type { CallerContext } from "../types.js";
import type { KernelPtyEndpoint } from "./pty.js";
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
export const STATUS_FLAG_NONBLOCK = 0x800;

export const MAX_OPEN_FDS_PER_PROCESS = 4096;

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

/** Canonical kernel pipe endpoint with lost-wake-safe readiness and EOF/EPIPE semantics. */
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
    let mask = 0;
    if (this.pipe.readers === 0) return PollEvent.POLLERR | PollEvent.POLLHUP;
    if (this.pipe.len < DEFAULT_PIPE_CAPACITY) mask |= PollEvent.POLLOUT;
    return mask;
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

    const tryPush = (): number | undefined => {
      if (this.closed) throw new VfsErrnoError(Errno.EBADF, "Pipe endpoint closed");
      if (this.pipe.readers === 0) throw new VfsErrnoError(Errno.EPIPE, "Broken pipe");
      const space = DEFAULT_PIPE_CAPACITY - this.pipe.len;
      if (space <= 0) return undefined;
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
  | { readonly kind: "pty"; readonly endpoint: KernelPtyEndpoint }
  | { readonly kind: "pipe"; readonly end: KernelPipeEnd }
  | { readonly kind: "socket"; readonly socket: KernelSocketResource }
  | { readonly kind: "memfd"; readonly memfd: KernelMemfd }
  | {
      readonly kind: "dir_cap";
      readonly root: VfsRootedFilesystem;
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
  }

  get refCount(): number {
    return this.refs;
  }

  get isClosed(): boolean {
    return this.dropped;
  }

  /** Retain an ownership reference (FD slot or queued `SCM_RIGHTS` transfer). */
  retain(): void {
    if (this.dropped) throw new VfsErrnoError(Errno.EBADF, "Cannot retain dropped OFD");
    this.refs++;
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

  async drop(): Promise<void> {
    if (this.dropped) return;
    this.refs--;
    if (this.refs > 0) return;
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
      await this.resource.file.close().catch(() => {});
    } else if (this.resource.kind === "pty") {
      await this.resource.endpoint.close().catch(() => {});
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
    if (this.resource.kind === "pty") return this.resource.endpoint.readiness();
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
    if (this.resource.kind === "pty") return this.resource.endpoint.subscribeReadiness(listener);
    if (this.resource.kind === "pipe") return this.resource.end.subscribeReadiness(listener);
    if (this.resource.kind === "socket") return this.resource.socket.subscribeReadiness(listener);
    if (this.resource.kind === "memfd") return this.resource.memfd.subscribeReadiness(listener);
    return () => {};
  }

  /** Duplicate an independent process-scoped VfsOpenFile handle sharing the underlying VFS OFD. */
  async duplicateForProcess(caller: CallerContext): Promise<CanonicalOfd> {
    if (this.resource.kind === "vfs") {
      const dupFile = await this.resource.file.duplicate(caller);
      return new CanonicalOfd(
        { kind: "vfs", file: dupFile },
        { label: this.label, nonBlock: this.nonBlock },
      );
    }
    this.retain();
    return this;
  }
}

export interface ProcessFdEntry {
  readonly fd: number;
  readonly ofd: CanonicalOfd;
  cloexec: boolean;
  rights: bigint;
}

/** Retained descriptor transferred across `SCM_RIGHTS` preserving monotonic rights attenuation. */
export interface AncillaryDescriptor {
  readonly ofd: CanonicalOfd;
  readonly rights: bigint;
}

/**
 * Per-process canonical descriptor table shared across all threads of one process (Spec §14 K5/K7).
 * Separates per-FD `cloexec` & monotonic `rights` from refcounted OFDs, enforces POSIX close-any
 * record-lock release, and supports `dup`/`dup2`/`dup3`/`fcntl`/`fork`/`exec`/`SCM_RIGHTS`.
 */
export class ProcessFdTable {
  private readonly entries = new Map<number, ProcessFdEntry>();
  private readonly locks: VfsLockManager | undefined;
  private readonly pid: number;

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
    const minFd = options?.minFd ?? 0;
    if (!Number.isInteger(minFd) || minFd < 0 || minFd >= MAX_OPEN_FDS_PER_PROCESS) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid minimum descriptor ${minFd}`);
    }
    if (this.entries.size >= MAX_OPEN_FDS_PER_PROCESS) {
      throw new VfsErrnoError(Errno.EMFILE, "Process file descriptor limit reached");
    }
    let fd = minFd;
    while (fd < MAX_OPEN_FDS_PER_PROCESS && this.entries.has(fd)) fd++;
    if (fd >= MAX_OPEN_FDS_PER_PROCESS) {
      throw new VfsErrnoError(Errno.EMFILE, "No available descriptor >= minFd");
    }
    if (options?.retain) ofd.retain();
    this.entries.set(fd, {
      fd,
      ofd,
      cloexec: Boolean(options?.cloexec),
      rights: options?.rights ?? FD_RIGHTS_ALL,
    });
    return fd;
  }

  /** Atomically install two new OFDs (e.g. `pipe`, `socketpair`), preventing partial FD leaks on `EMFILE`. */
  installPair(
    ofdA: CanonicalOfd,
    ofdB: CanonicalOfd,
    options?: { readonly cloexec?: boolean; readonly rights?: bigint },
  ): readonly [number, number] {
    if (this.entries.size + 2 > MAX_OPEN_FDS_PER_PROCESS) {
      throw new VfsErrnoError(Errno.EMFILE, "Insufficient descriptor slots for pair");
    }
    let fdA = 0;
    while (fdA < MAX_OPEN_FDS_PER_PROCESS && this.entries.has(fdA)) fdA++;
    let fdB = fdA + 1;
    while (fdB < MAX_OPEN_FDS_PER_PROCESS && this.entries.has(fdB)) fdB++;
    if (fdB >= MAX_OPEN_FDS_PER_PROCESS) {
      throw new VfsErrnoError(Errno.EMFILE, "Insufficient descriptor slots for pair");
    }
    const cloexec = Boolean(options?.cloexec);
    const rights = options?.rights ?? FD_RIGHTS_ALL;
    this.entries.set(fdA, { fd: fdA, ofd: ofdA, cloexec, rights });
    this.entries.set(fdB, { fd: fdB, ofd: ofdB, cloexec, rights });
    return [fdA, fdB];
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
    if (options?.retain) ofd.retain();
    const prev = this.entries.get(targetFd);
    this.entries.set(targetFd, {
      fd: targetFd,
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
    return this.require(fd).ofd.nonBlock ? STATUS_FLAG_NONBLOCK : 0;
  }

  setStatusFlags(fd: number, flags: number): void {
    const entry = this.require(fd);
    entry.ofd.nonBlock = (flags & STATUS_FLAG_NONBLOCK) !== 0;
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

  /** Install received `SCM_RIGHTS` OFDs preserving attenuated rights and re-binding VFS handles. */
  async importAncillary(
    items: readonly AncillaryDescriptor[],
    options: { readonly cloexec?: boolean; readonly caller: CallerContext },
  ): Promise<number[]> {
    if (this.entries.size + items.length > MAX_OPEN_FDS_PER_PROCESS) {
      for (const item of items) await item.ofd.drop();
      throw new VfsErrnoError(Errno.EMFILE, "Insufficient FD slots for SCM_RIGHTS");
    }
    const installed: number[] = [];
    for (let i = 0; i < items.length; i++) {
      const { ofd: incoming, rights } = items[i]!;
      let bound: CanonicalOfd | undefined;
      let incomingDropped = false;
      try {
        bound =
          incoming.resource.kind === "vfs"
            ? await incoming.duplicateForProcess(options.caller)
            : incoming;
        if (bound !== incoming) {
          await incoming.drop();
          incomingDropped = true;
        }
        installed.push(
          this.install(bound, {
            cloexec: Boolean(options.cloexec),
            rights,
            retain: false,
          }),
        );
      } catch (err) {
        if (bound && bound !== incoming) await bound.drop().catch(() => {});
        if (!incomingDropped) await incoming.drop().catch(() => {});
        for (let j = i + 1; j < items.length; j++) {
          await items[j]!.ofd.drop().catch(() => {});
        }
        for (const fd of installed) {
          await this.close(fd).catch(() => {});
        }
        throw err;
      }
    }
    return installed;
  }

  /** Clone table for `fork()` (retains OFDs & cloexec/rights; POSIX record locks are NOT inherited). */
  async cloneForFork(childPid: number, childCaller: CallerContext): Promise<ProcessFdTable> {
    const child = new ProcessFdTable(childPid, this.locks);
    try {
      for (const entry of this.listEntries()) {
        const dupOfd = await entry.ofd.duplicateForProcess(childCaller);
        await child.installAt(entry.fd, dupOfd, {
          cloexec: entry.cloexec,
          rights: entry.rights,
          retain: false,
        });
      }
      return child;
    } catch (err) {
      await child.closeAll();
      throw err;
    }
  }

  /** `exec()` semantics: atomically close every descriptor with `FD_CLOEXEC` set. */
  async applyExecCloexec(): Promise<void> {
    const toClose: ProcessFdEntry[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.cloexec) continue;
      this.entries.delete(entry.fd);
      toClose.push(entry);
    }
    for (const entry of toClose) {
      await this.releaseEntry(entry);
    }
  }

  /** Close a single descriptor, enforcing POSIX close-any record lock release for this pid. */
  async close(fd: number): Promise<void> {
    const entry = this.entries.get(fd);
    if (!entry) throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${fd}`);
    this.entries.delete(fd);
    await this.releaseEntry(entry);
  }

  /** Close all descriptors on process exit and release all POSIX record locks held by this pid. */
  async closeAll(): Promise<void> {
    const all = Array.from(this.entries.values());
    this.entries.clear();
    this.locks?.releaseAllForProcess(this.pid);
    for (const entry of all) {
      await entry.ofd.drop();
    }
  }

  private async releaseEntry(entry: ProcessFdEntry): Promise<void> {
    // POSIX rule: closing ANY fd referencing an inode releases ALL POSIX record locks of this pid on that inode!
    if (this.locks && entry.ofd.resource.kind === "vfs") {
      const f = entry.ofd.resource.file;
      this.locks.releaseOnFdClose(
        { fsId: f.fsId, ino: f.inode },
        { pid: this.pid, ofdId: f.ofdId, fdId: BigInt(entry.fd) },
      );
    }
    await entry.ofd.drop();
  }
}
