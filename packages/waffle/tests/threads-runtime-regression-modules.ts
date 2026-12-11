import {
  call,
  guestModule,
  i32,
  i64,
  notify,
  store,
  wait32,
  wait32Result,
  wait64Result,
} from "./threads-guest-module.js"

// Generated threaded Preview 1 guests for the regressions the runtime runner drives. Each one
// meets the page at fixed words of its shared memory; the layouts below name them.

export const spawnImport = { module: "wasi", name: "thread-spawn", params: [0x7f] }
const readImport = { name: "fd_read", params: [0x7f, 0x7f, 0x7f, 0x7f] }
const writeImport = { ...readImport, name: "fd_write" }
const exitImport = { name: "proc_exit", params: [0x7f], result: false }
const closeImport = { name: "fd_close", params: [0x7f] }
const openImport = {
  name: "path_open",
  params: [0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7e, 0x7e, 0x7f, 0x7f],
}
const DROP = [0x1a]
const UNREACHABLE = 0x00
const I32_EQ = 0x46
const I32_NE = 0x47
const RETURN = 0x0f
const IF_EMPTY = [0x04, 0x40]
const END = 0x0b
const MEMORY_GROW = [0x40, 0]
const MEMORY_SIZE = [0x3f, 0]
const LOCAL_GET = 0x20
const STDOUT = 1
const STDIN = 0
const PREOPEN = 3
const PAGE = 65536
/** fd_read, fd_seek, fd_tell and fd_write. */
const FILE_RIGHTS = 102n
const EBADF = 8
/** A finite cap on a wait nothing should end early, so a lost stop still ends the run. */
const waitHangCapNs = 60_000_000_000n
const waitExpiredNs = 1_000_000n

const local = (index: number) => [LOCAL_GET, index]
const load = (address: number) => i32(address).concat([0x28, 2, 0])
const storeByte = (address: number, byte: number) => i32(address).concat(i32(byte), [0x3a, 0, 0])
function signal(address: number) {
  return i32(address).concat(i32(1), [0xfe, 0x17, 2, 0], notify(address))
}
function when(condition: number[], body: number[]) {
  return condition.concat(IF_EMPTY, body, [END])
}
/** The thread whose start argument is `argument` runs `body` and returns. */
function role(argument: number, body: number[]) {
  return when(local(1).concat(i32(argument), [I32_EQ]), body.concat([RETURN]))
}
function requireEqual(value: number[], expected: number) {
  return when(value.concat(i32(expected), [I32_NE]), [UNREACHABLE])
}
function spawn(argument: number) {
  return i32(argument).concat(call(0))
}
/** One iovec at `iov` over `length` bytes at `data`. */
function setupIo(iov: number, data: number, length: number) {
  return store(iov, i32(data)).concat(store(iov + 4, i32(length)))
}
function io(index: number, fd: number[], iov: number, count: number) {
  return fd.concat(i32(iov), i32(1), i32(count), call(index))
}
/** Write the byte at `data` to stdout and require it went out. */
function emit(index: number, iov: number, data: number) {
  return setupIo(iov, data, 1).concat(requireEqual(io(index, i32(STDOUT), iov, iov + 8), 0))
}

export const fatalLayout = {
  main: 0,
  timer: 8,
  exit: 16,
  sentinels: 32,
  iov: 64,
  bytes: 72,
  count: 76,
} as const
export const fatalReadSentinels = { payload: 0x11223344, count: 0x55667788 } as const

/**
 * Three threads: one reading a stdin nothing writes, one in a long timed wait, one that calls
 * `proc_exit(23)` once the page opens its gate. Every sentinel is written only after a call
 * returns, so none may appear once the exit has claimed the process.
 */
export function fatalThreadModule() {
  const p = fatalLayout
  return guestModule({
    imports: [spawnImport, readImport, exitImport],
    initial: requireEqual(spawn(1), 2).concat(
      requireEqual(spawn(2), 3),
      requireEqual(spawn(3), 4),
      wait32(p.main),
      store(p.sentinels, i32(1)),
    ),
    secondary: role(
      1,
      setupIo(p.iov, p.bytes, 1).concat(
        store(p.bytes, i32(fatalReadSentinels.payload)),
        store(p.count, i32(fatalReadSentinels.count)),
        io(1, i32(STDIN), p.iov, p.count),
        DROP,
        store(p.sentinels + 4, i32(1)),
      ),
    ).concat(
      role(2, wait64Result(p.timer, waitHangCapNs).concat(DROP, store(p.sentinels + 8, i32(1)))),
      wait32(p.exit),
      i32(23),
      call(2),
      store(p.sentinels + 12, i32(1)),
    ),
  })
}

export const overlapLayout = {
  canaryGate: 0,
  finish: 4,
  waits: [8, 16],
  launchSecond: 24,
  results: [64, 72],
  canary: 104,
  canaryCount: 88,
} as const

/** A wait32 and a wait64 parked together in two threads while main writes. */
export function overlappingWaitModule() {
  const p = overlapLayout
  return guestModule({
    imports: [spawnImport, writeImport],
    initial: requireEqual(spawn(1), 2).concat(
      wait32(p.launchSecond),
      requireEqual(spawn(2), 3),
      wait32(p.canaryGate),
      store(p.canary, i32(87)),
      emit(1, 96, p.canary),
      wait32(p.finish),
    ),
    secondary: role(
      1,
      store(p.results[0], wait32Result(p.waits[0], waitHangCapNs)).concat(
        store(p.results[0] + 4, wait32Result(p.waits[0], waitExpiredNs)),
      ),
    ).concat(
      store(p.results[1], wait64Result(p.waits[1], waitHangCapNs)),
      store(p.results[1] + 4, wait64Result(p.waits[1], waitExpiredNs)),
    ),
  })
}

export const admissionLayout = {
  parked: 0,
  returnGate: 4,
  retry: 8,
  refused: 12,
  replacement: 16,
  replacementEntry: 20,
  output: 24,
  entered: 28,
  /** Main sets it once it stored the replacement spawn's answer. */
  recorded: 56,
  /** A word nothing writes: the backoff between retries is a short timed wait on it. */
  backoff: 48,
} as const
const PARKED_ROLE = 1
const RETURNING_ROLE = 2
const REPLACEMENT_ROLE = 3

const LOOP_EMPTY = [0x03, 0x40]
const BR_LOOP_FROM_IF = [0x0c, 1]
/** EAGAIN, negated: the owner frees a returned thread's place once its stop is proven. */
const SPAWN_AGAIN = -6
const BACKOFF_NS = 1_000_000n

/** Store `spawned`'s result at `address`, and spawn again after a short backoff while refused. */
function retryWhileRefused(address: number, spawned: number[], backoff: number) {
  return LOOP_EMPTY.concat(
    store(address, spawned),
    when(
      load(address).concat(i32(SPAWN_AGAIN), [I32_EQ]),
      wait32Result(backoff, BACKOFF_NS).concat(DROP, BR_LOOP_FROM_IF),
    ),
    [END],
  )
}

/**
 * Main fills the thread cap, one spawn past it is refused, one thread returns, and a later
 * spawn takes the freed place under a fresh tid. A spawn answers once the new image ran its start
 * section, so the thread may record its entry before main stores the answer: main says when it
 * did.
 */
export function admissionThreadModule() {
  const p = admissionLayout
  return guestModule({
    imports: [spawnImport, writeImport],
    initial: requireEqual(spawn(RETURNING_ROLE), 2).concat(
      requireEqual(spawn(PARKED_ROLE), 3),
      requireEqual(spawn(PARKED_ROLE), 4),
      requireEqual(spawn(PARKED_ROLE), 5),
      store(p.refused, spawn(PARKED_ROLE)),
      signal(p.returnGate),
      wait32(p.retry),
      retryWhileRefused(p.replacement, spawn(REPLACEMENT_ROLE), p.backoff),
      signal(p.recorded),
      wait32(p.entered),
      storeByte(p.output, 65),
      emit(1, 32, p.output),
      signal(p.parked),
    ),
    secondary: role(RETURNING_ROLE, wait32(p.returnGate)).concat(
      role(REPLACEMENT_ROLE, store(p.replacementEntry, local(0)).concat(signal(p.entered))),
      wait32(p.parked),
    ),
  })
}

export const tidLayout = {
  results: [0, 4, 8, 12, 16, 20],
  entries: [32, 36, 40, 44, 48, 52],
  gate: 64,
  release: 68,
  finish: 72,
} as const
const FIRST_WAVE = 4

/**
 * Four threads that return at once, then two more after the page saw the first four retire.
 * Each records the tid its entry received; tids keep counting after places free up. The second
 * two stay parked until the page releases them, and main waits for the page's finish: main's
 * return ends the process and stops every thread image still running.
 */
export function threadIdModule() {
  const p = tidLayout
  const spawnAt = (index: number) => store(p.results[index]!, spawn(index))
  const waves = p.results.map((_, index) => index)
  const entered = (index: number) => store(p.entries[index]!, local(0))
  const parked = (index: number) => entered(index).concat(wait32(p.release))
  return guestModule({
    imports: [spawnImport],
    initial: waves
      .slice(0, FIRST_WAVE)
      .flatMap(spawnAt)
      .concat(wait32(p.gate), waves.slice(FIRST_WAVE).flatMap(spawnAt), wait32(p.finish)),
    secondary: waves
      .slice(0, FIRST_WAVE)
      .flatMap((index) => role(index, entered(index)))
      .concat(waves.slice(FIRST_WAVE).flatMap((index) => role(index, parked(index)))),
  })
}

export const growthLayout = {
  grown: 0,
  mainGrown: 4,
  done: 8,
  first: 2 * PAGE + 64,
  second: 3 * PAGE + 64,
  initialPages: 2,
} as const
function grow(previous: number) {
  return requireEqual(i32(1).concat(MEMORY_GROW), previous)
}

/**
 * A thread grows the memory and writes from the new page; main writes from that page after it;
 * main grows again and the thread writes from the second new page. Each image's host calls
 * read memory another image grew.
 */
export function receivingGrowthModule() {
  const p = growthLayout
  return guestModule({
    imports: [spawnImport, writeImport],
    initial: requireEqual(spawn(1), 2).concat(
      wait32(p.grown),
      requireEqual(MEMORY_SIZE, p.initialPages + 1),
      storeByte(p.first + 32, 66),
      emit(1, p.first + 40, p.first + 32),
      grow(p.initialPages + 1),
      storeByte(p.second, 67),
      signal(p.mainGrown),
      wait32(p.done),
    ),
    secondary: grow(p.initialPages).concat(
      storeByte(p.first, 65),
      emit(1, p.first + 8, p.first),
      signal(p.grown),
      wait32(p.mainGrown),
      requireEqual(MEMORY_SIZE, p.initialPages + 2),
      emit(1, p.second + 8, p.second),
      signal(p.done),
    ),
  })
}

const descriptorLayout = {
  path: 128,
  fd: 136,
  join: 140,
  iov: 160,
  buffers: [192, 200, 208],
  written: 216,
  marker: 224,
} as const
/** The file both descriptor regressions open, and what it holds before they run. */
export const descriptorFile = { path: "/data", name: "data", contents: "0123456789" } as const
const DATA_NAME = 0x61746164

function openData(index: number) {
  const p = descriptorLayout
  return store(p.path, i32(DATA_NAME)).concat(
    requireEqual(
      i32(PREOPEN).concat(
        i32(0),
        i32(p.path),
        i32(descriptorFile.name.length),
        i32(0),
        i64(FILE_RIGHTS),
        i64(FILE_RIGHTS),
        i32(0),
        i32(p.fd),
        call(index),
      ),
      0,
    ),
  )
}
/** Read two bytes of the shared descriptor into `buffer` and copy them to stdout. */
function relayTwo(buffer: number) {
  const p = descriptorLayout
  return setupIo(p.iov, buffer, 2).concat(
    requireEqual(io(1, load(p.fd), p.iov, p.written), 0),
    requireEqual(io(2, i32(STDOUT), p.iov, p.written), 0),
  )
}

const fdstatImport = { name: "fd_fdstat_get", params: [0x7f, 0x7f] }
/** The first descriptor past the process's: the file at 0, stdout, stderr and the preopen. */
const FIRST_UNUSED_FD = 4
const FDSTAT_BUFFER = 512

/**
 * Main and a thread read one open file in turn; the offset is the process's, not an image's.
 * Starting the thread bound no descriptor of its own.
 */
export function descriptorReadModule() {
  const p = descriptorLayout
  return guestModule({
    imports: [spawnImport, readImport, writeImport, openImport, fdstatImport],
    initial: openData(3).concat(
      relayTwo(p.buffers[0]),
      requireEqual(spawn(1), 2),
      wait32(p.join),
      requireEqual(i32(FIRST_UNUSED_FD).concat(i32(FDSTAT_BUFFER), call(4)), EBADF),
      relayTwo(p.buffers[2]),
    ),
    secondary: relayTwo(p.buffers[1]).concat(signal(p.join)),
  })
}

/** A thread writes through, then closes, a file main opened; main's descriptor is gone with it. */
export function descriptorWriteModule() {
  const p = descriptorLayout
  return guestModule({
    imports: [spawnImport, writeImport, openImport, closeImport],
    initial: openData(2).concat(
      requireEqual(spawn(1), 2),
      wait32(p.join),
      storeByte(p.buffers[1], 90),
      setupIo(p.iov, p.buffers[1], 1),
      requireEqual(io(1, load(p.fd), p.iov, p.written), EBADF),
      storeByte(p.marker, 67),
      emit(1, p.iov, p.marker),
    ),
    secondary: storeByte(p.buffers[0], 97)
      .concat(storeByte(p.buffers[0] + 1, 98))
      .concat(
        setupIo(p.iov, p.buffers[0], 2),
        requireEqual(io(1, load(p.fd), p.iov, p.written), 0),
        requireEqual(load(p.fd).concat(call(3)), 0),
        signal(p.join),
      ),
  })
}

export const killLayout = { arrived: 64, never32: 68, never64: 72 } as const
const CPU_LOOP = [0x03, 0x40, 0x0c, 0, END]
export type KillBlock = "cpu" | "wait32" | "wait64"

/** Main and a thread both block the same way; the thread reports it arrived first. */
export function killModule(block: KillBlock | "start") {
  const p = killLayout
  const blocked = {
    start: wait32(p.never32),
    cpu: CPU_LOOP,
    wait32: wait32(p.never32),
    wait64: wait64Result(p.never64, -1n).concat(DROP),
  }[block]
  return guestModule({
    imports: [spawnImport],
    initial: spawn(1).concat(DROP, blocked),
    secondary: signal(p.arrived).concat(blocked),
  })
}
