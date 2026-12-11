import {
  FilesystemError,
  PROBE_PATH_LIMIT,
  permissionsFor,
  type CooperativePathLease,
  type CooperativeResolveOptions,
  type DescriptorControl,
  type DirectoryEntry,
  type FileHandle,
  type FileLockSystem,
  type FilePermissions,
  type FileStat,
  type LockWaitControl,
  type FileSystem,
  type KernelSystemInfo,
  type FileTime,
  type ProbeKind,
  type ResolvedPath,
  type CreateIntent,
  type CursorPublisher,
  type RetainIntent,
  type WasiGrantRequest,
  type SocketBinding,
  type WatchFileSystem,
} from "../../core/filesystem.js"
import { FDFLAG_APPEND, FDFLAG_NONBLOCK } from "../../core/fd-flags.js"
import { validateMachineId } from "../../core/synthetic-files.js"
import { decodePathBytes, encodePathBytes } from "../../core/path-bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { EACCES, EBADF, EINVAL, EROFS } from "../../core/control/errno.js"
import { STATUS_FLAG_APPEND, STATUS_FLAG_NONBLOCK } from "../kernel/slot-table.js"
import { decodePathStat, encodeTwoPaths } from "../transport/codec.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import type { GuestOpenOptions } from "../transport/guest-client-encoding.js"
import {
  FcntlFdCmd,
  FtruncateFlagBit,
  LANE_PAYLOAD_BYTES,
  NAMESPACE_EPOCH_DISABLED,
  OpenFlagBit,
  ProbeFlagBit,
  ProbeStatus,
  RenameFlagBit,
  ReplyFlagBit,
  StatFlagBit,
  VfsOpcode,
} from "../transport/lane-layout.js"
import {
  closeHeldSlot,
  closeSlots,
  decodeSlotReply,
  grantOpenFlag,
  grantOpenPayload,
  NO_GRANT_AUTHORITY,
  openRuntimeSlot,
  type OpenGrantRequestWire,
  type SlotClose,
  unpackGenerationStep,
} from "../transport/slot-description.js"
import type { SlotDescription } from "../kernel/ofd.js"
import type { PathStat } from "../types.js"
import {
  canonical,
  createVfsLockAdapter,
  createVfsWatchAdapter,
  encodeIntentOpenFlags,
  encodeRelativeOpenFlags,
  isLaneCloseError,
  joinRel,
  mapErrno,
  preopenPath,
  splitParentAndLeaf,
  wasiErrors,
  type OpenedFd,
  type RelativeOpenOptions,
} from "./adapter-helpers.js"
import { createVfsDescriptorControl } from "./descriptor-control.js"
import { resolveCooperativePath } from "./cooperative.js"
import { bindSocketAt, connectSocketAt, unlinkSocketAt } from "./socket-paths.js"
import { evictQueued, parentQueued, restoreMap, type ForkFrame } from "./fork-frames.js"
import { DirectoryReader } from "./directory-reader.js"
import { LookupCaches } from "./lookup-caches.js"
import {
  encodeProbePayload,
  pathStatToFileStat,
  posixToWasiErrno,
  vfsEntriesToWasi,
} from "./errno-map.js"
import { CachedStatKind, type CachedStatAt, type HandleRecord } from "./handle-records.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { OpenAccess } from "../../core/open-access.js"

/** A slot a released handle frees, with the release a held endpoint's close may call for. */
interface FreedSlot extends SlotClose {
  readonly endpointHold?: () => void
}

const MAX_TRANSIENT_HANDLES = 256
const CWD_HANDLE: FileHandle = -1

export interface VfsWasiFileSystemOptions {
  readonly machineId?: string
}

/**
 * Synchronous WASI Preview1 + `runtime_fs` v4 `FileSystem` adapter backed by `VfsGuestClient`.
 * Preserves Phase 0 hot-path wins: `namespaceEpoch` guest-local stat/ENOENT cache, single-RPC
 * batched `probe`, transient lookup handles (0 FDs opened for `stat`/`unlink`/`rename`), and
 * genuine kernel OFDs promoted on `retain()`/`create()`.
 */
/**
 * Preview 1 creation carries no mode, so it asks for a private file or directory. A stock-linked
 * `mkstemp` or `mkdtemp` relies on this to get the 0600 or 0700 POSIX promises.
 * `runtime_fs.path_open_mode` and `path_create_directory_mode` ask another mode (docs/host-abi.md).
 */
const PREVIEW1_FILE_MODE = 0o600

const PREVIEW1_DIRECTORY_MODE = 0o700

export class VfsWasiFileSystem implements FileSystem {
  readonly cwdHandle: FileHandle = CWD_HANDLE
  readonly locks: FileLockSystem
  readonly watches: WatchFileSystem
  readonly descriptorControl: DescriptorControl
  readonly machineId: string | undefined
  private readonly handles = new Map<FileHandle, HandleRecord>()
  private readonly preopens = new Map<string, FileHandle>()
  private readonly transientQueue: FileHandle[] = []
  private nextHandle = 1
  /** What each Phase 1 fork child the realm is in set aside, innermost last. */
  private readonly forkFrames: ForkFrame[] = []
  // Directory-relative caches are scoped by descriptor incarnation, never the numeric kernel
  // FD: the kernel hands the lowest free number to the next open, so a closed directory's
  // lookups must not answer for whatever directory reuses its number.
  private readonly incarnations = new Map<number, number>()
  private nextIncarnation = 1
  private readonly lookups: LookupCaches
  private readonly directories: DirectoryReader
  /** Where this lane publishes its synthetic files' shared cursors (`publishCursors`). */
  private cursorPublisher: CursorPublisher | undefined

  constructor(
    readonly client: VfsGuestClient,
    options: VfsWasiFileSystemOptions = {},
  ) {
    this.machineId =
      options.machineId === undefined ? undefined : validateMachineId(options.machineId)
    this.lookups = new LookupCaches(client)
    this.directories = new DirectoryReader(client, this.lookups)
    const lookupOpenFd = (handle: FileHandle): number | null => {
      const rec = this.handles.get(handle)
      return rec?.kind === "open" ? rec.fd : null
    }
    this.locks = createVfsLockAdapter(
      this.client,
      (handle) => this.requireOpenFd(handle),
      lookupOpenFd,
    )
    this.descriptorControl = createVfsDescriptorControl(this.client, {
      inspectOpenHandle: (handle) => {
        const rec = this.handles.get(handle)
        if (rec?.kind !== "open") return undefined
        return {
          fd: rec.fd,
          nodeKind: rec.nodeKind,
          refCount: rec.refCount,
          slotIncarnation: rec.slotIncarnation,
          description: rec.description,
          flagStep: rec.flagStep,
        }
      },
      noteFlagStep: (handle, step) => {
        const rec = this.handles.get(handle)
        if (rec?.kind === "open") rec.flagStep = step
      },
      retainOpenHandle: (handle) => {
        const rec = this.handles.get(handle)
        if (rec?.kind === "open") rec.refCount++
      },
      releaseOpenHandle: (handle) => this.release(handle),
      releaseOpenHandles: (handles) => this.releaseMany(handles),
      discardOpenHandle: (handle) => {
        const rec = this.handles.get(handle)
        if (rec?.kind === "open") this.dropIncarnationCaches(rec.fd)
        this.handles.delete(handle)
      },
      enterForkChild: () => this.enterForkChild(),
      exitForkChild: () => this.forgetForkChildRecords(),
      adoptDuplicatedFd: (fd, nodeKind, description) =>
        this.registerOpen(this.adoptFd(fd), nodeKind, 1, description?.slotIncarnation, description),
      moveOpenHandle: (handle, fd, description) => {
        const rec = this.handles.get(handle)
        if (rec?.kind !== "open") return
        // The directory is the same one at a new number: its scoped caches move with it.
        const scope = this.incarnations.get(rec.fd)
        this.incarnations.delete(rec.fd)
        if (scope !== undefined) this.incarnations.set(fd, scope)
        rec.fd = fd
        rec.slotIncarnation = description.slotIncarnation
        rec.description = description
        rec.flagStep = undefined
      },
      holdEndpoint: (handle, release) => {
        const rec = this.handles.get(handle)
        if (rec?.kind === "open") rec.endpointHold = release
      },
      endpointHold: (handle) => {
        const rec = this.handles.get(handle)
        return rec?.kind === "open" ? rec.endpointHold : undefined
      },
      cursorPublisher: () => this.cursorPublisher,
    })
    this.watches = createVfsWatchAdapter(this.client, (handle) => this.requireOpenFd(handle))
    this.incarnations.set(CWD_HANDLE, this.nextIncarnation++)
  }

  /**
   * Publish the shared cursor of each synthetic file this lane installs through `publish`, so
   * another lane of the process reaches the file's offset through the kernel's relay.
   */
  publishCursors(publish: CursorPublisher): void {
    this.cursorPublisher = publish
  }

  chdir(path: string): number {
    if (!canonical(path)) return 28
    try {
      this.client.chdirSync(encodePathBytes(path))
    } catch (err) {
      return mapErrno(err)
    }
    this.dropIncarnationCaches(CWD_HANDLE)
    this.incarnations.set(CWD_HANDLE, this.nextIncarnation++)
    return 0
  }

  fchdir(handle: FileHandle): number {
    const fd = this.requireOpenFd(handle)
    if (fd === null) return EBADF
    try {
      this.client.fchdirSync(fd)
    } catch (err) {
      return mapErrno(err)
    }
    this.dropIncarnationCaches(CWD_HANDLE)
    this.incarnations.set(CWD_HANDLE, this.nextIncarnation++)
    return 0
  }

  systemInfo(): KernelSystemInfo | number {
    try {
      const reply = this.client.invokeSync(VfsOpcode.SYSTEM_INFO, 0, 0n, 0n, 0n)
      if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
      return { cpus: Number(reply.res), release: decodePathBytes(reply.payload) }
    } catch (err) {
      return mapErrno(err)
    }
  }

  getcwd(): string | number {
    try {
      return decodePathBytes(this.client.getcwdSync())
    } catch (err) {
      return mapErrno(err)
    }
  }

  preopen(path: string, fd?: number): FileHandle {
    const key = preopenPath(path)
    const cached = this.preopens.get(key)
    const cacheLive = cached !== undefined && this.handles.has(cached)
    if (fd !== undefined) return this.openGuestPreopen(key, fd, cacheLive)
    if (cacheLive) return cached
    const slot = openRuntimeSlot(this.client, encodePathBytes(key), {
      access: OpenAccess.READ,
      directory: true,
    })
    const handle = this.registerOpen(this.adoptFd(slot.fd), "directory", 1, slot.slotIncarnation)
    this.preopens.set(key, handle)
    return handle
  }

  /**
   * The guest's preopen `key`, opened at the lowest free number from `fd` in one request. The
   * guest's binding holds the only reference: its close frees the number. The runtime keeps using
   * it as its cached directory until then, and reopens in the band after.
   */
  private openGuestPreopen(key: string, fd: number, cacheLive: boolean): FileHandle {
    const opened = this.client.openSync(encodePathBytes(key), {
      access: OpenAccess.READ,
      directory: true,
      minFd: fd,
    })
    const handle = this.registerOpen(this.adoptFd(opened), "directory", 0)
    if (!cacheLive) this.preopens.set(key, handle)
    return handle
  }

  /**
   * True iff `handle` names the filesystem root (`/`), checked via cached preopen or stateless
   * `STAT("/")` so worker bootstrap never opens a second root kernel descriptor.
   */
  isRootDirectory(handle: FileHandle): boolean {
    const cachedRoot = this.preopens.get("/")
    if (cachedRoot !== undefined && this.handles.has(cachedRoot) && handle === cachedRoot) {
      return true
    }
    try {
      const st = this.stat(handle)
      if (st.kind !== NodeKinds.DIRECTORY) return false
      const rootSt =
        cachedRoot !== undefined && this.handles.has(cachedRoot)
          ? this.stat(cachedRoot)
          : pathStatToFileStat(this.client.statSync(encodePathBytes("/")))
      return st.ino === rootSt.ino && st.dev === rootSt.dev
    } catch (error) {
      if (error instanceof FilesystemError || error instanceof VfsErrnoError) return false
      throw error
    }
  }

  writeFile(path: string, bytes: Uint8Array): void {
    if (!canonical(path)) throw new FilesystemError(28, "Noncanonical pathname")
    const { fd, slotIncarnation } = openRuntimeSlot(this.client, encodePathBytes(path), {
      access: OpenAccess.WRITE,
      create: true,
      truncate: true,
      mode: 0o644,
    })
    try {
      if (bytes.byteLength > 0) this.client.writevSync(fd, [bytes], 0n)
    } finally {
      this.client.closeFdSync(fd, slotIncarnation)
    }
  }

  /** The kernel fd behind an open handle, for a page-run clone into an exec successor. */
  kernelFd(handle: FileHandle): number {
    const fd = this.requireOpenFd(handle)
    if (fd === null) throw new FilesystemError(8, "Invalid file handle")
    return fd
  }

  /** Take ownership of a kernel fd the page cloned into this process's own table. */
  adoptKernelFd(fd: number, kind: FileStat["kind"], expectedSlotIncarnation?: number): FileHandle {
    if (expectedSlotIncarnation !== undefined) {
      const liveIncarnation = this.slotIncarnationFor(fd)
      if (
        expectedSlotIncarnation === 0 ||
        liveIncarnation === undefined ||
        liveIncarnation !== expectedSlotIncarnation
      ) {
        throw new FilesystemError(8, "Stale or mismatched kernel fd incarnation")
      }
      return this.registerOpen(this.adoptFd(fd), kind, 1, expectedSlotIncarnation)
    }
    return this.registerOpen(this.adoptFd(fd), kind)
  }

  /**
   * Open `path` (following a final link; a relative path resolves against the process's working
   * directory) as the caller's own descriptor, in the same band `retain` opens a resolved node in,
   * without blocking: a page's main thread cannot wait. The handle records the node's real kind.
   * One request at a time per lane, as every async call here; close it with `releaseAsync`.
   */
  async openAsync(
    path: string,
    options: { readonly access: GuestOpenOptions["access"]; readonly directory?: boolean },
  ): Promise<FileHandle> {
    if (!canonical(path)) throw new FilesystemError(EINVAL, "Noncanonical pathname")
    const directory = options.directory === true
    const fd = await wasiErrors(
      this.client.open(encodePathBytes(path), { access: options.access, directory }),
    )
    const kind = directory ? NodeKinds.DIRECTORY : await this.openedKind(fd)
    return this.registerOpen(this.adoptFd(fd), kind)
  }

  /** The kind of node the just-opened `fd` names. If that cannot be read, `fd` is closed. */
  private async openedKind(fd: number): Promise<FileStat["kind"]> {
    try {
      return pathStatToFileStat(await wasiErrors(this.client.fstat(fd))).kind
    } catch (err) {
      // The stat's failure is the one to report; the descriptor is closed either way it can be.
      await this.client.closeFd(fd).catch(() => undefined)
      throw err
    }
  }

  /**
   * `release` without blocking. A pipe or terminal end the kernel holds for this lane closes
   * through `release`, which returns its hold in the same request.
   */
  async releaseAsync(handle: FileHandle): Promise<void> {
    const rec = this.handles.get(handle)
    if (rec?.kind === "open" && rec.endpointHold !== undefined) {
      throw new TypeError("releaseAsync cannot close a held endpoint: use release")
    }
    const freed = this.dropReference(handle)
    if (!freed) return
    this.dropIncarnationCaches(freed.fd)
    try {
      await this.client.closeFd(freed.fd, freed.incarnation)
    } catch (err) {
      if (!isLaneCloseError(err)) throw err
    }
  }

  async statAsync(handle: FileHandle, client: VfsGuestClient = this.client): Promise<FileStat> {
    const fd = this.requireOpenFd(handle)
    if (fd === null) throw new FilesystemError(8, "Invalid file handle")
    const st = await client.fstat(fd)
    return pathStatToFileStat(st)
  }

  async readAsync(
    handle: FileHandle,
    count: number,
    offset?: number,
    client: VfsGuestClient = this.client,
  ): Promise<Uint8Array> {
    const fd = this.requireOpenFd(handle)
    if (fd === null) throw new FilesystemError(8, "Invalid file handle")
    const buf = new Uint8Array(Math.max(0, count))
    const n = await client.readv(fd, [buf], offset !== undefined ? BigInt(offset) : undefined)
    return n === buf.byteLength ? buf : buf.subarray(0, n)
  }

  async writeAsync(
    handle: FileHandle,
    bytes: Uint8Array,
    offset?: number,
    client: VfsGuestClient = this.client,
  ): Promise<number> {
    const fd = this.requireOpenFd(handle)
    if (fd === null) throw new FilesystemError(8, "Invalid file handle")
    return client.writev(fd, [bytes], offset !== undefined ? BigInt(offset) : undefined)
  }

  async seekAsync(
    handle: FileHandle,
    offset: bigint,
    whence: "set" | "current" | "end",
    client: VfsGuestClient = this.client,
  ): Promise<bigint> {
    const fd = this.requireOpenFd(handle)
    if (fd === null) throw new FilesystemError(8, "Invalid file handle")
    try {
      return await client.seek(fd, offset, whence)
    } catch (err) {
      if (err instanceof VfsErrnoError) throw new FilesystemError(posixToWasiErrno(err.errno))
      throw err
    }
  }

  async appendAsync(
    handle: FileHandle,
    bytes: Uint8Array,
    client: VfsGuestClient = this.client,
  ): Promise<{ readonly written: number; readonly offset: number }> {
    const fd = this.requireOpenFd(handle)
    if (fd === null) throw new FilesystemError(8, "Invalid file handle")
    return client.appendFd(fd, bytes)
  }

  close(): void {
    // One request closes every cached directory, so a failure strands none of the others' records,
    // and the client closes whether or not it succeeds.
    try {
      this.releaseMany(Array.from(this.preopens.values()))
    } finally {
      this.preopens.clear()
      this.client.close()
    }
  }

  /** `intent` is the access the new open description asked for; the kernel OFD always grants it. */
  retain(handle: FileHandle, intent?: RetainIntent): FileHandle {
    const rec = this.handles.get(handle)
    if (!rec) throw new FilesystemError(8, "Invalid file handle")
    if (rec.kind === "open") return this.retainOpen(handle, rec, intent)
    if (rec.kind === "parent") {
      const { fd, description } = this.openRelativeFd(rec.dirFd, rec.relPath || ".", {
        access: rec.forRead ? OpenAccess.READ : OpenAccess.SEARCH,
        directory: true,
        rooted: rec.rooted,
        grant: intent?.grant,
      })
      this.handles.set(handle, {
        kind: "open",
        fd,
        slotIncarnation: this.slotIncarnationFor(fd),
        ...(description === undefined ? {} : { description }),
        refCount: 1,
        nodeKind: NodeKinds.DIRECTORY,
        cachedEpoch: NAMESPACE_EPOCH_DISABLED,
      })
      return handle
    }
    const isDir = rec.stat.kind === NodeKinds.DIRECTORY
    const { fd, description } = this.openForRetain(
      rec.dirFd,
      rec.relPath,
      isDir,
      rec.follow,
      rec.rooted,
      intent,
    )
    this.handles.set(handle, {
      kind: "open",
      fd,
      slotIncarnation: this.slotIncarnationFor(fd),
      ...(description === undefined ? {} : { description }),
      refCount: 1,
      nodeKind: pathStatToFileStat(rec.stat).kind,
      cachedStat: rec.stat,
      cachedEpoch: rec.epoch,
    })
    return handle
  }

  /**
   * Another reference to an open record. The kernel authorizes a `path_open` grant when the slot
   * opens, so only a fresh create's record (authorized for this very reference) is shared; any
   * other granted reference reopens the inode as a new description authorized for its grant.
   */
  private retainOpen(
    handle: FileHandle,
    rec: Extract<HandleRecord, { kind: "open" }>,
    intent: RetainIntent | undefined,
  ): FileHandle {
    const grant = intent?.grant
    if (grant === undefined || (rec.refCount === 0 && rec.description !== undefined)) {
      rec.refCount++
      return handle
    }
    const directory = rec.nodeKind === NodeKinds.DIRECTORY
    const { fd, description } = this.openRelativeFd(rec.fd, "", {
      access: directory ? OpenAccess.READ : (intent?.access ?? OpenAccess.READ),
      directory,
      emptyPath: true,
      append: intent?.append === true,
      sync: intent?.sync === true,
      nonblock: intent?.nonblock === true,
      truncate: !directory && intent?.truncate === true,
      grant,
    })
    return this.registerOpen(fd, rec.nodeKind, 1, undefined, description)
  }

  openFifo(handle: FileHandle, intent: RetainIntent, control?: LockWaitControl): number {
    const rec = this.handles.get(handle)
    if (rec?.kind !== "transient") throw new FilesystemError(8, "Invalid file handle")
    this.handles.delete(handle)
    // Exactly the access asked for: a read-write probe would open every FIFO end `O_RDWR`.
    const { fd } = this.openRelativeFd(rec.dirFd, rec.relPath, {
      access: intent.access ?? OpenAccess.READ,
      noFollow: !rec.follow,
      rooted: rec.rooted,
      nonblock: intent.nonblock === true,
      // The kernel asks write permission for O_TRUNC, as Linux does, and never empties a FIFO.
      truncate: intent.truncate === true,
      grant: intent.grant,
      ...(control ? { control } : {}),
    })
    return fd
  }

  reopen(handle: FileHandle, intent?: RetainIntent): FileHandle {
    const fd = this.requireOpenFd(handle)
    if (fd === null) throw new FilesystemError(8, "Invalid file handle")
    const grant = this.grantWire(intent?.grant)
    const payload = grantOpenPayload(grant, new Uint8Array(0))
    const flags =
      OpenFlagBit.EMPTY_PATH |
      encodeIntentOpenFlags(intent?.access ?? OpenAccess.READ, intent) |
      grantOpenFlag(grant)
    let reply = this.client.invokeSync(VfsOpcode.OPENAT, flags, BigInt(fd), 0n, 0n, payload)
    if (reply.errno === Errno.EACCES && intent?.access === undefined) {
      const writeFlags = (flags & ~OpenFlagBit.READ) | OpenFlagBit.WRITE
      reply = this.client.invokeSync(VfsOpcode.OPENAT, writeFlags, BigInt(fd), 0n, 0n, payload)
    }
    if (reply.errno !== 0) throw new FilesystemError(posixToWasiErrno(reply.errno))
    const opened = this.adoptFd(Number(reply.res))
    const description = grant === undefined ? undefined : decodeSlotReply(opened, reply)
    return this.registerOpen(opened, NodeKinds.FILE, 1, undefined, description)
  }

  release(handle: FileHandle): void {
    const freed = this.dropReference(handle)
    if (!freed) return
    if (freed.endpointHold) this.closeHeldKernelFd(freed.fd, freed.incarnation, freed.endpointHold)
    else this.closeKernelFd(freed.fd, freed.incarnation)
  }

  /** `release` each of `handles`, closing the kernel fds they free in one request, best effort. */
  releaseMany(handles: readonly FileHandle[]): void {
    const freed: FreedSlot[] = []
    for (let index = 0; index < handles.length; index++) {
      const slot = this.dropReference(handles[index]!)
      if (slot) freed.push(slot)
    }
    if (freed.length === 0) return
    for (let index = 0; index < freed.length; index++) this.dropIncarnationCaches(freed[index]!.fd)
    try {
      closeSlots(this.client, freed, LANE_PAYLOAD_BYTES, (slot) =>
        (slot as FreedSlot).endpointHold?.(),
      )
    } catch (err) {
      // Best effort, as a single close is (a revoked lane leaves nothing to close).
      if (!isLaneCloseError(err)) throw err
    }
  }

  /** Drop one reference to `handle`; the kernel slot it frees, if that was the last. */
  private dropReference(handle: FileHandle): FreedSlot | undefined {
    const rec = this.handles.get(handle)
    if (!rec) return undefined
    if (rec.kind !== "open") {
      this.handles.delete(handle)
      return undefined
    }
    rec.refCount--
    if (rec.refCount > 0) return undefined
    this.handles.delete(handle)
    const slot = { fd: rec.fd, incarnation: rec.slotIncarnation ?? 0 }
    return rec.endpointHold ? { ...slot, held: true, endpointHold: rec.endpointHold } : slot
  }

  resolve(
    directory: FileHandle,
    path: string,
    followFinal = true,
    rooted = false,
  ): ResolvedPath | number {
    if (path.startsWith("/")) return 63
    if (!canonical(path)) return 28
    const dirFd = this.requireDirFd(directory)
    if (dirFd === null) return 8
    // lstat first: a final link must report where it lands (ResolvedPath names that entry), and
    // anything else answers a followed lookup in the same single round trip.
    const res = this.statAtCached(dirFd, path, false, rooted)
    if (typeof res === "number") return res
    if (followFinal && res.kind === CachedStatKind.STAT && res.stat.kind === NodeKinds.SYMLINK) {
      return this.resolveFinalLink(dirFd, path, rooted)
    }
    return this.resolvedAt(dirFd, path, followFinal, rooted, res, directory)
  }

  /** The entry a final link chain lands on, or the missing name it would create. */
  private resolveFinalLink(dirFd: number, path: string, rooted: boolean): ResolvedPath | number {
    // The kernel's one walk decides errors and the 40-link budget for the whole path.
    const followed = this.statAtCached(dirFd, path, true, rooted)
    if (typeof followed === "number") return followed
    const final = this.followFinalSymlinks(dirFd, path, rooted)
    if (typeof final === "number") return final
    const end = this.statAtCached(dirFd, final, false, rooted)
    if (typeof end === "number") return end
    return this.resolvedAt(dirFd, final, false, rooted, end)
  }

  private resolvedAt(
    dirFd: number,
    path: string,
    follow: boolean,
    rooted: boolean,
    res: CachedStatAt,
    openDir?: FileHandle,
  ): ResolvedPath | number {
    const { parent, leaf, trailingSlash } = splitParentAndLeaf(path)
    if (res.kind === CachedStatKind.ENOENT && !res.parentExists) return 44
    const reuseOpenDir =
      parent === "" && openDir !== undefined && this.handles.get(openDir)?.kind === "open"
    const parentHandle = reuseOpenDir
      ? openDir
      : this.registerTransient({
          kind: "parent",
          dirFd,
          relPath: parent,
          rooted,
        })
    if (res.kind === CachedStatKind.ENOENT) {
      return { parent: parentHandle, name: leaf, node: undefined, trailingSlash }
    }
    const nodeHandle = this.registerTransient({
      kind: "transient",
      dirFd,
      relPath: path,
      follow,
      rooted,
      stat: res.stat,
      epoch: this.client.currentNamespaceEpoch,
    })
    return { parent: parentHandle, name: leaf, node: nodeHandle, trailingSlash }
  }

  resolveCooperative(
    directory: FileHandle,
    path: string,
    followFinal: boolean,
    options: CooperativeResolveOptions,
  ): CooperativePathLease | number {
    return resolveCooperativePath(this, directory, path, followFinal, options)
  }

  realpath(directory: FileHandle, path: string, rooted = false): string | number {
    if (!canonical(path)) return 28
    const dirFd = this.requireDirFd(directory)
    if (dirFd === null) return 8
    const epoch = this.lookups.sync()
    const scope = this.incarnations.get(dirFd)
    const cacheKey = `${rooted ? 1 : 0}:${path}`
    const hit = this.lookups.hit(this.lookups.realpath, scope, cacheKey, epoch)
    if (hit !== undefined) return hit
    const reply = this.client.invokeSync(
      VfsOpcode.REALPATH,
      rooted ? 1 : 0,
      BigInt(dirFd),
      0n,
      0n,
      encodePathBytes(path),
    )
    if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
    const resolved = decodePathBytes(reply.payload)
    this.lookups.keep(this.lookups.realpath, scope, cacheKey, resolved, epoch)
    return resolved
  }

  probe(directory: FileHandle, paths: readonly string[], kind: ProbeKind, rooted = false): number {
    const dirFd = this.requireDirFd(directory)
    if (dirFd === null) throw new FilesystemError(8, "Invalid directory handle")
    if (paths.length === 0) return -1
    if (paths.length > PROBE_PATH_LIMIT) throw new FilesystemError(28, "Too many probe paths")
    if (!canonical(...paths)) throw new FilesystemError(28, "Noncanonical pathname")
    const epoch = this.lookups.sync()
    const scope = this.incarnations.get(dirFd)
    const wantedStatus = kind === NodeKinds.DIRECTORY ? ProbeStatus.DIRECTORY : ProbeStatus.FILE
    if (epoch !== NAMESPACE_EPOCH_DISABLED) {
      const cachedHit = this.lookups.probeHit(scope, paths, wantedStatus, rooted)
      if (cachedHit !== undefined) return cachedHit
    }
    // The kernel reports a missing path naming a served synthetic /etc file as a file.
    const flags =
      (rooted ? ProbeFlagBit.ROOTED : 0) |
      (kind === NodeKinds.DIRECTORY ? ProbeFlagBit.DIRECTORY : 0) |
      (this.machineId !== undefined ? ProbeFlagBit.HAS_MACHINE_ID : 0)
    const reply = this.client.invokeSync(
      VfsOpcode.PROBE,
      flags,
      BigInt(dirFd),
      0n,
      0n,
      encodeProbePayload(paths),
    )
    if (reply.errno !== 0) return -1
    if (this.lookups.cacheable(reply)) {
      this.lookups.storeProbes(scope, paths, reply.payload, reply.replyEpoch, rooted)
    }
    return Number(reply.res)
  }

  symlink(path: ResolvedPath, target: string): number {
    if (!canonical(path.name, target)) return 28
    const loc = this.resolveTargetLocation(path)
    if (!loc) return 8
    const reply = this.client.invokeSync(
      VfsOpcode.SYMLINK_AT,
      loc.rooted ? StatFlagBit.ROOTED : 0,
      BigInt(loc.dirFd),
      0n,
      0n,
      encodeTwoPaths(encodePathBytes(target), encodePathBytes(loc.relPath)),
    )
    return posixToWasiErrno(reply.errno)
  }

  readlink(handle: FileHandle): string {
    const rec = this.handles.get(handle)
    if (!rec || rec.kind !== "transient") throw new FilesystemError(28, "Not a symlink handle")
    const epoch = this.lookups.sync()
    const scope = this.incarnations.get(rec.dirFd)
    const cacheKey = `${rec.rooted ? 1 : 0}:${rec.relPath}`
    const hit = this.lookups.hit(this.lookups.readlink, scope, cacheKey, epoch)
    if (hit !== undefined) return hit
    const reply = this.client.invokeSync(
      VfsOpcode.READLINK_AT,
      rec.rooted ? StatFlagBit.ROOTED : 0,
      BigInt(rec.dirFd),
      0n,
      0n,
      encodePathBytes(rec.relPath),
    )
    if (reply.errno !== 0) throw new FilesystemError(posixToWasiErrno(reply.errno))
    const target = decodePathBytes(reply.payload)
    this.lookups.keep(this.lookups.readlink, scope, cacheKey, target, epoch)
    return target
  }

  stat(handle: FileHandle): FileStat {
    if (handle === CWD_HANDLE) {
      const res = this.statAtCached(CWD_HANDLE, ".", true, true)
      if (typeof res === "number") throw new FilesystemError(res)
      if (res.kind === CachedStatKind.ENOENT) throw new FilesystemError(44)
      return pathStatToFileStat(res.stat)
    }
    const rec = this.handles.get(handle)
    if (!rec) throw new FilesystemError(8, "Invalid file handle")
    const keep = !this.isParentRecord(handle)
    if (rec.kind === "transient") return pathStatToFileStat(this.refreshTransientStat(rec, keep))
    if (rec.kind === "parent") {
      const res = this.statAtCached(rec.dirFd, rec.relPath || ".", true, rec.rooted)
      if (typeof res === "number") throw new FilesystemError(res)
      if (res.kind === CachedStatKind.ENOENT) throw new FilesystemError(44)
      return pathStatToFileStat(res.stat)
    }
    const epoch = this.client.currentNamespaceEpoch
    if (rec.cachedStat && epoch !== NAMESPACE_EPOCH_DISABLED && rec.cachedEpoch === epoch) {
      return pathStatToFileStat(rec.cachedStat)
    }
    const reply = this.client.invokeSync(VfsOpcode.FSTAT, 0, BigInt(rec.fd), 0n, 0n)
    if (reply.errno !== 0) throw new FilesystemError(posixToWasiErrno(reply.errno))
    const fresh = decodePathStat(reply.payload)
    if (!keep) return pathStatToFileStat(fresh)
    rec.cachedStat = fresh
    rec.cachedEpoch = this.client.currentNamespaceEpoch
    return pathStatToFileStat(fresh)
  }

  /**
   * A transient's stat is valid until the namespace epoch moves (any metadata change). `keep`
   * stores a refreshed stat on the record; a fork child never stores into its parent's records.
   */
  private refreshTransientStat(
    rec: Extract<HandleRecord, { kind: "transient" }>,
    keep: boolean,
  ): PathStat {
    const epoch = this.client.currentNamespaceEpoch
    if (epoch !== NAMESPACE_EPOCH_DISABLED && rec.epoch === epoch) return rec.stat
    const res = this.statAtCached(rec.dirFd, rec.relPath, rec.follow, rec.rooted)
    if (typeof res === "number") throw new FilesystemError(res)
    if (res.kind === CachedStatKind.ENOENT) throw new FilesystemError(44)
    if (!keep) return res.stat
    rec.stat = res.stat
    rec.epoch = this.client.currentNamespaceEpoch
    return res.stat
  }

  permissions(handle: FileHandle): FilePermissions | undefined {
    const st = this.stat(handle)
    return permissionsFor(st.kind, st.mode ?? 0o644)
  }

  access(
    directory: FileHandle,
    path: string,
    amode: number,
    follow = true,
    rooted = false,
  ): { readonly errno: number; readonly isDirectory?: boolean } {
    if (path.startsWith("/")) return { errno: 63 }
    if (!canonical(path)) return { errno: 28 }
    if (!Number.isInteger(amode) || (amode & ~7) !== 0) return { errno: 28 }
    const dirFd = this.requireDirFd(directory)
    if (dirFd === null) return { errno: 8 }
    const result = this.client.accessAtSync(dirFd, encodePathBytes(path), amode, follow, rooted)
    if (result.errno !== 0) return { errno: posixToWasiErrno(result.errno) }
    return { errno: 0, isDirectory: result.isDirectory }
  }

  setMode(handle: FileHandle, mode: number): number {
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) return 28
    const rec = this.handles.get(handle)
    if (!rec) return 8
    const unsupported = this.unsupportedMode(handle, mode)
    if (unsupported !== 0) return unsupported
    if (rec.kind === "open") {
      const reply = this.client.invokeSync(
        VfsOpcode.FCHMOD,
        0,
        BigInt(rec.fd),
        BigInt(mode & 0o7777),
        0n,
      )
      return posixToWasiErrno(reply.errno)
    }
    const rel = rec.kind === "parent" ? rec.relPath || "." : rec.relPath
    const reply = this.client.invokeSync(
      VfsOpcode.CHMOD_AT,
      rec.rooted ? StatFlagBit.ROOTED : 0,
      BigInt(rec.dirFd),
      BigInt(mode & 0o7777),
      0n,
      encodePathBytes(rel),
    )
    return posixToWasiErrno(reply.errno)
  }

  umask(mask: number): number {
    return this.client.umaskSync(mask)
  }

  private unsupportedMode(handle: FileHandle, mode: number): number {
    if ((mode & 0o6000) !== 0) return 58
    if ((mode & 0o1000) === 0) return 0
    try {
      const supported = this.permissions(handle)?.modeSupported ?? 0o777
      return (mode & ~supported) !== 0 ? 58 : 0
    } catch (error) {
      return error instanceof FilesystemError ? error.errno : 29
    }
  }

  read(handle: FileHandle, chunks: readonly Uint8Array[], offset?: number): number {
    const rec = this.handles.get(handle)
    if (!rec) return -8
    const fd = rec.kind === "open" ? rec.fd : this.requireOpenFd(handle)
    if (fd === null) return -this.unopenedErrno(handle)
    // Bypass the file content cache for sequential reads so the kernel OFD cursor advances. Only a
    // regular file's bytes are cached: a device such as /dev/zero answers every read itself.
    if (offset !== undefined && rec.kind === "open" && rec.cachedStat?.kind === NodeKinds.FILE) {
      const cached = this.tryCachedPositionedRead(rec, fd, chunks, offset)
      if (cached !== undefined) return cached
    }
    try {
      return this.client.readvSync(fd, chunks, offset !== undefined ? BigInt(offset) : undefined)
    } catch (err) {
      return -mapErrno(err)
    }
  }

  private tryCachedPositionedRead(
    rec: Extract<HandleRecord, { kind: "open" }>,
    fd: number,
    chunks: readonly Uint8Array[],
    offset: number,
  ): number | undefined {
    const cachedStat = rec.cachedStat
    if (!cachedStat) return undefined
    const epoch = this.lookups.sync()
    if (epoch === NAMESPACE_EPOCH_DISABLED || rec.cachedEpoch !== epoch) return undefined
    const key = `${cachedStat.dev}:${cachedStat.ino}`
    const file = { key, size: Number(cachedStat.size), epoch }
    return this.lookups.fileContent.read(this.client, fd, file, chunks, offset)
  }

  write(handle: FileHandle, chunks: readonly Uint8Array[], offset?: number): number {
    const fd = this.requireOpenFd(handle)
    if (fd === null) return -this.unopenedErrno(handle)
    try {
      return this.client.writevSync(fd, chunks, offset !== undefined ? BigInt(offset) : undefined)
    } catch (err) {
      return -mapErrno(err)
    }
  }

  seek(handle: FileHandle, offset: bigint, whence: "set" | "current" | "end"): bigint {
    const fd = this.requireOpenFd(handle)
    if (fd === null) throw new FilesystemError(this.unopenedErrno(handle))
    try {
      return this.client.seekSync(fd, offset, whence)
    } catch (err) {
      throw new FilesystemError(mapErrno(err))
    }
  }

  getFileFlags(handle: FileHandle): number | undefined {
    const fd = this.requireOpenFd(handle)
    if (fd === null) return undefined
    const slot = this.client.readSlot(fd)
    if (slot !== undefined) {
      return (slot.append ? FDFLAG_APPEND : 0) | (slot.nonBlock ? FDFLAG_NONBLOCK : 0)
    }
    try {
      const raw = Number(this.client.fcntlFdSync(fd, FcntlFdCmd.F_GETFL, 0n))
      return (
        ((raw & STATUS_FLAG_APPEND) !== 0 ? FDFLAG_APPEND : 0) |
        ((raw & STATUS_FLAG_NONBLOCK) !== 0 ? FDFLAG_NONBLOCK : 0)
      )
    } catch (err) {
      throw new FilesystemError(mapErrno(err))
    }
  }

  setFileFlags(handle: FileHandle, flags: number): number {
    const fd = this.requireOpenFd(handle)
    if (fd === null) return this.unopenedErrno(handle)
    const rec = this.handles.get(handle)
    const expectedIncarnation = rec?.kind === "open" ? (rec.slotIncarnation ?? 0) : 0
    let statusFlags = 0
    if ((flags & FDFLAG_APPEND) !== 0) statusFlags |= STATUS_FLAG_APPEND
    if ((flags & FDFLAG_NONBLOCK) !== 0) statusFlags |= STATUS_FLAG_NONBLOCK
    try {
      const res = this.client.fcntlFdSync(
        fd,
        FcntlFdCmd.F_SETFL,
        BigInt(statusFlags),
        expectedIncarnation,
      )
      if (rec?.kind === "open") rec.flagStep = unpackGenerationStep(res)
      return 0
    } catch (err) {
      return mapErrno(err)
    }
  }

  append(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number {
    const fd = this.requireOpenFd(handle)
    if (fd === null) return -this.unopenedErrno(handle)
    try {
      return this.client.appendvSync(fd, chunks)
    } catch (err) {
      return -mapErrno(err)
    }
  }

  tryWrite(handle: FileHandle, chunks: readonly Uint8Array[], offset?: number): number {
    return this.write(handle, chunks, offset)
  }

  tryAppend(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number {
    return this.append(handle, chunks)
  }

  resize(handle: FileHandle, size: bigint, truncate: boolean): number {
    const rec = this.handles.get(handle)
    if (!rec) return 8
    if (this.unopenedErrno(handle) === 60) return 60
    const growFlag = truncate ? 0 : FtruncateFlagBit.GROW_ONLY
    // An open description carries its own access: the kernel decides from it, not from the mode.
    if (rec.kind === "open") {
      const reply = this.client.invokeSync(VfsOpcode.FTRUNCATE, growFlag, BigInt(rec.fd), size, 0n)
      return posixToWasiErrno(reply.errno)
    }
    const rel = rec.kind === "parent" ? rec.relPath || "." : rec.relPath
    const reply = this.client.invokeSync(
      VfsOpcode.TRUNCATE_AT,
      (rec.rooted ? FtruncateFlagBit.ROOTED : 0) | growFlag,
      BigInt(rec.dirFd),
      size,
      0n,
      encodePathBytes(rel),
    )
    return posixToWasiErrno(reply.errno)
  }

  truncateInode(handle: FileHandle, size: bigint): number {
    const fd = this.requireOpenFd(handle)
    if (fd === null) return EBADF
    const reply = this.client.invokeSync(
      VfsOpcode.TRUNCATE_AT,
      FtruncateFlagBit.EMPTY_PATH,
      BigInt(fd),
      size,
      0n,
      new Uint8Array(0),
    )
    return posixToWasiErrno(reply.errno)
  }

  setTimes(handle: FileHandle, atime: FileTime | null, mtime: FileTime | null): number {
    const maxU64 = 0xffff_ffff_ffff_ffffn
    if (
      (atime !== null && (atime < 0n || atime > maxU64)) ||
      (mtime !== null && (mtime < 0n || mtime > maxU64))
    ) {
      return 28
    }
    const rec = this.handles.get(handle)
    if (!rec) return 8
    if (rec.kind === "open") {
      const flags = (atime !== null ? 1 : 0) | (mtime !== null ? 2 : 0) | 4
      const reply = this.client.invokeSync(
        VfsOpcode.FUTIMENS,
        flags,
        BigInt(rec.fd),
        atime ?? 0n,
        mtime ?? 0n,
      )
      return posixToWasiErrno(reply.errno)
    }
    const rel = rec.kind === "parent" ? rec.relPath || "." : rec.relPath
    const flags =
      (rec.kind === "transient" && rec.follow ? StatFlagBit.FOLLOW : 0) |
      (rec.rooted ? StatFlagBit.ROOTED : 0) |
      (atime !== null ? 1 << 2 : 0) |
      (mtime !== null ? 1 << 3 : 0) |
      (1 << 4)
    const reply = this.client.invokeSync(
      VfsOpcode.SET_TIMES_AT,
      flags,
      BigInt(rec.dirFd),
      atime ?? 0n,
      mtime ?? 0n,
      encodePathBytes(rel),
    )
    return posixToWasiErrno(reply.errno)
  }

  sync(handle: FileHandle): number {
    const fd = this.requireOpenFd(handle)
    if (fd === null) return EBADF
    const reply = this.client.invokeSync(VfsOpcode.SYNC, 0, BigInt(fd), 0n, 0n)
    return posixToWasiErrno(reply.errno)
  }

  /** Lists a device as `"file"`, since `FileStat["kind"]` has no device kind; `readdirPage`,
   * which guests read, reports it as `CHARACTER_DEVICE`. */
  readdir(handle: FileHandle): DirectoryEntry[] {
    const fd = this.requireOpenFd(handle)
    if (fd === null) throw new FilesystemError(8, "Invalid directory handle")
    return vfsEntriesToWasi(
      this.directories.entries(fd, this.incarnations.get(fd)),
      decodePathBytes,
    )
  }

  readdirPage(handle: FileHandle, cookie: bigint, byteLength: number): Uint8Array {
    const fd = this.requireOpenFd(handle)
    if (fd === null) throw new FilesystemError(8, "Invalid directory handle")
    const scope = this.incarnations.get(fd) ?? 0
    return this.directories.page(fd, scope, cookie, byteLength, () => {
      const self = BigInt(this.stat(handle).ino)
      return { self, parent: this.parentIno(fd, self) }
    })
  }

  /** `..` is the real parent; `/` is its own parent. */
  private parentIno(fd: number, selfIno: bigint): bigint {
    const res = this.statAtCached(fd, "..", false, true)
    if (typeof res === "number" || res.kind !== CachedStatKind.STAT) return selfIno
    return res.stat.ino
  }

  create(
    path: ResolvedPath,
    kind: "file" | "directory" | "socket",
    exclusive = false,
    intent?: CreateIntent,
    mode?: number,
  ): FileHandle | { error: number } {
    if (!canonical(path.name)) return { error: 28 }
    // Like mknod(S_IFSOCK): only an exclusive create names a socket, and an existing entry is EEXIST.
    if (kind === NodeKinds.SOCKET && !exclusive) return { error: 28 }
    const loc = this.resolveTargetLocation(path)
    if (!loc) return { error: 8 }
    if (kind === NodeKinds.DIRECTORY) {
      const reply = this.client.invokeSync(
        VfsOpcode.MKDIR_AT,
        loc.rooted ? StatFlagBit.ROOTED : 0,
        BigInt(loc.dirFd),
        BigInt((mode ?? PREVIEW1_DIRECTORY_MODE) & 0o7777),
        0n,
        encodePathBytes(loc.relPath),
      )
      if (reply.errno !== 0) return { error: posixToWasiErrno(reply.errno) }
      return this.registerTransient({
        kind: "parent",
        dirFd: loc.dirFd,
        relPath: loc.relPath,
        rooted: loc.rooted,
        forRead: true,
      })
    }
    if (kind === NodeKinds.SOCKET) {
      const reply = this.client.invokeSync(
        VfsOpcode.BIND_SOCKET_AT,
        loc.rooted ? StatFlagBit.ROOTED : 0,
        BigInt(loc.dirFd),
        0n,
        0n,
        encodePathBytes(loc.relPath),
      )
      if (reply.errno === Errno.EADDRINUSE) return { error: 20 }
      if (reply.errno !== 0) return { error: posixToWasiErrno(reply.errno) }
      return this.registerTransient({
        kind: "transient",
        dirFd: loc.dirFd,
        relPath: loc.relPath,
        follow: false,
        rooted: loc.rooted,
        stat: {
          ino: reply.res,
          dev: 0n,
          kind: NodeKinds.SOCKET,
          mode: 0o600,
          uid: 0,
          gid: 0,
          nlink: 1n,
          size: 0n,
          blocks: 0n,
          atimeNs: 0n,
          mtimeNs: 0n,
          ctimeNs: 0n,
          version: { file: "", entry: "", content: "", metadata: "" },
        },
        epoch: NAMESPACE_EPOCH_DISABLED,
      })
    }
    // The later retain only counts a reference, so this open carries the caller's access and flags.
    const flags =
      encodeIntentOpenFlags(intent?.access ?? OpenAccess.READWRITE, intent) |
      OpenFlagBit.CREATE |
      (exclusive ? OpenFlagBit.EXCLUSIVE : 0) |
      (intent?.follow === false ? OpenFlagBit.NOFOLLOW : 0) |
      (loc.rooted ? OpenFlagBit.ROOTED : 0)
    const grant = this.grantWire(intent?.grant)
    const reply = this.client.invokeSync(
      VfsOpcode.OPENAT,
      flags | grantOpenFlag(grant),
      BigInt(loc.dirFd),
      BigInt((mode ?? PREVIEW1_FILE_MODE) & 0o7777),
      0n,
      grantOpenPayload(grant, encodePathBytes(loc.relPath)),
    )
    if (reply.errno !== 0) return { error: posixToWasiErrno(reply.errno) }
    const fd = this.adoptFd(Number(reply.res))
    const description = grant === undefined ? undefined : decodeSlotReply(fd, reply)
    // Starts at refCount 0: openInode's retain() takes it to 1 and fd_close's release() closes it.
    const handle = this.registerOpen(fd, NodeKinds.FILE, 0, undefined, description)
    this.transientQueue.push(handle)
    this.evictTransients()
    return handle
  }

  createFifo(path: ResolvedPath, mode: number): number {
    if (!canonical(path.name)) return 28
    const loc = this.resolveTargetLocation(path)
    if (!loc) return 8
    const reply = this.client.invokeSync(
      VfsOpcode.MKFIFO_AT,
      loc.rooted ? StatFlagBit.ROOTED : 0,
      BigInt(loc.dirFd),
      BigInt(mode & 0o7777),
      0n,
      encodePathBytes(loc.relPath),
    )
    return reply.errno === 0 ? 0 : posixToWasiErrno(reply.errno)
  }

  bindSocket(parent: FileHandle, name: string, _lease: number): SocketBinding | { error: number } {
    if (!canonical(name)) return { error: 28 }
    const dirFd = this.requireDirFd(parent)
    if (dirFd === null) return { error: 8 }
    const parentIno = this.stat(parent).ino
    const bound = bindSocketAt(this.client, dirFd, name)
    if ("error" in bound) return bound
    const node = this.registerTransient({
      kind: "transient",
      dirFd,
      relPath: name,
      follow: false,
      rooted: false,
      stat: bound.stat,
      epoch: NAMESPACE_EPOCH_DISABLED,
    })
    return { node, parent, ino: Number(bound.stat.ino), parentIno }
  }

  unbindSocket(binding: SocketBinding, name: string, _lease: number, unlink: boolean): number {
    this.release(binding.node)
    if (!unlink) return 0
    const dirFd = this.requireDirFd(binding.parent)
    if (dirFd === null) return 8
    const current = this.statAtCached(dirFd, name, false, false)
    if (typeof current === "number") return current
    if (current.kind === CachedStatKind.ENOENT) return 0
    if (current.stat.kind !== NodeKinds.SOCKET || Number(current.stat.ino) !== binding.ino) return 0
    return unlinkSocketAt(this.client, dirFd, name)
  }

  connectSocket(directory: FileHandle, path: string): { ino: number } | { error: number } {
    if (!canonical(path)) return { error: 28 }
    const dirFd = this.requireDirFd(directory)
    if (dirFd === null) return { error: 8 }
    return connectSocketAt(this.client, dirFd, path)
  }

  link(from: ResolvedPath, to: ResolvedPath): number {
    if (!canonical(from.name, to.name)) return 28
    const src = this.resolveTargetLocation(from)
    const dst = this.resolveTargetLocation(to)
    if (!src || !dst) return 8
    // LINK_AT links the named entry itself; a source resolved with SYMLINK_FOLLOW links the
    // entry its final symlink chain names instead (linkat AT_SYMLINK_FOLLOW).
    const node = from.node === undefined ? undefined : this.handles.get(from.node)
    const srcPath =
      node?.kind === "transient" && node.follow
        ? this.followFinalSymlinks(src.dirFd, src.relPath, src.rooted)
        : src.relPath
    if (typeof srcPath === "number") return srcPath
    const reply = this.client.invokeSync(
      VfsOpcode.LINK_AT,
      src.rooted || dst.rooted ? RenameFlagBit.ROOTED : 0,
      BigInt(src.dirFd),
      BigInt(dst.dirFd),
      0n,
      encodeTwoPaths(encodePathBytes(srcPath), encodePathBytes(dst.relPath)),
    )
    return posixToWasiErrno(reply.errno)
  }

  /** The path a final symlink chain names, relative to `dirFd`, or ELOOP after 40 links. */
  private followFinalSymlinks(dirFd: number, path: string, rooted: boolean): string | number {
    let current = path
    for (let depth = 0; depth <= 40; depth++) {
      const lstat = this.statAtCached(dirFd, current, false, rooted)
      if (typeof lstat === "number") return lstat
      if (lstat.kind === CachedStatKind.ENOENT || lstat.stat.kind !== NodeKinds.SYMLINK)
        return current
      const target = this.readlinkAt(dirFd, current, rooted)
      if (typeof target === "number") return target
      if (target.startsWith("/") && !rooted) return 63
      const { parent } = splitParentAndLeaf(current)
      // A rooted absolute target restarts at the root, whatever directory `dirFd` names.
      current = target.startsWith("/") ? target : joinRel(parent, target)
    }
    return 32
  }

  private readlinkAt(dirFd: number, path: string, rooted: boolean): string | number {
    const reply = this.client.invokeSync(
      VfsOpcode.READLINK_AT,
      rooted ? StatFlagBit.ROOTED : 0,
      BigInt(dirFd),
      0n,
      0n,
      encodePathBytes(path),
    )
    if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
    return decodePathBytes(reply.payload)
  }

  removePath(path: ResolvedPath, directory: boolean): number {
    if (!canonical(path.name)) return 28
    const loc = this.resolveTargetLocation(path)
    if (!loc) return 8
    const reply = this.client.invokeSync(
      directory ? VfsOpcode.RMDIR_AT : VfsOpcode.UNLINK_AT,
      loc.rooted ? StatFlagBit.ROOTED : 0,
      BigInt(loc.dirFd),
      0n,
      0n,
      encodePathBytes(loc.relPath),
    )
    return posixToWasiErrno(reply.errno)
  }

  rename(from: ResolvedPath, to: ResolvedPath): number {
    if (!canonical(from.name, to.name)) return 28
    const src = this.resolveTargetLocation(from)
    const dst = this.resolveTargetLocation(to)
    if (!src || !dst) return 8
    const reply = this.client.invokeSync(
      VfsOpcode.RENAME_AT,
      src.rooted || dst.rooted ? RenameFlagBit.ROOTED : 0,
      BigInt(src.dirFd),
      BigInt(dst.dirFd),
      0n,
      encodeTwoPaths(encodePathBytes(src.relPath), encodePathBytes(dst.relPath)),
    )
    return posixToWasiErrno(reply.errno)
  }

  private registerOpen(
    fd: number,
    nodeKind: FileStat["kind"],
    refCount = 1,
    slotIncarnation?: number,
    description?: SlotDescription,
  ): FileHandle {
    const handle = this.nextHandle++
    this.handles.set(handle, {
      kind: "open",
      fd,
      slotIncarnation: slotIncarnation ?? this.slotIncarnationFor(fd),
      ...(description === undefined ? {} : { description }),
      refCount,
      nodeKind,
      cachedEpoch: NAMESPACE_EPOCH_DISABLED,
    })
    return handle
  }

  private registerTransient(rec: Exclude<HandleRecord, { kind: "open" }>): FileHandle {
    const handle = this.nextHandle++
    this.handles.set(handle, rec)
    this.transientQueue.push(handle)
    this.evictTransients()
    return handle
  }

  /** A fork child bounds and evicts only its own records; the parent's wait for the parent. */
  private evictTransients(): void {
    const kept = parentQueued(this.forkFrames)
    evictQueued(this.transientQueue, kept, MAX_TRANSIENT_HANDLES, (handle) =>
      this.evictRecord(handle),
    )
  }

  private evictRecord(handle: FileHandle): void {
    const existing = this.handles.get(handle)
    if (!existing) return
    if (existing.kind !== "open") {
      this.handles.delete(handle)
    } else if (existing.refCount === 0) {
      this.handles.delete(handle)
      this.closeKernelFd(existing.fd, existing.slotIncarnation)
    }
  }

  /** Sockets have no bytes (ENXIO, as open(2) reports); any other unopened handle is EBADF. */
  private unopenedErrno(handle: FileHandle): number {
    const rec = this.handles.get(handle)
    return rec?.kind === "transient" && rec.stat.kind === NodeKinds.SOCKET ? 60 : 8
  }

  private requireOpenFd(handle: FileHandle): number | null {
    const rec = this.handles.get(handle)
    if (!rec) return null
    if (rec.kind === "open") return rec.fd
    if (rec.kind === "parent") {
      this.retain(handle)
      const promoted = this.handles.get(handle)
      return promoted?.kind === "open" ? promoted.fd : null
    }
    return null
  }

  private requireDirFd(handle: FileHandle): number | null {
    if (handle === CWD_HANDLE) return CWD_HANDLE
    const rec = this.handles.get(handle)
    if (!rec) return null
    if (rec.kind === "open") return rec.fd
    if (rec.kind === "parent") {
      const { fd, description } = this.openRelativeFd(rec.dirFd, rec.relPath || ".", {
        access: OpenAccess.READ,
        directory: true,
        runtime: true,
        rooted: rec.rooted,
      })
      this.handles.set(handle, {
        kind: "open",
        fd,
        slotIncarnation: description?.slotIncarnation,
        refCount: 0,
        nodeKind: NodeKinds.DIRECTORY,
        cachedEpoch: NAMESPACE_EPOCH_DISABLED,
      })
      return fd
    }
    if (rec.stat.kind === NodeKinds.DIRECTORY) {
      const { fd, description } = this.openRelativeFd(rec.dirFd, rec.relPath || ".", {
        access: OpenAccess.READ,
        directory: true,
        runtime: true,
        noFollow: !rec.follow,
        rooted: rec.rooted,
      })
      this.handles.set(handle, {
        kind: "open",
        fd,
        slotIncarnation: description?.slotIncarnation,
        refCount: 0,
        nodeKind: NodeKinds.DIRECTORY,
        cachedStat: rec.stat,
        cachedEpoch: rec.epoch,
      })
      return fd
    }
    return null
  }

  private resolveTargetLocation(
    resolved: ResolvedPath,
  ): { readonly dirFd: number; readonly relPath: string; readonly rooted: boolean } | null {
    const suffix = resolved.trailingSlash ? "/" : ""
    if (resolved.parent !== undefined) {
      const p = this.handles.get(resolved.parent)
      if (p?.kind === "parent") {
        const joined = joinRel(p.relPath, resolved.name)
        const relPath = suffix && !joined.endsWith("/") ? `${joined}/` : joined
        return {
          dirFd: p.dirFd,
          relPath,
          rooted: p.rooted,
        }
      }
      if (p?.kind === "open") {
        const relPath = suffix && !resolved.name.endsWith("/") ? `${resolved.name}/` : resolved.name
        return { dirFd: p.fd, relPath, rooted: false }
      }
    }
    if (resolved.node !== undefined) {
      const n = this.handles.get(resolved.node)
      if (n?.kind === "transient") {
        return { dirFd: n.dirFd, relPath: n.relPath, rooted: n.rooted }
      }
    }
    return null
  }

  private openForRetain(
    dirFd: number,
    relPath: string,
    isDir: boolean,
    follow: boolean,
    rooted: boolean,
    intent: RetainIntent | undefined,
  ): OpenedFd {
    const grant = intent?.grant
    if (isDir) {
      return this.openRelativeFd(dirFd, relPath, {
        access: OpenAccess.READ,
        directory: true,
        noFollow: !follow,
        rooted,
        grant,
      })
    }
    // Every open description that reopens this inode shares the handle, so take read-write when
    // the caller may hold it. Otherwise open exactly the access asked for: a write-only file
    // opens for writing, never read-only.
    const options = {
      noFollow: !follow,
      rooted,
      append: intent?.append === true,
      sync: intent?.sync === true,
      nonblock: intent?.nonblock === true,
      truncate: intent?.truncate === true,
      grant,
    }
    try {
      return this.openRelativeFd(dirFd, relPath, { ...options, access: OpenAccess.READWRITE })
    } catch (err) {
      if (!(err instanceof FilesystemError) || (err.errno !== EACCES && err.errno !== EROFS))
        throw err
      return this.openRelativeFd(dirFd, relPath, {
        ...options,
        access: intent?.access ?? OpenAccess.READ,
      })
    }
  }

  private openRelativeFd(dirFd: number, relPath: string, options: RelativeOpenOptions): OpenedFd {
    const grant = this.grantWire(options.grant)
    const reply = this.client.invokeSync(
      VfsOpcode.OPENAT,
      encodeRelativeOpenFlags(options) | grantOpenFlag(grant),
      BigInt(dirFd),
      BigInt(0o600),
      0n,
      grantOpenPayload(grant, encodePathBytes(relPath)),
      options.control,
    )
    if (reply.errno !== 0) throw new FilesystemError(posixToWasiErrno(reply.errno))
    const fd = this.adoptFd(Number(reply.res))
    // A runtime-band slot has no slot-table cell: its reply is where its incarnation comes from.
    if (grant === undefined && options.runtime !== true) return { fd }
    return { fd, description: decodeSlotReply(fd, reply) }
  }

  /**
   * `grant` on the wire: its authority handle as a kernel slot. A request without an open
   * authority names none, which the kernel refuses.
   */
  private grantWire(grant: WasiGrantRequest | undefined): OpenGrantRequestWire | undefined {
    if (grant === undefined) return undefined
    const rec = grant.authority === undefined ? undefined : this.handles.get(grant.authority)
    const authority =
      rec?.kind === "open"
        ? { fd: rec.fd, incarnation: rec.slotIncarnation ?? 0 }
        : NO_GRANT_AUTHORITY
    return { base: grant.base, inheriting: grant.inheriting, authority }
  }

  private slotIncarnationFor(fd: number): number | undefined {
    const inc = this.client.readSlot(fd)?.slotIncarnation
    return inc !== undefined && inc !== 0 ? inc : undefined
  }

  /**
   * Enter a Phase 1 fork child. The parent's cached directories may sit at guest numbers the child
   * closes and reuses, so the child caches its own; the parent's come back when it exits.
   */
  private enterForkChild(): void {
    this.forkFrames.push({
      mark: this.nextHandle,
      queued: this.transientQueue.length,
      firstScope: this.nextIncarnation,
      preopens: new Map(this.preopens),
      incarnations: new Map(this.incarnations),
    })
    this.preopens.clear()
  }

  /** Whether `handle` is a fork parent's record, which the child reads but never writes. */
  private isParentRecord(handle: FileHandle): boolean {
    const frame = this.forkFrames[this.forkFrames.length - 1]
    return frame !== undefined && handle < frame.mark
  }

  /**
   * Forget the records and cache scopes a Phase 1 fork child created: their slots died with the
   * child's table, and a parent slot may now hold the same number. Restore the parent's caches.
   */
  private forgetForkChildRecords(): void {
    const frame = this.forkFrames.pop()
    if (frame === undefined) return
    for (const handle of this.handles.keys()) {
      if (handle >= frame.mark) this.handles.delete(handle)
    }
    this.transientQueue.length = frame.queued
    for (const scope of this.incarnations.values()) {
      if (scope >= frame.firstScope) this.dropScope(scope)
    }
    restoreMap(this.incarnations, frame.incarnations)
    restoreMap(this.preopens, frame.preopens)
  }

  /** A descriptor the kernel just handed out starts a new incarnation. */
  private adoptFd(fd: number): number {
    this.incarnations.set(fd, this.nextIncarnation++)
    return fd
  }

  private dropIncarnationCaches(fd: number): void {
    const scope = this.incarnations.get(fd)
    this.incarnations.delete(fd)
    if (scope !== undefined) this.dropScope(scope)
  }

  private dropScope(scope: number): void {
    this.lookups.dropScope(scope)
    this.directories.forget(scope)
  }

  /**
   * Close a kernel descriptor whose endpoint the kernel holds for this lane (a pipe end's ring or
   * a terminal's hold), releasing it here when the kernel says so.
   */
  private closeHeldKernelFd(fd: number, incarnation: number, release: () => void): void {
    this.dropIncarnationCaches(fd)
    try {
      closeHeldSlot(this.client, fd, incarnation, release)
    } catch (err) {
      // Best effort, as closeKernelFd: a slot already gone had its ring released by the kernel.
      if (!isLaneCloseError(err)) throw err
    }
  }

  /** Close a kernel descriptor (guarded by its slot incarnation) and drop its scoped caches. */
  private closeKernelFd(fd: number, expectedIncarnation?: number): void {
    this.dropIncarnationCaches(fd)
    try {
      this.client.closeFdSync(fd, expectedIncarnation)
    } catch (err) {
      // Best-effort cleanup on close (EBADF if already closed/replaced, or lane revoked).
      if (!isLaneCloseError(err)) throw err
    }
  }

  private statAtCached(
    dirFd: number,
    path: string,
    follow: boolean,
    rooted: boolean,
  ): CachedStatAt | number {
    const epoch = this.lookups.sync()
    const scope = this.incarnations.get(dirFd)
    const key = `${follow ? 1 : 0}:${rooted ? 1 : 0}:${path}`
    const hit = this.lookups.hit(this.lookups.stat, scope, key, epoch)
    if (hit) return hit
    const flags = (follow ? StatFlagBit.FOLLOW : 0) | (rooted ? StatFlagBit.ROOTED : 0)
    const reply = this.client.invokeSync(
      VfsOpcode.STAT_AT,
      flags,
      BigInt(dirFd),
      0n,
      0n,
      encodePathBytes(path),
    )
    const cacheable = this.lookups.cacheable(reply)
    if (reply.errno === Errno.ENOENT) {
      const entry: CachedStatAt = {
        kind: CachedStatKind.ENOENT,
        parentExists: (reply.replyFlags & ReplyFlagBit.PARENT_EXISTS) !== 0,
      }
      if (cacheable) this.lookups.putStat(scope, key, entry, reply.replyEpoch)
      return entry
    }
    if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
    const stat = decodePathStat(reply.payload)
    const entry: CachedStatAt = { kind: CachedStatKind.STAT, stat }
    if (cacheable) this.lookups.putStat(scope, key, entry, reply.replyEpoch)
    return entry
  }
}
