/** Wire constants shared by the page-side group owner and each member's worker. */

import type { LifetimeArm } from "../core/lifetime.js"
import { EAGAIN, EBADF, EINVAL, ENOMEM, ESRCH } from "../core/control/errno.js"

export const PAGE_BYTES = 65536
/** Bytes of one control cell or u32 guest result. */
export const U32_BYTES = Int32Array.BYTES_PER_ELEMENT
/** The wasm32 address space: 4 GiB. */
export const MAX_GROUP_PAGES = 65536

/** Negative WASI errno results returned by runtime_shm imports. */
export const GroupErrno = Object.freeze({
  AGAIN: EAGAIN,
  BADF: EBADF,
  INVAL: EINVAL,
  NOMEM: ENOMEM,
  SRCH: ESRCH,
})

/** Member-to-owner requests. Each carries a sequence number and four u32 arguments. */
export const GroupOp = Object.freeze({
  GROW: 1,
  CREATE: 2,
  ATTACH: 3,
  DETACH: 4,
  PIN: 5,
  ROUTE: 6,
  ACCEPT: 7,
  UNPIN: 8,
  PUBLISH: 9,
  OPEN: 10,
  WITHDRAW: 11,
  ROUTE_GROUP: 12,
})

export interface GroupRequestMessage {
  readonly seq: number
  readonly op: number
  readonly args: readonly [number, number, number, number]
}

/** The member's first message, before any request: its own lock client id. */
export interface GroupLifetimeMessage {
  readonly lifetime: string
}

/**
 * The owner's reply on a member port to {@link GroupLifetimeMessage}: `identified: true` once it
 * recorded the client id, or `identified: false` if the member was retained after a failed stop.
 * The member runs no guest code before `identified: true` arrives.
 */
export interface GroupLifetimeAck {
  readonly identified: boolean
}

/** Reply cells: [seq, status, r0..r6]. The owner stores results before publishing seq. */
export const REPLY_WORDS = 9
/** Cells of a reply: the sequence number of the last published reply, then status and r0..r6. */
export const ReplyCell = {
  Seq: 0,
  Status: 1,
  R0: 2,
  R1: 3,
  R2: 4,
  R3: 5,
  R4: 6,
  R5: 7,
  R6: 8,
} as const
/** First result cell: the status, followed by r0..r6. */
export const REPLY_RESULT_FIRST = ReplyCell.Status

/** Value of the closed and startup-revoked cells. */
export const CellFlag = {
  Clear: 0,
  Set: 1,
} as const

/** Private to one incarnation: pending epoch, unsigned byte address, width, closed, startup revoked. */
export const WAIT_EPOCH = 9
export const WAIT_ADDR = REPLY_WORDS + 1
export const WAIT_WIDTH = REPLY_WORDS + 2
export const WAIT_CLOSED = REPLY_WORDS + 3
export const STARTUP_REVOKED = REPLY_WORDS + 4
const WAIT_RECORD_WORDS = 5
export const MEMBER_CELL_WORDS = REPLY_WORDS + WAIT_RECORD_WORDS
export const MEMBER_CELL_BYTES = MEMBER_CELL_WORDS * U32_BYTES

/**
 * Watch table in the control buffer. Owned by the group owner, never guest memory.
 * Header word 0 is the registration sequence. Each slot is four i32 words:
 * state (0 free, (member + 1) << 1 claimed, | 1 live), address, registration tag, and the
 * pending word: the tag until the first wake claims the hit by swapping it to 0. Members claim
 * and release only their own slots. The owner clears a stopped member's slots before its index
 * can be admitted again.
 */
export const WATCH_HEADER_WORDS = 4
export const WATCH_SLOT_WORDS = 4
/** Header word holding the registration sequence. */
export const WATCH_SEQUENCE = 0
/** Word offsets inside one watch slot. */
export const WatchSlot = {
  State: 0,
  Addr: 1,
  Tag: 2,
  Pending: 3,
} as const
/** `WatchSlot.State`: free, or `((member + 1) << WATCH_OWNER_SHIFT) | WATCH_LIVE` once claimed. */
export const WATCH_FREE = 0
export const WATCH_LIVE = 1
/** `WatchSlot.Pending` and `WatchSlot.Addr` of a slot with no registration or no unclaimed hit. */
export const WATCH_NONE = 0
export const WATCH_OWNER_SHIFT = 1

export function controlBytes(watches: number): number {
  return (WATCH_HEADER_WORDS + watches * WATCH_SLOT_WORDS) * 4
}

/** Broker-owned request field for one member incarnation. Never part of a guest-built request. */
export interface MemoryGroupMemberRequest {
  readonly memory: WebAssembly.Memory
  readonly control: SharedArrayBuffer
  readonly reply: SharedArrayBuffer
  readonly port: MessagePort
  /** Member slot, stable for this incarnation; watch ownership uses it. */
  readonly index: number
  readonly watches: number
  /** W2 reported parallelism for the group. */
  readonly parallelism: number
  /** Bytes of private stack carved for a PIE image. */
  readonly stackBytes: number
  /**
   * Web Locks this incarnation's agent holds from before guest code until its thread exits: it
   * queues on the owner-held anchors and holds the exit lock, then reports its lock client id
   * (`GroupLifetimeMessage`) and waits for the owner's `GroupLifetimeAck` before guest code. The
   * owner returns the member's pages only once the anchors prove the exit (core/lifetime.ts,
   * `LifetimeAnchors`). Absent where the owner has no Web Locks
   * API (Bun), which keeps release at the stop receipt.
   */
  readonly lifetime?: LifetimeArm
}
