import type { PipeRing, WasiGrantRequest } from "../../core/filesystem.js"
import { decodePathBytes, encodePathBytes } from "../../core/path-bytes.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js"
import type { SlotGrant } from "../kernel/grant.js"
import type { GenerationStep, SlotDescription } from "../kernel/ofd.js"
import type { SlotKindValue } from "../kernel/slot-table.js"
import type { VfsGuestClient } from "./guest-client.js"
import { encodeBytePath } from "../bytes.js"
import type { BytePath } from "../types.js"
import {
  encodeDupFlags,
  encodeDupSource,
  encodeOpenFlags,
  type GuestDupOptions,
  type GuestOpenOptions,
  type TerminalReply,
} from "./guest-client-encoding.js"
import {
  CLOSE_ENTRY_HELD,
  CloseFlag,
  Dup2Flag,
  EndpointInstallFlag,
  NarrowGrantFlag,
  OpenFlagBit,
  ReplyFlagBit,
  VfsOpcode,
} from "./lane-layout.js"
import { encodeCursorId, encodePipeRings } from "./pipe-ring-wire.js"

/**
 * Fixed head of a slot description, the payload of `DESCRIBE_SLOT`, `NARROW_GRANT`, `DUP` and
 * grant-carrying `OPENAT` replies; the preopen name follows. The slot generation the grant was read
 * at travels here, never in `res`, which some of those replies use for the new fd.
 */
const DescriptionLayout = {
  BASE: 0,
  INHERITING: 8,
  INCARNATION: 16,
  ENDPOINT: 20,
  KIND: 24,
  FLAGS: 28,
  ACCESS: 32,
  GENERATION: 36,
  DESC_ID: 40,
  BYTES: 44,
} as const

const DescriptionFlag = {
  CLOEXEC: 1,
  PREOPEN: 2,
  RELAY: 4,
  DATAGRAM: 8,
  DIRECTORY: 16,
  APPEND: 32,
  DIRECTORY_WAKE: 64,
  VIA_CTTY: 128,
  KERNEL_STATUS: 256,
} as const

/**
 * Throw `ENAMETOOLONG` unless a description naming `preopen` fits `capacity` payload bytes. A
 * handler that changes a slot checks this before committing, so the reply cannot fail afterwards.
 */
export function assertDescriptionFits(preopen: string | undefined, capacity: number): void {
  const nameBytes = preopen === undefined ? 0 : encodePathBytes(preopen).byteLength
  if (DescriptionLayout.BYTES + nameBytes > capacity) {
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Preopen name exceeds the reply payload")
  }
}

/** Encode `description` into `dst` and return the payload length. */
export function encodeSlotDescription(description: SlotDescription, dst: Uint8Array): number {
  const preopen = description.grant.preopen
  assertDescriptionFits(preopen, dst.byteLength)
  const name = preopen === undefined ? undefined : encodePathBytes(preopen)
  const length = DescriptionLayout.BYTES + (name?.byteLength ?? 0)
  const view = new DataView(dst.buffer, dst.byteOffset, DescriptionLayout.BYTES)
  view.setBigUint64(DescriptionLayout.BASE, description.grant.base, true)
  view.setBigUint64(DescriptionLayout.INHERITING, description.grant.inheriting, true)
  view.setUint32(DescriptionLayout.INCARNATION, description.slotIncarnation, true)
  view.setUint32(DescriptionLayout.ENDPOINT, description.endpointId, true)
  view.setUint32(DescriptionLayout.KIND, description.kind, true)
  let flags = 0
  if (description.cloexec) flags |= DescriptionFlag.CLOEXEC
  if (name) flags |= DescriptionFlag.PREOPEN
  if (description.relay) flags |= DescriptionFlag.RELAY
  if (description.datagram) flags |= DescriptionFlag.DATAGRAM
  if (description.directory) flags |= DescriptionFlag.DIRECTORY
  if (description.append) flags |= DescriptionFlag.APPEND
  if (description.directoryWake) flags |= DescriptionFlag.DIRECTORY_WAKE
  if (description.viaCtty) flags |= DescriptionFlag.VIA_CTTY
  if (description.kernelStatus) flags |= DescriptionFlag.KERNEL_STATUS
  view.setUint32(DescriptionLayout.FLAGS, flags, true)
  view.setUint32(DescriptionLayout.ACCESS, description.access, true)
  view.setInt32(DescriptionLayout.GENERATION, description.generation, true)
  view.setInt32(DescriptionLayout.DESC_ID, description.descId, true)
  if (name) dst.set(name, DescriptionLayout.BYTES)
  return length
}

/** Decode a `DESCRIBE_SLOT` / `NARROW_GRANT` reply for slot `fd`. */
function decodeSlotDescription(fd: number, payload: Uint8Array): SlotDescription {
  if (payload.byteLength < DescriptionLayout.BYTES) {
    throw new VfsErrnoError(Errno.EIO, "Truncated slot description")
  }
  const view = new DataView(payload.buffer, payload.byteOffset, DescriptionLayout.BYTES)
  const flags = view.getUint32(DescriptionLayout.FLAGS, true)
  const grant: SlotGrant = {
    base: view.getBigUint64(DescriptionLayout.BASE, true),
    inheriting: view.getBigUint64(DescriptionLayout.INHERITING, true),
    ...((flags & DescriptionFlag.PREOPEN) === 0
      ? {}
      : { preopen: decodePathBytes(payload.subarray(DescriptionLayout.BYTES)) }),
  }
  return {
    fd,
    generation: view.getInt32(DescriptionLayout.GENERATION, true),
    descId: view.getInt32(DescriptionLayout.DESC_ID, true),
    slotIncarnation: view.getUint32(DescriptionLayout.INCARNATION, true),
    kind: view.getUint32(DescriptionLayout.KIND, true) as SlotKindValue,
    endpointId: view.getUint32(DescriptionLayout.ENDPOINT, true),
    datagram: (flags & DescriptionFlag.DATAGRAM) !== 0,
    cloexec: (flags & DescriptionFlag.CLOEXEC) !== 0,
    access: view.getUint32(DescriptionLayout.ACCESS, true),
    grant,
    relay: (flags & DescriptionFlag.RELAY) !== 0,
    directory: (flags & DescriptionFlag.DIRECTORY) !== 0,
    append: (flags & DescriptionFlag.APPEND) !== 0,
    directoryWake: (flags & DescriptionFlag.DIRECTORY_WAKE) !== 0,
    viaCtty: (flags & DescriptionFlag.VIA_CTTY) !== 0,
    kernelStatus: (flags & DescriptionFlag.KERNEL_STATUS) !== 0,
  }
}

/** A WASI `path_open` rights request that prefixes an `OPENAT` path (`OpenFlagBit.WASI_GRANT`). */
const GrantRequestLayout = {
  BASE: 0,
  INHERITING: 8,
  AUTHORITY_FD: 16,
  AUTHORITY_INCARNATION: 20,
  BYTES: 24,
} as const

/**
 * The kernel slot whose grant authorizes a `path_open`: the WASI directory descriptor the path is
 * relative to (the root preopen for `AT_FDCWD`), with its incarnation (`0`: whichever is current).
 */
export interface GrantAuthority {
  readonly fd: number
  readonly incarnation: number
}

/** The authority of a rights request that names no slot: the kernel refuses it (`ENOTCAPABLE`). */
export const NO_GRANT_AUTHORITY: GrantAuthority = { fd: -1, incarnation: 0 }

/** A rights request as `OPENAT` carries it. */
export interface OpenGrantRequestWire {
  readonly base: bigint
  readonly inheriting: bigint
  readonly authority: GrantAuthority
}

/** `OPENAT` flag bits for `grant`: `WASI_GRANT` when a rights request is carried. */
export function grantOpenFlag(grant: OpenGrantRequestWire | undefined): number {
  return grant === undefined ? 0 : OpenFlagBit.WASI_GRANT
}

/** The `OPENAT` payload for `path`, prefixed with `grant` when one is carried. */
export function grantOpenPayload(
  grant: OpenGrantRequestWire | undefined,
  path: Uint8Array,
): Uint8Array {
  if (grant === undefined) return path
  const out = new Uint8Array(GrantRequestLayout.BYTES + path.byteLength)
  const view = new DataView(out.buffer)
  view.setBigUint64(GrantRequestLayout.BASE, BigInt.asUintN(64, grant.base), true)
  view.setBigUint64(GrantRequestLayout.INHERITING, BigInt.asUintN(64, grant.inheriting), true)
  view.setInt32(GrantRequestLayout.AUTHORITY_FD, grant.authority.fd, true)
  view.setUint32(GrantRequestLayout.AUTHORITY_INCARNATION, grant.authority.incarnation, true)
  out.set(path, GrantRequestLayout.BYTES)
  return out
}

/** Split a `WASI_GRANT` `OPENAT` payload into its rights request and the path bytes. */
export function takeGrantOpenPayload(payload: Uint8Array): {
  readonly grant: OpenGrantRequestWire
  readonly path: Uint8Array
} {
  if (payload.byteLength < GrantRequestLayout.BYTES) {
    throw new VfsErrnoError(Errno.EINVAL, "WASI_GRANT open without a rights request")
  }
  const view = new DataView(payload.buffer, payload.byteOffset, GrantRequestLayout.BYTES)
  return {
    grant: {
      base: view.getBigUint64(GrantRequestLayout.BASE, true),
      inheriting: view.getBigUint64(GrantRequestLayout.INHERITING, true),
      authority: {
        fd: view.getInt32(GrantRequestLayout.AUTHORITY_FD, true),
        incarnation: view.getUint32(GrantRequestLayout.AUTHORITY_INCARNATION, true),
      },
    },
    path: payload.subarray(GrantRequestLayout.BYTES),
  }
}

/** Bit offset of `after` in a flag change's reply word; `before` holds the low 32 bits. */
const GENERATION_STEP_SHIFT = 32n
const GENERATION_BITS = 32

/** A flag change's generation step as one 64-bit reply word. */
export function packGenerationStep(step: GenerationStep): bigint {
  return (BigInt(step.after >>> 0) << GENERATION_STEP_SHIFT) | BigInt(step.before >>> 0)
}

/** The generation step a flag change's reply word carries. */
export function unpackGenerationStep(res: bigint): GenerationStep {
  return {
    before: Number(BigInt.asIntN(GENERATION_BITS, res)),
    after: Number(BigInt.asIntN(GENERATION_BITS, res >> GENERATION_STEP_SHIFT)),
  }
}

/** The kernel's exact grant and identity for slot `fd` (`expectedIncarnation` `0`: any). */
export function describeSlot(
  client: VfsGuestClient,
  fd: number,
  expectedIncarnation = 0,
): SlotDescription {
  const reply = client.invokeSync(
    VfsOpcode.DESCRIBE_SLOT,
    0,
    BigInt(fd),
    BigInt(expectedIncarnation),
    0n,
  )
  return decodeSlotReply(fd, reply)
}

/**
 * Ask the kernel to narrow slot `fd`'s grant (never widens), naming its preopen once when
 * `preopen` is given and narrowing its kernel rights too with `kernelRights`, and return the
 * slot's resulting exact description.
 */
export function narrowSlotGrant(
  client: VfsGuestClient,
  fd: number,
  base: bigint,
  inheriting: bigint,
  expectedIncarnation = 0,
  options?: { readonly preopen?: string; readonly kernelRights?: boolean },
): SlotDescription {
  const preopen = options?.preopen
  const reply = client.invokeSync(
    VfsOpcode.NARROW_GRANT,
    options?.kernelRights ? NarrowGrantFlag.KERNEL_RIGHTS : 0,
    BigInt(fd) | (BigInt(expectedIncarnation >>> 0) << 32n),
    BigInt.asUintN(64, base),
    BigInt.asUintN(64, inheriting),
    preopen === undefined ? undefined : encodePathBytes(preopen),
  )
  return decodeSlotReply(fd, reply)
}

/**
 * `dup` slot `fd` and return the new slot's exact description, which the kernel's reply carries.
 */
export function dupSlot(
  client: VfsGuestClient,
  fd: number,
  options: GuestDupOptions,
): SlotDescription {
  const reply = client.invokeSync(
    VfsOpcode.DUP,
    encodeDupFlags(options),
    encodeDupSource(fd, options),
    BigInt(options.expectedSrcIncarnation ?? 0),
    options.attenuateWasiBase ?? 0n,
  )
  return decodeSlotReply(Number(reply.res), reply)
}

/** A slot the runtime opened in its band, and the incarnation its close must name. */
export interface RuntimeSlot {
  readonly fd: number
  readonly slotIncarnation: number
}

/**
 * Open `path` into the runtime band (`OpenFlagBit.RUNTIME`). A band slot has no shared slot-table
 * cell, so the reply's description is where the runtime learns the incarnation that keeps its
 * later close from reaching another slot at the same number.
 */
export function openRuntimeSlot(
  client: VfsGuestClient,
  path: BytePath,
  options: GuestOpenOptions,
): RuntimeSlot {
  const reply = client.invokeSync(
    VfsOpcode.OPENAT,
    encodeOpenFlags({ ...options, runtime: true }) | OpenFlagBit.ROOTED,
    -1n,
    BigInt((options.mode ?? 0o666) & 0o7777),
    0n,
    encodeBytePath(path),
  )
  const fd = Number(reply.res)
  return { fd, slotIncarnation: decodeSlotReply(fd, reply).slotIncarnation }
}

/** How `DUP2` places a duplicate. */
export interface Dup2SlotOptions {
  readonly cloexec?: boolean
  /** Close the source slot in the same kernel turn. */
  readonly move?: boolean
  readonly expectedSrcIncarnation?: number
  readonly expectedDestIncarnation?: number
  /**
   * Releases the lane's hold of the end at `newFd` (`Dup2Flag.REPLACED_HELD`), when the kernel's
   * reply hands that release to the lane.
   */
  readonly replacedHold?: () => void
}

/**
 * Replace slot `newFd` with a duplicate of slot `oldFd` (or move it there) and return the new
 * slot's exact description, which the kernel's reply carries. The replaced end's hold is
 * released here when the kernel says so.
 */
export function dup2Slot(
  client: VfsGuestClient,
  oldFd: number,
  newFd: number,
  options: Dup2SlotOptions,
): SlotDescription {
  let flags = options.cloexec ? OpenFlagBit.CLOEXEC : 0
  if (options.move) flags |= Dup2Flag.MOVE
  if (options.replacedHold) flags |= Dup2Flag.REPLACED_HELD
  const reply = client.invokeSync(
    VfsOpcode.DUP2,
    flags,
    BigInt(oldFd),
    BigInt(newFd),
    (BigInt((options.expectedSrcIncarnation ?? 0) >>> 0) << 32n) |
      BigInt((options.expectedDestIncarnation ?? 0) >>> 0),
  )
  try {
    const description = decodeSlotReply(newFd, reply)
    if (releasesHere(reply)) options.replacedHold?.()
    return description
  } finally {
    client.releasesRan()
  }
}

/** Whether the lane claimed the releases `reply` hands it (`ReplyFlagBit.RELEASE_HERE`). */
function releasesHere(reply: TerminalReply): boolean {
  return (reply.replyFlags & ReplyFlagBit.RELEASE_HERE) !== 0
}

/**
 * Move slot `fd` (still at `expectedIncarnation`, `0`: any) into the runtime band, freeing its
 * number, and return the parked slot's description.
 */
export function parkSlot(
  client: VfsGuestClient,
  fd: number,
  expectedIncarnation: number,
): SlotDescription {
  const reply = client.invokeSync(
    VfsOpcode.DUP2,
    Dup2Flag.PARK,
    BigInt(fd),
    0n,
    BigInt(expectedIncarnation >>> 0) << 32n,
  )
  return decodeSlotReply(Number(reply.res), reply)
}

/** Reserve fd `fd` in the lane's process for its lifetime, so the kernel never allocates it. */
export function reserveSlot(client: VfsGuestClient, fd: number): void {
  const reply = client.invokeSync(VfsOpcode.RESERVE_FD, 0, BigInt(fd), 0n, 0n)
  if (reply.errno !== 0) {
    throw new VfsErrnoError(reply.errno as ErrnoCode, `Reserving fd ${fd} failed`)
  }
}

/** What a lane asks `INSTALL_ENDPOINT` to install. */
export interface EndpointInstallRequest {
  readonly kind: SlotKindValue
  readonly endpointId: number
  readonly secondary: boolean
  readonly cloexec: boolean
  readonly grant: WasiGrantRequest
  /** Install at this fd instead of the lowest free one. */
  readonly targetFd?: number
  /** Refuse to replace a slot at targetFd. */
  readonly vacantOnly?: boolean
  /** A pipe end's ring, which the kernel then holds for the lane (`relay` in the reply). */
  readonly ring?: PipeRing
  /** A terminal endpoint whose hold the kernel then keeps for the lane (`relay` in the reply). */
  readonly held?: boolean
  /** A terminal opened through `/dev/tty` (`viaCtty` in the reply). */
  readonly viaCtty?: boolean
  /** A synthetic file's published shared cursor (`relay` in the reply). */
  readonly cursor?: string
}

/** Install a pipe-end, terminal or device slot and describe it. */
export function installEndpointSlot(
  client: VfsGuestClient,
  request: EndpointInstallRequest,
): SlotDescription {
  let flags = request.kind & EndpointInstallFlag.KIND_MASK
  if (request.cloexec) flags |= EndpointInstallFlag.CLOEXEC
  if (request.secondary) flags |= EndpointInstallFlag.SECONDARY
  if (request.held) flags |= EndpointInstallFlag.HELD
  if (request.viaCtty) flags |= EndpointInstallFlag.VIA_CTTY
  if (request.vacantOnly) flags |= EndpointInstallFlag.VACANT_ONLY
  let arg0 = BigInt(request.endpointId >>> 0)
  if (request.targetFd !== undefined) {
    flags |= EndpointInstallFlag.EXACT_FD
    arg0 |= BigInt(request.targetFd >>> 0) << 32n
  }
  const reply = client.invokeSync(
    VfsOpcode.INSTALL_ENDPOINT,
    flags,
    arg0,
    BigInt.asUintN(64, request.grant.base),
    BigInt.asUintN(64, request.grant.inheriting),
    installPayload(request),
  )
  return decodeSlotReply(Number(reply.res), reply)
}

/** The `INSTALL_ENDPOINT` payload: a pipe end's ring or a synthetic file's cursor, if any. */
function installPayload(request: EndpointInstallRequest): Uint8Array | undefined {
  if (request.ring !== undefined) return encodePipeRings([request.ring])
  return request.cursor === undefined ? undefined : encodeCursorId(request.cursor)
}

/** Install both ends of a new pipe (`INSTALL_PIPE`) and describe them, read end first. */
export function installPipeSlots(
  client: VfsGuestClient,
  readBase: bigint,
  writeBase: bigint,
  cloexec: boolean,
  rings?: readonly [PipeRing, PipeRing],
): readonly [SlotDescription, SlotDescription] {
  const reply = client.invokeSync(
    VfsOpcode.INSTALL_PIPE,
    cloexec ? EndpointInstallFlag.CLOEXEC : 0,
    BigInt.asUintN(64, readBase),
    BigInt.asUintN(64, writeBase),
    0n,
    rings === undefined ? undefined : encodePipeRings(rings),
  )
  if (reply.errno !== 0) {
    throw new VfsErrnoError(reply.errno as ErrnoCode, "Pipe slots install failed")
  }
  const fds = BigInt.asUintN(64, reply.res)
  return [
    decodeSlotDescription(Number(fds & 0xffff_ffffn), reply.payload),
    decodeSlotDescription(Number(fds >> 32n), reply.payload.subarray(DescriptionLayout.BYTES)),
  ]
}

/** Encode an `INSTALL_PIPE` reply's two descriptions into `dst`; returns the payload length. */
export function encodePipeSlotDescriptions(
  read: SlotDescription,
  write: SlotDescription,
  dst: Uint8Array,
): number {
  const length = encodeSlotDescription(read, dst)
  return length + encodeSlotDescription(write, dst.subarray(length))
}

/** One `CLOSE_MANY` entry: a slot and the incarnation it must still hold (`0`: any). */
export interface SlotClose {
  readonly fd: number
  readonly incarnation: number
  /** The lane holds the ring of the pipe end in this slot (`CLOSE_ENTRY_HELD`). */
  readonly held?: boolean
}

/**
 * Close slot `fd` (at `incarnation`, `0`: any) whose endpoint the lane holds (a pipe end's ring or
 * a terminal's hold), and run `release` when the kernel hands the release to the lane. Throws the
 * close's failure.
 */
export function closeHeldSlot(
  client: VfsGuestClient,
  fd: number,
  incarnation: number,
  release: () => void,
): void {
  const reply = client.invokeSync(
    VfsOpcode.CLOSE,
    CloseFlag.HELD,
    BigInt(fd),
    BigInt(incarnation >>> 0),
    0n,
  )
  try {
    if (reply.errno !== 0) throw new VfsErrnoError(reply.errno as ErrnoCode, "Slot close failed")
    if (releasesHere(reply)) release()
  } finally {
    client.releasesRan()
  }
}

/** A `CLOSE_MANY` entry: its fd, then at this offset its expected incarnation. */
const CLOSE_ENTRY_BYTES = 8
const CLOSE_ENTRY_INCARNATION = 4

/**
 * Close `slots` in as few `CLOSE_MANY` requests as the lane payload allows; a slot already
 * closed or replaced is skipped. A refused request does not stop the later ones; `released`
 * runs for each held slot whose ring the lane releases now, and the first refusal is thrown once
 * all are sent.
 */
export function closeSlots(
  client: VfsGuestClient,
  slots: readonly SlotClose[],
  capacity: number,
  released?: (slot: SlotClose) => void,
): void {
  const perRequest = Math.floor(capacity / CLOSE_ENTRY_BYTES)
  let errno = 0
  for (let start = 0; start < slots.length; start += perRequest) {
    const count = Math.min(perRequest, slots.length - start)
    const payload = encodeSlotCloses(slots, start, count)
    const reply = client.invokeSync(VfsOpcode.CLOSE_MANY, 0, BigInt(count), 0n, 0n, payload)
    if (errno === 0) errno = reply.errno
    // The verdicts are this lane's to act on only while the reply flag says the lane claimed them.
    try {
      if (released && releasesHere(reply)) reportReleases(slots, start, reply.payload, released)
    } finally {
      client.releasesRan()
    }
  }
  if (errno !== 0) throw new VfsErrnoError(errno as ErrnoCode, "Slot close failed")
}

/** Encode `count` entries of `slots` from `start` as a `CLOSE_MANY` payload. */
export function encodeSlotCloses(
  slots: readonly SlotClose[],
  start: number,
  count: number,
): Uint8Array {
  const payload = new Uint8Array(count * CLOSE_ENTRY_BYTES)
  const view = new DataView(payload.buffer)
  for (let index = 0; index < count; index++) {
    const slot = slots[start + index]!
    const word = slot.held ? (slot.fd | CLOSE_ENTRY_HELD) >>> 0 : slot.fd
    view.setUint32(index * CLOSE_ENTRY_BYTES, word, true)
    view.setUint32(index * CLOSE_ENTRY_BYTES + CLOSE_ENTRY_INCARNATION, slot.incarnation, true)
  }
  return payload
}

/** Run `released` for each entry from `start` whose verdict byte says the lane releases it. */
function reportReleases(
  slots: readonly SlotClose[],
  start: number,
  verdicts: Uint8Array,
  released: (slot: SlotClose) => void,
): void {
  for (let index = 0; index < verdicts.byteLength; index++) {
    if ((verdicts[index]! & ReplyFlagBit.RELEASE_HERE) !== 0) released(slots[start + index]!)
  }
}

/** Decode a `CLOSE_MANY` payload of `count` entries. */
export function decodeSlotCloses(payload: Uint8Array, count: number): readonly SlotClose[] {
  if (count < 0 || count * CLOSE_ENTRY_BYTES > payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Truncated close list")
  }
  const view = new DataView(payload.buffer, payload.byteOffset, count * CLOSE_ENTRY_BYTES)
  return Array.from({ length: count }, (_, index) => {
    const word = view.getUint32(index * CLOSE_ENTRY_BYTES, true)
    return {
      fd: (word & ~CLOSE_ENTRY_HELD) >>> 0,
      incarnation: view.getUint32(index * CLOSE_ENTRY_BYTES + CLOSE_ENTRY_INCARNATION, true),
      held: (word & CLOSE_ENTRY_HELD) !== 0,
    }
  })
}

/** The slot description an `OPENAT` reply carries when its request named WASI rights. */
export function decodeSlotReply(
  fd: number,
  reply: { readonly errno: number; readonly res: bigint; readonly payload: Uint8Array },
): SlotDescription {
  if (reply.errno !== 0) {
    throw new VfsErrnoError(
      reply.errno as ErrnoCode,
      `Slot ${fd} grant request failed (${reply.errno})`,
    )
  }
  return decodeSlotDescription(fd, reply.payload)
}
