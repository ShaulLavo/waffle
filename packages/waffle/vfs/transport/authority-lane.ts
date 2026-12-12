import type { PendingStage, StageCompletions } from "../kernel/stage-completions.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type {
  StageContextResult,
  StageExpectedGrant,
  StageFileAction,
  StageGuestFdSpec,
  StagePreopenSpec,
  StageVfsEntry,
} from "../kernel/process-table.js"
import { forkExitModeFromWire, type ForkExitMode } from "../kernel/fork-exit-mode.js"
import { unpackTaskBinding, type TaskBinding } from "../kernel/task-binding.js"
import {
  readImageFrame,
  wordAligned,
  writeImageFrame,
  type ImageRecord,
} from "../kernel/image-record.js"
import type { OpenOptions } from "../types.js"
import { decodeOpenOptions, type AttachedLaneState } from "./dispatcher-state.js"
import {
  AuthorityOpcode,
  LANE_PAYLOAD_BYTES,
  MAX_SPAWN_FDS,
  OpenFlagBit,
  openOptionFlags,
  SpawnFdsFlagBit,
  StageContextFlagBit,
  ReplyFlagBit,
  WORD_WAIT_SEQ,
} from "./lane-layout.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { ENDPOINT_RESOURCE } from "../../core/slot-kind.js"
import { SyntheticKind } from "../../core/synthetic-names.js"
import { syntheticFileCode, syntheticFileFromCode } from "../../core/synthetic-files.js"
import { StageActionKind } from "../kernel/stage-action-kind.js"

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

const StageActionTag = {
  OPEN: 1,
  CLOSE: 2,
  DUP2: 3,
  CHDIR: 4,
  FCHDIR: 5,
  CLOSEFROM: 6,
  GUEST_CLOSE: 7,
  GUEST_DUP2: 8,
  GUEST_CLOSEFROM: 9,
} as const

const StageReplyResourceTag = {
  FILE: 0,
  DIRECTORY: 1,
  SOCKET: 2,
  NULL_DEVICE: 3,
  SYNTHETIC_FILE: 4,
  REOPEN_NON_VFS: 5,
  /** A pipe end whose ring the child holds a reference of its own to. */
  ENDPOINT: 6,
} as const

/**
 * A `SPAWN_FDS` frame's fds, with their expected incarnations and child targets when carried, and
 * the child's image when the frame opens with one.
 */
function decodeSpawnFds(frame: AuthorityFrame): {
  readonly fds: number[]
  readonly expectedIncarnations?: number[]
  readonly targets?: number[]
  readonly image?: ImageRecord
} {
  const withIncarnations = (frame.flags & SpawnFdsFlagBit.WITH_INCARNATIONS) !== 0
  const withTargets = (frame.flags & SpawnFdsFlagBit.WITH_TARGETS) !== 0
  const stride = 1 + (withIncarnations ? 1 : 0) + (withTargets ? 1 : 0)
  const framed = frame.payload.subarray(0, frame.frameLen)
  const imageFrame =
    (frame.flags & SpawnFdsFlagBit.WITH_IMAGE) !== 0 ? readImageFrame(framed, 0) : undefined
  const wordsAt = imageFrame === undefined ? 0 : wordAligned(imageFrame.offset)
  const count = (frame.frameLen - wordsAt) / (stride * 4)
  if (!Number.isInteger(count) || count < 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Malformed SPAWN_FDS")
  }
  // Checked before anything changes: the reply must fit the payload too.
  if (count > MAX_SPAWN_FDS) throw new VfsErrnoError(Errno.E2BIG, "Too many SPAWN_FDS fds")
  const { payload } = frame
  const words = new Int32Array(payload.buffer, payload.byteOffset + wordsAt, count * stride)
  const column = (offset: number) =>
    Array.from({ length: count }, (_, index) => words[index * stride + offset]!)
  const targetColumn = withIncarnations ? 2 : 1
  return {
    fds: column(0),
    ...(withIncarnations
      ? { expectedIncarnations: column(1).map((incarnation) => incarnation >>> 0) }
      : {}),
    ...(withTargets ? { targets: column(targetColumn) } : {}),
    ...(imageFrame === undefined ? {} : { image: imageFrame.image }),
  }
}

/** A `SPAWN_FDS` frame: the child's image frame, padded to a word, then the fd words. */
export function encodeSpawnFdsFrame(
  image: ImageRecord,
  words: readonly number[],
  out: Uint8Array,
): number {
  const imageEnd = writeImageFrame(image, out, 0)
  const wordsAt = wordAligned(imageEnd)
  const end = wordsAt + words.length * 4
  if (end > out.byteLength) throw new VfsErrnoError(Errno.E2BIG, "SPAWN_FDS frame exceeds payload")
  out.fill(0, imageEnd, wordsAt)
  const view = new DataView(out.buffer, out.byteOffset, end)
  for (let i = 0; i < words.length; i++) view.setInt32(wordsAt + i * 4, words[i]!, true)
  return end
}

/** Requests an authority lane may make, as the kernel's spawn host serves them. */
export type AuthorityRequest =
  | {
      readonly type: "spawnFds"
      readonly sourceContext: number
      readonly childContext: number
      /** The newly spawned process runs for this task, if any. */
      readonly task?: TaskBinding
      readonly fds: readonly number[]
      readonly expectedIncarnations?: readonly number[]
      readonly targets?: readonly number[]
      /** The program the child runs; absent, it keeps the source's. */
      readonly image?: ImageRecord
    }
  | {
      readonly type: "exitProcess"
      readonly context: number
      readonly retiresChildContextKey?: bigint
    }
  | {
      readonly type: "stageContext"
      readonly completions?: StageCompletions
      readonly parentContext?: number
      readonly parentContextKey?: bigint
      readonly childContext: number
      readonly task?: TaskBinding
      readonly sameTask: boolean
      readonly dropCloexec: boolean
      readonly actions: readonly StageFileAction[]
      readonly preopens: readonly StagePreopenSpec[]
      readonly sourceFds?: readonly number[]
      readonly heldFds?: boolean
      readonly endpointFds?: readonly number[]
      readonly guestFds?: readonly StageGuestFdSpec[]
      readonly hasMachineId?: boolean
      readonly includeCwd?: boolean
      readonly expectedGrants?: readonly StageExpectedGrant[]
      /** The program the child runs; absent, it keeps its parent's. */
      readonly image?: ImageRecord
    }
  | {
      readonly type: "retireContext"
      readonly context?: number
      readonly contextKey?: bigint
    }
  | {
      readonly type: "forkEnterChild"
      readonly parentLaneId: number
      readonly childContext: number
      readonly childTaskPid: number
    }
  | {
      readonly type: "forkExitChild"
      readonly parentLaneId: number
      readonly childContextKey: bigint
      readonly mode: ForkExitMode
    }

/** Serves an authority lane's request. */
export type AuthorityServer = (request: AuthorityRequest) => Promise<unknown>

/** The fields of a published frame an authority request reads. */
interface AuthorityFrame {
  readonly opcode: number
  readonly flags: number
  readonly arg0: bigint
  readonly arg1: bigint
  readonly arg2: bigint
  readonly frameLen: number
  readonly payload: Uint8Array
}

interface AuthorityFrameResult {
  readonly flags?: number
  readonly res: bigint
  /** Number of reply bytes written into the lane payload buffer. */
  readonly replyBytes: number
}

function encodeOpenFlags(options: OpenOptions, cloexec: boolean, nonBlock: boolean): number {
  let flags = openOptionFlags(options)
  if (cloexec) flags |= OpenFlagBit.CLOEXEC
  if (nonBlock) flags |= OpenFlagBit.NONBLOCK
  return flags
}

function decodeOpenFlags(
  flags: number,
  mode: number,
): {
  readonly options: OpenOptions
  readonly cloexec: boolean
  readonly nonBlock: boolean
} {
  return {
    options: decodeOpenOptions(flags, mode),
    cloexec: (flags & OpenFlagBit.CLOEXEC) !== 0,
    nonBlock: (flags & OpenFlagBit.NONBLOCK) !== 0,
  }
}

class BinaryCursor {
  offset = 0
  readonly view: DataView
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  requireWrite(need: number): void {
    if (this.offset + need > this.bytes.byteLength) {
      throw new VfsErrnoError(Errno.E2BIG, "STAGE_CONTEXT payload exceeds lane buffer")
    }
  }
  requireRead(need: number): void {
    if (this.offset + need > this.bytes.byteLength) {
      throw new VfsErrnoError(Errno.EINVAL, "Malformed STAGE_CONTEXT payload")
    }
  }
  writeU8(v: number): void {
    this.requireWrite(1)
    this.bytes[this.offset++] = v & 0xff
  }
  writeU16(v: number): void {
    this.requireWrite(2)
    this.view.setUint16(this.offset, v, true)
    this.offset += 2
  }
  writeI32(v: number): void {
    this.requireWrite(4)
    this.view.setInt32(this.offset, v, true)
    this.offset += 4
  }
  writeU32(v: number): void {
    this.requireWrite(4)
    this.view.setUint32(this.offset, v >>> 0, true)
    this.offset += 4
  }
  writeU64(v: bigint): void {
    if (v < 0n || v > 0xffff_ffff_ffff_ffffn) {
      throw new VfsErrnoError(Errno.EINVAL, "STAGE_CONTEXT rights out of range")
    }
    this.requireWrite(8)
    this.view.setBigUint64(this.offset, v, true)
    this.offset += 8
  }
  writeString(value: string): void {
    const encoded = utf8Encoder.encode(value)
    if (encoded.byteLength > 0xffff) {
      throw new VfsErrnoError(Errno.ENAMETOOLONG, "STAGE_CONTEXT path exceeds u16 length")
    }
    this.writeU16(encoded.byteLength)
    this.requireWrite(encoded.byteLength)
    this.bytes.set(encoded, this.offset)
    this.offset += encoded.byteLength
  }
  readU8(): number {
    this.requireRead(1)
    return this.bytes[this.offset++]!
  }
  readU16(): number {
    this.requireRead(2)
    const value = this.view.getUint16(this.offset, true)
    this.offset += 2
    return value
  }
  readI32(): number {
    this.requireRead(4)
    const value = this.view.getInt32(this.offset, true)
    this.offset += 4
    return value
  }
  readU32(): number {
    this.requireRead(4)
    const value = this.view.getUint32(this.offset, true)
    this.offset += 4
    return value
  }
  readU64(): bigint {
    this.requireRead(8)
    const value = this.view.getBigUint64(this.offset, true)
    this.offset += 8
    return value
  }
  readString(): string {
    const len = this.readU16()
    this.requireRead(len)
    const slice = this.bytes.subarray(this.offset, this.offset + len)
    this.offset += len
    return utf8Decoder.decode(slice)
  }
}

/**
 * Encode ordered `STAGE_CONTEXT` actions, preopens, exact fd lists, expected grants and endpoint
 * fds into `out`.
 */
export function encodeStageContextPayload(
  actions: readonly StageFileAction[],
  preopens: readonly StagePreopenSpec[],
  out: Uint8Array,
  extra?: {
    readonly sourceFds?: readonly number[]
    readonly guestFds?: readonly StageGuestFdSpec[]
    readonly expectedGrants?: readonly StageExpectedGrant[]
    readonly endpointFds?: readonly number[]
    readonly image?: ImageRecord
  },
): number {
  const sourceFds = extra?.sourceFds
  const guestFds = extra?.guestFds
  const expectedGrants = extra?.expectedGrants
  const endpointFds = extra?.endpointFds
  if (
    actions.length > 0xffff ||
    preopens.length > MAX_SPAWN_FDS ||
    (sourceFds !== undefined && sourceFds.length > 0xffff) ||
    (guestFds !== undefined && guestFds.length > 0xffff) ||
    (expectedGrants !== undefined && expectedGrants.length > 0xffff) ||
    (endpointFds !== undefined && endpointFds.length > 0xffff)
  ) {
    throw new VfsErrnoError(Errno.E2BIG, "Too many STAGE_CONTEXT actions, preopens, fds, or grants")
  }
  const cursor = new BinaryCursor(out)
  cursor.writeU16(actions.length)
  cursor.writeU16(preopens.length)
  for (let i = 0; i < actions.length; i++) {
    writeStageAction(cursor, actions[i]!)
  }
  for (let i = 0; i < preopens.length; i++) {
    const spec = preopens[i]!
    cursor.writeI32(spec.minFd ?? 3)
    const hasRights = spec.rights !== undefined
    cursor.writeU8(hasRights ? 1 : 0)
    if (hasRights) cursor.writeU64(spec.rights)
    cursor.writeString(spec.path)
  }
  if (sourceFds !== undefined) writeFdList(cursor, sourceFds)
  if (guestFds !== undefined) {
    cursor.writeU16(guestFds.length)
    for (let i = 0; i < guestFds.length; i++) {
      const entry = guestFds[i]!
      cursor.writeI32(entry.guestFd)
      cursor.writeU8(entry.flags)
      cursor.writeI32(entry.ref)
      cursor.writeU64(entry.rightsBase)
      cursor.writeU64(entry.rightsInheriting)
    }
  }
  if (expectedGrants && expectedGrants.length > 0) {
    cursor.writeU16(expectedGrants.length)
    for (let i = 0; i < expectedGrants.length; i++) {
      const grant = expectedGrants[i]!
      cursor.writeI32(grant.fd)
      cursor.writeU32(grant.slotIncarnation)
    }
  }
  if (endpointFds !== undefined) writeFdList(cursor, endpointFds)
  if (extra?.image !== undefined) cursor.offset = writeImageFrame(extra.image, out, cursor.offset)
  return cursor.offset
}

function writeFdList(cursor: BinaryCursor, fds: readonly number[]): void {
  cursor.writeU16(fds.length)
  for (let i = 0; i < fds.length; i++) cursor.writeI32(fds[i]!)
}

function readFdList(cursor: BinaryCursor): number[] {
  const count = cursor.readU16()
  const fds: number[] = []
  for (let i = 0; i < count; i++) fds.push(cursor.readI32())
  return fds
}

function writeOptionalI32(cursor: BinaryCursor, value: number | undefined): void {
  const present = value !== undefined
  cursor.writeU8(present ? 1 : 0)
  if (present) cursor.writeI32(value)
}

function readOptionalI32(cursor: BinaryCursor, label: string): number | undefined {
  const present = cursor.readU8()
  if (present > 1) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT ${label} flag ${present}`)
  }
  return present === 1 ? cursor.readI32() : undefined
}

function writeStageAction(cursor: BinaryCursor, action: StageFileAction): void {
  switch (action.kind) {
    case StageActionKind.OPEN: {
      cursor.writeU8(StageActionTag.OPEN)
      cursor.writeI32(action.targetFd)
      cursor.writeU32(encodeOpenFlags(action.options, action.cloexec, action.nonBlock))
      cursor.writeU32(action.options.mode ?? 0o666)
      const hasRights = action.rights !== undefined
      cursor.writeU8(hasRights ? 1 : 0)
      if (hasRights) cursor.writeU64(action.rights)
      const hasWasiRights =
        action.wasiRightsBase !== undefined && action.wasiRightsInheriting !== undefined
      cursor.writeU8(hasWasiRights ? 1 : 0)
      if (hasWasiRights) {
        cursor.writeU64(action.wasiRightsBase)
        cursor.writeU64(action.wasiRightsInheriting)
      }
      writeOptionalI32(cursor, action.rootFd)
      writeOptionalI32(cursor, action.guestFd)
      cursor.writeString(action.path)
      return
    }
    case StageActionKind.CLOSE:
      cursor.writeU8(StageActionTag.CLOSE)
      cursor.writeI32(action.fd)
      return
    case StageActionKind.DUP2:
      cursor.writeU8(StageActionTag.DUP2)
      cursor.writeI32(action.oldFd)
      cursor.writeI32(action.newFd)
      return
    case StageActionKind.CHDIR:
      cursor.writeU8(StageActionTag.CHDIR)
      writeOptionalI32(cursor, action.rootFd)
      cursor.writeString(action.path)
      return
    case StageActionKind.FCHDIR:
      cursor.writeU8(StageActionTag.FCHDIR)
      cursor.writeI32(action.fd)
      writeOptionalI32(cursor, action.rootFd)
      return
    case StageActionKind.CLOSEFROM:
      cursor.writeU8(StageActionTag.CLOSEFROM)
      cursor.writeI32(action.lowFd)
      return
    case StageActionKind.GUEST_CLOSE:
      cursor.writeU8(StageActionTag.GUEST_CLOSE)
      cursor.writeI32(action.fd)
      return
    case StageActionKind.GUEST_DUP2:
      cursor.writeU8(StageActionTag.GUEST_DUP2)
      cursor.writeI32(action.oldFd)
      cursor.writeI32(action.newFd)
      writeOptionalI32(cursor, action.kernelFd)
      return
    case StageActionKind.GUEST_CLOSE_FROM:
      cursor.writeU8(StageActionTag.GUEST_CLOSEFROM)
      cursor.writeI32(action.lowFd)
      return
  }
}

function readStageAction(cursor: BinaryCursor): StageFileAction {
  const tag = cursor.readU8()
  switch (tag) {
    case StageActionTag.OPEN: {
      const targetFd = cursor.readI32()
      const flags = cursor.readU32()
      const mode = cursor.readU32()
      const hasRights = cursor.readU8()
      if (hasRights > 1) {
        throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT open rights flag ${hasRights}`)
      }
      const rights = hasRights === 1 ? cursor.readU64() : undefined
      const hasWasiRights = cursor.readU8()
      if (hasWasiRights > 1) {
        throw new VfsErrnoError(
          Errno.EINVAL,
          `Invalid STAGE_CONTEXT open WASI rights flag ${hasWasiRights}`,
        )
      }
      const wasiRightsBase = hasWasiRights === 1 ? cursor.readU64() : undefined
      const wasiRightsInheriting = hasWasiRights === 1 ? cursor.readU64() : undefined
      const rootFd = readOptionalI32(cursor, "rootFd")
      const guestFd = readOptionalI32(cursor, "guestFd")
      const path = cursor.readString()
      const decoded = decodeOpenFlags(flags, mode)
      return {
        kind: StageActionKind.OPEN,
        targetFd,
        path,
        options: decoded.options,
        cloexec: decoded.cloexec,
        nonBlock: decoded.nonBlock,
        ...(rights !== undefined ? { rights } : {}),
        ...(wasiRightsBase !== undefined ? { wasiRightsBase } : {}),
        ...(wasiRightsInheriting !== undefined ? { wasiRightsInheriting } : {}),
        ...(rootFd !== undefined ? { rootFd } : {}),
        ...(guestFd !== undefined ? { guestFd } : {}),
      }
    }
    case StageActionTag.CLOSE:
      return { kind: StageActionKind.CLOSE, fd: cursor.readI32() }
    case StageActionTag.DUP2:
      return { kind: StageActionKind.DUP2, oldFd: cursor.readI32(), newFd: cursor.readI32() }
    case StageActionTag.CHDIR: {
      const rootFd = readOptionalI32(cursor, "rootFd")
      const path = cursor.readString()
      return { kind: StageActionKind.CHDIR, path, ...(rootFd !== undefined ? { rootFd } : {}) }
    }
    case StageActionTag.FCHDIR: {
      const fd = cursor.readI32()
      const rootFd = readOptionalI32(cursor, "rootFd")
      return { kind: StageActionKind.FCHDIR, fd, ...(rootFd !== undefined ? { rootFd } : {}) }
    }
    case StageActionTag.CLOSEFROM:
      return { kind: StageActionKind.CLOSEFROM, lowFd: cursor.readI32() }
    case StageActionTag.GUEST_CLOSE:
      return { kind: StageActionKind.GUEST_CLOSE, fd: cursor.readI32() }
    case StageActionTag.GUEST_DUP2: {
      const oldFd = cursor.readI32()
      const newFd = cursor.readI32()
      const kernelFd = readOptionalI32(cursor, "kernelFd")
      return {
        kind: StageActionKind.GUEST_DUP2,
        oldFd,
        newFd,
        ...(kernelFd !== undefined ? { kernelFd } : {}),
      }
    }
    case StageActionTag.GUEST_CLOSEFROM:
      return { kind: StageActionKind.GUEST_CLOSE_FROM, lowFd: cursor.readI32() }
    default:
      throw new VfsErrnoError(Errno.EINVAL, `Unknown STAGE_CONTEXT action tag ${tag}`)
  }
}

/** The `STAGE_CONTEXT` flags that each add a section to the payload. */
const STAGE_PAYLOAD_SECTIONS =
  StageContextFlagBit.SELECTED_FDS |
  StageContextFlagBit.HAS_GUEST_FDS |
  StageContextFlagBit.WITH_EXPECTED_GRANTS |
  StageContextFlagBit.WITH_ENDPOINT_FDS |
  StageContextFlagBit.WITH_IMAGE

function decodeStageContextPayload(
  payload: Uint8Array,
  flags: number,
): {
  readonly actions: StageFileAction[]
  readonly preopens: StagePreopenSpec[]
  readonly sourceFds?: number[]
  readonly guestFds?: StageGuestFdSpec[]
  readonly expectedGrants?: StageExpectedGrant[]
  readonly endpointFds?: number[]
  readonly image?: ImageRecord
} {
  if (payload.byteLength === 0) {
    if ((flags & STAGE_PAYLOAD_SECTIONS) !== 0) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        "Missing STAGE_CONTEXT exact fd, grants, endpoint fd or image payload",
      )
    }
    return { actions: [], preopens: [] }
  }
  if (payload.byteLength > LANE_PAYLOAD_BYTES) {
    throw new VfsErrnoError(Errno.E2BIG, "STAGE_CONTEXT payload exceeds lane buffer")
  }
  const cursor = new BinaryCursor(payload)
  const actionCount = cursor.readU16()
  const preopenCount = cursor.readU16()
  if (preopenCount > MAX_SPAWN_FDS) {
    throw new VfsErrnoError(Errno.E2BIG, "Too many STAGE_CONTEXT preopens")
  }
  const actions: StageFileAction[] = []
  for (let i = 0; i < actionCount; i++) {
    actions.push(readStageAction(cursor))
  }
  const preopens: StagePreopenSpec[] = []
  for (let i = 0; i < preopenCount; i++) {
    const minFd = cursor.readI32()
    const hasRights = cursor.readU8()
    if (hasRights > 1) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `Invalid STAGE_CONTEXT preopen rights flag ${hasRights}`,
      )
    }
    const rights = hasRights === 1 ? cursor.readU64() : undefined
    const path = cursor.readString()
    preopens.push({
      path,
      minFd,
      ...(rights !== undefined ? { rights } : {}),
    })
  }
  const sourceFds =
    (flags & StageContextFlagBit.SELECTED_FDS) !== 0 ? readFdList(cursor) : undefined
  let guestFds: StageGuestFdSpec[] | undefined
  if ((flags & StageContextFlagBit.HAS_GUEST_FDS) !== 0) {
    const count = cursor.readU16()
    guestFds = []
    for (let i = 0; i < count; i++) {
      const guestFd = cursor.readI32()
      const flags = cursor.readU8()
      const ref = cursor.readI32()
      const rightsBase = cursor.readU64()
      const rightsInheriting = cursor.readU64()
      guestFds.push({ guestFd, flags, ref, rightsBase, rightsInheriting })
    }
  }
  let expectedGrants: StageExpectedGrant[] | undefined
  if ((flags & StageContextFlagBit.WITH_EXPECTED_GRANTS) !== 0) {
    const grantCount = cursor.readU16()
    expectedGrants = []
    for (let i = 0; i < grantCount; i++) {
      expectedGrants.push({ fd: cursor.readI32(), slotIncarnation: cursor.readU32() })
    }
  }
  const endpointFds =
    (flags & StageContextFlagBit.WITH_ENDPOINT_FDS) !== 0 ? readFdList(cursor) : undefined
  const imageFrame =
    (flags & StageContextFlagBit.WITH_IMAGE) !== 0
      ? readImageFrame(payload, cursor.offset)
      : undefined
  if (imageFrame !== undefined) cursor.offset = imageFrame.offset
  if (cursor.offset !== payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Trailing bytes in STAGE_CONTEXT payload")
  }
  return {
    actions,
    preopens,
    ...(sourceFds !== undefined ? { sourceFds } : {}),
    ...(guestFds !== undefined ? { guestFds } : {}),
    ...(expectedGrants !== undefined ? { expectedGrants } : {}),
    ...(endpointFds !== undefined ? { endpointFds } : {}),
    ...(imageFrame === undefined ? {} : { image: imageFrame.image }),
  }
}

function writeOptionalWasiRights(
  cursor: BinaryCursor,
  base: bigint | undefined,
  inheriting: bigint | undefined,
): void {
  const present = base !== undefined && inheriting !== undefined
  cursor.writeU8(present ? 1 : 0)
  if (!present) return
  cursor.writeU64(base)
  cursor.writeU64(inheriting)
}

function readOptionalWasiRights(cursor: BinaryCursor): {
  readonly wasiRightsBase?: bigint
  readonly wasiRightsInheriting?: bigint
} {
  const present = cursor.readU8()
  if (present > 1) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT reply WASI rights flag ${present}`)
  }
  if (present === 0) return {}
  return { wasiRightsBase: cursor.readU64(), wasiRightsInheriting: cursor.readU64() }
}

function writeStageVfsEntry(cursor: BinaryCursor, entry: StageVfsEntry): void {
  cursor.writeI32(entry.fd)
  switch (entry.resource) {
    case NodeKinds.FILE:
      cursor.writeU8(StageReplyResourceTag.FILE)
      cursor.writeU64(entry.rights)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case NodeKinds.DIRECTORY:
      cursor.writeU8(StageReplyResourceTag.DIRECTORY)
      cursor.writeU64(entry.rights)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case NodeKinds.SOCKET:
      cursor.writeU8(StageReplyResourceTag.SOCKET)
      cursor.writeU64(entry.rights)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case ENDPOINT_RESOURCE:
      cursor.writeU8(StageReplyResourceTag.ENDPOINT)
      cursor.writeU64(entry.rights)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case SyntheticKind.NULL_DEVICE:
      cursor.writeU8(StageReplyResourceTag.NULL_DEVICE)
      cursor.writeU64(entry.rights)
      cursor.writeU32(entry.fdflags)
      cursor.writeU32(entry.virtualGroup)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case SyntheticKind.SYNTHETIC_FILE:
      cursor.writeU8(StageReplyResourceTag.SYNTHETIC_FILE)
      cursor.writeU64(entry.rights)
      cursor.writeU32(entry.fdflags)
      cursor.writeU32(entry.virtualGroup)
      cursor.writeU8(syntheticFileCode(entry.file))
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
    case "reopen-non-vfs":
      cursor.writeU8(StageReplyResourceTag.REOPEN_NON_VFS)
      cursor.writeU64(entry.rights)
      cursor.writeU32(entry.fdflags)
      cursor.writeI32(entry.sourceIndex)
      writeOptionalWasiRights(cursor, entry.wasiRightsBase, entry.wasiRightsInheriting)
      return
  }
}

function readStageVfsEntry(cursor: BinaryCursor): StageVfsEntry {
  const fd = cursor.readI32()
  const tag = cursor.readU8()
  const rights = cursor.readU64()
  switch (tag) {
    case StageReplyResourceTag.FILE:
      return { fd, resource: NodeKinds.FILE, rights, ...readOptionalWasiRights(cursor) }
    case StageReplyResourceTag.DIRECTORY:
      return { fd, resource: NodeKinds.DIRECTORY, rights, ...readOptionalWasiRights(cursor) }
    case StageReplyResourceTag.SOCKET:
      return { fd, resource: NodeKinds.SOCKET, rights, ...readOptionalWasiRights(cursor) }
    case StageReplyResourceTag.ENDPOINT:
      return { fd, resource: ENDPOINT_RESOURCE, rights, ...readOptionalWasiRights(cursor) }
    case StageReplyResourceTag.NULL_DEVICE: {
      const fdflags = cursor.readU32()
      const virtualGroup = cursor.readU32()
      return {
        fd,
        resource: SyntheticKind.NULL_DEVICE,
        rights,
        fdflags,
        virtualGroup,
        ...readOptionalWasiRights(cursor),
      }
    }
    case StageReplyResourceTag.SYNTHETIC_FILE: {
      const fdflags = cursor.readU32()
      const virtualGroup = cursor.readU32()
      const code = cursor.readU8()
      const file = syntheticFileFromCode(code)
      if (file === undefined)
        throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT synthetic file ${code}`)
      return {
        fd,
        resource: SyntheticKind.SYNTHETIC_FILE,
        file,
        rights,
        fdflags,
        virtualGroup,
        ...readOptionalWasiRights(cursor),
      }
    }
    case StageReplyResourceTag.REOPEN_NON_VFS: {
      const fdflags = cursor.readU32()
      const sourceIndex = cursor.readI32()
      return {
        fd,
        resource: "reopen-non-vfs",
        rights,
        fdflags,
        sourceIndex,
        ...readOptionalWasiRights(cursor),
      }
    }
    default:
      throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT reply resource tag ${tag}`)
  }
}

/** Encode `STAGE_CONTEXT` reply (`preopenFds` + final `vfsEntries` + optional `stagedCwd`) into `out`. */
function encodeStageContextReply(
  preopenFds: readonly number[],
  vfsEntries: readonly StageVfsEntry[],
  stagedCwd: string | undefined,
  out: Uint8Array,
): number {
  if (preopenFds.length > MAX_SPAWN_FDS || vfsEntries.length > 0xffff) {
    throw new VfsErrnoError(Errno.E2BIG, "STAGE_CONTEXT reply exceeds wire bounds")
  }
  const cursor = new BinaryCursor(out)
  cursor.writeU16(preopenFds.length)
  cursor.writeU16(vfsEntries.length)
  for (let i = 0; i < preopenFds.length; i++) {
    cursor.writeI32(preopenFds[i]!)
  }
  for (let i = 0; i < vfsEntries.length; i++) {
    writeStageVfsEntry(cursor, vfsEntries[i]!)
  }
  const hasCwd = stagedCwd !== undefined
  cursor.writeU8(hasCwd ? 1 : 0)
  if (hasCwd) cursor.writeString(stagedCwd)
  return cursor.offset
}

/** Decode `STAGE_CONTEXT` reply payload (`preopenFds` + final `vfsEntries` + optional `stagedCwd`). */
export function decodeStageContextReply(payload: Uint8Array): {
  readonly preopenFds: number[]
  readonly vfsEntries: StageVfsEntry[]
  readonly stagedCwd?: string
} {
  if (payload.byteLength === 0) return { preopenFds: [], vfsEntries: [] }
  const cursor = new BinaryCursor(payload)
  const preopenCount = cursor.readU16()
  const vfsCount = cursor.readU16()
  if (preopenCount > MAX_SPAWN_FDS) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid STAGE_CONTEXT reply preopen count")
  }
  const preopenFds: number[] = []
  for (let i = 0; i < preopenCount; i++) {
    preopenFds.push(cursor.readI32())
  }
  const vfsEntries: StageVfsEntry[] = []
  for (let i = 0; i < vfsCount; i++) {
    vfsEntries.push(readStageVfsEntry(cursor))
  }
  const hasCwd = cursor.readU8()
  if (hasCwd > 1) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid STAGE_CONTEXT reply cwd flag ${hasCwd}`)
  }
  const stagedCwd = hasCwd === 1 ? cursor.readString() : undefined
  if (cursor.offset !== payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Trailing bytes in STAGE_CONTEXT reply")
  }
  return { preopenFds, vfsEntries, ...(stagedCwd === undefined ? {} : { stagedCwd }) }
}

/** Take the ready snapshot in the same synchronous turn that publishes its sequence. */
export async function dispatchAuthorityFrame(
  state: AttachedLaneState,
  frame: AuthorityFrame,
  publish: (res: bigint, bytes: number, flags?: number) => void,
): Promise<void> {
  const { view, authority, stages } = state
  const reply = new Int32Array(view.sab, view.payload.byteOffset)
  const result = await serveAuthorityFrame(authority!, frame, reply, view.payload, stages!)
  if (typeof result !== "function") {
    publish(result.res, result.replyBytes, result.flags)
    return
  }
  const bytes = result()
  const published = (Atomics.load(view.ctrl, WORD_WAIT_SEQ) + 1) | 0
  publish(BigInt(published), bytes)
}

/**
 * Decode and serve one authority-lane frame. Non-authority opcodes are refused with EBADF, and
 * malformed or oversized frames are refused before `serve` runs.
 */
async function serveAuthorityFrame(
  serve: AuthorityServer,
  frame: AuthorityFrame,
  reply: Int32Array,
  replyPayload: Uint8Array,
  stages: StageCompletions,
): Promise<AuthorityFrameResult | (() => number)> {
  switch (frame.opcode) {
    case AuthorityOpcode.EXIT_PROCESS:
      await serve({ type: "exitProcess", context: Number(frame.arg0) })
      return { res: 0n, replyBytes: 0 }
    case AuthorityOpcode.SPAWN_FDS: {
      const decoded = decodeSpawnFds(frame)
      const task = unpackTaskBinding(frame.arg2)
      const cloned = (await serve({
        type: "spawnFds",
        sourceContext: Number(frame.arg0),
        childContext: Number(frame.arg1),
        ...(task ? { task } : {}),
        ...decoded,
      })) as number[]
      const count = decoded.fds.length
      reply.set(cloned)
      return { res: BigInt(count), replyBytes: count * 4 }
    }
    case AuthorityOpcode.STAGE_CONTEXT: {
      const byContextKey = (frame.flags & StageContextFlagBit.BY_CONTEXT_KEY) !== 0
      const sameTask = (frame.flags & StageContextFlagBit.SAME_TASK) !== 0
      const dropCloexec = (frame.flags & StageContextFlagBit.DROP_CLOEXEC) !== 0
      const hasMachineId = (frame.flags & StageContextFlagBit.HAS_MACHINE_ID) !== 0
      const includeCwd = (frame.flags & StageContextFlagBit.INCLUDE_CWD) !== 0
      const heldFds = (frame.flags & StageContextFlagBit.HELD_FDS) !== 0
      const mayPend = (frame.flags & StageContextFlagBit.MAY_PEND) !== 0
      if (mayPend && (sameTask || !dropCloexec))
        throw new VfsErrnoError(Errno.EINVAL, "Only a new spawn may wait for a FIFO")
      const { actions, preopens, sourceFds, guestFds, expectedGrants, endpointFds, image } =
        decodeStageContextPayload(frame.payload, frame.flags)
      const task = unpackTaskBinding(frame.arg2)
      const staged = (await serve({
        type: "stageContext",
        ...(mayPend ? { completions: stages } : {}),
        ...(byContextKey
          ? { parentContextKey: frame.arg0 }
          : { parentContext: Number(frame.arg0) }),
        childContext: Number(frame.arg1),
        ...(task ? { task } : {}),
        sameTask,
        dropCloexec,
        actions,
        preopens,
        ...(sourceFds !== undefined ? { sourceFds } : {}),
        ...(heldFds ? { heldFds: true } : {}),
        ...(endpointFds !== undefined ? { endpointFds } : {}),
        ...(guestFds !== undefined ? { guestFds } : {}),
        ...(hasMachineId ? { hasMachineId: true } : {}),
        includeCwd,
        ...(expectedGrants !== undefined ? { expectedGrants } : {}),
        ...(image === undefined ? {} : { image }),
      })) as StageContextResult | PendingStage
      if ("pending" in staged) {
        return { res: staged.childContextKey, replyBytes: 0, flags: ReplyFlagBit.STAGE_PENDING }
      }
      return stageReply(serve, staged, replyPayload)
    }
    case AuthorityOpcode.STAGED_READY:
      return () => writeReadyStages(stages, replyPayload)
    case AuthorityOpcode.COLLECT_STAGED:
      return stageReply(serve, await stages.collect(frame.arg0), replyPayload)
    case AuthorityOpcode.RETIRE_CONTEXT: {
      const context = Number(frame.arg0)
      if (context === 0) stages.cancel(frame.arg1)
      await serve(
        context !== 0
          ? { type: "retireContext", context }
          : { type: "retireContext", contextKey: frame.arg1 },
      )
      return { res: 0n, replyBytes: 0 }
    }
    case AuthorityOpcode.FORK_ENTER_CHILD: {
      const childContextKey = (await serve({
        type: "forkEnterChild",
        parentLaneId: Number(frame.arg0),
        childContext: Number(frame.arg1),
        childTaskPid: Number(frame.arg2),
      })) as bigint
      return { res: childContextKey, replyBytes: 0 }
    }
    case AuthorityOpcode.FORK_EXIT_CHILD: {
      const modeVal = Number(frame.arg2)
      const mode = forkExitModeFromWire(modeVal)
      if (mode === undefined) {
        throw new VfsErrnoError(Errno.EINVAL, `Invalid FORK_EXIT_CHILD mode ${modeVal}`)
      }
      await serve({
        type: "forkExitChild",
        parentLaneId: Number(frame.arg0),
        childContextKey: frame.arg1,
        mode,
      })
      return { res: 0n, replyBytes: 0 }
    }
    default:
      throw new VfsErrnoError(Errno.EBADF, "An authority lane may only run authority opcodes")
  }
}

/** The full reply payload stays available to the stage, including after a FIFO wait. */
async function stageReply(
  serve: AuthorityServer,
  staged: StageContextResult,
  payload: Uint8Array,
): Promise<AuthorityFrameResult> {
  try {
    const replyBytes = encodeStageContextReply(
      staged.preopenFds,
      staged.vfsEntries,
      staged.stagedCwd,
      payload,
    )
    return { res: staged.childContextKey, replyBytes }
  } catch (err) {
    await serve({ type: "retireContext", contextKey: staged.childContextKey }).catch(() => {})
    throw err
  }
}

function writeReadyStages(stages: StageCompletions, payload: Uint8Array): number {
  const cursor = new BinaryCursor(payload)
  for (const key of stages.ready()) {
    if (cursor.offset === payload.byteLength) break
    cursor.writeU64(key)
  }
  return cursor.offset
}

export function decodeReadyStages(payload: Uint8Array): bigint[] {
  const cursor = new BinaryCursor(payload)
  const keys: bigint[] = []
  while (cursor.offset < payload.byteLength) keys.push(cursor.readU64())
  return keys
}
