import { Errno, VfsErrnoError } from "../errno.js";
import type { VfsOpenFile } from "../ofd.js";
import type { SharedMemoryBudgetHooks } from "../types.js";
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
  /** Optional memory-budget hooks (used when promoted from `/run` tmpfs so bytes stay accounted). */
  readonly budget?: SharedMemoryBudgetHooks;
}

export interface ActiveMapping {
  readonly kind: "memfd-shared" | "memfd-private" | "private-snapshot";
  readonly view: Uint8Array;
  readonly offset: bigint;
  readonly length: number;
  readonly prot: number;
  readonly shared: boolean;
  readonly isUnmapped: boolean;
  unmap(): void;
}

const DEFAULT_MEMFD_MAX_BYTES = 16 * 1024 * 1024;
const EXPOSED_SAB_FINALIZER =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<() => void>((release) => release())
    : undefined;
let nextMemfdId = 1n;

/** Detach all previously handed-out JS views on `buf` while preserving its exact bytes. */
function detachArrayBuffer(buf: ArrayBuffer): ArrayBuffer {
  const maybe = buf as { readonly transfer?: () => ArrayBuffer };
  if (typeof maybe.transfer === "function") {
    return maybe.transfer();
  }
  return structuredClone(buf, { transfer: [buf] });
}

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
  private readonly budget: SharedMemoryBudgetHooks | undefined;
  private chargedBytes = 0;
  private offset = 0n;
  private seals: number;
  private totalSharedMaps = 0;
  private writableSharedMaps = 0;
  private exposedSharedSab = false;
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
    this.budget = options.budget;
    this.isSharedBuffer = Boolean(options.shared);
    if (initialBytes > 0) {
      this.budget?.reserve(initialBytes);
      this.chargedBytes = initialBytes;
    }
    try {
      // Exact-size allocation only (never pre-reserve a large growable SharedArrayBuffer on iOS Safari)
      this.buffer = this.isSharedBuffer
        ? new SharedArrayBuffer(initialBytes)
        : new ArrayBuffer(initialBytes);
    } catch (err) {
      if (this.chargedBytes > 0) {
        this.budget?.release(this.chargedBytes);
        this.chargedBytes = 0;
      }
      throw err;
    }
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
    if ((mask & MemfdSeal.WRITE) !== 0) {
      if (this.writableSharedMaps > 0) {
        throw new VfsErrnoError(
          Errno.EBUSY,
          "Cannot apply F_SEAL_WRITE while writable shared mappings are active",
        );
      }
      if (this.isSharedBuffer && this.exposedSharedSab) {
        throw new VfsErrnoError(
          Errno.EBUSY,
          "Cannot apply F_SEAL_WRITE to SharedArrayBuffer memfd after writable shared mapping exposure",
        );
      }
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
    if (target < this.byteSize && (this.totalSharedMaps > 0 || this.exposedSharedSab)) {
      throw new VfsErrnoError(
        Errno.EBUSY,
        "Cannot shrink memfd while shared mappings can access the truncated range",
      );
    }
    if (target > this.buffer.byteLength) {
      this.reallocateBacking(target);
    } else if (target < this.byteSize) {
      new Uint8Array(this.buffer, target, this.byteSize - target).fill(0);
    } else if (target > this.byteSize) {
      new Uint8Array(this.buffer, this.byteSize, target - this.byteSize).fill(0);
    }
    this.byteSize = target;
  }

  private reallocateBacking(target: number): void {
    if (this.totalSharedMaps > 0) {
      throw new VfsErrnoError(
        Errno.EBUSY,
        "Cannot reallocate memfd backing while shared mappings are active",
      );
    }
    this.budget?.reserve(target);
    let nextBuf: ArrayBuffer | SharedArrayBuffer;
    try {
      nextBuf = this.isSharedBuffer ? new SharedArrayBuffer(target) : new ArrayBuffer(target);
      new Uint8Array(nextBuf).set(new Uint8Array(this.buffer, 0, this.byteSize), 0);
    } catch (err) {
      this.budget?.release(target);
      throw err;
    }
    const oldBuf = this.buffer;
    const oldCharged = this.chargedBytes;
    const wasExposed = this.exposedSharedSab;
    this.buffer = nextBuf;
    this.chargedBytes = target;
    this.exposedSharedSab = false;
    if (oldCharged > 0) {
      if (wasExposed) this.deferExposedSabRelease(oldBuf, oldCharged);
      else this.budget?.release(oldCharged);
    }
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
    if (isShared && !wantsWrite) {
      throw new VfsErrnoError(
        Errno.ENOTSUP,
        "Read-only MAP_SHARED on memfd cannot enforce write protection; use MAP_PRIVATE or read()",
      );
    }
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
    if (wantsWrite) {
      this.writableSharedMaps++;
      if (this.isSharedBuffer) this.exposedSharedSab = true;
    }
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
        // Truly detach ArrayBuffer views on final unmap so revoked mappings cannot mutate
        // the backing buffer or bypass a subsequent F_SEAL_WRITE!
        if (this.totalSharedMaps === 0 && this.buffer instanceof ArrayBuffer) {
          this.buffer = detachArrayBuffer(this.buffer);
        }
        this.releaseBudgetIfDormant();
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
    this.releaseBudgetIfDormant();
  }

  private releaseBudgetIfDormant(): void {
    if (!this.closed || this.totalSharedMaps > 0 || this.chargedBytes === 0) return;
    const bytes = this.chargedBytes;
    this.chargedBytes = 0;
    if (this.exposedSharedSab) {
      this.deferExposedSabRelease(this.buffer, bytes);
      return;
    }
    this.budget?.release(bytes);
  }

  private deferExposedSabRelease(buf: ArrayBuffer | SharedArrayBuffer, bytes: number): void {
    const budget = this.budget;
    if (!budget || bytes <= 0 || !EXPOSED_SAB_FINALIZER) return;
    EXPOSED_SAB_FINALIZER.register(buf, () => {
      budget.release(bytes);
    });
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
  if (isShared) {
    if (!wantsWrite) {
      throw new VfsErrnoError(
        Errno.ENOTSUP,
        "Read-only MAP_SHARED on ordinary files is unsupported; use MAP_PRIVATE or read()",
      );
    }
    if (file.access !== "readwrite") {
      throw new VfsErrnoError(Errno.EACCES, "Writable MAP_SHARED requires O_RDWR");
    }
    if (file.promoteToSharedBacking) {
      return file.promoteToSharedBacking<KernelMemfd, ActiveMapping>({
        maxBytes: DEFAULT_MEMFD_MAX_BYTES,
        validateRange: (fileSize) => {
          if (req.offset > fileSize || req.offset + BigInt(req.length) > fileSize) {
            throw new VfsErrnoError(Errno.EINVAL, "Mapping range exceeds file size");
          }
        },
        createBacking: (initial, budget) => {
          const promoted = new KernelMemfd({
            name: "run-shm",
            initialBytes: initial.byteLength,
            maxBytes: DEFAULT_MEMFD_MAX_BYTES,
            shared: typeof SharedArrayBuffer !== "undefined",
            budget,
          });
          if (initial.byteLength > 0) promoted.write(initial, 0n);
          return promoted;
        },
        onReady: (memfd) => memfd.map(req),
      });
    }
    throw new VfsErrnoError(
      Errno.ENOTSUP,
      "MAP_SHARED on ordinary files is unsupported; use MAP_PRIVATE or memfd",
    );
  }
  const st = await file.stat();
  if (st.kind !== "file") {
    throw new VfsErrnoError(Errno.ENODEV, "Only regular files or memfd can be mapped");
  }
  // Read from a retained immutable revision snapshot (Spec §11.4), never live block state.
  const buf = new Uint8Array(req.length);
  const n = await file.readSnapshot(buf, req.offset);
  if (n < req.length) buf.fill(0, n);
  let unmapped = false;
  return {
    kind: "private-snapshot",
    view: buf,
    offset: req.offset,
    length: req.length,
    prot: req.prot,
    shared: false,
    get isUnmapped() {
      return unmapped;
    },
    unmap() {
      unmapped = true;
    },
  };
}
