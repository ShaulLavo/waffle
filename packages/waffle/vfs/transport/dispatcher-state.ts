import { IMAGE_INACTIVE, ParkLaneWord } from "../../core/control/park-lane.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { CallerContext, OpenOptions } from "../types.js"
import type { AuthorityServer } from "./authority-lane.js"
import { loadGrantRequirements, type GrantRequirement } from "./grant-requirements.js"
import {
  AUTHORITY_INCARNATION_MAX,
  DoorbellState,
  LANE_PAYLOAD_BYTES,
  LaneState,
  OpenFlagBit,
  VfsOpcode,
  WORD_ARG0_HI,
  WORD_ARG0_LO,
  WORD_ARG1_HI,
  WORD_ARG1_LO,
  WORD_ARG2_HI,
  WORD_ARG2_LO,
  WORD_AUX_LEN,
  WORD_CANCEL,
  WORD_DOORBELL_SEQ,
  WORD_DOORBELL_STATE,
  WORD_FLAGS,
  WORD_FRAME_LEN,
  WORD_KICK_ARMED,
  WORD_OPCODE,
  WORD_PIN_DESC_ID,
  WORD_REQUEST_INCARNATION,
  WORD_STATE,
  WORD_WATCH_KICK_ARMED,
  loadI64,
  loadU64,
  type LaneView,
  LaneCancel,
  PIN_DESC_NONE,
} from "./lane-layout.js"
import { KickFlag } from "../../proc/intrinsics/host.js"
import { OpenAccess } from "../../core/open-access.js"
import type { CanonicalOfdResource } from "../kernel/ofd.js"
import { OfdResourceKind } from "../kernel/ofd-resource-kind.js"

const EMPTY_PAYLOAD = new Uint8Array(0)

export interface RequestSnapshot {
  readonly incarnation: number
  readonly opcode: number
  readonly flags: number
  readonly arg0: bigint
  readonly arg1: bigint
  readonly arg2: bigint
  readonly frameLen: number
  readonly auxLen: number
  readonly payload: Uint8Array
  readonly caller: CallerContext
  /** The WASI rights the request runs under (`WORD_GRANT_REQUIREMENTS`). */
  readonly grantRequirements: readonly GrantRequirement[]
}

export interface AttachedLaneState {
  readonly view: LaneView
  /** Doorbell / reply-kick MessagePort (present for both guest and authority lanes). */
  readonly port: MessagePort | undefined
  /** Full park lane, or a short wake word, woken alongside `WORD_WAIT_SEQ` and `WORD_WATCH_SEQ`. */
  readonly park: Int32Array | undefined
  /** Set on an authority lane: it has no process binding and may only run authority opcodes. */
  readonly authority: AuthorityServer | undefined
  readonly baseContext: number
  readonly baseGeneration: bigint
  readonly baseContextKey: bigint
  context: number
  processGeneration: bigint
  activeContextKey: bigint
  readonly attachGeneration: number
  lastIncarnation: number
  activeIncarnation: number
  active: boolean
  detached: boolean
  waitAsyncArmed: boolean
  frameWaiter: (() => void) | undefined
  frameExpectedState: number
  cancelController: AbortController | undefined
  unsubCancel: (() => void) | undefined
  unsubPin: (() => void) | undefined
  /** The request this lane is executing, joined before its detach is acknowledged. */
  activeTask: Promise<void> | undefined
}

/** Shared aggregate scratch byte budget across all lanes in one owner (Spec §10.3: 4 MiB). */
export class ScratchByteBudget {
  private used = 0

  constructor(readonly limitBytes: number) {}

  get usedBytes(): number {
    return this.used
  }

  available(): number {
    return Math.max(0, this.limitBytes - this.used)
  }

  reserve(bytes: number): void {
    if (bytes <= 0) return
    if (this.used + bytes > this.limitBytes) {
      throw new VfsErrnoError(
        Errno.ENOMEM,
        `Aggregate owner write scratch limit (${this.limitBytes} B) exceeded`,
      )
    }
    this.used += bytes
  }

  release(bytes: number): void {
    if (bytes <= 0) return
    this.used = Math.max(0, this.used - bytes)
  }
}

export function cloneCaller(caller: CallerContext): CallerContext {
  return { ...caller, groups: Array.from(caller.groups ?? []) }
}

/**
 * The same caller identity: the context key a lane attaches to and its credentials. The umask is
 * the kernel's live context state, which a lane never sets. A record found by the caller's own key
 * always matches on the key, so only the credentials can differ there.
 */
export function callersEqual(a: CallerContext, b: CallerContext): boolean {
  if (a.contextKey !== b.contextKey || a.uid !== b.uid || a.gid !== b.gid) return false
  const ag = a.groups ?? []
  const bg = b.groups ?? []
  if (ag.length !== bg.length) return false
  for (let i = 0; i < ag.length; i++) {
    if (ag[i] !== bg[i]) return false
  }
  return true
}

/** An absent count means the dispatcher can reply immediately without starting a transfer. */
export function decodeWriteCount(
  req: RequestSnapshot,
  resource: CanonicalOfdResource,
): number | undefined {
  const count = Number(req.arg2)
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid write byte count")
  }
  if (req.opcode === VfsOpcode.APPEND_FD) {
    if (resource.kind !== OfdResourceKind.VFS) {
      throw new VfsErrnoError(Errno.EINVAL, "append requires a VFS file descriptor")
    }
    return count
  }
  if (count > 0) return count
  // Ordinary empty writes must not wait behind a parked cursor or inode writer.
  if (req.opcode === VfsOpcode.PWRITE || resource.kind !== OfdResourceKind.VFS) return undefined
  return resource.file.control ? count : undefined
}

function decodeOpenAccess(flags: number): OpenOptions["access"] {
  if ((flags & OpenFlagBit.SEARCH) !== 0) return OpenAccess.SEARCH
  const r = (flags & OpenFlagBit.READ) !== 0
  const w = (flags & OpenFlagBit.WRITE) !== 0
  if (r && w) return OpenAccess.READWRITE
  if (w) return OpenAccess.WRITE
  return OpenAccess.READ
}

export function decodeOpenOptions(flags: number, mode: number): OpenOptions {
  return {
    access: decodeOpenAccess(flags),
    create: (flags & OpenFlagBit.CREATE) !== 0,
    exclusive: (flags & OpenFlagBit.EXCLUSIVE) !== 0,
    truncate: (flags & OpenFlagBit.TRUNCATE) !== 0,
    append: (flags & OpenFlagBit.APPEND) !== 0,
    noFollow: (flags & OpenFlagBit.NOFOLLOW) !== 0,
    sync: (flags & OpenFlagBit.SYNC) !== 0,
    directory: (flags & OpenFlagBit.DIRECTORY) !== 0,
    mode: mode & 0o7777,
  }
}

export function snapshotArgs(view: LaneView, caller: CallerContext): RequestSnapshot {
  const ctrl = view.ctrl
  const incarnation = Atomics.load(ctrl, WORD_REQUEST_INCARNATION)
  const opcode = Atomics.load(ctrl, WORD_OPCODE)
  const flags = Atomics.load(ctrl, WORD_FLAGS)
  const frameLen = Math.max(0, Math.min(LANE_PAYLOAD_BYTES, Atomics.load(ctrl, WORD_FRAME_LEN)))
  const auxLen = Math.max(0, Math.min(LANE_PAYLOAD_BYTES, Atomics.load(ctrl, WORD_AUX_LEN)))
  const copyLen = Math.min(LANE_PAYLOAD_BYTES, Math.max(frameLen, frameLen + auxLen))
  const isWriteOp =
    opcode === VfsOpcode.WRITE || opcode === VfsOpcode.PWRITE || opcode === VfsOpcode.APPEND_FD
  return {
    incarnation,
    opcode,
    flags,
    arg0: loadI64(ctrl, WORD_ARG0_LO, WORD_ARG0_HI),
    arg1: loadI64(ctrl, WORD_ARG1_LO, WORD_ARG1_HI),
    arg2: loadU64(ctrl, WORD_ARG2_LO, WORD_ARG2_HI),
    frameLen,
    auxLen,
    // Write/pwrite synchronously snapshot frame 1 into their reserved scratch buffer before any await!
    payload: isWriteOp ? EMPTY_PAYLOAD : view.payload.slice(0, copyLen),
    caller,
    grantRequirements: loadGrantRequirements(ctrl),
  }
}

export function idleLane(
  view: LaneView,
  port: MessagePort | undefined,
  authority: AuthorityServer | undefined,
  context: number,
  processGeneration: bigint,
  contextKey = 0n,
  attachGeneration = 0,
  park?: Int32Array,
): AttachedLaneState {
  return {
    view,
    port,
    park,
    authority,
    baseContext: context,
    baseGeneration: processGeneration,
    baseContextKey: contextKey,
    context,
    processGeneration,
    activeContextKey: contextKey,
    attachGeneration,
    lastIncarnation: 0,
    activeIncarnation: 0,
    active: false,
    detached: false,
    waitAsyncArmed: false,
    frameWaiter: undefined,
    frameExpectedState: LaneState.IDLE,
    cancelController: undefined,
    unsubCancel: undefined,
    unsubPin: undefined,
    activeTask: undefined,
  }
}

export function isValidRequestIncarnation(state: AttachedLaneState, incarnation: number): boolean {
  if (incarnation < 1) return false
  if (incarnation > state.lastIncarnation) return true
  return (
    state.authority !== undefined &&
    state.lastIncarnation === AUTHORITY_INCARNATION_MAX &&
    incarnation === 1
  )
}

/** Abort the lane's admitted request and wake it if it waits on a guest frame. */
export function interruptRequest(state: AttachedLaneState): void {
  state.cancelController?.abort()
  const waiter = state.frameWaiter
  state.frameWaiter = undefined
  waiter?.()
}

/** Reset lane control words left by a retired attachment while preserving OWNER_LOST. */
export function resetLaneControlForAttach(ctrl: Int32Array): void {
  for (;;) {
    const cur = Atomics.load(ctrl, WORD_STATE)
    if (cur === LaneState.IDLE || cur === LaneState.OWNER_LOST) break
    if (Atomics.compareExchange(ctrl, WORD_STATE, cur, LaneState.IDLE) === cur) break
  }
  Atomics.store(ctrl, WORD_CANCEL, LaneCancel.NONE)
  Atomics.store(ctrl, WORD_DOORBELL_STATE, DoorbellState.IDLE)
  Atomics.store(ctrl, WORD_KICK_ARMED, KickFlag.DISARMED)
  // Preserve WORD_REPLY_KICK_ARMED: a guest awaiting attach may already have armed it.
  Atomics.store(ctrl, WORD_WATCH_KICK_ARMED, KickFlag.DISARMED)
  Atomics.store(ctrl, WORD_PIN_DESC_ID, PIN_DESC_NONE)
  // Preserve monotonic WORD_DOORBELL_SEQ across re-attaches so a waiting reader never sees wrap/rewind.
  Atomics.add(ctrl, WORD_DOORBELL_SEQ, 1)
}

export interface ExecutionCounts {
  tasks: number
  running: number
}

/** Only the lane named by the image can count it. A cloned handle on another lane is an alias. */
export function executionCounts(
  lanes: Iterable<AttachedLaneState>,
  current: (state: AttachedLaneState) => boolean,
): Map<number, ExecutionCounts> {
  const counts = new Map<number, ExecutionCounts>()
  for (const lane of lanes) {
    const words = lane.park
    if (!words || words.length <= ParkLaneWord.ACTIVITY || !current(lane)) continue
    const activity = Atomics.load(words, ParkLaneWord.ACTIVITY)
    if (activity === IMAGE_INACTIVE || Math.abs(activity) !== lane.view.laneId) continue
    const entry = counts.get(lane.baseContext) ?? { tasks: 0, running: 0 }
    entry.tasks++
    if (activity > IMAGE_INACTIVE) entry.running++
    counts.set(lane.baseContext, entry)
  }
  return counts
}
