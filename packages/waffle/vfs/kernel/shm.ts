import { Errno, VfsErrnoError } from "../errno.js";
import type { VfsOpenFile } from "../ofd.js";
import { FD_RIGHT_READ, FD_RIGHT_WRITE, type ProcessFdEntry } from "./ofd.js";
import { PollEvent } from "./readiness.js";

/** Linux `memfd_create` / `F_ADD_SEALS` bitmask (Spec §11.4). */
export const MemfdSeal = {
  SEAL: 0x0001,
  SHRINK: 0x0002,
  GROW: 0x0004,
  WRITE: 0x0008,
} as const;

/** POSIX `mmap(2)` protection bitmask. */
export const MappingProt = {
  NONE: 0x0,
  READ: 0x1,
  WRITE: 0x2,
  EXEC: 0x4,
} as const;

/** POSIX `mmap(2)` sharing mode. */
export const MappingFlags = {
  SHARED: 0x01,
  PRIVATE: 0x02,
} as const;

export interface MemfdOptions {
  readonly name?: string;
  readonly allowSealing?: boolean;
  /** Explicit maximum byte ceiling (Safari/iOS reservation guard: never pre-reserve unbounded SAB). */
  readonly maxBytes?: number;
  /** Initial fixed byte length; when `shared: true`, allocates exact fixed `SharedArrayBuffer(initialBytes)`. */
  readonly initialBytes?: number;
  /** Use fixed-size `SharedArrayBuffer` backing for cross-worker coherent shared memory. */
  readonly shared?: boolean;
}

export interface ActiveMapping {
  readonly kind: "memfd-shared" | "memfd-private" | "private-snapshot" | "sealed-readonly";
  readonly view: Uint8Array;
  readonly offset: bigint;
  readonly length: number;
  readonly prot: number;
  readonly shared: boolean;
  readonly isUnmapped: boolean;
  unmap(): void;
}

const DEFAULT_MEMFD_MAX_BYTES = 16 * 1024 * 1024;
let nextMemfdId = 1n;

/**
 * Canonical kernel anonymous shared-memory resource (`memfd`, Spec §11.4).
 * Provides coherent byte storage shared across `read`/`write`/`pread`/`pwrite`/`mmap`,
 * Linux seal enforcement (`F_SEAL_SEAL`/`SHRINK`/`GROW`/`WRITE`), and `SCM_RIGHTS` transfer.
 */
export class KernelMemfd {
  readonly id: bigint = nextMemfdId++;
  readonly name: string;
  readonly maxBytes: number;
  readonly isSharedBuffer: boolean;

  private buffer: ArrayBuffer | SharedArrayBuffer;
  private byteSize: number;
  private offset = 0n;
  private seals: number;
  private totalSharedMaps = 0;
  private writableSharedMaps = 0;
  private closed = false;

  constructor(options: MemfdOptions = {}) {
    this.name = options.name ?? "memfd";
    const maxBytes = options.maxBytes ?? DEFAULT_MEMFD_MAX_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid memfd maxBytes");
    }
    const initialBytes = options.initialBytes ?? 0;
    if (!Number.isSafeInteger(initialBytes) || initialBytes < 0 || initialBytes > maxBytes) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid memfd initialBytes");
    }
    this.maxBytes = maxBytes;
    this.byteSize = initialBytes;
    this.isSharedBuffer = Boolean(options.shared);
    // Exact-size allocation only (never pre-reserve a large growable SharedArrayBuffer on iOS Safari)
    this.buffer = this.isSharedBuffer
      ? new SharedArrayBuffer(initialBytes)
      : new ArrayBuffer(initialBytes);
    this.seals = options.allowSealing === false ? MemfdSeal.SEAL : 0;
  }

  get size(): bigint {
    return BigInt(this.byteSize);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get activeWritableSharedMaps(): number {
    return this.writableSharedMaps;
  }

  getSeals(): number {
    return this.seals;
  }

  addSeals(mask: number): number {
    if (this.closed) throw new VfsErrnoError(Errno.EBADF, "memfd is closed");
    if ((this.seals & MemfdSeal.SEAL) !== 0) {
      throw new VfsErrnoError(Errno.EPERM, "memfd seals are frozen (F_SEAL_SEAL)");
    }
    const known = MemfdSeal.SEAL | MemfdSeal.SHRINK | MemfdSeal.GROW | MemfdSeal.WRITE;
    if ((mask & ~known) !== 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Unknown memfd seal flag");
    }
    if ((mask & MemfdSeal.WRITE) !== 0 && this.writableSharedMaps > 0) {
      throw new VfsErrnoError(
        Errno.EBUSY,
        "Cannot apply F_SEAL_WRITE while writable shared mappings are active",
      );
    }
    this.seals |= mask;
    return this.seals;
  }

  truncate(nextSize: bigint): void {
    if (this.closed) throw new VfsErrnoError(Errno.EBADF, "memfd is closed");
    if (nextSize < 0n || nextSize > BigInt(this.maxBytes)) {
      throw new VfsErrnoError(Errno.EINVAL, "memfd truncate size out of range");
    }
    const target = Number(nextSize);
    if (target < this.byteSize && (this.seals & MemfdSeal.SHRINK) !== 0) {
      throw new VfsErrnoError(Errno.EPERM, "memfd is sealed against shrinking (F_SEAL_SHRINK)");
    }
    if (target > this.byteSize && (this.seals & MemfdSeal.GROW) !== 0) {
      throw new VfsErrnoError(Errno.EPERM, "memfd is sealed against growing (F_SEAL_GROW)");
    }
    if (target !== this.byteSize && (this.seals & MemfdSeal.WRITE) !== 0) {
      throw new VfsErrnoError(Errno.EPERM, "memfd is sealed against writes (F_SEAL_WRITE)");
    }
    if (target === this.byteSize) return;
    if (this.isSharedBuffer && target > this.buffer.byteLength) {
      if (this.totalSharedMaps > 0) {
        throw new VfsErrnoError(
          Errno.EBUSY,
          "Cannot reallocate fixed SharedArrayBuffer memfd with active shared mappings",
        );
      }
      const nextBuf = new SharedArrayBuffer(target);
      new Uint8Array(nextBuf).set(new Uint8Array(this.buffer, 0, this.byteSize), 0);
      this.buffer = nextBuf;
      this.byteSize = target;
      return;
    }
    if (!this.isSharedBuffer && target > this.buffer.byteLength) {
      if (this.totalSharedMaps > 0) {
        throw new VfsErrnoError(
          Errno.EBUSY,
          "Cannot reallocate memfd backing while shared mappings are active",
        );
      }
      const nextBuf = new ArrayBuffer(target);
      new Uint8Array(nextBuf).set(new Uint8Array(this.buffer, 0, this.byteSize), 0);
      this.buffer = nextBuf;
    } else if (target < this.byteSize) {
      new Uint8Array(this.buffer, target, this.byteSize - target).fill(0);
    }
    this.byteSize = target;
  }

  seek(delta: bigint, whence: "start" | "current" | "end"): bigint {
    if (this.closed) throw new VfsErrnoError(Errno.EBADF, "memfd is closed");
    let next: bigint;
    if (whence === "start") next = delta;
    else if (whence === "current") next = this.offset + delta;
    else next = BigInt(this.byteSize) + delta;
    if (next < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative seek offset");
    this.offset = next;
    return this.offset;
  }

  read(into: Uint8Array, offset?: bigint): number {
    if (this.closed) throw new VfsErrnoError(Errno.EBADF, "memfd is closed");
    const pos = offset ?? this.offset;
    if (pos < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative read offset");
    if (pos >= BigInt(this.byteSize) || into.byteLength === 0) return 0;
    const start = Number(pos);
    const take = Math.min(into.byteLength, this.byteSize - start);
    into.set(new Uint8Array(this.buffer, start, take), 0);
    if (offset === undefined) this.offset = pos + BigInt(take);
    return take;
  }

  write(bytes: Uint8Array, offset?: bigint): number {
    if (this.closed) throw new VfsErrnoError(Errno.EBADF, "memfd is closed");
    if ((this.seals & MemfdSeal.WRITE) !== 0) {
      throw new VfsErrnoError(Errno.EPERM, "memfd is sealed against writes (F_SEAL_WRITE)");
    }
    const pos = offset ?? this.offset;
    if (pos < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative write offset");
    if (bytes.byteLength === 0) return 0;
    const end = pos + BigInt(bytes.byteLength);
    if (end > BigInt(this.maxBytes)) {
      throw new VfsErrnoError(Errno.EFBIG, "memfd write exceeds maxBytes");
    }
    if (end > BigInt(this.byteSize)) {
      this.truncate(end);
    }
    new Uint8Array(this.buffer, Number(pos), bytes.byteLength).set(bytes, 0);
    if (offset === undefined) this.offset = end;
    return bytes.byteLength;
  }

  /** Create a coherent `MAP_SHARED` view or isolated `MAP_PRIVATE` snapshot over this `memfd`. */
  map(options: {
    readonly offset: bigint;
    readonly length: number;
    readonly prot: number;
    readonly flags: number;
  }): ActiveMapping {
    if (this.closed) throw new VfsErrnoError(Errno.EBADF, "memfd is closed");
    if (options.offset < 0n || !Number.isSafeInteger(options.length) || options.length <= 0) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid mapping range");
    }
    const isShared = (options.flags & MappingFlags.SHARED) !== 0;
    const isPrivate = (options.flags & MappingFlags.PRIVATE) !== 0;
    if (isShared === isPrivate) {
      throw new VfsErrnoError(Errno.EINVAL, "Specify exactly one of MAP_SHARED or MAP_PRIVATE");
    }
    const wantsWrite = (options.prot & MappingProt.WRITE) !== 0;
    if (isShared && wantsWrite && (this.seals & MemfdSeal.WRITE) !== 0) {
      throw new VfsErrnoError(
        Errno.EPERM,
        "Cannot create writable MAP_SHARED on F_SEAL_WRITE memfd",
      );
    }
    if (options.offset > BigInt(this.byteSize)) {
      throw new VfsErrnoError(Errno.EINVAL, "Mapping range exceeds memfd size");
    }
    const start = Number(options.offset);
    if (start + options.length > this.byteSize) {
      throw new VfsErrnoError(Errno.EINVAL, "Mapping range exceeds memfd size");
    }
    if (!isShared) {
      const copy = new Uint8Array(options.length);
      copy.set(new Uint8Array(this.buffer, start, options.length), 0);
      let unmapped = false;
      return {
        kind: "memfd-private",
        view: copy,
        offset: options.offset,
        length: options.length,
        prot: options.prot,
        shared: false,
        get isUnmapped() {
          return unmapped;
        },
        unmap() {
          unmapped = true;
        },
      };
    }

    this.totalSharedMaps++;
    if (wantsWrite) this.writableSharedMaps++;
    const view = new Uint8Array(this.buffer, start, options.length);
    let unmapped = false;
    return {
      kind: "memfd-shared",
      view,
      offset: options.offset,
      length: options.length,
      prot: options.prot,
      shared: true,
      get isUnmapped() {
        return unmapped;
      },
      unmap: () => {
        if (unmapped) return;
        unmapped = true;
        this.totalSharedMaps = Math.max(0, this.totalSharedMaps - 1);
        if (wantsWrite) this.writableSharedMaps = Math.max(0, this.writableSharedMaps - 1);
      },
    };
  }

  readiness(): number {
    return this.closed ? PollEvent.POLLHUP : PollEvent.POLLIN | PollEvent.POLLOUT;
  }

  subscribeReadiness(_listener: () => void): () => void {
    return () => {};
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export interface MappingRequest {
  readonly offset: bigint;
  readonly length: number;
  readonly prot: number;
  readonly flags: number;
}

/**
 * Evaluate and construct a file mapping under Spec §11.4's explicit mapping profile:
 * - `memfd`: coherent `MAP_SHARED` (subject to rights & `F_SEAL_WRITE`) or `MAP_PRIVATE` copy
 * - `diskfs` / `tmpfs` `MAP_PRIVATE`: retained snapshot copied into explicit buffer (no lazy-VM claim)
 * - `diskfs` writable `MAP_SHARED`: explicit `ENOTSUP` (never delayed-copyback imitation)
 * - `diskfs` read-only `MAP_SHARED`: allowed ONLY for `inodeSealed` backing, else `ENOTSUP`
 */
export async function mapProcessDescriptor(
  entry: ProcessFdEntry,
  req: MappingRequest,
): Promise<ActiveMapping> {
  if (req.offset < 0n || !Number.isSafeInteger(req.length) || req.length <= 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid mapping range");
  }
  const isShared = (req.flags & MappingFlags.SHARED) !== 0;
  const isPrivate = (req.flags & MappingFlags.PRIVATE) !== 0;
  if (isShared === isPrivate) {
    throw new VfsErrnoError(Errno.EINVAL, "Specify exactly one of MAP_SHARED or MAP_PRIVATE");
  }
  const wantsWrite = (req.prot & MappingProt.WRITE) !== 0;
  if ((entry.rights & FD_RIGHT_READ) === 0n) {
    throw new VfsErrnoError(Errno.EACCES, "Descriptor lacks FD_RIGHT_READ for mapping");
  }
  if (isShared && wantsWrite && (entry.rights & FD_RIGHT_WRITE) === 0n) {
    throw new VfsErrnoError(
      Errno.EACCES,
      "Descriptor lacks FD_RIGHT_WRITE for writable MAP_SHARED",
    );
  }

  const res = entry.ofd.resource;
  if (res.kind === "memfd") {
    return res.memfd.map(req);
  }
  if (res.kind !== "vfs") {
    throw new VfsErrnoError(Errno.ENODEV, `Descriptor kind '${res.kind}' cannot be mapped`);
  }
  return mapVfsOpenFile(res.file, req, isShared, wantsWrite);
}

async function mapVfsOpenFile(
  file: VfsOpenFile,
  req: MappingRequest,
  isShared: boolean,
  wantsWrite: boolean,
): Promise<ActiveMapping> {
  if (file.access === "write") {
    throw new VfsErrnoError(Errno.EACCES, "Mapping requires a readable open file description");
  }
  if (isShared && wantsWrite) {
    if (file.access !== "readwrite") {
      throw new VfsErrnoError(Errno.EACCES, "Writable MAP_SHARED requires O_RDWR");
    }
    throw new VfsErrnoError(
      Errno.ENOTSUP,
      "Coherent writable MAP_SHARED is unsupported on ordinary files; use memfd",
    );
  }
  const st = await file.stat();
  if (st.kind !== "file") {
    throw new VfsErrnoError(Errno.ENODEV, "Only regular files or memfd can be mapped");
  }
  if (isShared && !st.inodeSealed) {
    throw new VfsErrnoError(
      Errno.ENOTSUP,
      "Read-only MAP_SHARED on diskfs/tmpfs requires an inode-sealed file (Spec §11.4)",
    );
  }
  const buf = new Uint8Array(req.length);
  const n = await file.read(buf, { offset: req.offset });
  if (n < req.length) buf.fill(0, n);
  let unmapped = false;
  return {
    kind: isShared ? "sealed-readonly" : "private-snapshot",
    view: buf,
    offset: req.offset,
    length: req.length,
    prot: req.prot,
    shared: isShared,
    get isUnmapped() {
      return unmapped;
    },
    unmap() {
      unmapped = true;
    },
  };
}
