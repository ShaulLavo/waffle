import {
  atomicsAdd,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  objectFreeze,
} from "../../proc/intrinsics/core.js"
import { OpenAccess } from "../../core/open-access.js"
import type { OpenOptions } from "../types.js"
import {
  atomicsWaitAsync,
  atomicsWaitAsyncFor,
  postCoalescedPortKick,
  type WaitAsyncResult,
} from "../../proc/intrinsics/host.js"

/**
 * Fixed 68 KiB (4 KiB control + 64 KiB payload) SAB lane layout (Spec Section 10.1).
 * Frozen post-Phase 0: includes one 32-bit atomic `namespaceEpoch` word inside the existing
 * 4 KiB lane control header for bounded guest-local stat/ENOENT caching with zero extra SABs
 * and zero mutable shared filesystem pages.
 */

export const LANE_CONTROL_BYTES = 4096
/** The control header in int32 words; the payload starts at this word. */
export const LANE_CONTROL_WORDS = LANE_CONTROL_BYTES / Int32Array.BYTES_PER_ELEMENT
export const LANE_PAYLOAD_BYTES = 65_536
export const LANE_TOTAL_BYTES = LANE_CONTROL_BYTES + LANE_PAYLOAD_BYTES // 69,632 B (68 KiB)
export const MAX_ADMITTED_LANES = 30 // 30 * 68 KiB = 2,040 KiB <= 2 MiB RPC lane budget
/** Default transport admission ceiling for single-syscall fused readFile & staged framed writes. */
export const MAX_FUSED_READ_BYTES = 4 * 1024 * 1024 // 4 MiB
export const MAX_FRAMED_WRITE_BYTES = 4 * 1024 * 1024 // 4 MiB

/**
 * 31-bit positive epoch ceiling. Upon reaching this ceiling the kernel transitions
 * WORD_NAMESPACE_EPOCH to sentinel 0 across all active lanes, permanently disabling
 * guest stat caching for the remainder of that owner epoch so wrap-around can never alias.
 */
export const NAMESPACE_EPOCH_WRAP_LIMIT = 0x7fff_ffff
export const NAMESPACE_EPOCH_DISABLED = 0

/** Int32 control header word indices (all accessed strictly via Atomics). */
export const WORD_STATE = 0
export const WORD_WAIT_SEQ = 1
export const WORD_REQUEST_INCARNATION = 2
export const WORD_OWNER_EPOCH = 3
export const WORD_OPCODE = 4
export const WORD_FLAGS = 5
export const WORD_CANCEL = 6
export const WORD_ERRNO = 7
export const WORD_FRAME_SEQ = 8
export const WORD_FRAME_LEN = 9
export const WORD_FRAME_EOF = 10
export const WORD_ARG0_LO = 11
export const WORD_ARG0_HI = 12
export const WORD_ARG1_LO = 13
export const WORD_ARG1_HI = 14
export const WORD_ARG2_LO = 15
export const WORD_ARG2_HI = 16
export const WORD_RES_LO = 17
export const WORD_RES_HI = 18
export const WORD_AUX_LEN = 19
export const WORD_DOORBELL_STATE = 20
export const WORD_NAMESPACE_EPOCH = 21
export const WORD_REPLY_EPOCH = 22
export const WORD_REPLY_FLAGS = 23
/** Kernel-published request incarnation echoed on every continuation frame and terminal reply. */
export const WORD_REPLY_INCARNATION = 24
/** Guest-published frame sequence echoed on every continuation ACK / input frame. */
export const WORD_GUEST_FRAME_SEQ = 25
/** Kernel-acknowledged attachment generation; a guest waits until this matches its connection. */
export const WORD_ATTACH_GENERATION = 26
/** Page-assigned latest attachment generation for this lane (non-zero signed Int32; 0 means unset). */
export const WORD_TARGET_GENERATION = 27
/** Four-word watch-cell slice (words 28..31); index 3 (word 31) counts committed watch records. */
export const WORD_WATCH_CELLS_BASE = 28
const WATCH_CELL_WORDS = 4
/** Offset of the committed-watch-record counter inside the watch-cell slice. */
export const WATCH_CELL_SEQ = 3
const WORD_WATCH_SEQ = WORD_WATCH_CELLS_BASE + WATCH_CELL_SEQ
/** Guest-published hazard-pointer pin word holding the active direct-plane `slotDescId` (`0` = unpinned). */
export const WORD_PIN_DESC_ID = 32
/** Monotonic guest/authority publish sequence bumped on every request, cancel, and frame. */
export const WORD_DOORBELL_SEQ = 33
/** Kernel-armed kick flag (`0` = draining/idle, `1` = armed `waitAsync` wants a coalesced port kick). */
export const WORD_KICK_ARMED = 34
/** Async client reply kick flag (`0` = active, `1` = async waiter wants a coalesced port reply kick). */
export const WORD_REPLY_KICK_ARMED = 35
/** Mixed-poll VFS watch kick flag (`1` = guest wants a coalesced Page `watch-wake` -> `directory.wake`). */
export const WORD_WATCH_KICK_ARMED = 36
/**
 * The WASI rights a request runs under: up to `GRANT_REQUIREMENT_SLOTS` requirements from
 * `WORD_GRANT_REQUIREMENTS`, `GrantRequirementWord.STRIDE` words each. A requirement names a
 * descriptor slot, its incarnation (`0`: any) and the rights the slot's exact grant must hold
 * (`GRANT_RIGHT_NONE`: unused). The kernel checks every requirement when it starts serving the
 * request. With `GRANT_RIGHT_ANY_OF` set, any one of the named rights suffices.
 */
export const WORD_GRANT_REQUIREMENTS = 37
export const GrantRequirementWord = objectFreeze({
  FD: 0,
  INCARNATION: 1,
  RIGHT_LO: 2,
  RIGHT_HI: 3,
  STRIDE: 4,
} as const)
export const GRANT_REQUIREMENT_SLOTS = 2
/** The rights word of an unused requirement. */
export const GRANT_RIGHT_NONE = 0n
/** Rights-word flag: any one of the named rights authorizes the request (rights use bits 0-33). */
export const GRANT_RIGHT_ANY_OF = 1n << 63n

export const LaneState = objectFreeze({
  IDLE: 0,
  REQUEST_READY: 1,
  IN_PROGRESS: 2,
  FRAME_TO_GUEST: 3,
  FRAME_FROM_GUEST: 4,
  DONE: 5,
  OWNER_LOST: 6,
} as const)

/** Cancel-request word: set by the guest, cleared when a request is published or a lane attaches. */
export const LaneCancel = objectFreeze({
  NONE: 0,
  REQUESTED: 1,
} as const)

/**
 * Words of the identity allocator SAB shared by one `SharedFilesystem`: lane ids, and the context
 * keys that name filesystem contexts. Process ids come only from the process owner.
 */
export const IdentityCounter = objectFreeze({
  NEXT_LANE_ID: 0,
  NEXT_CONTEXT: 1,
} as const)

/** `WORD_FRAME_EOF`: whether the published frame is the last of its reply. */
export const FrameEof = objectFreeze({
  MORE: 0,
  END: 1,
} as const)
/** `WORD_ERRNO` of a successful reply. */
export const ERRNO_NONE = 0
/** `WORD_FRAME_LEN` of a reply or continuation request that carries no payload. */
export const FRAME_LEN_NONE = 0
/** `WORD_PIN_DESC_ID` when no direct-plane descriptor is pinned. */
export const PIN_DESC_NONE = 0
/** `WORD_ATTACH_GENERATION` / `WORD_TARGET_GENERATION` before any attach. */
export const ATTACH_GENERATION_UNSET = 0
/** `WORD_OWNER_EPOCH` once the lane is owner-lost. */
export const OWNER_EPOCH_NONE = 0
/** `WORD_AUX_LEN` of a request that carries no auxiliary payload. */
export const AUX_LEN_NONE = 0
/** `WORD_GUEST_FRAME_SEQ` at the start of a request. */
export const GUEST_FRAME_SEQ_START = 0

export const DoorbellState = objectFreeze({
  IDLE: 0,
  SCHEDULED: 1,
  DRAINING: 2,
} as const)

export const VfsOpcode = {
  // 1 (STAT) and 3 (OPEN) were retired in favor of STAT_AT and OPENAT with dirFd = -1.
  FSTAT: 2,
  CLOSE: 4,
  /**
   * Duplicate slot `arg0 & 0xffffffff` at the lowest free fd at or above `arg0 >> 32` (`flags`:
   * `encodeDupFlags` bits). `res` is the new fd and the payload the new slot's
   * `encodeSlotDescription`.
   */
  DUP: 5,
  READ: 6,
  PREAD: 7,
  WRITE: 8,
  PWRITE: 9,
  SEEK: 10,
  // 11 (TRUNCATE) and 13–21 (MKDIR..SET_TIMES) and 25 (READDIR) were retired in favor of *_AT / READDIR_FD.
  FTRUNCATE: 12,
  SYNC: 22,
  FLOCK: 23,
  FCNTL_LOCK: 24,
  READ_FILE_FUSED: 26,
  // Phase 2 canonical semantics (K5-K9)
  /**
   * Replace slot `arg1` with a duplicate of slot `arg0` (`flags`: `Dup2Flag` bits plus
   * `OpenFlagBit.CLOEXEC`); `arg2` packs the expected source incarnation (high 32 bits) and the
   * expected destination incarnation (low 32 bits), `0` for any. With `Dup2Flag.MOVE` the source
   * slot closes in the same kernel turn.
   */
  DUP2: 27,
  /**
   * `fcntl` on slot `arg0`; `flags` is the `FcntlFdCmd`, `arg1` its argument and `arg2` the
   * expected slot incarnation (`0` for any). `F_SETFD` and `F_SETFL` reply with the slot's
   * generation step in `res` (`packGenerationStep`: before in the low 32 bits, after in the high).
   */
  FCNTL_FD: 28,
  CHDIR: 29,
  GETCWD: 30,
  // 31 (PIPE) was retired in favor of proc/pipes.ts.
  POLL: 32,
  // 33-41 (SOCK_*) were retired in favor of browser/net/ (N1).
  // 42 (PTY_IOCTL) was retired in favor of proc/tty/.
  // Phase 3 capability-relative directory preopen syscalls (§11.3)
  /**
   * Open `payload` relative to directory slot `arg0` (`-1`: the cwd) with mode `arg1`, at the
   * lowest free fd at or above `arg2`. A `RUNTIME` open ignores `arg2` and takes a band slot.
   */
  OPENAT: 43,
  READDIR_FD: 44,
  // Phase 5 WASI & directory-relative fast-path syscalls (§14 Phase 5)
  PROBE: 45,
  REALPATH: 46,
  FCHMOD: 47,
  FUTIMENS: 48,
  STAT_AT: 49,
  MKDIR_AT: 50,
  UNLINK_AT: 51,
  RMDIR_AT: 52,
  RENAME_AT: 53,
  LINK_AT: 54,
  SYMLINK_AT: 55,
  READLINK_AT: 56,
  APPEND_FD: 57,
  CHMOD_AT: 58,
  SET_TIMES_AT: 59,
  TRUNCATE_AT: 60,
  WATCH_OPEN: 61,
  WATCH_READ: 62,
  WATCH_CLOSE: 63,
  // 64-66 were the retired cross-process fd transfer opcodes.
  BIND_SOCKET_AT: 67,
  CONNECT_SOCKET_AT: 68,
  /**
   * Ready watches of drain group `arg0` on the calling lane, as one reply's entries; `res` 1
   * reports more. WATCH_OPEN with `arg1` 0 starts a group named by the returned watch id; a
   * nonzero `arg1` joins that group on the same lane, or fails with EINVAL once its last watch
   * has closed.
   */
  WATCH_DRAIN: 69,
  /**
   * POSIX `umask`: set the calling process's file-creation mask to `arg0 & 0777` and return the
   * previous mask in `res`. The mask lives in the process's caller context, which every create
   * in that process (any thread) applies, a spawned child inherits, and exec keeps.
   */
  UMASK: 70,
  /**
   * POSIX `faccessat`: check effective permissions `arg1` (`F_OK`/`R_OK`/`W_OK`/`X_OK`) on path
   * relative to directory FD `arg0` (`StatFlagBit.FOLLOW` / `StatFlagBit.ROOTED` in `flags`).
   * On success (`errno === 0`), `res` is `1n` when the resolved target is a directory, else `0n`.
   */
  ACCESS_AT: 71,
  /**
   * POSIX `fchdir`: change the active context's retained working directory to open directory
   * descriptor `arg0`.
   */
  FCHDIR: 72,
  /**
   * Describe slot `arg0` of the calling process (`arg1`: expected slot incarnation, `0` for any):
   * `res` is the fd; the payload is `encodeSlotDescription`, including the slot generation the
   * description is exact for.
   */
  DESCRIBE_SLOT: 73,
  /**
   * Narrow the WASI grant of slot `arg0 & 0xffffffff` (expected slot incarnation `arg0 >> 32`,
   * `0` for any) to base `arg1` and inheriting `arg2`; `flags` are `NarrowGrantFlag` bits. A
   * non-empty payload names the slot's preopen, once. Replies as `DESCRIBE_SLOT` afterwards.
   */
  NARROW_GRANT: 74,
  /**
   * Install a direct-plane endpoint slot at the calling process's lowest free fd, or with
   * `EndpointInstallFlag.EXACT_FD` at fd `arg0 >> 32`. An occupied target is replaced unless
   * `VACANT_ONLY` requests an atomic refusal with EEXIST. The endpoint kind is
   * `flags & EndpointInstallFlag.KIND_MASK` (`SlotKind.PIPE`, `TTY` or `DEVICE`), endpoint
   * `arg0 & 0xffffffff` (`0` for a pipe end asks the kernel to allocate one), WASI grant base
   * `arg1` and inheriting `arg2`, which the kernel bounds by what the kind can serve. `res` is the
   * new fd; the payload is the slot's `encodeSlotDescription`.
   */
  INSTALL_ENDPOINT: 75,
  /**
   * Install both ends of a new pipe at the calling process's two lowest free fds, or neither:
   * read-end WASI grant base `arg0`, write-end base `arg1`, `EndpointInstallFlag.CLOEXEC` in
   * `flags`. `res` is the read fd in its low 32 bits and the write fd in its high 32; the payload
   * is the read end's `encodeSlotDescription` followed by the write end's.
   */
  INSTALL_PIPE: 76,
  /**
   * Close `arg0` slots, best effort: the payload holds that many `(fd, expected slot
   * incarnation)` little-endian u32 pairs (`0` for any incarnation). A slot already closed or
   * replaced is skipped. Each slot closes on its own; `res` is the number of slots closed, or the
   * first slot's failure is the reply errno once the rest are closed.
   */
  CLOSE_MANY: 77,
  /**
   * Reserve fd `arg0` in the calling process for as long as the process lives, so the kernel never
   * allocates it (the guest's host-call descriptor). Refused with `EBUSY` while a slot holds it.
   */
  RESERVE_FD: 78,
  /**
   * Serve one nonblocking operation on an endpoint the calling realm cannot map: the endpoint the
   * caller's slot `arg0` binds at incarnation `arg2`, which the kernel reaches for the lane that
   * installed it (a pipe end's ring, or a synthetic file's offset cell). `flags` is the
   * `EndpointIoOp`; the slot's exact grant must hold its right: `RIGHT_FD_READ`, `RIGHT_FD_WRITE`,
   * `RIGHT_POLL_FD_READWRITE`, `RIGHT_FD_SEEK`, or for `TELL` either `RIGHT_FD_TELL` or
   * `RIGHT_FD_SEEK`. On a pipe end `READ` reads at most `arg1` bytes into the reply payload,
   * `WRITE` writes the request payload, and `res` is the byte count; `POLL` replies with
   * `EndpointReadiness` bits in `res`. A slot that is gone or replaced fails `EBADF`, a grant
   * without the right `ENOTCAPABLE`, a transfer that would block `EAGAIN`, and an endpoint the
   * kernel does not reach `ENOTSUP`.
   */
  ENDPOINT_IO: 79,
  /**
   * POSIX `mkfifo`: create a FIFO at `payload` beneath directory slot `arg0` (`-1`: the cwd) asking
   * permission bits `arg1`, under the caller's umask. `ROOTED` resolves it as `MKDIR_AT` does.
   */
  MKFIFO_AT: 80,
  /** No arguments. The online CPU count in `res` and the UTF-8 kernel release in the payload. */
  SYSTEM_INFO: 81,
} as const

// Frozen in place: the owner-operations check reads the opcode table as a plain object literal.
objectFreeze(VfsOpcode)

/**
 * Whether a request with `opcode` and `flags` changes nothing another request can observe: it reads
 * a slot, a file's bytes at an offset, a directory page by cookie or the namespace. Every other
 * request is a side effect. A switch rather than a module-level set, so bundles that never classify
 * requests, such as the kernel Worker, drop it.
 */
function readOnlyRequest(opcode: number, flags: number): boolean {
  switch (opcode) {
    case VfsOpcode.FSTAT:
    case VfsOpcode.PREAD:
    case VfsOpcode.GETCWD:
    case VfsOpcode.SYSTEM_INFO:
    case VfsOpcode.POLL:
    case VfsOpcode.READDIR_FD:
    case VfsOpcode.PROBE:
    case VfsOpcode.REALPATH:
    case VfsOpcode.STAT_AT:
    case VfsOpcode.READLINK_AT:
    case VfsOpcode.ACCESS_AT:
    case VfsOpcode.DESCRIBE_SLOT:
      return true
    case VfsOpcode.FCNTL_FD:
      return flags === FcntlFdCmd.F_GETFD || flags === FcntlFdCmd.F_GETFL
    case VfsOpcode.ENDPOINT_IO:
      return flags === EndpointIoOp.POLL || flags === EndpointIoOp.TELL
    default:
      return false
  }
}

/**
 * Whether a completed request with `opcode` and `flags` that answered `errno` may have changed
 * state another request can observe (a file's bytes or offset, the namespace, a slot, a lock). A
 * request that failed acted on nothing, except `CLOSE_MANY`, which closes every slot it can before
 * it answers the first failure. A call whose requests changed nothing can run again from the
 * start and answer as if it began later.
 */
export function requestChangedState(opcode: number, flags: number, errno: number): boolean {
  if (errno !== ERRNO_NONE && opcode !== VfsOpcode.CLOSE_MANY) return false
  return !readOnlyRequest(opcode, flags)
}

/** Set in a `READDIR_FD` reply's `res` when the directory holds entries past the reply's last. */
export const READDIR_HAS_MORE_BIT = 1n << 32n

/**
 * Authority-lane opcodes (disjoint from guest `VfsOpcode`, reserved at 0x100+ so new guest
 * opcodes cannot alias them). A guest lane sending any authority opcode is refused with EBADF.
 */
export const AuthorityOpcode = {
  /**
   * Authority lanes only. Clone the fds of live context `arg0` that the payload lists as int32
   * values into new context `arg1`, staged under the lane's id. `arg2` is the child's task pid;
   * 0 keeps the source's task and lock owner (an exec successor). The reply payload holds the child's fds in the same order.
   */
  SPAWN_FDS: 0x100,
  /** Authority lanes only: exit context `arg0` and release its descriptions. */
  EXIT_PROCESS: 0x101,
  /**
   * Authority lanes only: full context staging (snapshot all fds + ordered `posix_spawn` file
   * actions + `FD_CLOEXEC` drop + implicit preopens). `arg0` is the parent context or contextKey
   * (`StageContextFlagBit.BY_CONTEXT_KEY`), `arg1` is the child context, `arg2` packs its task
   * binding as `SPAWN_FDS` does (0 for none), and `flags` holds `StageContextFlagBit`. A
   * `SAME_TASK` child keeps its parent's task and lock owner. Reply returns `childContextKey` in
   * `res` and `preopenFds` in payload.
   */
  STAGE_CONTEXT: 0x102,
  /**
   * Authority lanes only: retire a context without releasing its task's inherited POSIX locks
   * (I5). When `arg0 !== 0`, retires context `arg0`; otherwise retires by `contextKey` in `arg1`.
   */
  RETIRE_CONTEXT: 0x103,
  /**
   * Authority lanes only: atomically enter Phase 1 fork child mode on guest lane `arg0`, creating
   * child context `arg1` for task `arg2`, borrowing the parent's `slotTableSab` in place.
   * Reply returns `childContextKey` in `res`.
   */
  FORK_ENTER_CHILD: 0x104,
  /**
   * Authority lanes only: idempotently exit Phase 1 fork child mode for `childContextKey = arg1`
   * (`arg0 = parentLaneId`, `arg2 = 0` for exit or `1` for exec-commit), restoring the parent's
   * `slotTableSab` and rebinding `parentLaneId` iff still bound to `childContextKey`.
   */
  FORK_EXIT_CHILD: 0x105,
  /** Ready child keys on this attachment as u64s. The result is the published wait sequence. */
  STAGED_READY: 0x106,
  /** Consume one completed spawn stage by child context key in arg0. */
  COLLECT_STAGED: 0x107,
} as const
// Frozen in place for the same reason as VfsOpcode.
objectFreeze(AuthorityOpcode)

export const StageContextFlagBit = objectFreeze({
  SAME_TASK: 1 << 0,
  DROP_CLOEXEC: 1 << 1,
  BY_CONTEXT_KEY: 1 << 2,
  WITH_EXPECTED_GRANTS: 1 << 3,
  SELECTED_FDS: 1 << 4,
  /** The root has a machine ID, so it serves `/etc/machine-id` (core/synthetic-files.ts). */
  HAS_MACHINE_ID: 1 << 5,
  HAS_GUEST_FDS: 1 << 6,
  INCLUDE_CWD: 1 << 7,
  /**
   * With `SELECTED_FDS`: the selected fds are the parent's to keep, at their own numbers and of any
   * kind, and one the parent does not hold is skipped (a spawn's file actions may name any fd).
   */
  HELD_FDS: 1 << 8,
  /** The payload ends with the child's image frame (`vfs/kernel/image-record.ts`). */
  WITH_IMAGE: 1 << 9,
  /** The payload lists the fds whose held pipe ends the child keeps by slot (`endpointFds`). */
  WITH_ENDPOINT_FDS: 1 << 10,
  /** Only spawn can release its turn while an open waits for a FIFO partner. */
  MAY_PEND: 1 << 11,
} as const)

export const SpawnFdsFlagBit = objectFreeze({
  WITH_INCARNATIONS: 1 << 0,
  /** Each entry also names the child fd the clone lands at (`(fd, incarnation, target)` words). */
  WITH_TARGETS: 1 << 1,
  /** The frame opens with the child's image frame, padded to a word, before the fd words. */
  WITH_IMAGE: 1 << 2,
} as const)

/** Positive signed 31-bit ceiling for serial authority-lane request incarnations (`1..0x7fffffff`). */
export const AUTHORITY_INCARNATION_MAX = 0x7fff_ffff

/** Most VFS descriptions one SPAWN_FDS may clone: 4 KiB each way inside the 64 KiB payload. */
export const MAX_SPAWN_FDS = 1024

export const OpenFlagBit = objectFreeze({
  READ: 1 << 0,
  WRITE: 1 << 1,
  CREATE: 1 << 2,
  EXCLUSIVE: 1 << 3,
  TRUNCATE: 1 << 4,
  APPEND: 1 << 5,
  NOFOLLOW: 1 << 6,
  SYNC: 1 << 7,
  DIRECTORY: 1 << 8,
  CLOEXEC: 1 << 9,
  NONBLOCK: 1 << 10,
  NOCTTY: 1 << 11,
  /** Resolve relative to directory FD with POSIX root-namespace semantics (crosses mounts, `..` to `/`). */
  ROOTED: 1 << 12,
  /** POSIX `O_SEARCH`: open a directory for traversal/lookup only (checks `ACCESS_EXEC`, not `ACCESS_READ`). */
  SEARCH: 1 << 13,
  /** Reopen `arg0`'s open inode as a fresh independent OFD (`payload` must be empty). */
  EMPTY_PATH: 1 << 14,
  /**
   * WASI `path_open`: the payload starts with the `GrantRequestLayout` rights request (24 bytes:
   * rights base and inheriting as little-endian u64, then the authority slot's fd as i32 and its
   * incarnation as u32, `0` for any). The kernel authorizes the rights against the authority
   * slot's grant (not `arg0`'s), when the open starts and again at its commit, and sets them as
   * the new slot's grant. `res` is the new fd and the payload its `encodeSlotDescription`.
   */
  WASI_GRANT: 1 << 15,
  /**
   * Allocate the new slot in the runtime band (`RUNTIME_FD_BASE`) instead of the lowest free guest
   * fd: the in-realm runtime's own cached directories, which no guest number may alias.
   */
  RUNTIME: 1 << 16,
} as const)

/** `INSTALL_ENDPOINT` and `INSTALL_PIPE` flag bits. */
export const EndpointInstallFlag = objectFreeze({
  /** The `SlotKind` of the new slot. */
  KIND_MASK: 0xf,
  CLOEXEC: 0x10,
  /** A pipe's write end, or a terminal pair's slave; clear for a read end or a master. */
  SECONDARY: 0x20,
  /** Install at the fd in `arg0`'s high 32 bits, replacing any slot there. */
  EXACT_FD: 0x40,
  /**
   * A terminal endpoint whose hold the installing lane hands the kernel: the process's last slot of
   * it then decides when the hold goes, released by the closing lane (`ReplyFlagBit.RELEASE_HERE`)
   * or by the kernel through the page.
   */
  HELD: 0x80,
  /** A terminal opened through `/dev/tty`: the slot's description keeps that identity. */
  VIA_CTTY: 0x100,
  /** An exact install must leave a slot won by another lane untouched. */
  VACANT_ONLY: 0x200,
} as const)

/**
 * `CLOSE` flag bits. A lane that holds the ring of the pipe end it closes says so with `HELD`; when
 * the close removes the process's last slot of that end and nothing pins it, the reply carries
 * `ReplyFlagBit.RELEASE_HERE` and the lane releases the ring reference itself. Otherwise the
 * kernel releases it once the last slot goes and the pins drop.
 */
export const CloseFlag = objectFreeze({
  HELD: 1,
} as const)

/**
 * A `CLOSE_MANY` entry's fd word with this bit set names a slot whose pipe-end ring the lane
 * holds, as `CloseFlag.HELD` does for `CLOSE`. Each entry's verdict is one reply payload byte,
 * `ReplyFlagBit.RELEASE_HERE` or `0`.
 */
export const CLOSE_ENTRY_HELD = 0x8000_0000

/**
 * `ENDPOINT_IO` operations. On a pipe end `READ`, `WRITE` and `POLL` move bytes or report the
 * ring's readiness. A synthetic file's text is the same in every realm, so the kernel relays only
 * its description's offset: `READ` claims up to `arg1` bytes and replies the claimed span's start
 * in `res` (the file length once the offset is at the end), `SEEK` moves the offset by `arg1` (a signed 64-bit delta) from the `VirtualWhence`
 * in the request payload's first byte and replies the new offset, and `TELL` replies the offset.
 */
export const EndpointIoOp = objectFreeze({
  READ: 0,
  WRITE: 1,
  POLL: 2,
  SEEK: 3,
  TELL: 4,
} as const)
export type EndpointIoOp = (typeof EndpointIoOp)[keyof typeof EndpointIoOp]

/** `ENDPOINT_IO` `POLL` reply bits. */
export const EndpointReadiness = objectFreeze({
  READABLE: 1,
  WRITABLE: 2,
  HANGUP: 4,
} as const)

/** `ENDPOINT_IO` `POLL` packs the readable byte count above the readiness bits. */
export const ENDPOINT_POLL_NBYTES_SHIFT = 8n

/** `DUP2` flag bits, beside `OpenFlagBit.CLOEXEC`. */
export const Dup2Flag = objectFreeze({
  /** `dup3`: refuse `oldFd === newFd`. */
  DUP3: 1,
  /** Close the source slot in the same kernel turn (`fd_renumber`, exact placement). */
  MOVE: 2,
  /**
   * Move the source slot to the lowest free runtime-band slot (`newFd` is ignored): its number is
   * free at once while whatever still holds the slot, such as an operation in flight, keeps it.
   */
  PARK: 4,
  /**
   * The lane holds the ring of the pipe end at the destination slot, as `CloseFlag.HELD` says for
   * `CLOSE`; the reply's `ReplyFlagBit.RELEASE_HERE` covers the replaced end.
   */
  REPLACED_HELD: 8,
} as const)

export const NarrowGrantFlag = objectFreeze({
  /** Also narrow the slot's kernel rights to the projection of the new base (`fd_fdstat_set_rights`). */
  KERNEL_RIGHTS: 1,
} as const)

/** The access bits an open request carries; a search open carries neither read nor write. */
export function openAccessFlags(access: OpenOptions["access"]): number {
  if (access === OpenAccess.SEARCH) return OpenFlagBit.SEARCH
  if (access === OpenAccess.WRITE) return OpenFlagBit.WRITE
  if (access === OpenAccess.READWRITE) return OpenFlagBit.READ | OpenFlagBit.WRITE
  return OpenFlagBit.READ
}

/** The bits of an open request that name its access and creation behavior, from named fields only. */
export function openOptionFlags(
  options: Pick<
    OpenOptions,
    "access" | "create" | "exclusive" | "truncate" | "append" | "noFollow" | "sync" | "directory"
  >,
): number {
  let flags = openAccessFlags(options.access)
  if (options.create) flags |= OpenFlagBit.CREATE
  if (options.exclusive) flags |= OpenFlagBit.EXCLUSIVE
  if (options.truncate) flags |= OpenFlagBit.TRUNCATE
  if (options.append) flags |= OpenFlagBit.APPEND
  if (options.noFollow) flags |= OpenFlagBit.NOFOLLOW
  if (options.sync) flags |= OpenFlagBit.SYNC
  if (options.directory) flags |= OpenFlagBit.DIRECTORY
  return flags
}

export const FcntlFdCmd = objectFreeze({
  F_DUPFD: 0,
  F_GETFD: 1,
  F_SETFD: 2,
  F_GETFL: 3,
  F_SETFL: 4,
  F_DUPFD_CLOEXEC: 5,
} as const)

export const FcntlLockCmd = objectFreeze({
  POSIX_SETLK: 0,
  POSIX_SETLKW: 1,
  POSIX_GETLK: 2,
  OFD_SETLK: 3,
  OFD_SETLKW: 4,
  OFD_GETLK: 5,
} as const)

export const StatFlagBit = objectFreeze({
  FOLLOW: 1 << 0,
  /** Resolve relative to directory FD with POSIX root-namespace semantics (crosses mounts, `..` to `/`). */
  ROOTED: 1 << 1,
} as const)

export const RenameFlagBit = objectFreeze({
  NOREPLACE: 1 << 0,
  EXCHANGE: 1 << 1,
  /** Resolve relative to directory FDs with POSIX root-namespace semantics. */
  ROOTED: 1 << 2,
} as const)

export const FtruncateFlagBit = objectFreeze({
  /** Only grow the file to the requested size; never shrink it. */
  GROW_ONLY: 1 << 0,
  /** Resolve relative to directory FD with POSIX root-namespace semantics (`TRUNCATE_AT`). */
  ROOTED: 1 << 1,
  /** `TRUNCATE_AT` with an empty path: truncate the inode descriptor `arg0` refers to, with the
   * permission a path to it would need, as `truncate("/proc/self/fd/N")` does. */
  EMPTY_PATH: 1 << 2,
} as const)

export const ReplyFlagBit = objectFreeze({
  CACHEABLE: 1 << 0,
  /** Returned on ENOENT from STAT_AT when the immediate parent directory exists and is searchable. */
  PARENT_EXISTS: 1 << 1,
  /**
   * The request closed or replaced the calling process's last slot of a pipe end whose ring the
   * lane said it holds, and nothing pins the end: the lane releases the ring reference now. The
   * lane claims it by clearing the bit in `WORD_REPLY_FLAGS` with a compare-and-swap as it collects
   * the reply. A kernel that ends the lane's attachment before that, by a detach or a re-attach
   * that replaces it, clears it the same way and releases the reference itself, so exactly one
   * side does. A `CLOSE_MANY` reply sets it when any entry's
   * verdict byte does, and the verdicts count only while the lane's claim succeeded.
   */
  RELEASE_HERE: 1 << 2,
  /** STAGE_CONTEXT returned a child key to collect in a later authority turn. */
  STAGE_PENDING: 1 << 3,
} as const)

export const ProbeFlagBit = objectFreeze({
  /** Resolve relative to directory FD with POSIX root-namespace semantics. */
  ROOTED: 1 << 0,
  /** Probe for a directory rather than a file. */
  DIRECTORY: 1 << 1,
  /** The caller's root has a machine ID, so it serves `/etc/machine-id` (core/synthetic-files.ts). */
  HAS_MACHINE_ID: 1 << 2,
} as const)

export const ProbeStatus = objectFreeze({
  ENOENT: 0,
  FILE: 1,
  DIRECTORY: 2,
  OTHER: 3,
  ERROR: 4,
} as const)

export const ERRNO_OWNER_LOST = -1

export class VfsOwnerLostError extends Error {
  readonly code = "OWNER_LOST" as const

  constructor(message = "Filesystem owner was terminated or replaced") {
    super(message)
  }
}

export interface CreatorLane {
  readonly laneId: number
  readonly generation: number
}

export interface LaneView {
  readonly laneId: number
  readonly sab: SharedArrayBuffer
  readonly ctrl: Int32Array
  readonly payload: Uint8Array
}

export function createLaneView(laneId: number, sab: SharedArrayBuffer): LaneView {
  if (sab.byteLength !== LANE_TOTAL_BYTES) {
    throw new Error(`Invalid VFS lane size: expected ${LANE_TOTAL_BYTES}, got ${sab.byteLength}`)
  }
  return {
    laneId,
    sab,
    ctrl: new Int32Array(sab, 0, LANE_CONTROL_WORDS),
    payload: new Uint8Array(sab, LANE_CONTROL_BYTES, LANE_PAYLOAD_BYTES),
  }
}

/** A lane's watch-cell slice as its own view. */
export function laneWatchCells(sab: SharedArrayBuffer): Int32Array {
  const offset = WORD_WATCH_CELLS_BASE * Int32Array.BYTES_PER_ELEMENT
  return new Int32Array(sab, offset, WATCH_CELL_WORDS)
}

export function storeI64(ctrl: Int32Array, loWord: number, hiWord: number, value: bigint): void {
  const lo = Number(BigInt.asIntN(32, value & 0xffff_ffffn))
  const hi = Number(BigInt.asIntN(32, (value >> 32n) & 0xffff_ffffn))
  atomicsStore(ctrl, loWord, lo)
  atomicsStore(ctrl, hiWord, hi)
}

export function loadI64(ctrl: Int32Array, loWord: number, hiWord: number): bigint {
  const lo = BigInt(atomicsLoad(ctrl, loWord) >>> 0)
  const hi = BigInt(atomicsLoad(ctrl, hiWord))
  return (hi << 32n) | lo
}

export function loadU64(ctrl: Int32Array, loWord: number, hiWord: number): bigint {
  const lo = BigInt(atomicsLoad(ctrl, loWord) >>> 0)
  const hi = BigInt(atomicsLoad(ctrl, hiWord) >>> 0)
  return (hi << 32n) | lo
}

/** Notify waiters on a lane after publishing all reply words and payload bytes. */
export function wakeLaneWaiters(ctrl: Int32Array, park?: Int32Array, port?: MessagePort): void {
  atomicsAdd(ctrl, WORD_WAIT_SEQ, 1)
  atomicsNotify(ctrl, WORD_WAIT_SEQ)
  if (park) {
    atomicsAdd(park, 0, 1)
    atomicsNotify(park, 0)
  }
  postCoalescedPortKick(ctrl, WORD_REPLY_KICK_ARMED, port)
}

/** Notify watch/notification waiters observing the lane's watch cell sequence word. */
export function wakeWatchWaiters(ctrl: Int32Array, park?: Int32Array): void {
  atomicsAdd(ctrl, WORD_WATCH_SEQ, 1)
  atomicsNotify(ctrl, WORD_WATCH_SEQ)
  if (park) {
    atomicsAdd(park, 0, 1)
    atomicsNotify(park, 0)
  }
}

/** Advance a non-zero signed Int32 attachment generation, wrapping past reserved 0. */
export function nextAttachGeneration(prev: number): number {
  const next = ((prev | 0) + 1) | 0
  return next === 0 ? 1 : next
}

/**
 * Compare two signed Int32 attachment generations in modular serial-number order.
 * Zero is reserved for "unacknowledged / no handoff" and always orders before any non-zero value.
 */
export function compareAttachGeneration(a: number, b: number): number {
  const ai = a | 0
  const bi = b | 0
  if (ai === bi) return 0
  if (ai === 0) return -1
  if (bi === 0) return 1
  return (ai - bi) | 0
}

/** Return the newer of two signed Int32 attachment generations. */
export function maxAttachGeneration(a: number, b: number): number {
  return compareAttachGeneration(a, b) >= 0 ? a | 0 : b | 0
}

/**
 * Arms one async waiter for `ctrl[index]` to leave `value`. Lane owners resolve it once at
 * construction; the default is {@link nativeLaneWordWait}.
 */
export type LaneWordWait = (ctrl: Int32Array, index: number, value: number) => WaitAsyncResult

/**
 * Native `Atomics.waitAsync`, with a recheck after `recheckMs` should a wake be lost, or none when
 * `recheckMs` is null. Call it only where `Atomics.waitAsync` exists.
 */
export function nativeLaneWordWait(recheckMs: number | null): LaneWordWait {
  if (recheckMs === null) return atomicsWaitAsync
  return (ctrl, index, value) => atomicsWaitAsyncFor(ctrl, index, value, recheckMs)
}
