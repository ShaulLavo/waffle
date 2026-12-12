import { WasmForkImport, WasmImportModule, WasmJsKind } from "../memory/wasm-format.js"
import { SeekWhence } from "./seek-whence.js"
import { RelaySlotChanged } from "./relay/endpoint.js"
import { FIRST_PREOPEN_FD } from "./fd-numbering.js"
import {
  RIGHTS_ALL,
  RIGHT_FD_DATASYNC,
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_SYNC,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_FD_ADVISE,
  RIGHT_FD_ALLOCATE,
  RIGHT_PATH_CREATE_DIRECTORY,
  RIGHT_PATH_CREATE_FILE,
  RIGHT_PATH_LINK_SOURCE,
  RIGHT_PATH_LINK_TARGET,
  RIGHT_FD_READDIR,
  RIGHT_PATH_READLINK,
  RIGHT_PATH_SYMLINK,
  RIGHT_PATH_RENAME_SOURCE,
  RIGHT_PATH_RENAME_TARGET,
  RIGHT_PATH_FILESTAT_GET,
  RIGHT_PATH_FILESTAT_SET_TIMES,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_FILESTAT_SET_SIZE,
  RIGHT_FD_FILESTAT_SET_TIMES,
  RIGHT_PATH_FILESTAT_SET_SIZE,
  RIGHT_PATH_REMOVE_DIRECTORY,
  RIGHT_PATH_UNLINK_FILE,
  RIGHT_SOCK_SHUTDOWN,
  RIGHT_SOCK_ACCEPT,
  RIGHT_FD_FILESTAT_SET_MODE,
  RIGHTS_SET_MODE,
} from "./rights.js"
import { controlLoad } from "./control/cells.js"
import {
  isGuestWasmThrow,
  RestartClass,
  RestartError,
  runInterruptibleImport,
} from "./control/signal-restart.js"
import { descriptorFlagError, FDFLAG_APPEND, FDFLAG_NONBLOCK } from "./fd-flags.js"
import { Riflags, Roflags } from "./sock-flags.js"
import { ExecutionUnwind } from "./unwind.js"
import { releaseOriginOfd } from "./open-file.js"
// WASI preview1 adapter over filesystem handles and shared open descriptions.
// Runs synchronously in a guest worker; services supply blocking I/O and readiness.

import {
  DeviceNumber,
  FilesystemError,
  type FileHandle,
  type FileStat,
  type LockWaitControl,
  type ResolvedPath,
} from "./filesystem.js"
import { resolvePath } from "./embedder-paths.js"
import {
  DescriptorTable,
  OpenDescription,
  MAX_DESCRIPTOR,
  type Descriptor,
  type Resource,
  type Stream,
} from "./descriptors.js"
import { memoryViews } from "./memory-views.js"
import {
  DataViewFilestatWriter,
  PREVIEW1_FILESTAT,
  filetype as statFiletype,
  type FilestatRecord,
} from "./wasi/filestat.js"
import { Fdstat, Iovec, GuestPointer, Prestat, WasiSize } from "./wasi/layout.js"
import { truncatePathIn } from "./wasi/truncate.js"
import { type GuestWatchReadiness } from "./guest-watch.js"
import { isCanonicalPath, pathByteLength, writePathBytes } from "./path-bytes.js"
import { DeviceEndpoint } from "./slot-kind.js"
import { SyntheticName } from "./synthetic-names.js"
import {
  createNullDevice,
  NULL_DEVICE_PATH,
  nullDeviceStat,
  readVirtualFileBytes,
  seekVirtualFile,
  tellVirtualFile,
} from "./devices.js"
import {
  syntheticFileStat,
  syntheticFileText,
  validateMachineId,
  type SyntheticFileName,
} from "./synthetic-files.js"
import {
  EACCES,
  EBADF,
  EFAULT,
  EFBIG,
  EINTR,
  EINVAL,
  EIO,
  EISDIR,
  ENOENT,
  ENOSYS,
  ENOTCAPABLE,
  ENOTDIR,
  ENOTSOCK,
  ENOTSUP,
  EPIPE,
  ESPIPE,
  FT_CHAR,
  FT_DIR,
  FT_FILE,
  FT_SOCKET,
  FT_UNKNOWN,
  RIGHTS_TTY,
  SUCCESS,
  WASI_AT_FDCWD,
  encoder,
  followsFinal,
  getRandomValues,
  isSupportedClock,
  isSupportedFileSize,
  lookupFlags,
  nowNs,
  requestedTimes,
  wasiMachineId,
  wasiReadPathname,
  wasiRootNamespace,
  wasiRooted,
  wasiWriteResult,
  FinalLookup,
  type TtyDeviceOpener,
  type WasiOptions,
  type WasiState,
} from "./wasi/constants.js"
import {
  fdFlock,
  fdLock,
  pollOneoff,
  releasePosixHandle,
  releaseUninheritedPosixLocks,
  watchNext,
  watchOpen,
  watchRead,
  watchTable,
  wasiWaitControl,
} from "./wasi/poll-locks.js"
import {
  createTarget,
  pathOpen,
  pathOpenCooperative,
  pathPermissions,
  pathProbe,
  pathRealpath,
  pathSetMode,
  reopenAlias,
  reopenFd,
  resolvePathDir,
  resolveMissedPath,
  withPathDir,
  type PathDir,
} from "./wasi/paths.js"
import { NodeKinds } from "./node-kinds.js"

export type { WasiOptions } from "./wasi/constants.js"

function hasNonEmptyChunks(chunks: readonly Uint8Array[]): boolean {
  for (let i = 0; i < chunks.length; i++) {
    if (chunks[i]!.length > 0) return true
  }
  return false
}

const SEEK_WHENCE = [SeekWhence.Set, SeekWhence.Current, SeekWhence.End] as const
/** The host-call trampoline's `sock_send` payload is i32 words: the slot, then its arguments. */
const HOST_CALL_WORD_BYTES = 4

type FdWrite = (fd: number, iovs: number, count: number, nwritten: number) => number

/** One path an operation names: guest bytes beneath directory `fd`, which must hold `right`. */
interface PathOperand {
  readonly fd: number
  readonly ptr: number
  readonly len: number
  readonly right: bigint
  readonly final: FinalLookup
}

export class WasiExit extends ExecutionUnwind {
  constructor(public code: number) {
    super(`exit ${code}`)
  }
}

/** `runtime_fs` functions by import name. */
export type FilesystemImports = Record<string, (...args: never[]) => number>

export class Wasi {
  /**
   * Host-ABI calls the guest makes through `sock_send` on HOST_CALL_FD (net/trampoline.ts,
   * installHostSlotsViaImport): `(slot, [a, b, c, d]) -> result`.
   */
  hostCall: ((slot: number, args: number[]) => number) | null = null
  readonly descriptors = new DescriptorTable()
  readonly state: WasiState
  private readonly filesystem: Readonly<FilesystemImports>
  private inImport = false
  /** How the guest's kernel waits end; the descriptor table takes it once the guest starts. */
  private readonly guestWait: LockWaitControl | undefined
  private importedMemory?: WebAssembly.Memory
  private boundMemory?: WebAssembly.Memory
  private hostWrite?: FdWrite
  private args: Uint8Array[]
  private env: Uint8Array[]
  private readStdin(iovecs: readonly Uint8Array[]): number {
    if (!this.opts.stdin) return 0
    const size = iovecs.reduce((n, chunk) => n + chunk.length, 0)
    if (size === 0) return 0
    const bytes = this.opts.stdin(size)
    if (typeof bytes === "number") return 0
    let at = 0
    for (const chunk of iovecs) {
      const n = Math.min(chunk.length, bytes.length - at)
      chunk.set(bytes.subarray(at, at + n))
      at += n
    }
    return at
  }

  private writeTerminal(which: 0 | 1 | 2, chunks: readonly Uint8Array[]): number {
    const total = chunks.reduce((n, chunk) => n + chunk.length, 0)
    const out = new Uint8Array(total)
    let at = 0
    for (const chunk of chunks) {
      out.set(chunk, at)
      at += chunk.length
    }
    if (total > 0) (which === 2 ? this.opts.stderr : this.opts.stdout)(out)
    return total
  }

  constructor(private opts: WasiOptions) {
    const explicitMachineId =
      opts.machineId !== undefined ? validateMachineId(opts.machineId) : undefined
    const preopens = Object.entries(opts.preopens)
    for (const [name] of preopens) {
      if (name.includes("\0") || !isCanonicalPath(name)) throw new FilesystemError(EINVAL)
    }
    const reserved = new Set<number>()
    for (const fd of opts.reservedFds ?? []) {
      if (!Number.isInteger(fd) || fd < 0 || fd > MAX_DESCRIPTOR || reserved.has(fd))
        throw new RangeError("invalid or duplicate reserved descriptor number")
      reserved.add(fd)
    }
    this.descriptors.attachKernelControl(opts.fs.descriptorControl)
    this.guestWait = wasiWaitControl(opts)
    // A `/dev/null` slot another lane opened is the same device here.
    this.descriptors.setDeviceMaterializer(DeviceEndpoint.NULL, () => createNullDevice())
    // The kernel never allocates the host-call number, so no descriptor can collide with it.
    if (opts.hostCallFd !== undefined) this.descriptors.reserve(opts.hostCallFd)
    this.args = opts.args.map((a) => encoder.encode(`${a}\0`))
    this.env = Object.entries(opts.env).map(([k, v]) => encoder.encode(`${k}=${v}\0`))
    for (const which of [0, 1, 2] as const) {
      // A binding installs a reserved number, and a number the process already holds (a staged
      // slot, or a sibling lane's) is that descriptor: the default terminal takes neither.
      if (opts.stdio?.[which] === null || reserved.has(which)) continue
      if (this.descriptors.occupied(which)) continue
      this.descriptors.openAt(
        which,
        opts.stdio?.[which] ?? {
          kind: NodeKinds.TERMINAL,
          read: (chunks) => (which === 0 ? this.readStdin(chunks) : 0),
          // stdin's preview1 callback may block. Async guests need an explicit nonblocking
          // endpoint supplied through stdio; they must not enter that callback accidentally.
          tryRead: which === 0 && opts.stdin ? undefined : () => 0,
          write: (chunks) => this.writeTerminal(which, chunks),
          tryWrite: (chunks) => this.writeTerminal(which, chunks),
          readiness: () => ({
            readable: true,
            writable: true,
            hangup: which === 0 && !this.opts.stdin,
          }),
        },
        RIGHTS_TTY,
        RIGHTS_TTY,
      )
    }
    this.state = {
      opts,
      descriptors: this.descriptors,
      memory: undefined!,
      openTtyDevice: opts.openTtyDevice,
      explicitMachineId,
      posixLockedHandles: new Set(),
    }
    // Preopens are contiguous from fd 3 in the absence of bindings, and fill only the
    // lowest gaps that incoming child targets do not reserve. This keeps libc discovery
    // bounded by the occupied prefix rather than by a sparse high descriptor.
    let fd = FIRST_PREOPEN_FD
    for (const [name, path] of preopens) {
      while (reserved.has(fd) || this.descriptors.occupied(fd)) {
        if (fd === this.descriptors.highestDescriptor)
          throw new RangeError("descriptor table is full")
        fd++
      }
      if (fd > this.descriptors.highestDescriptor) throw new RangeError("descriptor table is full")
      const handle = opts.fs.preopen(path, fd)
      if (name === "/" && path === "/") this.state.literalRoot = handle
      const rights = RIGHTS_ALL | RIGHTS_SET_MODE
      this.openFileAt(fd, { kind: NodeKinds.DIRECTORY, handle }, rights, rights, name)
      fd++
    }
    if (opts.fs.locks) {
      this.descriptors.setOnClose((closed) => releasePosixHandle(this.state, closed.resource))
    }
    const state = this.state
    this.filesystem = Object.freeze({
      path_open_cooperative: (
        dirfd: number,
        dirflags: number,
        pathPtr: number,
        pathLen: number,
        oflags: number,
        rightsBase: bigint,
        rightsInheriting: bigint,
        fdflags: number,
        expectedAlias: bigint,
        outPtr: number,
      ) =>
        state.descriptors.inForkChild
          ? ENOSYS
          : pathOpenCooperative(
              state,
              dirfd,
              dirflags,
              pathPtr,
              pathLen,
              oflags,
              rightsBase,
              rightsInheriting,
              fdflags,
              expectedAlias,
              outPtr,
            ),
      fd_reopen_alias: reopenAlias.bind(null, state),
      path_permissions_get: pathPermissions.bind(null, state),
      path_filestat_set_mode: pathSetMode.bind(null, state),
      fd_filestat_set_mode: this.descriptorCall(
        RIGHT_FD_FILESTAT_SET_MODE,
        (resource, mode: number) => {
          if (resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY)
            return ENOTSUP
          return this.opts.fs.setMode?.(resource.handle, mode >>> 0) ?? ENOTSUP
        },
      ),
      path_realpath: pathRealpath.bind(null, state),
      path_probe: pathProbe.bind(null, state),
      watch_open: watchOpen.bind(null, state),
      watch_ready: () => {
        if (state.descriptors.inForkChild) return ENOSYS
        return state.watches?.ready() ? 1 : 0
      },
      watch_read: (id: number, ptr: number, len: number, out: number) =>
        state.descriptors.inForkChild ? ENOSYS : watchRead(state, id, ptr, len, out),
      watch_next: (id: number, ptr: number, len: number, out: number) =>
        state.descriptors.inForkChild ? ENOSYS : watchNext(state, id, ptr, len, out),
      watch_close: (id: number) =>
        state.descriptors.inForkChild ? ENOSYS : (state.watches?.close(id >>> 0) ?? EBADF),
      fd_flock: fdFlock.bind(null, state),
      fd_lock: fdLock.bind(null, state),
    })
  }

  private openFileAt(
    fd: number,
    resource: Extract<Resource, { handle: number }>,
    base: bigint,
    inheriting: bigint,
    preopen?: string,
  ): number {
    this.opts.fs.retain(resource.handle)
    return this.descriptors.openAt(
      fd,
      resource,
      base,
      inheriting,
      () => releaseOriginOfd(this.opts.fs, resource),
      preopen,
    )
  }

  /** Release all POSIX process-scoped byte-range locks held by this guest. */
  releasePosixLocks(): void {
    const locked = this.state.posixLockedHandles
    if (locked.size === 0) return
    const handles = Array.from(locked)
    locked.clear()
    const pid = this.opts.pid ?? 1
    for (let i = 0; i < handles.length; i++) {
      this.opts.fs.locks?.releasePosix(handles[i]!, pid)
    }
  }

  /** Suppress per-descriptor POSIX lock release during thread-member teardown. */
  suppressPosixClose(): void {
    this.descriptors.setOnClose(undefined)
    this.state.posixLockedHandles.clear()
  }

  /** runtime_proc uses positive errno and checks output memory before changing the inode. */
  fdReopen(fd: number, oflags: number, fdflags: number, base: bigint, out: number): number {
    try {
      return reopenFd(this.state, fd >>> 0, oflags, fdflags, base, 0n, out)
    } catch (error) {
      if (error instanceof FilesystemError) return error.errno
      throw error
    }
  }

  /** Runs `_start`; returns the exit code. */
  start(instance: WebAssembly.Instance, beforeStart?: () => void): number {
    return this.launch(instance, beforeStart) ?? 0
  }

  /** Runs `_start`; returns the `proc_exit` code, or null when `_start` returned without exiting. */
  launch(instance: WebAssembly.Instance, beforeStart?: () => void): number | null {
    const memory = instance.exports.memory ?? this.importedMemory
    if (!(memory instanceof WebAssembly.Memory))
      throw new TypeError("guest has no exported or supplied memory")
    const start = instance.exports._start
    if (typeof start !== "function") throw new TypeError("guest has no _start entry point")
    if (this.boundMemory && this.boundMemory !== memory)
      throw new TypeError("cannot replace bound WASI memory")
    this.state.memory = memoryViews(memory)
    // The final startup layout: exec has installed its bindings and closed unlisted preopens.
    this.state.rootedSnapshot = wasiRootNamespace(this.state)
    return this.enter(() => start(), beforeStart)
  }

  /**
   * Runs a secondary thread's `wasi_thread_start(tid, startArg)` on the memory its imports bound;
   * returns the `proc_exit` code, or null when the thread returned. It enters as `launch` does.
   */
  enterThread(instance: WebAssembly.Instance, tid: number, startArg: number): number | null {
    const entry = instance.exports.wasi_thread_start
    if (typeof entry !== "function") throw new TypeError("guest has no wasi_thread_start entry")
    if (!this.boundMemory) throw new TypeError("thread entry has no bound memory")
    // The process's layout as this thread starts: its table adopts the process's slots on demand,
    // so the snapshot looks the root preopen up here rather than trusting an earlier one.
    this.state.rootedSnapshot = wasiRootNamespace(this.state)
    return this.enter(() => entry(tid, startArg), undefined)
  }

  /** Enter guest code with `run`; returns the `proc_exit` code, or null when `run` returned. */
  private enter(run: () => unknown, beforeStart: (() => void) | undefined): number | null {
    // Hosts commit entry after all fallible setup, with no user hook before the call.
    beforeStart?.()
    // While the guest runs, a descriptor lookup's kernel wait unwinds on a fatal signal and parks
    // for a job stop; the host's own lookups before and after wait without the guest's control.
    this.descriptors.superviseKernelWaits(this.guestWait)
    try {
      run()
      return null
    } catch (err) {
      if (err instanceof WasiExit) return err.code
      throw err
    } finally {
      this.descriptors.superviseKernelWaits(undefined)
    }
  }

  /** Bind one process memory before reactors, side modules or host callbacks execute. */
  bindMemory(memory: WebAssembly.Memory): void {
    if (!(memory instanceof WebAssembly.Memory)) throw new TypeError("expected WebAssembly.Memory")
    if (this.boundMemory && this.boundMemory !== memory)
      throw new TypeError("cannot replace bound WASI memory")
    this.boundMemory = memory
    this.state.memory = memoryViews(memory)
    this.state.rootedSnapshot ??= wasiRootNamespace(this.state)
  }

  /** Preview1 `fd_write` over the bound memory, for a host program that owns no instance. */
  fdWrite(fd: number, iovs: number, count: number, nwritten: number): number {
    this.hostWrite ??= this.wrap("fd_write", this.functions().fd_write) as FdWrite
    return this.hostWrite(fd, iovs, count, nwritten)
  }

  /** Serve `runtime_fs` imports beyond core's, such as the libc profile (core/wasi/libc-profile.ts). */
  extendFilesystem(entries: FilesystemImports): void {
    this.extension = entries
  }

  /** Attach or replace the checked devfs TTY device opener (backing `/dev/{ptmx,tty,pts/N}`). */
  setTtyDeviceOpener(opener: TtyDeviceOpener | undefined): void {
    this.state.openTtyDevice = opener
  }

  /** Whether `module` imports a `runtime_fs` name that neither core nor an extension serves. */
  needsFilesystemExtension(module: WebAssembly.Module): boolean {
    const extension = this.extension
    return WebAssembly.Module.imports(module).some(
      (imp) =>
        imp.module === WasmImportModule.RuntimeFs &&
        !Object.hasOwn(this.filesystem, imp.name) &&
        !(extension && Object.hasOwn(extension, imp.name)),
    )
  }

  /** Link preview1, inode permission queries and explicit adapter imports, including memory. */
  imports(
    module: WebAssembly.Module,
    bindings?: {
      readonly env: WebAssembly.ModuleImports
      readonly "GOT.mem"?: WebAssembly.ModuleImports
      readonly "GOT.func"?: WebAssembly.ModuleImports
    },
  ): WebAssembly.Imports {
    const impl: Record<string, (...args: never[]) => number | void> = this.functions()
    const filesystem = this.filesystem
    const resolveSuppliedNamespace = (moduleName: string) => {
      if (
        (moduleName === "env" || moduleName === "GOT.mem" || moduleName === "GOT.func") &&
        bindings
      ) {
        return bindings[moduleName]
      }
      if (this.opts.namespaces && Object.hasOwn(this.opts.namespaces, moduleName)) {
        return this.opts.namespaces[moduleName]
      }
      return undefined
    }
    const extension = this.extension
    const resolveImport = (imp: WebAssembly.ModuleImportDescriptor) => {
      if (imp.module === WasmImportModule.RuntimeFs && imp.kind === "function") {
        if (Object.hasOwn(filesystem, imp.name)) return this.wrap(imp.name, filesystem[imp.name]!)
        return extension && Object.hasOwn(extension, imp.name)
          ? this.wrap(imp.name, extension[imp.name]!)
          : undefined
      }
      if (imp.module === WasmImportModule.WasiPreview1 && imp.kind === "function") {
        return Object.hasOwn(impl, imp.name) ? this.wrap(imp.name, impl[imp.name]!) : undefined
      }
      const supplied = resolveSuppliedNamespace(imp.module)
      const resolved =
        supplied && Object.hasOwn(supplied, imp.name) ? supplied[imp.name] : undefined
      return this.guardSuppliedImport(imp, resolved)
    }
    const out: WebAssembly.Imports = Object.create(null)
    this.importedMemory = undefined
    for (const imp of WebAssembly.Module.imports(module)) {
      const ns = (out[imp.module] ??= Object.create(null))
      const value = resolveImport(imp)
      if (value === undefined)
        throw new TypeError(`unsupported import ${imp.module}.${imp.name} (${imp.kind})`)
      if (imp.kind === WasmJsKind.Memory) {
        if (!(value instanceof WebAssembly.Memory))
          throw new TypeError(`import ${imp.module}.${imp.name} must be WebAssembly.Memory`)
        if (this.importedMemory && this.importedMemory !== value)
          throw new TypeError("multiple imported memories are unsupported")
        this.bindMemory(value)
        this.importedMemory = value
      }
      ns[imp.name] = value
    }
    return out
  }

  /** Names of the preview1 functions this shim implements. */
  static implemented(): string[] {
    const names = Object.keys(Wasi.prototype.functions())
    names.sort()
    return names
  }

  private guardSuppliedImport(
    imp: WebAssembly.ModuleImportDescriptor,
    resolved: WebAssembly.ImportValue | undefined,
  ): WebAssembly.ImportValue | undefined {
    const guard = this.opts.guardImport
    if (!guard || imp.kind !== "function" || typeof resolved !== "function") return resolved
    if (
      imp.module === WasmImportModule.RuntimeProc &&
      (imp.name === WasmForkImport.Restore ||
        imp.name === "__waffle_fatal" ||
        imp.name === "signal")
    ) {
      return resolved
    }
    const fn = resolved as (...args: unknown[]) => unknown
    return (...args: unknown[]) => {
      guard(imp.name)
      return fn(...args)
    }
  }

  private wrap(name: string, fn: (...args: never[]) => number | void) {
    const trace = this.opts.trace
    const call = (args: never[]) => {
      const outer = this.inImport
      this.inImport = true
      try {
        const result = fn(...args)
        if (trace) trace(`${name}(${args.join(", ")}) = ${result}`)
        return result
      } catch (err) {
        if (err instanceof ExecutionUnwind || isGuestWasmThrow(err)) throw err
        if (err instanceof FilesystemError) return err.errno
        ;(this.opts.diagnostic ?? this.opts.stderr)(
          encoder.encode(`[wasi] ${name} failed: ${String(err)}\n`),
        )
        return EIO
      } finally {
        this.inImport = outer
      }
    }
    return (...args: never[]) => {
      if (this.opts.guardImport) this.opts.guardImport(name)
      if (name === "proc_exit" && this.descriptors.inForkChild) {
        throw new Error("wasi_snapshot_preview1.proc_exit is forbidden in fork child mode")
      }
      // A signal handler can enter another import before its caller returns. In particular
      // an import with no descriptor must never inherit the interrupted operation's grants.
      if (this.inImport && this.opts.fs.descriptorControl) {
        return this.opts.fs.descriptorControl.withGrantRights([], () => call(args))
      }
      return call(args)
    }
  }

  private view(): DataView {
    return this.state.memory.view()
  }

  private statWriter?: DataViewFilestatWriter
  private extension?: FilesystemImports

  /** The one filestat writer, pointed at the current memory view. */
  private filestatWriter(): DataViewFilestatWriter {
    const view = this.view()
    return this.statWriter?.at(view) ?? (this.statWriter = new DataViewFilestatWriter(view))
  }

  private bytes(): Uint8Array {
    return this.state.memory.bytes()
  }

  private iovecs(ptr: number, count: number): Uint8Array[] {
    const view = this.view()
    if (count === 1)
      return [
        this.state.memory.range(
          view.getUint32(ptr, true),
          view.getUint32(ptr + Iovec.BufLen, true),
        ),
      ]
    const out: Uint8Array[] = []
    for (let i = 0; i < count; i++) {
      const buf = view.getUint32(ptr + i * Iovec.Bytes, true)
      const len = view.getUint32(ptr + i * Iovec.Bytes + Iovec.BufLen, true)
      out.push(this.state.memory.range(buf, len))
    }
    return out
  }

  private socketCall(fd: number, right: bigint, run: (socket: Stream) => number): number {
    const entry = this.descriptors.get(fd >>> 0)
    if (!entry) return EBADF
    if (entry.resource.kind !== NodeKinds.SOCKET) return ENOTSOCK
    if ((entry.rightsBase & right) !== right) return ENOTCAPABLE
    return run(entry.resource)
  }

  private socketAccept(socket: Stream, fd: number, flags: number, out: number): number {
    if (!socket.accept) return EINVAL
    if (flags & ~FDFLAG_NONBLOCK) return EINVAL
    if (out + 4 > this.bytes().length) return EFAULT
    const entry = this.descriptors.get(fd)!
    if (!(entry.rightsBase & RIGHT_SOCK_ACCEPT)) return ENOTCAPABLE
    const accepted = socket.accept(flags)
    if (typeof accepted === "number") {
      this.opts.signalDispatcher?.dispatchAfterEffect()
      return -accepted
    }
    const release =
      accepted.kernelHandle !== undefined
        ? () => this.opts.fs.release(accepted.kernelHandle!)
        : () => accepted.close?.()
    let next: number | undefined
    try {
      const output = this.view()
      if (out + 4 > output.byteLength) return EFAULT
      next = this.descriptors.add(new OpenDescription(accepted, release), {
        rightsBase: entry.rightsBase & ~RIGHT_SOCK_ACCEPT,
        rightsInheriting: 0n,
      })
      output.setUint32(out, next, true)
      this.opts.signalDispatcher?.dispatchAfterEffect()
      return SUCCESS
    } finally {
      if (next === undefined) release()
    }
  }

  private interruptPending(): boolean {
    if (this.opts.interruptPending) return this.opts.interruptPending()
    return this.opts.interrupt !== undefined && controlLoad(this.opts.interrupt, 0) !== 0
  }

  private finishStreamWrite(
    resource: Stream,
    chunks: readonly Uint8Array[],
    result: number,
  ): number {
    if (result !== -EPIPE || resource.suppressSigpipe) return result
    // Linux's write on a socket reaches sendmsg, which signals even for no bytes, where
    // pipe_write returns 0 for none before it looks for a reader.
    const signals =
      resource.kind === NodeKinds.SOCKET ||
      (resource.kind === NodeKinds.PIPE && hasNonEmptyChunks(chunks))
    if (signals) this.opts.raiseSigpipe?.()
    return result
  }

  private runInterruptibleIo(op: () => number, outPtr: number): number {
    return runInterruptibleImport(
      this.opts.signalDispatcher,
      () => {
        const result = op()
        if (result === -EINTR && this.interruptPending()) {
          throw new RestartError(RestartClass.SYS)
        }
        return wasiWriteResult(this.state, result, outPtr)
      },
      () => EINTR,
    )
  }

  private socketIovecs(
    ptr: number,
    count: number,
    out: number,
    flagsOut?: number,
  ): Uint8Array[] | number {
    ptr >>>= 0
    count >>>= 0
    out >>>= 0
    const size = this.bytes().length
    if (out + 4 > size || count * Iovec.Bytes > size - ptr || ptr > size) return EFAULT
    if (flagsOut !== undefined && (flagsOut >>> 0) + 2 > size) return EFAULT
    const view = this.view()
    for (let i = 0; i < count; i++) {
      const at = view.getUint32(ptr + i * Iovec.Bytes, true)
      const length = view.getUint32(ptr + i * Iovec.Bytes + Iovec.BufLen, true)
      if (at + length > size) return EFAULT
    }
    return this.iovecs(ptr, count)
  }

  private runSocketIo(
    ptr: number,
    count: number,
    out: number,
    op: (chunks: readonly Uint8Array[]) => number,
    flagsOut?: number,
    roflags: () => number = () => Roflags.NONE,
  ): number {
    return runInterruptibleImport(
      this.opts.signalDispatcher,
      () => {
        const chunks = this.socketIovecs(ptr, count, out, flagsOut)
        if (typeof chunks === "number") return chunks
        const result = op(chunks)
        if (result < 0) return -result
        if (flagsOut !== undefined) this.view().setUint16(flagsOut >>> 0, roflags(), true)
        return wasiWriteResult(this.state, result, out >>> 0)
      },
      () => EINTR,
    )
  }

  /**
   * Resolve the guest path `ptr`/`len` beneath directory `dirfd`, which must hold WASI `right`,
   * and run `op` on it; the kernel checks `right` against the directory's slot for every request
   * the lookup and `op` make.
   */
  private pathCall(
    dirfd: number,
    ptr: number,
    len: number,
    right: bigint,
    final: FinalLookup,
    op: (path: ResolvedPath) => number,
  ): number {
    return withPathDir(this.state, dirfd, right, (target) => {
      const path = this.resolveIn(target, { ptr, len, final })
      return typeof path === "number" ? path : op(path)
    })
  }

  /**
   * `pathCall` for an operation naming two paths, each beneath its own directory with its own
   * right; the kernel checks both rights for every request the lookups and `op` make.
   */
  private pathPairCall(
    from: PathOperand,
    to: PathOperand,
    op: (from: ResolvedPath, to: ResolvedPath) => number,
  ): number {
    const source = resolvePathDir(this.state, from.fd)
    if (typeof source === "number") return source
    if ((source.entry.rightsBase & from.right) !== from.right) return ENOTCAPABLE
    const target = resolvePathDir(this.state, to.fd)
    if (typeof target === "number") return target
    if ((target.entry.rightsBase & to.right) !== to.right) return ENOTCAPABLE
    const checks = [
      { entry: source.entry, right: from.right },
      { entry: target.entry, right: to.right },
    ]
    return this.descriptors.withGrantRights(checks, () => {
      const fromPath = this.resolveIn(source, from)
      if (typeof fromPath === "number") return fromPath
      // A pair that creates its second name is link(2), which looks its source up first.
      if (to.final === FinalLookup.CREATE && fromPath.node === undefined) return ENOENT
      const toPath = this.resolveIn(target, to)
      return typeof toPath === "number" ? toPath : op(fromPath, toPath)
    })
  }

  private resolveIn(
    target: PathDir,
    operand: { readonly ptr: number; readonly len: number; readonly final: FinalLookup },
  ): ResolvedPath | number {
    const path = wasiReadPathname(this.state, operand.ptr, operand.len)
    const resolved = resolvePath(
      this.opts.fs,
      target.handle,
      path,
      followsFinal(operand.final, path),
      wasiRooted(this.state),
    )
    if (operand.final !== FinalLookup.CREATE) return resolved
    return createTarget(this.state, target.handle, path, resolved)
  }

  /** Readiness of this process's guest watches, when its filesystem can watch. */
  get filesystemWatches(): GuestWatchReadiness | undefined {
    return watchTable(this.state)
  }

  /** Forget guest watch ids at exit. The filesystem session's close releases subscriptions. */
  dropWatches(): void {
    this.state.watches?.drop()
  }

  /** Release POSIX locks only for descriptors not inherited across a successful execve. */
  releaseUninheritedPosixLocks(keptFds: ReadonlySet<number>): void {
    releaseUninheritedPosixLocks(this.state, keptFds)
  }

  /** Write `record` for a descriptor (docs/host-abi.md). */
  fdFilestat(resource: Resource, ptr: number, record: FilestatRecord): number {
    ptr >>>= 0
    if (ptr + record.bytes > this.bytes().length) return EFAULT
    const encode = record.encode
    if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) {
      const { file, data } = resource.virtualFile
      encode(this.filestatWriter(), ptr, syntheticFileStat(file, data.length), FT_FILE)
      return SUCCESS
    }
    let streamType = FT_CHAR
    if (resource.kind === NodeKinds.PIPE) streamType = FT_UNKNOWN
    else if (resource.kind === NodeKinds.SOCKET) streamType = resource.filetype?.() ?? FT_SOCKET
    let node: FileStat | null = null
    // A stream with no inode still has a device number when it is a character device.
    let streamRdev: bigint | undefined
    if (resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY) {
      node = this.opts.fs.stat(resource.handle)
    } else if (resource.kind === NodeKinds.TERMINAL) {
      node = resource.stat?.() ?? null
      streamRdev = DeviceNumber.CONSOLE
    } else if (resource.kind === NodeKinds.DEVICE && resource.device === SyntheticName.NULL) {
      node = this.nullDeviceNode()
    } else if (
      resource.kind === NodeKinds.PIPE &&
      resource.fifo &&
      resource.kernelHandle !== undefined
    ) {
      node = this.opts.fs.stat(resource.kernelHandle)
    }
    encode(this.filestatWriter(), ptr, node, streamType, streamRdev)
    return SUCCESS
  }

  /**
   * The inode of every null device descriptor, however it was opened, inherited or passed. As on
   * Linux, the device has no inode of its own: it is the filesystem's `/dev/null` node when that
   * is a character device numbered 1:3, such as devfs's, so `fd_filestat_get` and
   * `path_filestat_get` agree. With no entry there, or another kind of entry such as a regular
   * file, it is the runtime's own; `path_open` opens the null device whatever the entry is.
   */
  private nullDeviceNode(): FileStat {
    const root = this.state.descriptors.rootPreopen()?.resource
    const directory = root?.kind === NodeKinds.DIRECTORY ? root.handle : this.opts.fs.preopen("/")
    // The name beneath the root directory, looked up as path_filestat_get looks it up.
    const name = NULL_DEVICE_PATH.slice(1)
    const path = resolvePath(this.opts.fs, directory, name, true, wasiRooted(this.state))
    if (typeof path === "number" || path.node === undefined) return nullDeviceStat()
    const node = this.opts.fs.stat(path.node)
    return node.rdev === DeviceNumber.NULL ? node : nullDeviceStat()
  }

  /** Write `record` for a path beneath a directory descriptor. */
  pathFilestat(
    fd: number,
    flags: number,
    ptr: number,
    len: number,
    buf: number,
    record: FilestatRecord,
  ): number {
    return withPathDir(this.state, fd, RIGHT_PATH_FILESTAT_GET, (target) =>
      this.pathFilestatIn(target, flags, ptr, len, buf >>> 0, record),
    )
  }

  private pathFilestatIn(
    { entry, handle }: PathDir,
    flags: number,
    ptr: number,
    len: number,
    buf: number,
    record: FilestatRecord,
  ): number {
    if (buf + record.bytes > this.bytes().length) return EFAULT
    const encode = record.encode
    const name = wasiReadPathname(this.state, ptr, len)
    const follow = followsFinal(lookupFlags(flags), name)
    const path = resolvePath(this.opts.fs, handle, name, follow, wasiRooted(this.state))
    if (typeof path === "number" || path.node === undefined) {
      if (typeof path === "number" && path !== ENOENT) return path
      const missed = resolveMissedPath(this.state, entry, name, follow, handle)
      if (typeof missed === "number") return missed
      // As with Linux's magic links, a followed descriptor name reports the open file's stat.
      if (missed !== undefined && "source" in missed && follow) {
        const source = this.state.descriptors.get(missed.source)
        return source ? this.fdFilestat(source.resource, buf, record) : ENOENT
      }
      // `/dev/null` with no filesystem entry stats as an opened `/dev/null` does.
      if (missed !== undefined && "device" in missed) {
        const device = nullDeviceStat()
        encode(this.filestatWriter(), buf, device, statFiletype(device))
        return SUCCESS
      }
      if (missed === undefined || !("syntheticFile" in missed)) return ENOENT
      return this.syntheticFilestat(missed.syntheticFile, buf, record)
    }
    const node = this.opts.fs.stat(path.node)
    encode(this.filestatWriter(), buf, node, statFiletype(node))
    return SUCCESS
  }

  private syntheticFilestat(file: SyntheticFileName, buf: number, record: FilestatRecord): number {
    const text = syntheticFileText(file, wasiMachineId(this.state))
    if (text === undefined) return ENOENT
    record.encode(this.filestatWriter(), buf, syntheticFileStat(file, text.length), FT_FILE)
    return SUCCESS
  }

  /** Create a directory asking `mode`, or Preview 1's default without one. */
  createDirectory(fd: number, ptr: number, len: number, mode?: number): number {
    return this.pathCall(fd, ptr, len, RIGHT_PATH_CREATE_DIRECTORY, FinalLookup.CREATE, (path) => {
      const result = this.opts.fs.create(path, "directory", false, undefined, mode)
      return typeof result === "number" ? SUCCESS : result.error
    })
  }

  /** `mkfifo`: create a FIFO asking `mode`. The `CREATE` lookup answers an existing entry with
   * `EEXIST`; the filesystem answers a trailing slash on a missing one with `ENOENT`. */
  createFifo(fd: number, ptr: number, len: number, mode: number): number {
    return this.pathCall(fd, ptr, len, RIGHT_PATH_CREATE_FILE, FinalLookup.CREATE, (path) =>
      this.opts.fs.createFifo(path, mode),
    )
  }

  /** `truncate`: see {@link truncatePathIn}. */
  truncatePath(fd: number, ptr: number, len: number, size: bigint): number {
    return withPathDir(this.state, fd, RIGHT_PATH_FILESTAT_SET_SIZE, (target) =>
      truncatePathIn(this.state, target, ptr, len, size),
    )
  }

  /** Write the target of symlink `node` to guest `buf` (at most `capacity` bytes), its length to `used`. */
  private readlinkInto(node: FileHandle, buf: number, capacity: number, used: number): number {
    let target: string
    try {
      target = this.opts.fs.readlink(node)
    } catch (error) {
      if (!(error instanceof FilesystemError)) throw error
      return error.errno
    }
    const output = this.state.memory.range(buf, capacity)
    const result = this.state.memory.range(used, WasiSize.Bytes)
    const count = writePathBytes(target, output)
    new DataView(result.buffer, result.byteOffset, WasiSize.Bytes).setUint32(0, count, true)
    return SUCCESS
  }

  private setTimes(handle: FileHandle, atim: bigint, mtim: bigint, flags: number): number {
    const times = requestedTimes(atim, mtim, flags)
    if (typeof times === "number") return times
    if (times[0] === null && times[1] === null) return SUCCESS
    return this.opts.fs.setTimes(handle, times[0], times[1])
  }

  private writeOut(
    file: Extract<Resource, { kind: "file" }>,
    iovs: number,
    count: number,
    at: number | null,
  ): number {
    if (count === 0) return 0
    const chunks = this.iovecs(iovs, count)
    let empty = true
    for (let i = 0; i < chunks.length; i++) {
      if (chunks[i]!.length !== 0) {
        empty = false
        break
      }
    }
    // libc sends write(..., 0) as one empty vector. A control file can act on it
    // even though there are no bytes to place at EOF on an append descriptor.
    if (empty) return count === 1 && at === null ? this.opts.fs.write(file.handle, chunks) : 0
    if (at !== null) return this.opts.fs.write(file.handle, chunks, at)
    // The kernel chooses append or cursor placement under the acquired description's lock.
    // A guest-side flag read could belong to a slot replaced before WRITE arrives.
    if (this.opts.fs.descriptorControl) return this.opts.fs.write(file.handle, chunks)
    const liveFlags = this.opts.fs.getFileFlags?.(file.handle)
    const isAppend = liveFlags !== undefined ? (liveFlags & FDFLAG_APPEND) !== 0 : file.append
    if (isAppend) {
      const result = this.opts.fs.append(file.handle, chunks)
      return typeof result === "number" ? result : result.written
    }
    return this.opts.fs.write(file.handle, chunks)
  }

  private readIn(
    file: Extract<Resource, { kind: "file" }>,
    chunks: Uint8Array[],
    at: number | null,
  ): number {
    if (at !== null) return this.opts.fs.read(file.handle, chunks, at)
    return this.opts.fs.read(file.handle, chunks)
  }

  descriptorCall<Args extends unknown[]>(
    right: bigint,
    operation: (resource: Resource, ...args: Args) => number,
  ): (fd: number, ...args: Args) => number {
    return (fd, ...args) => this.runDescriptorCall(fd, right, operation, args)
  }

  private runDescriptorCall<Args extends unknown[]>(
    fd: number,
    right: bigint,
    operation: (resource: Resource, ...args: Args) => number,
    args: Args,
  ): number {
    let stale: Descriptor | undefined
    for (;;) {
      const entry = this.descriptors.get(fd)
      if (!entry || entry === stale) return EBADF
      if ((entry.rightsBase & right) !== right) return ENOTCAPABLE
      try {
        return this.descriptors.withGrantRight(entry, right, () =>
          operation(entry.resource, ...args),
        )
      } catch (error) {
        // Only a refused relay acquisition needs a new view. After admission even a
        // blocked transfer keeps its original description until it completes.
        if (!(error instanceof RelaySlotChanged)) throw error
        stale = entry
      }
    }
  }

  private functions() {
    const sizes = (list: Uint8Array[], countPtr: number, sizePtr: number) => {
      const view = this.view()
      view.setUint32(countPtr, list.length, true)
      view.setUint32(
        sizePtr,
        list.reduce((n, a) => n + a.length, 0),
        true,
      )
      return SUCCESS
    }
    const fill = (list: Uint8Array[], ptrs: number, buf: number) => {
      const view = this.view()
      const mem = this.bytes()
      for (let i = 0; i < list.length; i++) {
        const item = list[i]!
        view.setUint32(ptrs + i * GuestPointer.Bytes, buf, true)
        mem.set(item, buf)
        buf += item.length
      }
      return SUCCESS
    }

    const sync = (resource: Resource) =>
      resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY
        ? (this.opts.fs.sync?.(resource.handle) ?? SUCCESS)
        : SUCCESS

    return {
      args_sizes_get: (countPtr: number, sizePtr: number) => sizes(this.args, countPtr, sizePtr),
      args_get: (argv: number, buf: number) => fill(this.args, argv, buf),
      environ_sizes_get: (countPtr: number, sizePtr: number) => sizes(this.env, countPtr, sizePtr),
      environ_get: (environ: number, buf: number) => fill(this.env, environ, buf),

      clock_res_get: (id: number, ptr: number) => {
        if (!isSupportedClock(id)) return EINVAL
        ptr >>>= 0
        if (ptr + 8 > this.bytes().length) return EFAULT
        this.view().setBigUint64(ptr, 1000n, true)
        return SUCCESS
      },
      clock_time_get: (id: number, _precision: bigint, ptr: number) => {
        if (!isSupportedClock(id)) return EINVAL
        ptr >>>= 0
        if (ptr + 8 > this.bytes().length) return EFAULT
        this.view().setBigUint64(ptr, nowNs(id), true)
        return SUCCESS
      },

      fd_advise: this.descriptorCall(RIGHT_FD_ADVISE, () => SUCCESS),
      fd_allocate: this.descriptorCall(
        RIGHT_FD_ALLOCATE,
        (resource, offset: bigint, len: bigint) => {
          if (resource.kind !== NodeKinds.FILE) return EINVAL
          const end = offset + len
          if (
            !isSupportedFileSize(offset) ||
            !isSupportedFileSize(len) ||
            !isSupportedFileSize(end)
          )
            return EFBIG
          return this.opts.fs.resize(resource.handle, end, false)
        },
      ),
      fd_close: (fd: number) => (this.descriptors.close(fd) ? SUCCESS : EBADF),
      fd_datasync: this.descriptorCall(RIGHT_FD_DATASYNC, sync),
      fd_sync: this.descriptorCall(RIGHT_FD_SYNC, sync),
      fd_fdstat_get: (fd: number, ptr: number) => {
        if (fd >>> 0 === WASI_AT_FDCWD) {
          const target = resolvePathDir(this.state, fd)
          if (typeof target === "number") return target
          const view = this.view()
          view.setUint8(ptr + Fdstat.Filetype, FT_DIR)
          view.setUint16(ptr + Fdstat.Flags, 0, true)
          view.setBigUint64(ptr + Fdstat.RightsBase, target.entry.rightsBase, true)
          view.setBigUint64(ptr + Fdstat.RightsInheriting, target.entry.rightsInheriting, true)
          return SUCCESS
        }
        const entry = this.descriptors.get(fd)
        if (!entry) return EBADF
        const view = this.view()
        const resource = entry.resource
        let filetype = FT_FILE
        if (resource.kind === NodeKinds.TERMINAL) filetype = FT_CHAR
        else if (resource.kind === NodeKinds.DEVICE)
          filetype = resource.virtualFile ? FT_FILE : FT_CHAR
        else if (resource.kind === NodeKinds.DIRECTORY) filetype = FT_DIR
        else if (resource.kind === NodeKinds.SOCKET) filetype = resource.filetype?.() ?? FT_SOCKET
        else if (resource.kind === NodeKinds.PIPE) filetype = FT_UNKNOWN
        let fdflags = 0
        if (resource.kind === NodeKinds.FILE) {
          const live = this.opts.fs.getFileFlags?.(resource.handle)
          const base = resource.fdflags ?? 0
          fdflags =
            live !== undefined
              ? (base & ~(FDFLAG_APPEND | FDFLAG_NONBLOCK)) | live
              : (base & ~FDFLAG_APPEND) | (resource.append ? FDFLAG_APPEND : 0)
        } else if (resource.kind === NodeKinds.SOCKET && resource.kernelHandle !== undefined) {
          const live = this.opts.fs.getFileFlags?.(resource.kernelHandle)
          fdflags = live !== undefined ? live & FDFLAG_NONBLOCK : (resource.fdflags ?? 0)
        } else if (resource.kind !== NodeKinds.DIRECTORY) {
          fdflags = resource.fdflags ?? 0
        }
        view.setUint8(ptr + Fdstat.Filetype, filetype)
        view.setUint16(ptr + Fdstat.Flags, fdflags, true)
        view.setBigUint64(ptr + Fdstat.RightsBase, entry.rightsBase, true)
        view.setBigUint64(ptr + Fdstat.RightsInheriting, entry.rightsInheriting, true)
        return SUCCESS
      },
      fd_fdstat_set_flags: this.descriptorCall(
        RIGHT_FD_FDSTAT_SET_FLAGS,
        (resource, flags: number) => {
          const invalidFlags = descriptorFlagError(flags)
          if (invalidFlags) return invalidFlags
          if (resource.kind === NodeKinds.FILE) {
            const err = this.opts.fs.setFileFlags?.(resource.handle, flags)
            if (err) return err
            resource.fdflags = flags
            resource.append = (flags & FDFLAG_APPEND) !== 0
            return SUCCESS
          }
          if (resource.kind === NodeKinds.DIRECTORY) return SUCCESS
          if (resource.kind === NodeKinds.TERMINAL) {
            if (flags & ~(FDFLAG_APPEND | FDFLAG_NONBLOCK)) return ENOTSUP
            if (flags && resource.fdflags === undefined) return ENOTSUP
            if ((flags & FDFLAG_NONBLOCK) !== 0 && (!resource.tryRead || !resource.tryWrite)) {
              return ENOTSUP
            }
            if (resource.fdflags !== undefined) resource.fdflags = flags
            return SUCCESS
          }
          if (flags & ~FDFLAG_NONBLOCK) return ENOTSUP
          // A kernel socket's and a FIFO end's flags are their kernel description's.
          const kernelStatus = resource.kind === NodeKinds.SOCKET || resource.fifo === true
          if (kernelStatus && resource.kernelHandle !== undefined) {
            const err = this.opts.fs.setFileFlags?.(resource.kernelHandle, flags)
            if (err) return err
            if (resource.fdflags !== undefined) resource.fdflags = flags
            return SUCCESS
          }
          if (flags && (resource.fdflags === undefined || !resource.tryRead || !resource.tryWrite))
            return ENOTSUP
          if (resource.fdflags !== undefined) resource.fdflags = flags
          return SUCCESS
        },
      ),
      fd_fdstat_set_rights: (fd: number, base: bigint, inheriting: bigint) =>
        this.descriptors.setRights(fd, BigInt.asUintN(64, base), BigInt.asUintN(64, inheriting)),
      fd_filestat_get: this.descriptorCall(RIGHT_FD_FILESTAT_GET, (resource, ptr: number) =>
        this.fdFilestat(resource, ptr, PREVIEW1_FILESTAT),
      ),
      fd_filestat_set_size: this.descriptorCall(
        RIGHT_FD_FILESTAT_SET_SIZE,
        (resource, size: bigint) => {
          if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) return EACCES
          if (resource.kind !== NodeKinds.FILE) return EINVAL
          if (!isSupportedFileSize(size)) return EFBIG
          return this.opts.fs.resize(resource.handle, size, true)
        },
      ),
      fd_filestat_set_times: this.descriptorCall(
        RIGHT_FD_FILESTAT_SET_TIMES,
        (resource, atim: bigint, mtim: bigint, flags: number) => {
          if (resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY)
            return this.setTimes(resource.handle, atim, mtim, flags)
          return typeof requestedTimes(atim, mtim, flags) === "number" ? EINVAL : SUCCESS
        },
      ),
      // Linux's order (docs/host-abi.md): a negative offset is EINVAL before the descriptor's
      // kind decides. Past the largest file offset a read finds the end and a write is EFBIG.
      fd_pread: this.descriptorCall(
        RIGHT_FD_READ | RIGHT_FD_SEEK,
        (resource, iovs: number, count: number, offset: bigint, nreadPtr: number) => {
          if (offset < 0n) return EINVAL
          if (resource.kind === NodeKinds.DIRECTORY) return EISDIR
          if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) {
            return wasiWriteResult(
              this.state,
              readVirtualFileBytes(
                resource.virtualFile.data,
                this.iovecs(iovs, count),
                Number(offset),
              ),
              nreadPtr,
            )
          }
          if (resource.kind !== NodeKinds.FILE) return ESPIPE
          if (!isSupportedFileSize(offset)) return wasiWriteResult(this.state, 0, nreadPtr)
          return this.runInterruptibleIo(
            () => this.readIn(resource, this.iovecs(iovs, count), Number(offset)),
            nreadPtr,
          )
        },
      ),
      fd_pwrite: this.descriptorCall(
        RIGHT_FD_WRITE | RIGHT_FD_SEEK,
        (resource, iovs: number, count: number, offset: bigint, nwrittenPtr: number) => {
          if (offset < 0n) return EINVAL
          if (resource.kind === NodeKinds.DIRECTORY) return EISDIR
          if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) return EACCES
          if (resource.kind !== NodeKinds.FILE) return ESPIPE
          if (!isSupportedFileSize(offset)) return EFBIG
          return this.runInterruptibleIo(
            () => this.writeOut(resource, iovs, count, Number(offset)),
            nwrittenPtr,
          )
        },
      ),
      fd_prestat_get: (fd: number, ptr: number) => {
        const entry = this.descriptors.get(fd)
        if (!entry || entry.resource.kind !== NodeKinds.DIRECTORY || entry.preopen === undefined)
          return EBADF
        ptr >>>= 0
        const view = this.view()
        if (ptr + Prestat.Bytes > view.byteLength) return EFAULT
        view.setUint8(ptr, 0)
        view.setUint32(ptr + Prestat.DirNameLen, pathByteLength(entry.preopen), true)
        return SUCCESS
      },
      fd_prestat_dir_name: (fd: number, ptr: number, len: number) => {
        const entry = this.descriptors.get(fd)
        if (!entry || entry.resource.kind !== NodeKinds.DIRECTORY || entry.preopen === undefined)
          return EBADF
        ptr >>>= 0
        len = Math.min(len >>> 0, pathByteLength(entry.preopen))
        if (ptr + len > this.bytes().length) return EFAULT
        writePathBytes(entry.preopen, this.state.memory.range(ptr, len))
        return SUCCESS
      },
      fd_read: this.descriptorCall(
        RIGHT_FD_READ,
        (resource, iovs: number, count: number, nreadPtr: number) => {
          if (resource.kind === NodeKinds.DIRECTORY) return EISDIR
          if (resource.kind === NodeKinds.SOCKET) {
            return this.runSocketIo(iovs, count, nreadPtr, (chunks) =>
              (resource.fdflags ?? 0) & FDFLAG_NONBLOCK
                ? (resource.tryRead?.(chunks) ?? -ENOTSUP)
                : resource.read(chunks),
            )
          }
          if (resource.kind === NodeKinds.FILE) {
            return this.runInterruptibleIo(
              () => this.readIn(resource, this.iovecs(iovs, count), null),
              nreadPtr,
            )
          }
          return this.runInterruptibleIo(() => {
            const chunks = this.iovecs(iovs, count)
            return (resource.fdflags ?? 0) & FDFLAG_NONBLOCK
              ? (resource.tryRead?.(chunks) ?? -ENOTSUP)
              : resource.read(chunks)
          }, nreadPtr)
        },
      ),
      fd_readdir: this.descriptorCall(
        RIGHT_FD_READDIR,
        (resource, buf: number, bufLen: number, cookie: bigint, usedPtr: number) => {
          if (resource.kind !== NodeKinds.DIRECTORY) return ENOTDIR
          const mem = this.bytes()
          buf >>>= 0
          bufLen >>>= 0
          usedPtr >>>= 0
          if (buf + bufLen > mem.length || usedPtr + 4 > mem.length) return 21
          const page = this.opts.fs.readdirPage(resource.handle, BigInt.asUintN(64, cookie), bufLen)
          this.state.memory.range(buf, page.length).set(page)
          this.view().setUint32(usedPtr, page.length, true)
          return SUCCESS
        },
      ),
      fd_renumber: (from: number, to: number) =>
        this.descriptors.renumber(from, to) ? SUCCESS : EBADF,
      fd_seek: (fd: number, offset: bigint, whence: number, newOffsetPtr: number) => {
        const entry = this.descriptors.get(fd)
        if (!entry) return EBADF
        // Seeking by 0 from the cursor only reads it: `fd_tell` authorizes it as well as `fd_seek`.
        const right = offset === 0n && whence === 1 ? RIGHT_FD_TELL | RIGHT_FD_SEEK : RIGHT_FD_SEEK
        if (!(entry.rightsBase & right)) return ENOTCAPABLE
        if (entry.resource.kind === NodeKinds.DIRECTORY) return EISDIR
        if (entry.resource.kind === NodeKinds.DEVICE && entry.resource.virtualFile) {
          const next = seekVirtualFile(entry.resource.virtualFile, offset, whence)
          if (typeof next === "number") return -next
          this.view().setBigUint64(newOffsetPtr, next, true)
          return SUCCESS
        }
        if (entry.resource.kind !== NodeKinds.FILE) return ESPIPE
        const mode = SEEK_WHENCE[whence]
        if (!mode) return EINVAL
        const handle = entry.resource.handle
        const pos = this.descriptors.withGrantRights([{ entry, right, anyOf: true }], () =>
          this.opts.fs.seek(handle, offset, mode),
        )
        this.view().setBigUint64(newOffsetPtr, pos, true)
        return SUCCESS
      },
      fd_tell: this.descriptorCall(RIGHT_FD_TELL, (resource, ptr: number) => {
        if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) {
          const offset = tellVirtualFile(resource.virtualFile)
          if (typeof offset === "number") return -offset
          this.view().setBigUint64(ptr, offset, true)
          return SUCCESS
        }
        if (resource.kind !== NodeKinds.FILE) return ESPIPE
        const pos = this.opts.fs.seek(resource.handle, 0n, SeekWhence.Current)
        this.view().setBigUint64(ptr, pos, true)
        return SUCCESS
      }),
      fd_write: this.descriptorCall(
        RIGHT_FD_WRITE,
        (resource, iovs: number, count: number, nwrittenPtr: number) => {
          if (resource.kind === NodeKinds.DIRECTORY) return EISDIR
          if (resource.kind === NodeKinds.FILE) {
            return this.runInterruptibleIo(
              () => this.writeOut(resource, iovs, count, null),
              nwrittenPtr,
            )
          }
          if (resource.kind === NodeKinds.SOCKET) {
            return this.runSocketIo(iovs, count, nwrittenPtr, (chunks) =>
              this.finishStreamWrite(
                resource,
                chunks,
                (resource.fdflags ?? 0) & FDFLAG_NONBLOCK
                  ? (resource.tryWrite?.(chunks) ?? -ENOTSUP)
                  : resource.write(chunks),
              ),
            )
          }
          return this.runInterruptibleIo(() => {
            const chunks = this.iovecs(iovs, count)
            return this.finishStreamWrite(
              resource,
              chunks,
              (resource.fdflags ?? 0) & FDFLAG_NONBLOCK
                ? (resource.tryWrite?.(chunks) ?? -ENOTSUP)
                : resource.write(chunks),
            )
          }, nwrittenPtr)
        },
      ),

      path_create_directory: (fd: number, ptr: number, len: number) =>
        this.createDirectory(fd, ptr, len),
      path_filestat_get: (fd: number, flags: number, ptr: number, len: number, buf: number) =>
        this.pathFilestat(fd, flags, ptr, len, buf, PREVIEW1_FILESTAT),
      path_filestat_set_times: (
        fd: number,
        flags: number,
        ptr: number,
        len: number,
        atim: bigint,
        mtim: bigint,
        fst: number,
      ) => {
        return this.pathCall(
          fd,
          ptr,
          len,
          RIGHT_PATH_FILESTAT_SET_TIMES,
          lookupFlags(flags),
          ({ node }) => (node === undefined ? ENOENT : this.setTimes(node, atim, mtim, fst)),
        )
      },
      path_link: (
        oldFd: number,
        flags: number,
        oldPtr: number,
        oldLen: number,
        newFd: number,
        newPtr: number,
        newLen: number,
      ) => {
        return this.pathPairCall(
          {
            fd: oldFd,
            ptr: oldPtr,
            len: oldLen,
            right: RIGHT_PATH_LINK_SOURCE,
            final: lookupFlags(flags),
          },
          {
            fd: newFd,
            ptr: newPtr,
            len: newLen,
            right: RIGHT_PATH_LINK_TARGET,
            final: FinalLookup.CREATE,
          },
          (from, to) => this.opts.fs.link(from, to),
        )
      },
      path_open: (
        fd: number,
        dirflags: number,
        ptr: number,
        len: number,
        oflags: number,
        rightsBase: bigint,
        rightsInheriting: bigint,
        fdflags: number,
        fdOut: number,
      ) =>
        pathOpen(
          this.state,
          fd,
          dirflags,
          ptr,
          len,
          oflags,
          rightsBase,
          rightsInheriting,
          fdflags,
          fdOut,
        ),
      path_readlink: (
        fd: number,
        ptr: number,
        len: number,
        buf: number,
        capacity: number,
        used: number,
      ) => {
        ptr >>>= 0
        len >>>= 0
        buf >>>= 0
        capacity >>>= 0
        used >>>= 0
        const size = this.bytes().length
        if (ptr + len > size || buf + capacity > size || used + 4 > size) return 21
        // `link/` names what the link points to, so readlink of it fails EINVAL, as on Linux.
        return this.pathCall(fd, ptr, len, RIGHT_PATH_READLINK, FinalLookup.NOFOLLOW, ({ node }) =>
          node === undefined ? ENOENT : this.readlinkInto(node, buf, capacity, used),
        )
      },
      path_remove_directory: (fd: number, ptr: number, len: number) => {
        return this.pathCall(
          fd,
          ptr,
          len,
          RIGHT_PATH_REMOVE_DIRECTORY,
          FinalLookup.STRICT,
          (path) => this.opts.fs.removePath(path, true),
        )
      },
      path_rename: (
        oldFd: number,
        oldPtr: number,
        oldLen: number,
        newFd: number,
        newPtr: number,
        newLen: number,
      ) => {
        return this.pathPairCall(
          {
            fd: oldFd,
            ptr: oldPtr,
            len: oldLen,
            right: RIGHT_PATH_RENAME_SOURCE,
            final: FinalLookup.STRICT,
          },
          {
            fd: newFd,
            ptr: newPtr,
            len: newLen,
            right: RIGHT_PATH_RENAME_TARGET,
            final: FinalLookup.STRICT,
          },
          (from, to) => this.opts.fs.rename(from, to),
        )
      },
      path_symlink: (
        targetPtr: number,
        targetLen: number,
        fd: number,
        ptr: number,
        len: number,
      ) => {
        const target = wasiReadPathname(this.state, targetPtr, targetLen)
        return this.pathCall(fd, ptr, len, RIGHT_PATH_SYMLINK, FinalLookup.CREATE, (path) =>
          this.opts.fs.symlink(path, target),
        )
      },
      path_unlink_file: (fd: number, ptr: number, len: number) => {
        return this.pathCall(fd, ptr, len, RIGHT_PATH_UNLINK_FILE, FinalLookup.STRICT, (path) =>
          this.opts.fs.removePath(path, false),
        )
      },

      poll_oneoff: (inPtr: number, outPtr: number, nsubs: number, neventsPtr: number) =>
        pollOneoff(this.state, inPtr >>> 0, outPtr >>> 0, nsubs >>> 0, neventsPtr >>> 0),

      proc_exit: (code: number) => {
        // Match native process exits; negative i32 values must not alias child-control errors.
        const status = code & 0xff
        this.opts.exiting?.(status)
        this.dropWatches()
        if (this.opts.threaded) {
          this.descriptors.forget()
          throw new WasiExit(status)
        }
        this.releasePosixLocks()
        this.descriptors.dispose()
        throw new WasiExit(status)
      },
      proc_raise: () => ENOSYS,
      random_get: (ptr: number, len: number) => {
        const mem = this.bytes()
        for (let at = 0; at < len; at += 65536) {
          const chunk = new Uint8Array(Math.min(65536, len - at))
          getRandomValues(chunk)
          mem.set(chunk, ptr + at)
        }
        return SUCCESS
      },
      sched_yield: () => SUCCESS,
      sock_accept: (fd: number, flags: number, out: number) =>
        this.socketCall(fd, 0n, (socket) => this.socketAccept(socket, fd >>> 0, flags, out >>> 0)),
      sock_recv: (
        fd: number,
        data: number,
        count: number,
        flags: number,
        out: number,
        ro: number,
      ) =>
        this.socketCall(fd, RIGHT_FD_READ, (socket) => {
          if (flags & ~(Riflags.RECV_PEEK | Riflags.RECV_WAITALL)) return ENOTSUP
          let roflags: number = Roflags.NONE
          const receive = (chunks: readonly Uint8Array[]): number => {
            const received = socket.recv!(chunks, flags)
            if (typeof received === "number") return received
            if (received.truncated) roflags = Roflags.RECV_DATA_TRUNCATED
            return received.count
          }
          return this.runSocketIo(data, count, out, receive, ro, () => roflags)
        }),
      sock_send: (fd: number, siData: number, siLen: number, _flags: number, retPtr: number) => {
        if (fd !== this.opts.hostCallFd)
          return this.socketCall(fd, RIGHT_FD_WRITE, (socket) => {
            if (_flags !== 0) return ENOTSUP
            return this.runSocketIo(siData, siLen, retPtr, (chunks) =>
              this.finishStreamWrite(
                socket,
                chunks,
                (socket.fdflags ?? 0) & FDFLAG_NONBLOCK
                  ? socket.tryWrite!(chunks)
                  : socket.write(chunks),
              ),
            )
          })
        if (!this.hostCall || siLen !== 5) return ENOTSUP
        const view = this.view()
        const at = siData >>> 0
        const words = [0, 1, 2, 3, 4].map((i) => view.getInt32(at + HOST_CALL_WORD_BYTES * i, true))
        const result = this.hostCall(words[0]!, words.slice(1))
        // Reacquire after reentry for hosts without length-tracking wasm views.
        this.view().setInt32(retPtr >>> 0, result, true)
        return SUCCESS
      },
      sock_shutdown: (fd: number, how: number) =>
        this.socketCall(fd, RIGHT_SOCK_SHUTDOWN, (socket) => {
          if (how < 1 || how > 3) return EINVAL
          const result = socket.shutdown!(how)
          return result < 0 ? -result : SUCCESS
        }),
    }
  }
}
