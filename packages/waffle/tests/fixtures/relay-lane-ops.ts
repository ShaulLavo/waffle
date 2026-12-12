import { ProcessError } from "../../core/control/errors.js"
import type { DescriptorTable } from "../../core/descriptors.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../../core/rights.js"
import { LOOKUP_SYMLINK_FOLLOW } from "../../core/wasi/preview1-flags.js"
import { runTtyIoctl } from "../../proc/abi/tty.js"
import type { PipeEndpointHandle } from "../../proc/pipes.js"
import type { WorkerProcessTransport } from "../../proc/worker-client.js"
import { ttyIoctlOutputLength } from "../../proc/tty/table.js"
import { guestModule } from "./publication-wasm.js"

/** What a relay test asks the lane on the other thread to do. */
export const RelayLaneOp = {
  READ: "read",
  WRITE: "write",
  CLOSE: "close",
  DUP: "dup",
  READINESS: "readiness",
  /** The kernel slot (`fd`, incarnation) the lane's descriptor `fd` binds. */
  SLOT: "slot",
  /** One `ENDPOINT_IO` on `slot`, straight through the relay client. */
  RELAY: "relay",
  /**
   * One nonblocking read of `fd`'s stream, past the WASI layer's own right check, as a transfer
   * that passed that check before another lane narrowed the slot does.
   */
  STREAM_READ: "stream-read",
  /** One `poll_oneoff` for `fd` readable, with no timeout. */
  POLL: "poll",
  SPAWN: "spawn",
  EXEC: "exec",
  /** `fd_seek` by `offset` from `whence`: the errno and the new offset. */
  SEEK: "seek",
  /** `fd_tell`: the errno and the offset. */
  TELL: "tell",
  /** `fd_filestat_get`: the errno, the file type and the size. */
  FILESTAT: "filestat",
  /**
   * `fd_fdstat_get`: the errno, the file type, which tells a terminal (`isatty`), and the status
   * flags (`F_GETFL`).
   */
  FDSTAT: "fdstat",
  /** Set close-on-exec on `fd`, as `fcntl(F_SETFD, FD_CLOEXEC)` does: the errno. */
  CLOEXEC: "cloexec",
  /** A terminal ioctl `request` with `payload` as its input: the result and any output bytes. */
  IOCTL: "ioctl",
  /** Install `pipe`'s two ends in the lane's own table, which then holds both rings. */
  PIPE: "pipe",
  /** Open a pty for process `pid` through the lane's own owner transport (`LanePty`). */
  OPEN_PTY: "open-pty",
  /** `path_open` of `text` under `/` with `oflags`, `rights` and `fdflags`: its errno and fd. */
  OPEN: "open",
  /** `path_mkfifo` of `text` under `/`, through the lane's libc profile: its errno. */
  MKFIFO: "mkfifo",
  /**
   * Bind the endpoint slot `fd` a spawn or exec staged for the lane's process at guest fd `target`,
   * with `rights` (a write end's by default), through the process codec's endpoint import, as a
   * starting image does.
   */
  IMPORT_ENDPOINT: "import-endpoint",
  /**
   * `count` rounds of writing `text` to `fd` and reading it back from `target`, for the endpoint
   * relay benchmark: the errno and the elapsed milliseconds.
   */
  ECHO_LOOP: "echo-loop",
  /**
   * The lane's descriptor table enters Phase 1 fork child mode, once the kernel rebound the lane to
   * the fork child (`DescriptorTable.enterForkChild`).
   */
  FORK_ENTER: "fork-enter",
  /** The lane's descriptor table returns to its parent's, once the kernel rebound the lane back. */
  FORK_EXIT: "fork-exit",
  /**
   * Describe an exact exec of the process's descriptors, as the image posts it: its bindings and
   * descriptor tokens (`DescribedImage`).
   */
  DESCRIBE_EXEC: "describe-exec",
  /**
   * Plan an exact spawn of the process's descriptors on the owner's root `transport`, as the image
   * publishes it: the owner request and its attachment (`OwnerSpawnPlan`). With `legacy`, the
   * spawn names `fd` (`SpawnRequest.fds`) and stages one file action, `dup2(target, fd)` with
   * `target`, so the owner stages the child's table from the fds it names
   * (`StageContextRequest.heldFds`), at their own numbers.
   */
  PLAN_SPAWN: "plan-spawn",
  /**
   * Install a launched image's `bindings` and `resources` in the lane's table, through the process
   * bindings a starting Worker builds (`processBindingOptions`): the errno.
   */
  INSTALL_BINDINGS: "install-bindings",
} as const
export type RelayLaneOpName = (typeof RelayLaneOp)[keyof typeof RelayLaneOp]

/** The relay client operation a `RelayLaneOp.RELAY` request makes. */
export const RelayIo = {
  READ: "read",
  WRITE: "write",
  POLL: "poll",
  /** Seek by `offset` from `whence`. */
  SEEK: "seek",
  TELL: "tell",
} as const
export type RelayIoName = (typeof RelayIo)[keyof typeof RelayIo]

/** The relay lane's wait cells, one Int32 each in the control buffer the test shares with it. */
export const RelayControl = {
  /** Non-zero: a signal is pending, so a blocked transfer returns EINTR. */
  INTERRUPT: 0,
  /** Non-zero: the job is stopped, so a transfer parks until it clears. */
  STOP: 1,
  /**
   * Counts each time the lane's current operation was served: answered, or a relayed transfer it
   * makes found nothing to move and is about to wait. A test whose thread is blocked waits on it.
   */
  SERVED: 2,
} as const
export const RELAY_CONTROL_BYTES = 12

/** The base rights of a relay test pipe's read and write ends. */
export const PIPE_READ_RIGHTS = RIGHT_FD_READ | RIGHT_POLL_FD_READWRITE
export const PIPE_WRITE_RIGHTS = RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE

/**
 * Where lane B stops once it claimed a reply's releases, before it runs them: one Int32 each in
 * the gate buffer the test shares with it.
 */
export const ReleaseGate = {
  /** Set by the lane once it is stopped there. */
  PARKED: 0,
  /** Set by the test to let the lane run its releases. */
  OPEN: 1,
} as const
export const RELEASE_GATE_BYTES = 8

export interface RelaySlotRef {
  readonly fd: number
  readonly incarnation: number
}

export interface RelayLaneRequest {
  readonly type: "op"
  readonly op: RelayLaneOpName
  readonly fd: number
  readonly count?: number
  readonly text?: string
  readonly io?: RelayIoName
  readonly slot?: RelaySlotRef
  readonly offset?: bigint
  readonly whence?: number
  readonly oflags?: number
  readonly rights?: bigint
  readonly fdflags?: number
  /** The directory an `OPEN` looks `text` up under: `/` by default. */
  readonly dirfd?: number
  /** An `IOCTL`'s request number. */
  readonly request?: number
  /** An `IOCTL`'s input bytes. */
  readonly payload?: Uint8Array
  /** A `PIPE`'s two end handles. */
  readonly pipe?: { readonly read: PipeEndpointHandle; readonly write: PipeEndpointHandle }
  /** An `OPEN_PTY`'s process. */
  readonly pid?: number
  /** The guest fd an `IMPORT_ENDPOINT` binds the slot at, or a legacy `PLAN_SPAWN` dup2s from. */
  readonly target?: number
  /**
   * A `SPAWN` or `PLAN_SPAWN` names `fd` as the child's fd 1 (`SpawnRequest.fds`), not its exact
   * descriptors.
   */
  readonly legacy?: boolean
  /** A `PLAN_SPAWN`'s owner root transport. */
  readonly transport?: WorkerProcessTransport
  /** An `INSTALL_BINDINGS`'s image bindings. */
  readonly bindings?: WorkerProcessTransport["bindings"]
  /** An `INSTALL_BINDINGS`'s joined descriptor tokens. */
  readonly resources?: readonly unknown[]
}

/** What a `DESCRIBE_EXEC` posted. */
export interface DescribedImage {
  readonly bindings: WorkerProcessTransport["bindings"]
  readonly resources: readonly unknown[]
}

/** What a `PIPE` installed: the descriptors of its two ends. */
export interface PipeFds {
  readonly read: number
  readonly write: number
}

/** What an `IOCTL` returned: the result, and the request's output bytes when it has any. */
export interface IoctlResult {
  readonly result: number
  readonly output: Uint8Array
}

/** What an `FDSTAT` returned. */
export interface FdstatResult {
  readonly errno: number
  readonly filetype: number
  readonly fdflags: number
}

/** What an `OPEN` returned. */
export interface OpenResult {
  readonly errno: number
  readonly fd: number
}

/** What a `SEEK` or `TELL` returned. */
export interface OffsetResult {
  readonly errno: number
  readonly offset: bigint
}

/** What a `FILESTAT` returned. */
export interface FilestatResult {
  readonly errno: number
  readonly ino: bigint
  readonly filetype: number
  readonly size: bigint
}

/** What a `RelayLaneOp.RELAY` transfer returned: bytes or a negative errno, or readiness. */
export interface RelayIoResult {
  readonly result?: number
  /** A `SEEK` or `TELL`'s offset. */
  readonly offset?: bigint
  readonly text?: string
  readonly error?: number
}

/** What a `RelayLaneOp.POLL` returned: its errno, and each event's type. */
export interface PollResult {
  readonly errno: number
  readonly events: readonly number[]
}

/** A spawn or exec attempt: the process errno it was refused with, or `0`. */
export interface ProcessAttempt {
  readonly errno: number
  readonly posted: number
  /** The kinds of the descriptor tokens a planned spawn or exec carries, in reference order. */
  readonly resources?: readonly unknown[]
}

/** The Preview 1 calls both relay test lanes make. */
export function relayLanePreview1(): WebAssembly.Module {
  return guestModule("wasi_snapshot_preview1", [
    { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
    { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
    { name: "fd_close", parameters: ["i32"] },
    { name: "fd_fdstat_set_rights", parameters: ["i32", "i64", "i64"] },
    { name: "fd_fdstat_get", parameters: ["i32", "i32"] },
    { name: "fd_fdstat_set_flags", parameters: ["i32", "i32"] },
    { name: "poll_oneoff", parameters: ["i32", "i32", "i32", "i32"] },
    { name: "fd_seek", parameters: ["i32", "i64", "i32", "i32"] },
    { name: "fd_tell", parameters: ["i32", "i32"] },
    { name: "fd_filestat_get", parameters: ["i32", "i32"] },
    {
      name: "path_open",
      parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
    },
    { name: "path_rename", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
  ])
}

/** Scratch the offset and filestat calls write into, past the read and poll buffers. */
const OFFSET_OUT = 1536
const FILESTAT_OUT = 1600
const FILESTAT_INO = 8
const FILESTAT_FILETYPE = 16
const FILESTAT_SIZE = 32
const FDSTAT_OUT = 1664
const OPEN_OUT = 1784
const OPEN_PATH = 1792
/** Where `renameLane` stages its new name, after the old one at `OPEN_PATH`. */
const RENAME_TO = 1920
/** The `/` preopen every relay test lane opens names under. */
const ROOT_FD = 3
const MKFIFO_MODE = 0o644
/** Where an ioctl's argument is staged, past the other scratch. */
const IOCTL_ARG = 2048

/** The lane calls a relay test makes on either thread. */
interface CallingLane {
  readonly memory: WebAssembly.Memory
  call(name: string, ...args: (number | bigint)[]): number
}

/** The libc-profile module a lane that makes, opens and truncates FIFOs links. */
export function fifoProfile(): WebAssembly.Module {
  return guestModule("runtime_fs", [
    {
      name: "path_open_mode",
      parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32", "i32"],
    },
    { name: "path_mkfifo", parameters: ["i32", "i32", "i32", "i32"] },
    { name: "path_truncate", parameters: ["i32", "i32", "i32", "i64"] },
  ])
}

/** `mkfifo` of `path` under `/` on `lane`, which links `fifoProfile()`. */
export function mkfifoLane(
  lane: { readonly memory: WebAssembly.Memory; profileCall: CallingLane["call"] },
  path: string,
): number {
  const encoded = new TextEncoder().encode(path)
  new Uint8Array(lane.memory.buffer).set(encoded, OPEN_PATH)
  return lane.profileCall("path_mkfifo", ROOT_FD, OPEN_PATH, encoded.length, MKFIFO_MODE)
}

/** `fd_seek` on `lane`. */
export function seekLane(
  lane: CallingLane,
  fd: number,
  offset: bigint,
  whence: number,
): OffsetResult {
  const errno = lane.call("fd_seek", fd, offset, whence, OFFSET_OUT)
  const offsetOut = new DataView(lane.memory.buffer).getBigUint64(OFFSET_OUT, true)
  return { errno, offset: errno === 0 ? offsetOut : 0n }
}

/** `fd_tell` on `lane`. */
export function tellLane(lane: CallingLane, fd: number): OffsetResult {
  const errno = lane.call("fd_tell", fd, OFFSET_OUT)
  const offsetOut = new DataView(lane.memory.buffer).getBigUint64(OFFSET_OUT, true)
  return { errno, offset: errno === 0 ? offsetOut : 0n }
}

/** `fd_filestat_get` on `lane`. */
export function filestatLane(lane: CallingLane, fd: number): FilestatResult {
  const errno = lane.call("fd_filestat_get", fd, FILESTAT_OUT)
  const view = new DataView(lane.memory.buffer)
  return {
    errno,
    ino: errno === 0 ? view.getBigUint64(FILESTAT_OUT + FILESTAT_INO, true) : 0n,
    filetype: errno === 0 ? view.getUint8(FILESTAT_OUT + FILESTAT_FILETYPE) : 0,
    size: errno === 0 ? view.getBigUint64(FILESTAT_OUT + FILESTAT_SIZE, true) : 0n,
  }
}

/** `fd_fdstat_get` on `lane`. */
export function fdstatLane(lane: CallingLane, fd: number): FdstatResult {
  const errno = lane.call("fd_fdstat_get", fd, FDSTAT_OUT)
  if (errno !== 0) return { errno, filetype: 0, fdflags: 0 }
  const view = new DataView(lane.memory.buffer)
  // A Preview 1 fdstat: the file type byte, then the 16-bit flags at offset 2.
  return {
    errno,
    filetype: view.getUint8(FDSTAT_OUT),
    fdflags: view.getUint16(FDSTAT_OUT + 2, true),
  }
}

/** A terminal ioctl on `lane`'s descriptor `fd`, through the guest ABI's own dispatch. */
export function ioctlLane(
  lane: CallingLane,
  descriptors: DescriptorTable,
  fd: number,
  request: number,
  payload: Uint8Array = new Uint8Array(0),
): IoctlResult {
  const span = (ptr: number, length: number) => new Uint8Array(lane.memory.buffer, ptr, length)
  span(IOCTL_ARG, payload.byteLength).set(payload)
  let result: number
  try {
    result = runTtyIoctl(
      {
        pid: 1,
        descriptors,
        span,
        view: (ptr, length) => new DataView(lane.memory.buffer, ptr, length),
      },
      fd,
      request,
      IOCTL_ARG,
    )
  } catch (error) {
    // The guest ABI answers a refused ioctl with its errno.
    if (!(error instanceof ProcessError)) throw error
    result = -error.errno
  }
  const outLength = result === 0 ? ttyIoctlOutputLength(request) : 0
  return { result, output: span(IOCTL_ARG, outLength).slice() }
}

/** `path_rename` of `from` to `to`, both under `/`, on `lane`: the errno. */
export function renameLane(lane: CallingLane, from: string, to: string): number {
  const encoder = new TextEncoder()
  const source = encoder.encode(from)
  const target = encoder.encode(to)
  const memory = new Uint8Array(lane.memory.buffer)
  memory.set(source, OPEN_PATH)
  memory.set(target, RENAME_TO)
  return lane.call(
    "path_rename",
    ROOT_FD,
    OPEN_PATH,
    source.length,
    ROOT_FD,
    RENAME_TO,
    target.length,
  )
}

/** `path_open` of `path` under `dirfd`, `/` by default, on `lane`. */
export function openLane(
  lane: CallingLane,
  path: string,
  options: {
    readonly oflags?: number
    readonly rights?: bigint
    readonly fdflags?: number
    readonly dirfd?: number
  } = {},
): OpenResult {
  const encoded = new TextEncoder().encode(path)
  new Uint8Array(lane.memory.buffer).set(encoded, OPEN_PATH)
  const errno = lane.call(
    "path_open",
    options.dirfd ?? ROOT_FD,
    LOOKUP_SYMLINK_FOLLOW,
    OPEN_PATH,
    encoded.length,
    options.oflags ?? 0,
    options.rights ?? 0n,
    0n,
    options.fdflags ?? 0,
    OPEN_OUT,
  )
  const fd = errno === 0 ? new DataView(lane.memory.buffer).getUint32(OPEN_OUT, true) : -1
  return { errno, fd }
}
