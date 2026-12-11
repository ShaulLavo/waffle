import {
  type DescriptorTable,
  type Descriptor,
  type Resource,
  type VirtualFileState,
} from "../core/descriptors.ts"
import { readVirtualFileBytes, seekVirtualFile, tellVirtualFile } from "../core/devices.ts"
import { EACCES } from "../core/control/errno.ts"
import { SeekWhence } from "../core/seek-whence.ts"
import { VirtualWhence } from "../core/virtual-cursor.ts"
import { FilesystemError, type FileStat } from "../core/filesystem.ts"
import {
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_FD_FILESTAT_GET,
} from "../core/rights.ts"
import {
  type VfsRuntimeClient as FilesystemClient,
  VFS_PAGE_BYTES as PAGE,
  revokeVfsIdentity as revokeFilesystem,
  isVfsIdentityRevoked as isRevoked,
  wakeVfsLaneLost,
  type VfsConnection,
} from "../vfs/runtime-bridge.ts"
import { VfsGuestClient } from "../vfs/transport/guest-client.ts"
import { atomicsLoad, atomicsWaitAsyncFor, objectFreeze } from "../proc/intrinsics.ts"
import {
  ThreadOp,
  type CallKey,
  type GuestSpan,
  type ThreadDescriptorStat,
  type ThreadOperation,
  type ThreadResult,
  ThreadResultKind,
} from "./protocol.ts"
import { NodeKinds } from "../core/node-kinds.js"
import { syntheticFileStat } from "../core/synthetic-files.js"
import { filetype } from "../core/wasi/filestat.ts"
import { FT_CHAR, FT_DIR, FT_FILE, FT_SOCKET, FT_UNKNOWN } from "../core/wasi/preview1-flags.ts"

const filetypes: Readonly<Record<Resource["kind"], number>> = {
  file: FT_FILE,
  directory: FT_DIR,
  pipe: FT_UNKNOWN,
  terminal: FT_CHAR,
  device: FT_CHAR,
  socket: FT_SOCKET,
}
/**
 * A descriptor's Preview 1 filetype, as the main thread reports it: a socket reports its own, so
 * datagram sockets read as `SOCKET_DGRAM`, and a synthetic `/etc` file is a regular file.
 */
function resourceFiletype(resource: Resource): number {
  if (resource.kind === NodeKinds.SOCKET) return resource.filetype?.() ?? filetypes.socket
  if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) return FT_FILE
  return filetypes[resource.kind]
}

const FDFLAG_APPEND = 1
const FDFLAG_NONBLOCK = 4
const MAX_SAFE_OFFSET = BigInt(Number.MAX_SAFE_INTEGER)
function cursorValue(pos: bigint): number | bigint {
  return pos <= MAX_SAFE_OFFSET ? Number(pos) : pos
}
/** A synthetic file's offset, or the WASI errno its cursor returned as a negative number. */
function syntheticCursorResult(pos: bigint | number): ThreadResult {
  if (typeof pos === "number") return { kind: ThreadResultKind.ERROR, errno: -pos }
  return { kind: ThreadResultKind.OK, value: cursorValue(pos) }
}
const VIRTUAL_WHENCE: Readonly<Record<SeekWhence, number>> = {
  [SeekWhence.Set]: VirtualWhence.SET,
  [SeekWhence.Current]: VirtualWhence.CUR,
  [SeekWhence.End]: VirtualWhence.END,
}
function descriptorFlags(resource: Resource, filesystem: FilesystemClient): number {
  if (resource.kind === NodeKinds.DIRECTORY) return 0
  const flags = resource.fdflags ?? 0
  if (resource.kind !== NodeKinds.FILE) return flags
  let live: number | undefined
  try {
    live = filesystem.getFileFlags(resource.handle)
  } catch {
    live = undefined
  }
  if (live !== undefined) return (flags & ~(FDFLAG_APPEND | FDFLAG_NONBLOCK)) | live
  return (flags & ~FDFLAG_APPEND) | (resource.append ? FDFLAG_APPEND : 0)
}

/** The reply for an inode's stat, with the Preview 1 filetype the main writer derives from it. */
function inodeStat(stat: FileStat): ThreadResult {
  const { ino, nlink, size, atime, mtime, ctime } = stat
  return {
    kind: ThreadResultKind.OK,
    value: { inodeType: filetype(stat), ino, nlink, size, atime, mtime, ctime },
  }
}

function descriptorStat(entry: Descriptor, filesystem: FilesystemClient): ThreadDescriptorStat {
  const resource = entry.resource
  return {
    filetype: resourceFiletype(resource),
    flags: descriptorFlags(resource, filesystem),
    rightsBase: entry.rightsBase,
    rightsInheriting: entry.rightsInheriting,
  }
}

interface ServiceSafetyReceipt {
  readonly directory: string
  readonly pid: number
}

type FileResource = Extract<Resource, { kind: "file" }>
interface Operation {
  readonly tid: number
  readonly pin: Descriptor
  readonly request: ThreadOperation
  readonly fdflags: number
  retained: boolean
}

function operationRight(kind: ThreadOperation["kind"]): bigint {
  if (kind === ThreadOp.Read) return RIGHT_FD_READ
  if (kind === ThreadOp.Write) return RIGHT_FD_WRITE
  if (kind === ThreadOp.Tell) return RIGHT_FD_TELL
  if (kind === ThreadOp.Seek) return RIGHT_FD_SEEK
  return RIGHT_FD_FILESTAT_GET
}

/** Internal embedding only. Its owner must drain before the filesystem reap fence. */
/** The remote filesystem calls a thread operation issues on its lane. */
const FsCall = objectFreeze({
  STAT: "stat",
  SEEK: "seek",
  READ: "read",
  WRITE: "write",
  APPEND: "append",
} as const)

export class ThreadService {
  private readonly active = new Set<Promise<ThreadResult>>()
  private readonly operations = new Set<Operation>()
  private readonly busyLanes = new Set<number>()
  private readonly failures: unknown[] = []
  private readonly lanes = new Map<number, number>()
  private readonly threadClients = new Map<
    number,
    { readonly client: VfsGuestClient; readonly sab: SharedArrayBuffer }
  >()
  private readonly tails = new WeakMap<Resource, Promise<unknown>>()
  /** Kernel requests still on a lane; cancellation retires only after each settles. */
  private readonly remote = new Set<Promise<unknown>>()
  private readonly cancelled = Promise.withResolvers<void>()
  private phase: "open" | "draining" = "open"
  private retirement: Promise<void> | undefined
  private safety: Promise<ServiceSafetyReceipt> | undefined
  private receipt: ServiceSafetyReceipt | undefined
  private disposal: { error?: unknown } | undefined

  constructor(
    private readonly options: Readonly<{
      directory: string
      pid: number
      memory: WebAssembly.Memory
      filesystem: FilesystemClient
      descriptors: DescriptorTable
    }>,
  ) {}

  submit(call: CallKey, request: ThreadOperation): Promise<ThreadResult> {
    if (isRevoked(this.options.filesystem.connection)) this.cancelAll()
    if (this.phase !== "open") return Promise.resolve({ kind: ThreadResultKind.ERROR, errno: 11 })
    this.admit(call)
    const tid = call.thread.tid
    const pin = this.options.descriptors.get(request.fd)
    if (!pin) return Promise.resolve({ kind: ThreadResultKind.ERROR, errno: 8 })
    if (request.kind === ThreadOp.FdStat)
      return Promise.resolve({
        kind: ThreadResultKind.OK,
        value: descriptorStat(pin, this.options.filesystem),
      })
    if (request.kind === ThreadOp.Close) {
      try {
        this.options.descriptors.close(request.fd)
      } catch (error) {
        this.failures.push(error)
        throw error
      }
      return Promise.resolve({ kind: ThreadResultKind.OK, value: 0 })
    }
    let copied: ThreadOperation
    try {
      copied = this.copyRequest(request)
    } catch (error) {
      return Promise.resolve(this.ioError(error))
    }
    const releaseHold = this.options.descriptors.holdBinding(pin)
    const operation: Operation = {
      tid,
      pin: { ...pin },
      request: copied,
      fdflags: "fdflags" in pin.resource ? (pin.resource.fdflags ?? 0) : 0,
      retained: false,
    }
    this.operations.add(operation)
    this.busyLanes.add(tid)
    const result = this.run(operation).finally(() => {
      this.busyLanes.delete(tid)
      if (!operation.retained) {
        this.operations.delete(operation)
        releaseHold()
      }
    })
    this.active.add(result)
    void result.then(
      () => this.active.delete(result),
      (error: unknown) => {
        this.failures.push(error)
        this.active.delete(result)
      },
    )
    return result
  }

  attachThreadLane(tid: number, connection: VfsConnection): void {
    this.retireThreadLane(tid)
    const client = new VfsGuestClient({
      laneId: connection.laneId,
      sab: connection.sab,
      doorbellPort: connection.port,
      ownerEpoch: connection.ownerEpoch,
      caller: connection.caller,
      attachGeneration: connection.attachGeneration,
    })
    this.threadClients.set(tid, { client, sab: connection.sab })
  }

  retireThreadLane(tid: number): void {
    const existing = this.threadClients.get(tid)
    if (!existing) return
    this.threadClients.delete(tid)
    wakeVfsLaneLost({ sab: existing.sab })
    existing.client.close()
  }

  cancelAll(): void {
    if (this.phase !== "open") return
    this.phase = "draining"
    revokeFilesystem(this.options.filesystem.connection)
    for (const { client, sab } of this.threadClients.values()) {
      wakeVfsLaneLost({ sab })
      client.notifyOwnerLost()
    }
    this.cancelled.resolve()
    this.retirement = this.retireRemote()
  }

  private async retireRemote(): Promise<void> {
    while (this.remote.size) await Promise.allSettled(Array.from(this.remote))
  }

  async drain(): Promise<void> {
    if (this.phase === "open") throw new Error("thread service admission is not sealed")
    await Promise.allSettled(Array.from(this.active))
    await this.retirement
    if (this.failures.length) throw new AggregateError(this.failures, "thread service drain failed")
  }

  quiesce(): Promise<ServiceSafetyReceipt> {
    return (this.safety ??= this.fence())
  }

  disposeCanonical(
    receipt: ServiceSafetyReceipt,
    canonical: { descriptors: DescriptorTable; dropWatches(): void },
  ): void {
    if (receipt !== this.receipt || canonical.descriptors !== this.options.descriptors)
      throw new Error("foreign or premature thread service safety receipt")
    if (this.disposal) {
      if ("error" in this.disposal) throw this.disposal.error
      return
    }
    this.disposal = {}
    const errors: unknown[] = []
    try {
      canonical.dropWatches()
    } catch (error) {
      errors.push(error)
    }
    try {
      canonical.descriptors.dispose()
    } catch (error) {
      errors.push(error)
    }
    for (const tid of Array.from(this.threadClients.keys())) {
      this.retireThreadLane(tid)
    }
    if (!errors.length) return
    const error = new AggregateError(errors, "thread canonical disposal failed")
    this.disposal.error = error
    throw error
  }

  private async fence(): Promise<ServiceSafetyReceipt> {
    this.cancelAll()
    await this.drain()
    return (this.receipt = Object.freeze({
      directory: this.options.directory,
      pid: this.options.pid,
    }))
  }

  private admit({ thread, sequence }: CallKey): void {
    if (this.busyLanes.has(thread.tid)) throw new Error("thread lane already has a pending call")
    if (thread.directory !== this.options.directory || thread.pid !== this.options.pid)
      throw new Error("foreign thread service call")
    if (
      !Number.isSafeInteger(thread.tid) ||
      thread.tid < 0 ||
      !Number.isSafeInteger(sequence) ||
      sequence <= (this.lanes.get(thread.tid) ?? 0)
    )
      throw new Error("stale thread service call")
    this.lanes.set(thread.tid, sequence)
  }

  private copyRequest(request: ThreadOperation): ThreadOperation {
    if (request.kind !== ThreadOp.Read && request.kind !== ThreadOp.Write) return { ...request }
    const spans = request.spans.map(({ address, length }) => {
      this.span({ address, length })
      return { address, length }
    })
    if (request.position !== undefined) this.position(request.position)
    return { ...request, spans }
  }

  private async run(operation: Operation): Promise<ThreadResult> {
    try {
      this.live()
      this.rights(operation)
      if (operation.request.kind === ThreadOp.Stat) return await this.stat(operation)
      const resource = operation.pin.resource
      if (resource.kind === NodeKinds.DEVICE && resource.virtualFile)
        return await this.syntheticFile(operation, resource.virtualFile)
      if (resource.kind !== NodeKinds.FILE) return await this.stream(operation)
      if (
        operation.request.kind === ThreadOp.Write &&
        operation.request.spans.every((span) => span.length === 0)
      )
        return { kind: ThreadResultKind.OK, value: 0 }
      if ("position" in operation.request && operation.request.position !== undefined)
        return await this.file(operation, resource, operation.request.position)
      const previous = this.tails.get(resource)
      const result = this.sequential(operation, resource, previous)
      this.tails.set(resource, result)
      return await result
    } catch (error) {
      // A failed remote retirement retains pins for the aggregate cleanup owner.
      if (this.phase !== "open") await this.retire(operation)
      return this.ioError(error)
    }
  }

  private async sequential(
    operation: Operation,
    resource: FileResource,
    previous?: Promise<unknown>,
  ) {
    await Promise.race([previous?.catch(() => {}), this.cancelled.promise])
    this.live()
    return await this.file(operation, resource, undefined)
  }

  private async file(
    operation: Operation,
    resource: FileResource,
    position: number | undefined,
  ): Promise<ThreadResult> {
    this.live()
    const request = operation.request
    if (request.kind === ThreadOp.Tell) {
      const pos: bigint = await this.request(operation, FsCall.SEEK, [
        resource.handle,
        0n,
        "current",
      ])
      this.live()
      return { kind: ThreadResultKind.OK, value: cursorValue(pos) }
    }
    if (request.kind === ThreadOp.Seek) {
      const next: bigint = await this.request(operation, FsCall.SEEK, [
        resource.handle,
        BigInt(request.offset),
        request.whence,
      ])
      this.live()
      return { kind: ThreadResultKind.OK, value: cursorValue(next) }
    }
    if (request.kind !== ThreadOp.Read && request.kind !== ThreadOp.Write)
      throw new FilesystemError(58)
    const count = Math.min(
      PAGE,
      request.spans.reduce((total, span) => total + span.length, 0),
    )
    if (request.kind === ThreadOp.Read) {
      const bytes: Uint8Array = await this.request(operation, FsCall.READ, [
        resource.handle,
        count,
        position,
      ])
      this.live()
      this.scatter(request.spans, bytes)
      return { kind: ThreadResultKind.OK, value: bytes.length }
    }
    const data = this.gather(request.spans, count)
    const written: number = await this.request(
      operation,
      FsCall.WRITE,
      [resource.handle, position],
      data,
    )
    this.live()
    return { kind: ThreadResultKind.OK, value: written }
  }

  private async request(operation: Operation, name: string, args: unknown[], data?: Uint8Array) {
    this.live()
    try {
      const pending = this.remoteCall(operation, name, args, data)
      this.remote.add(pending)
      let value: any
      try {
        value = await pending
      } finally {
        this.remote.delete(pending)
      }
      return value
    } catch (error) {
      if (!isRevoked(this.options.filesystem.connection)) throw error
      // Revocation fences the lane; its in-flight call surfaces as a cancellation.
      this.cancelAll()
      if (error instanceof FilesystemError) throw error
      throw new FilesystemError(11)
    }
  }

  private remoteCall(
    operation: Operation,
    name: string,
    args: unknown[],
    data?: Uint8Array,
  ): Promise<any> {
    const fs = this.options.filesystem
    const client = this.threadClients.get(operation.tid)?.client
    const bytes = data ?? new Uint8Array(0)
    if (name === FsCall.STAT) return fs.statAsync(args[0] as number, client)
    if (name === FsCall.SEEK)
      return fs.seekAsync(
        args[0] as number,
        args[1] as bigint,
        args[2] as "set" | "current" | "end",
        client,
      )
    if (name === FsCall.READ)
      return fs.readAsync(
        args[0] as number,
        args[1] as number,
        args[2] as number | undefined,
        client,
      )
    if (name === FsCall.WRITE)
      return fs.writeAsync(args[0] as number, bytes, args[1] as number | undefined, client)
    if (name === FsCall.APPEND) return fs.appendAsync(args[0] as number, bytes, client)
    return Promise.reject(new FilesystemError(58, `Unsupported thread op: ${name}`))
  }

  /** An inode's stat, or the Preview 1 filetype of a stream with none, as the main writer reports. */
  private async stat(operation: Operation): Promise<ThreadResult> {
    const resource = operation.pin.resource
    if (resource.kind === NodeKinds.DEVICE && resource.virtualFile) {
      const { file, data } = resource.virtualFile
      return inodeStat(syntheticFileStat(file, data.length))
    }
    if (resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY)
      return { kind: ThreadResultKind.OK, value: { stream: resourceFiletype(resource) } }
    const stat: FileStat = await this.request(operation, FsCall.STAT, [resource.handle])
    this.live()
    return inodeStat(stat)
  }

  /**
   * A synthetic `/etc` file through the cursor its open description shares with the main thread,
   * as the main thread's `fd_seek`, `fd_tell`, `fd_pread` and `fd_pwrite` use it.
   */
  private async syntheticFile(
    operation: Operation,
    state: VirtualFileState,
  ): Promise<ThreadResult> {
    const request = operation.request
    if (request.kind === ThreadOp.Tell) return syntheticCursorResult(tellVirtualFile(state))
    if (request.kind === ThreadOp.Seek)
      return syntheticCursorResult(
        seekVirtualFile(state, BigInt(request.offset), VIRTUAL_WHENCE[request.whence]),
      )
    if (request.kind === ThreadOp.Write && request.position !== undefined)
      throw new FilesystemError(EACCES)
    if (request.kind !== ThreadOp.Read || request.position === undefined)
      return await this.stream(operation)
    const chunks = request.spans.map((span) => this.span(span))
    return {
      kind: ThreadResultKind.OK,
      value: readVirtualFileBytes(state.data, chunks, request.position),
    }
  }

  private async stream(operation: Operation): Promise<ThreadResult> {
    const resource = operation.pin.resource
    const request = operation.request
    if (resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY)
      throw new FilesystemError(58)
    if (request.kind !== ThreadOp.Read && request.kind !== ThreadOp.Write)
      throw new FilesystemError(58)
    if (request.position !== undefined) throw new FilesystemError(70)
    const attempt = request.kind === ThreadOp.Read ? resource.tryRead : resource.tryWrite
    if (!attempt) throw new FilesystemError(58)
    for (;;) {
      this.live()
      const observed = resource.notification ? atomicsLoad(resource.notification, 0) : 0
      const chunks = request.spans.map((span) => this.span(span))
      const result = attempt.call(resource, chunks)
      if (result !== -6 || (operation.fdflags & 4) !== 0)
        return result < 0
          ? { kind: ThreadResultKind.ERROR, errno: -result }
          : { kind: ThreadResultKind.OK, value: result }
      if (!resource.notification) throw new FilesystemError(58)
      await this.wait(resource.notification, observed)
    }
  }

  private async wait(word: Int32Array, observed: number): Promise<void> {
    const waiting = atomicsWaitAsyncFor(word, 0, observed, 10)
    if (waiting.async) await waiting.value
    else await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }

  private rights({ pin, request }: Operation): void {
    const right = operationRight(request.kind)
    if ((pin.rightsBase & right) !== right) throw new FilesystemError(76)
    if (
      "position" in request &&
      request.position !== undefined &&
      !(pin.rightsBase & RIGHT_FD_SEEK)
    )
      throw new FilesystemError(76)
  }

  private span({ address, length }: GuestSpan): Uint8Array {
    const buffer = this.options.memory.buffer
    if (
      !Number.isSafeInteger(address) ||
      address < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      address > buffer.byteLength - length
    )
      throw new FilesystemError(21)
    return new Uint8Array(buffer, address, length)
  }

  private position(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) throw new FilesystemError(28)
  }

  private gather(spans: readonly GuestSpan[], count: number): Uint8Array {
    const bytes = new Uint8Array(count)
    let at = 0
    for (const span of spans) {
      const part = this.span(span).subarray(0, count - at)
      bytes.set(part, at)
      at += part.length
      if (at === count) break
    }
    return bytes
  }

  private scatter(spans: readonly GuestSpan[], bytes: Uint8Array): void {
    let at = 0
    for (const span of spans) {
      const target = this.span(span)
      const part = bytes.subarray(at, at + target.length)
      target.set(part)
      at += part.length
      if (at === bytes.length) break
    }
  }

  private async retire(operation: Operation): Promise<void> {
    try {
      await this.retirement
    } catch (error) {
      operation.retained = true
      throw error
    }
  }

  private live(): void {
    if (isRevoked(this.options.filesystem.connection)) this.cancelAll()
    if (this.phase !== "open") throw new FilesystemError(11)
  }

  private ioError(error: unknown): ThreadResult {
    if (error instanceof FilesystemError)
      return { kind: ThreadResultKind.ERROR, errno: error.errno }
    throw error
  }
}
