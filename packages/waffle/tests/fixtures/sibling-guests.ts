import { O_CREAT } from "../../core/wasi/preview1-flags.js"
import { ThreadImageWorkers } from "../threads-runtime-images.js"
import { compileWat } from "./preview1-runtime.js"
import type { PackageProgram } from "../../programs/index.js"
import { ThreadedProgram, type ThreadedCommand } from "./threaded-program.js"

// Two images of one threaded process share one descriptor numbering, one grant per descriptor
// and one process-wide signal state, and wake each other through memory and kernel waits. Each
// guest runs main and one thread it spawns; both record what each call answered.

/** Handshake words: one side stores and wakes, the other waits for the value. */
export const GO = 64
export const DONE = 68
export const READY = 72
export const MAIN_READY = 76
/** A word nothing writes. */
export const NEVER = 80
export const WORD64 = 88
/** Path bytes, written by main before it spawns the thread. */
export const PATHS = 1024
export const BUFFER = 1280
export const READ_BUFFER = 1296
/** One iovec per image, so their calls never share an argument. */
export const MAIN_IOV = 1312
export const THREAD_IOV = 1328
export const MAIN_COUNT = 1344
export const THREAD_COUNT = 1348
export const MAIN_FD = 1352
export const THREAD_FD = 1356
export const SECOND_FD = 1360
export const PIPE = 1368
export const SIGSET = 1384
export const MAIN_MASK = 1392
export const THREAD_MASK = 1400
export const MAIN_PENDING = 1408
export const THREAD_PENDING = 1416
export const SIGINFO = 1424
export const THREAD_FDSTAT = 1472
export const NARROWED_FDSTAT = 1504
export const MAIN_FDSTAT = 1536
export const MAIN_FILESTAT = 1600
export const THREAD_FILESTAT = 1664
export const MAIN_CWD = 1728
export const THREAD_CWD = 1792
export const MAIN_CWD_LENGTH = 1856
export const THREAD_CWD_LENGTH = 1860
/** Each `keep(slot, …)` stores one answer here. */
const ANSWERS = 2048

/** The preopened `/` every spawned guest starts with. */
export const ROOT_FD = 3
export const FILESTAT_SIZE = 32
const SETTLE_NS = 20_000_000

const encoder = new TextEncoder()
const decoder = new TextDecoder()
export const answer = (slot: number) => ANSWERS + slot * 4
/** Store the i32 `expression` evaluates to in answer `slot`. */
export const keep = (slot: number, expression: string) =>
  `(i32.store (i32.const ${answer(slot)}) ${expression})`
export const bytes = (address: number, value: string) =>
  Array.from(
    encoder.encode(value),
    (byte, index) => `(i32.store8 (i32.const ${address + index}) (i32.const ${byte}))`,
  ).join("\n")
export const iovec = (iov: number, buffer: number, length: number) =>
  `(i32.store (i32.const ${iov}) (i32.const ${buffer})) (i32.store (i32.const ${iov + 4}) (i32.const ${length}))`
export const set = (address: number) => `(call $set (i32.const ${address}))`
export const awaitWord = (address: number) => `(call $await (i32.const ${address}))`
export const spawnThread = (argument = "(i32.const 0)") => `(drop (call $thread_spawn ${argument}))`
export const loaded = (address: number) => `(i32.load (i32.const ${address}))`
export const openCreating = (
  path: number,
  length: number,
  rights: bigint,
  out: number,
  at = ROOT_FD,
) =>
  `(call $path_open (i32.const ${at}) (i32.const 0) (i32.const ${path}) (i32.const ${length})
    (i32.const ${O_CREAT}) (i64.const ${rights}) (i64.const 0) (i32.const 0) (i32.const ${out}))`
export const pathSize = (path: number, length: number, out: number) =>
  `(call $path_filestat_get (i32.const ${ROOT_FD}) (i32.const 0) (i32.const ${path}) (i32.const ${length}) (i32.const ${out}))`
/** Sleep in a timed memory wait, so the other image reaches its next wait first. */
export const settle = `(drop (memory.atomic.wait32 (i32.const ${NEVER}) (i32.const 0) (i64.const ${SETTLE_NS})))`

/** A threaded command: `main` runs as `_start` then exits 0; `thread` runs, then sets DONE. */
export function threaded(
  main: string,
  thread: string,
  imports = "",
  declarations = "",
): Promise<Uint8Array<ArrayBuffer>> {
  return compileWat(
    "thread-siblings",
    `(module
      ${imports}
      (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
      (import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
      (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "path_filestat_get" (func $path_filestat_get (param i32 i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_seek" (func $fd_seek (param i32 i64 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_tell" (func $fd_tell (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_pread" (func $fd_pread (param i32 i32 i32 i64 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_pwrite" (func $fd_pwrite (param i32 i32 i32 i64 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_renumber" (func $fd_renumber (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_fdstat_get" (func $fd_fdstat_get (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_fdstat_set_rights" (func $fd_fdstat_set_rights (param i32 i64 i64) (result i32)))
      (import "wasi_snapshot_preview1" "fd_filestat_get" (func $fd_filestat_get (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "path_create_directory" (func $path_create_directory (param i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "path_rename" (func $path_rename (param i32 i32 i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll_oneoff (param i32 i32 i32 i32) (result i32)))
      (import "runtime_fs" "chdir" (func $chdir (param i32 i32) (result i32)))
      (import "runtime_fs" "getcwd" (func $getcwd (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
      (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
      (import "runtime_proc" "signal_mask" (func $signal_mask (param i32 i32 i32) (result i32)))
      (import "runtime_proc" "signal_pending" (func $signal_pending (param i32) (result i32)))
      (import "runtime_proc" "claim_signal" (func $claim_signal (param i32) (result i32)))
      (import "runtime_proc" "sigsuspend" (func $sigsuspend (param i32 i32) (result i32)))
      (import "env" "memory" (memory 2 512 shared))
      ${declarations}
      (func $set (param $address i32)
        (i32.atomic.store (local.get $address) (i32.const 1))
        (drop (memory.atomic.notify (local.get $address) (i32.const 8))))
      (func $await (param $address i32)
        (block $done (loop $again
          (br_if $done (i32.atomic.load (local.get $address)))
          (drop (memory.atomic.wait32 (local.get $address) (i32.const 0) (i64.const -1)))
          (br $again))))
      (func (export "_start") (local $i i32)
        ${main}
        (call $proc_exit (i32.const 0)))
      (func (export "wasi_thread_start") (param $tid i32) (param $arg i32) (local $i i32) (local $r i32)
        ${thread}
        ${set(DONE)}))`,
  )
}

/**
 * Runs sibling guests one at a time and reads the process's memory through its image Workers.
 * Dispose it after each test.
 */
export class SiblingGuests {
  readonly program = new ThreadedProgram()
  #workers: ThreadImageWorkers | undefined
  #restore: (() => void) | undefined

  get workers(): ThreadImageWorkers {
    if (!this.#workers) throw new Error("no sibling guest was started")
    return this.#workers
  }

  /**
   * Start `source` beside the `programs` it starts, watching its image Workers so the test can
   * read the process's memory.
   */
  start = (
    source: Uint8Array<ArrayBuffer>,
    programs: readonly PackageProgram[] = [],
  ): Promise<ThreadedCommand> => {
    this.#workers = new ThreadImageWorkers()
    this.#restore = this.#workers.install()
    return this.program.start(source, { filesystem: { storage: "memory" } }, programs)
  }

  run = async (main: string, thread: string, programs: readonly PackageProgram[] = []) =>
    (await this.program.settled(await this.start(await threaded(main, thread), programs))).exit

  word = (address: number) => this.workers.word(address)

  /** The `length` bytes at `address` of the process's memory, as text. */
  textAt = (address: number, length: number) =>
    decoder.decode(new Uint8Array(this.workers.memory.buffer, address, length).slice())

  answers = (count: number) => Array.from({ length: count }, (_, slot) => this.word(answer(slot)))

  async dispose(): Promise<void> {
    await this.program.dispose()
    this.#restore?.()
    this.#restore = undefined
    this.#workers = undefined
  }
}
