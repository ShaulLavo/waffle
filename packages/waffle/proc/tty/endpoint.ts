import type { Readiness, Stream } from "../../core/descriptors.js"
import {
  DeviceNumber,
  ptsDeviceNumber,
  ReservedDevice,
  TtyDeviceKind,
  type FileStat,
  type KernelEndpoint,
} from "../../core/filesystem.js"
import { SlotKind } from "../../core/slot-kind.js"
import { FDFLAG_NONBLOCK } from "../../core/fd-flags.js"
import { E2BIG, EBADF, EINVAL, EIO } from "../../core/control/errno.ts"
import { ProcessError } from "../../core/control/errors.ts"
import { allocateSharedControl } from "../../memory/control.ts"
import {
  atomicsLoad,
  atomicsStore,
  DataViewConstructor,
  dataViewGetUint32,
  dataViewSetUint32,
  Int32ArrayConstructor,
  isInstance,
  isSharedArrayBuffer,
  objectFreeze,
  sharedArrayBufferByteLength,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayByteOffset,
  typedArraySet,
  typedArraySubarray,
  Uint8ArrayConstructor,
} from "../intrinsics.ts"
import { type TtyTableView, TtyIoctl, TtyOpenFlag, TtyRole } from "./table.js"
import { NodeKinds } from "../../core/node-kinds.js"

const TTY_FRAME_VERSION = 1
const TTY_FRAME_MAX_BYTES = 65_536
const TTY_WRITE_HEADER_BYTES = 11
/** Maximum payload bytes per single owner-lane TTY write frame (frame cap minus 11-byte header). */
export const TTY_WRITE_MAX_BYTES = TTY_FRAME_MAX_BYTES - TTY_WRITE_HEADER_BYTES
const DEVFS_PTMX_INO = 5
const DEVFS_TTY_INO = 7
/** The fdflags buffer is a single Int32 cell. */
const FDFLAGS_BYTES = Int32ArrayConstructor.BYTES_PER_ELEMENT

/** Role word of an owner-lane TTY endpoint: `CONTROLLING` is a slave opened via `/dev/tty`. Only
 * the spawn codec carries `HOST_TERMINAL_SLAVE`; an endpoint reply never does. */
export const TtyRoleWord = objectFreeze({
  MASTER: 0,
  SLAVE: 1,
  CONTROLLING: 3,
  HOST_TERMINAL_SLAVE: 5,
} as const)

export const TtyOwnerRequestKind = objectFreeze({
  TTY_OPENPT: 7,
  TTY_OPEN_PEER: 8,
  TTY_READ: 9,
  TTY_WRITE: 10,
  TTY_IOCTL: 11,
  TTY_CLOSE: 12,
  TTY_OPEN_SLAVE: 13,
  TTY_OPEN_CTTY: 14,
  /** Describe an endpoint the caller's process holds, for a lane that adopted its descriptor. */
  TTY_DESCRIBE: 15,
} as const)

function isInt(value: unknown): value is number {
  return typeof value === "number" && value % 1 === 0
}

function badTtyFrame(): ProcessError {
  return new ProcessError(EINVAL, "malformed TTY request")
}

function checkedPositiveU32(value: number): number {
  if (!isInt(value) || value <= 0 || value > 0xffffffff) throw badTtyFrame()
  return value
}

function checkedNonNegativeU32(value: number): number {
  if (!isInt(value) || value < 0 || value > 0xffffffff) throw badTtyFrame()
  return value
}

function allocTtyFrame(kind: number, bodyLen: number): { bytes: Uint8Array; view: DataView } {
  const total = 2 + bodyLen
  if (total > TTY_FRAME_MAX_BYTES) throw new ProcessError(E2BIG, "TTY request is too large")
  const bytes = new Uint8ArrayConstructor(total)
  bytes[0] = TTY_FRAME_VERSION
  bytes[1] = kind
  return { bytes, view: new DataViewConstructor(typedArrayBuffer(bytes)) }
}

/** Encode a TTY openpt request frame. */
export function encodeOwnerTtyOpenpt(flags: number): Uint8Array {
  const { bytes, view } = allocTtyFrame(TtyOwnerRequestKind.TTY_OPENPT, 4)
  dataViewSetUint32(view, 2, checkedNonNegativeU32(flags), true)
  return bytes
}

/** Encode a TTY open-peer request frame. */
export function encodeOwnerTtyOpenPeer(masterEndpointId: number, flags: number): Uint8Array {
  const { bytes, view } = allocTtyFrame(TtyOwnerRequestKind.TTY_OPEN_PEER, 8)
  dataViewSetUint32(view, 2, checkedPositiveU32(masterEndpointId), true)
  dataViewSetUint32(view, 6, checkedNonNegativeU32(flags), true)
  return bytes
}

/** Encode a TTY open-slave-by-slot request frame (backing `/dev/pts/N`). */
export function encodeOwnerTtyOpenSlave(
  slot: number,
  generation: number,
  flags: number,
): Uint8Array {
  const { bytes, view } = allocTtyFrame(TtyOwnerRequestKind.TTY_OPEN_SLAVE, 12)
  dataViewSetUint32(view, 2, checkedNonNegativeU32(slot), true)
  dataViewSetUint32(view, 6, checkedPositiveU32(generation), true)
  dataViewSetUint32(view, 10, checkedNonNegativeU32(flags), true)
  return bytes
}

/** Encode a TTY open-controlling-terminal request frame (backing `/dev/tty`). */
export function encodeOwnerTtyOpenCtty(flags: number): Uint8Array {
  const { bytes, view } = allocTtyFrame(TtyOwnerRequestKind.TTY_OPEN_CTTY, 4)
  dataViewSetUint32(view, 2, checkedNonNegativeU32(flags), true)
  return bytes
}

/** Encode a TTY read request frame. */
export function encodeOwnerTtyRead(
  endpointId: number,
  maxBytes: number,
  nonBlock: boolean,
  sigttinSuppressed = false,
  sigttinHandled = false,
): Uint8Array {
  const { bytes, view } = allocTtyFrame(TtyOwnerRequestKind.TTY_READ, 9)
  dataViewSetUint32(view, 2, checkedPositiveU32(endpointId), true)
  dataViewSetUint32(view, 6, checkedNonNegativeU32(maxBytes), true)
  bytes[10] = (nonBlock ? 1 : 0) | (sigttinSuppressed ? 2 : 0) | (sigttinHandled ? 4 : 0)
  return bytes
}

/** Encode a TTY write request frame. */
export function encodeOwnerTtyWrite(
  endpointId: number,
  payload: Uint8Array,
  nonBlock: boolean,
  sigttouSuppressed = false,
  sigttouHandled = false,
): Uint8Array {
  const count = typedArrayByteLength(payload)
  const { bytes, view } = allocTtyFrame(TtyOwnerRequestKind.TTY_WRITE, 9 + count)
  dataViewSetUint32(view, 2, checkedPositiveU32(endpointId), true)
  bytes[6] = (nonBlock ? 1 : 0) | (sigttouSuppressed ? 2 : 0) | (sigttouHandled ? 4 : 0)
  dataViewSetUint32(view, 7, count, true)
  typedArraySet(new Uint8ArrayConstructor(typedArrayBuffer(bytes), 11, count), payload)
  return bytes
}

/** Encode a TTY ioctl request frame. */
export function encodeOwnerTtyIoctl(
  endpointId: number,
  request: number,
  argInt: number,
  payload: Uint8Array,
  sigttouSuppressed = false,
  sigttouHandled = false,
): Uint8Array {
  if (!isInt(request) || !isInt(argInt)) throw badTtyFrame()
  const count = typedArrayByteLength(payload)
  const { bytes, view } = allocTtyFrame(TtyOwnerRequestKind.TTY_IOCTL, 17 + count)
  dataViewSetUint32(view, 2, checkedPositiveU32(endpointId), true)
  dataViewSetUint32(view, 6, request >>> 0, true)
  dataViewSetUint32(view, 10, (argInt | 0) >>> 0, true)
  bytes[14] = (sigttouSuppressed ? 1 : 0) | (sigttouHandled ? 2 : 0)
  dataViewSetUint32(view, 15, count, true)
  typedArraySet(new Uint8ArrayConstructor(typedArrayBuffer(bytes), 19, count), payload)
  return bytes
}

/** Encode a TTY close request frame. */
export function encodeOwnerTtyClose(endpointId: number): Uint8Array {
  const { bytes, view } = allocTtyFrame(TtyOwnerRequestKind.TTY_CLOSE, 4)
  dataViewSetUint32(view, 2, checkedPositiveU32(endpointId), true)
  return bytes
}

/** Encode a TTY describe request frame. */
function encodeOwnerTtyDescribe(endpointId: number): Uint8Array {
  const { bytes, view } = allocTtyFrame(TtyOwnerRequestKind.TTY_DESCRIBE, 4)
  dataViewSetUint32(view, 2, checkedPositiveU32(endpointId), true)
  return bytes
}

/** A terminal endpoint's kernel slot, without a hold. */
function terminalSlot(endpointId: number, role: TtyRole, viaCtty: boolean): KernelEndpoint {
  return {
    slotKind: SlotKind.TTY,
    endpointId,
    secondary: role === TtyRole.SLAVE,
    ...(viaCtty ? { viaCtty: true } : {}),
  }
}

/** Transport operations backing a guest `TtyEndpoint` proxy (either owner lane or direct local). */
export interface TtyEndpointTransport {
  readonly table: TtyTableView
  read(endpointId: number, maxBytes: number, nonBlock: boolean): OwnerTtyRequestReply
  write(endpointId: number, bytes: Uint8Array, nonBlock: boolean): number
  ioctl(
    endpointId: number,
    request: number,
    argInt: number,
    payload: Uint8Array,
  ): OwnerTtyRequestReply
  close(endpointId: number): void
  allocateFdflags?(flags: number): SharedArrayBuffer
  /** True when the ProcessOwner already wakes `wake` on every TTY slot readiness change. */
  isCoveredWake?(wake: Int32Array): boolean
  wrapEndpoint(
    info: DecodedTtyEndpoint,
    flags: number,
    fdflagsBuffer?: SharedArrayBuffer,
  ): TtyEndpoint
}

const EMPTY_UINT8 = new Uint8ArrayConstructor(0)

function checkedFdflagsBuffer(buffer: SharedArrayBuffer): Int32Array {
  if (!isSharedArrayBuffer(buffer) || sharedArrayBufferByteLength(buffer) !== FDFLAGS_BYTES)
    throw new TypeError("invalid tty fdflags buffer")
  return new Int32ArrayConstructor(buffer, 0, 1)
}

export function allocateTtyFdflags(
  initial = 0,
  allocateShared?: (bytes: number) => SharedArrayBuffer,
): SharedArrayBuffer {
  const buffer = allocateShared
    ? allocateShared(FDFLAGS_BYTES)
    : allocateSharedControl(FDFLAGS_BYTES)
  atomicsStore(new Int32ArrayConstructor(buffer, 0, 1), 0, initial | 0)
  return buffer
}

function totalChunkBytes(chunks: readonly Uint8Array[]): number {
  let total = 0
  for (let i = 0; i < chunks.length; i++) total += typedArrayByteLength(chunks[i]!)
  return total
}

function flattenChunks(chunks: readonly Uint8Array[], maxBytes: number): Uint8Array {
  if (chunks.length === 1 && typedArrayByteLength(chunks[0]!) <= maxBytes) return chunks[0]!
  let total = 0
  for (let i = 0; i < chunks.length; i++) {
    total += typedArrayByteLength(chunks[i]!)
    if (total >= maxBytes) {
      total = maxBytes
      break
    }
  }
  const out = new Uint8ArrayConstructor(total)
  let offset = 0
  for (let i = 0; i < chunks.length && offset < total; i++) {
    const chunk = chunks[i]!
    const len = typedArrayByteLength(chunk)
    const take = len < total - offset ? len : total - offset
    typedArraySet(out, take === len ? chunk : typedArraySubarray(chunk, 0, take), offset)
    offset += take
  }
  return out
}

function scatterIntoChunks(src: Uint8Array, chunks: readonly Uint8Array[]): number {
  const total = typedArrayByteLength(src)
  let offset = 0
  for (let i = 0; i < chunks.length && offset < total; i++) {
    const dst = chunks[i]!
    const len = typedArrayByteLength(dst)
    const take = len < total - offset ? len : total - offset
    typedArraySet(dst, typedArraySubarray(src, offset, offset + take), 0)
    offset += take
  }
  return offset
}

/**
 * Guest-side TTY descriptor proxy implementing `Stream`.
 * Holds only `(slot, generation, endpointId, role)`, a shared 4-byte open-description `fdflags`
 * cell (coherent across dup/spawn/exec aliases), and a read-only `TtyTableView`.
 */
export class TtyEndpoint implements Stream {
  readonly kind = "terminal" as const
  readonly notification: Int32Array
  readonly fdflagsBuffer: SharedArrayBuffer
  /** The endpoint's kernel slot; a relayed view's carries no hold to hand over (`relayedView`). */
  private slotEndpoint: KernelEndpoint
  private readonly fdflagsCell: Int32Array
  private closed = false
  /**
   * This realm's close releases no hold: the kernel keeps the endpoint's hold for the process
   * (`kernelEndpoint.hold`), or the endpoint is a view of one another lane holds (`relayedView`).
   */
  private holdsNothing = false

  constructor(
    readonly slot: number,
    readonly generation: number,
    readonly endpointId: number,
    readonly role: TtyRole,
    private readonly transport: TtyEndpointTransport,
    fdflagsBuffer?: SharedArrayBuffer,
    initialFdflags = 0,
    readonly viaCtty = false,
  ) {
    this.notification = transport.table.notificationCell(slot, role)
    this.fdflagsBuffer = fdflagsBuffer ?? allocateTtyFdflags(initialFdflags)
    this.fdflagsCell = checkedFdflagsBuffer(this.fdflagsBuffer)
    this.slotEndpoint = {
      ...terminalSlot(endpointId, role, viaCtty),
      hold: () => this.handHold(),
    }
  }

  get kernelEndpoint(): KernelEndpoint {
    return this.slotEndpoint
  }

  get fdflags(): number {
    return atomicsLoad(this.fdflagsCell, 0)
  }

  set fdflags(value: number) {
    atomicsStore(this.fdflagsCell, 0, value | 0)
  }

  get live(): boolean {
    if (this.closed) return false
    const snap = this.transport.table.readSlot(this.slot)
    return snap.live && snap.generation === this.generation
  }

  readiness(): Readiness {
    if (this.closed) return { readable: true, writable: false, hangup: true, nbytes: 0 }
    return this.transport.table.readiness(this.slot, this.generation, this.role)
  }

  stat(): FileStat {
    const timeNs = this.transport.table.bootTimeNs
    if (this.role === TtyRole.MASTER) {
      return {
        kind: NodeKinds.FILE,
        dev: ReservedDevice.DEVFS,
        ino: DEVFS_PTMX_INO,
        ino64: BigInt(DEVFS_PTMX_INO),
        nlink: 1,
        size: 0,
        atime: timeNs,
        mtime: timeNs,
        ctime: timeNs,
        mode: 0o666,
        uid: 0,
        gid: 0,
        ttyDevice: { kind: TtyDeviceKind.PTMX },
        rdev: DeviceNumber.PTMX,
      }
    }
    if (this.viaCtty) {
      return {
        kind: NodeKinds.FILE,
        dev: ReservedDevice.DEVFS,
        ino: DEVFS_TTY_INO,
        ino64: BigInt(DEVFS_TTY_INO),
        nlink: 1,
        size: 0,
        atime: timeNs,
        mtime: timeNs,
        ctime: timeNs,
        mode: 0o666,
        uid: 0,
        gid: 0,
        ttyDevice: { kind: TtyDeviceKind.TTY },
        rdev: DeviceNumber.TTY,
      }
    }
    const snap = this.transport.table.readSlot(this.slot)
    const matched = snap.live && snap.generation === this.generation
    const ino64 = (BigInt(this.generation) << 32n) | BigInt(this.slot)
    return {
      kind: NodeKinds.FILE,
      dev: ReservedDevice.DEVFS,
      ino: Number(ino64),
      ino64,
      nlink: 1,
      size: 0,
      atime: timeNs,
      mtime: timeNs,
      ctime: timeNs,
      mode: matched ? snap.mode : 0o620,
      uid: matched ? snap.uid : 0,
      gid: matched ? snap.gid : 0,
      ttyDevice: { kind: TtyDeviceKind.PTS, slot: this.slot, generation: this.generation },
      rdev: ptsDeviceNumber(this.slot),
    }
  }

  acquireControllingTty(): void {
    if (this.role !== TtyRole.SLAVE || this.closed) return
    this.ioctl(TtyIoctl.TIOCSCTTY, 0)
  }

  read(chunks: readonly Uint8Array[]): number {
    return this.performRead(chunks, (this.fdflags & FDFLAG_NONBLOCK) !== 0)
  }

  tryRead(chunks: readonly Uint8Array[]): number {
    return this.performRead(chunks, true)
  }

  write(chunks: readonly Uint8Array[]): number {
    return this.performWrite(chunks, (this.fdflags & FDFLAG_NONBLOCK) !== 0)
  }

  tryWrite(chunks: readonly Uint8Array[]): number {
    return this.performWrite(chunks, true)
  }

  ioctl(request: number, argInt = 0, payload: Uint8Array = EMPTY_UINT8): OwnerTtyRequestReply {
    if (this.closed) return { result: -EBADF, payload: EMPTY_UINT8 }
    try {
      return this.transport.ioctl(this.endpointId, request, argInt, payload)
    } catch (error) {
      if (isInstance(error, ProcessError)) return { result: -error.errno, payload: EMPTY_UINT8 }
      throw error
    }
  }

  allocatePeerFdflags(flags: number): SharedArrayBuffer {
    const initial = (flags & TtyOpenFlag.NONBLOCK) !== 0 ? FDFLAG_NONBLOCK : 0
    return this.transport.allocateFdflags
      ? this.transport.allocateFdflags(flags)
      : allocateTtyFdflags(initial)
  }

  wrapPeer(
    info: DecodedTtyEndpoint,
    flags: number,
    fdflagsBuffer?: SharedArrayBuffer,
  ): TtyEndpoint {
    return this.transport.wrapEndpoint(info, flags, fdflagsBuffer)
  }

  closePeer(endpointId: number): void {
    this.transport.close(endpointId)
  }

  /** Mark closed locally without publishing `TTY_CLOSE`: the owner already released child holds. */
  discardForkChild(): void {
    this.closed = true
  }

  /**
   * Make this endpoint a view of one another lane of the process holds: it reaches the endpoint
   * through the process's hold, and its close releases nothing. The process's last slot of the
   * endpoint decides when the hold goes, in whichever lane closes it.
   */
  relayedView(): this {
    this.holdsNothing = true
    // The process holds the endpoint once, through the lane that installed it: a view installed
    // as a new slot must not hand the kernel a second hold.
    this.slotEndpoint = terminalSlot(this.endpointId, this.role, this.viaCtty)
    return this
  }

  registerWake(wake: Int32Array): (() => void) | undefined {
    return this.transport.isCoveredWake?.(wake) ? () => {} : undefined
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (!this.holdsNothing) this.transport.close(this.endpointId)
  }

  /**
   * The kernel keeps this endpoint's hold for the process now: `close` no longer releases it, and
   * the returned function does, once, when the kernel says the closing lane releases it.
   */
  private handHold(): () => void {
    this.holdsNothing = true
    let released = false
    return () => {
      if (released) return
      released = true
      this.transport.close(this.endpointId)
    }
  }

  private performRead(chunks: readonly Uint8Array[], nonBlock: boolean): number {
    if (this.closed) return -EBADF
    const want = totalChunkBytes(chunks)
    const maxBytes = want > 65_536 ? 65_536 : want
    let reply: OwnerTtyRequestReply
    try {
      reply = this.transport.read(this.endpointId, maxBytes, nonBlock)
    } catch (error) {
      if (isInstance(error, ProcessError)) return -error.errno
      throw error
    }
    if (reply.result <= 0) return reply.result
    return scatterIntoChunks(reply.payload, chunks)
  }

  private performWrite(chunks: readonly Uint8Array[], nonBlock: boolean): number {
    if (this.closed) return -EBADF
    const want = totalChunkBytes(chunks)
    if (want === 0) return 0
    const flat = flattenChunks(chunks, TTY_WRITE_MAX_BYTES)
    try {
      return this.transport.write(this.endpointId, flat, nonBlock)
    } catch (error) {
      if (isInstance(error, ProcessError)) return -error.errno
      throw error
    }
  }
}

export interface DecodedTtyEndpoint {
  readonly slot: number
  readonly generation: number
  readonly endpointId: number
  readonly role: TtyRole
  readonly viaCtty?: boolean
}

export function decodeTtyEndpointReply(payload: Uint8Array): DecodedTtyEndpoint {
  if (typedArrayByteLength(payload) < 16)
    throw new ProcessError(EIO, "malformed TTY endpoint reply")
  const view = new DataViewConstructor(typedArrayBuffer(payload), typedArrayByteOffset(payload), 16)
  const slot = dataViewGetUint32(view, 0, true)
  const generation = dataViewGetUint32(view, 4, true)
  const endpointId = dataViewGetUint32(view, 8, true)
  const roleWord = dataViewGetUint32(view, 12, true)
  if (
    roleWord !== TtyRoleWord.MASTER &&
    roleWord !== TtyRoleWord.SLAVE &&
    roleWord !== TtyRoleWord.CONTROLLING
  )
    throw new ProcessError(EINVAL, "invalid TTY role reply")
  return {
    slot,
    generation,
    endpointId,
    role: roleWord === TtyRoleWord.MASTER ? TtyRole.MASTER : TtyRole.SLAVE,
    ...(roleWord === TtyRoleWord.CONTROLLING ? { viaCtty: true } : {}),
  }
}

export interface OwnerTtyRequestReply {
  readonly result: number
  readonly payload: Uint8Array
}

export type OwnerTtyRunner = (body: Uint8Array, interruptible: boolean) => OwnerTtyRequestReply

function openWrappedEndpoint(
  transport: TtyEndpointTransport,
  run: OwnerTtyRunner,
  frame: Uint8Array,
  flags: number,
  checked: (reply: OwnerTtyRequestReply) => OwnerTtyRequestReply,
): TtyEndpoint {
  const cell = transport.allocateFdflags!(flags)
  const reply = checked(run(frame, false))
  const info = decodeTtyEndpointReply(reply.payload)
  try {
    return transport.wrapEndpoint(info, flags, cell)
  } catch (error) {
    transport.close(info.endpointId)
    throw error
  }
}

export interface ChildTtySignalSnapshot {
  readonly sigttinSuppressed: boolean
  readonly sigttinHandled: boolean
  readonly sigttouSuppressed: boolean
  readonly sigttouHandled: boolean
}

/** The guest-side owner transport: endpoint operations, opens, and adoption's describe. */
export interface OwnerTtyTransport extends TtyEndpointTransport {
  openpt(flags: number): TtyEndpoint
  openPeer(masterEndpointId: number, flags: number): TtyEndpoint
  openSlave(slot: number, generation: number, flags: number): TtyEndpoint
  openCtty(flags: number): TtyEndpoint
  /** Describe an endpoint the caller's process holds (`EBADF` when it does not). */
  describe(endpointId: number): DecodedTtyEndpoint
}

/** Guest-side `TtyEndpointTransport` forwarding every TTY operation over `OwnerRequestLane`. */
export function createOwnerTtyTransport(
  table: TtyTableView,
  run: OwnerTtyRunner,
  allocateShared?: (bytes: number) => SharedArrayBuffer,
  childSignalState?: () => ChildTtySignalSnapshot,
  isCoveredWake?: (wake: Int32Array) => boolean,
): OwnerTtyTransport {
  const checked = (reply: OwnerTtyRequestReply): OwnerTtyRequestReply => {
    if (reply.result < 0) throw new ProcessError(-reply.result, "TTY operation failed")
    return reply
  }
  const transport: OwnerTtyTransport = {
    table,
    ...(isCoveredWake ? { isCoveredWake } : {}),
    allocateFdflags(flags) {
      const initial = (flags & TtyOpenFlag.NONBLOCK) !== 0 ? FDFLAG_NONBLOCK : 0
      return allocateTtyFdflags(initial, allocateShared)
    },
    wrapEndpoint(info, flags, fdflagsBuffer) {
      const initial = (flags & TtyOpenFlag.NONBLOCK) !== 0 ? FDFLAG_NONBLOCK : 0
      const cell = fdflagsBuffer ?? allocateTtyFdflags(initial, allocateShared)
      return new TtyEndpoint(
        info.slot,
        info.generation,
        info.endpointId,
        info.role,
        transport,
        cell,
        initial,
        info.viaCtty === true,
      )
    },
    openpt(flags) {
      return openWrappedEndpoint(transport, run, encodeOwnerTtyOpenpt(flags), flags, checked)
    },
    openPeer(masterEndpointId, flags) {
      return openWrappedEndpoint(
        transport,
        run,
        encodeOwnerTtyOpenPeer(masterEndpointId, flags),
        flags,
        checked,
      )
    },
    openSlave(slot, generation, flags) {
      return openWrappedEndpoint(
        transport,
        run,
        encodeOwnerTtyOpenSlave(slot, generation, flags),
        flags,
        checked,
      )
    },
    openCtty(flags) {
      return openWrappedEndpoint(transport, run, encodeOwnerTtyOpenCtty(flags), flags, checked)
    },
    describe(endpointId) {
      const reply = checked(run(encodeOwnerTtyDescribe(endpointId), false))
      return decodeTtyEndpointReply(reply.payload)
    },
    read(endpointId, maxBytes, nonBlock) {
      const sig = childSignalState?.()
      return run(
        encodeOwnerTtyRead(
          endpointId,
          maxBytes,
          nonBlock,
          sig?.sigttinSuppressed === true,
          sig?.sigttinHandled === true,
        ),
        !nonBlock,
      )
    },
    write(endpointId, bytes, nonBlock) {
      const sig = childSignalState?.()
      return run(
        encodeOwnerTtyWrite(
          endpointId,
          bytes,
          nonBlock,
          sig?.sigttouSuppressed === true,
          sig?.sigttouHandled === true,
        ),
        !nonBlock,
      ).result
    },
    ioctl(endpointId, request, argInt, payload) {
      const sig = childSignalState?.()
      return run(
        encodeOwnerTtyIoctl(
          endpointId,
          request,
          argInt,
          payload,
          sig?.sigttouSuppressed === true,
          sig?.sigttouHandled === true,
        ),
        true,
      )
    },
    close(endpointId) {
      try {
        run(encodeOwnerTtyClose(endpointId), false)
      } catch {
        /* Close during exit/fault is best-effort; image retirement releases all holds. */
      }
    },
  }
  return transport
}
