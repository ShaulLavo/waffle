import { readFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { WASI } from "node:wasi"
import {
  DispatchFlags,
  MAX_SIGNAL_NESTING,
  RAW_SIGINFO_BYTES,
  RuntimeSigmaskFlags,
  RuntimeSignalFlags,
  RuntimeSignalMode,
  SIGSET_BYTES,
} from "../packages/waffle/core/control/signal-restart.ts"
import {
  blockedPendingSignals,
  changeSignalMask,
  createSignalState,
  publishSignal,
  setSignalDisposition,
  signalDisposition,
  signalMask,
  SignalMaskHow,
  takeSignal,
} from "../packages/waffle/proc/signals.ts"
import { ProcessError, Signal } from "../packages/waffle/proc/types.ts"
import { RIGHT_FD_FILESTAT_SET_SIZE, RIGHT_FD_WRITE } from "../packages/waffle/core/rights.ts"
import {
  LOOKUP_SYMLINK_FOLLOW,
  PREVIEW1_OFLAGS,
} from "../packages/waffle/core/wasi/preview1-flags.ts"
import { EFAULT, EINTR, EINVAL, ENOSYS, ENOTTY } from "../packages/waffle/core/control/errno.ts"
import { WASM_FATAL_IMPORT } from "../packages/waffle/memory/wasm-format.ts"
import { loadStockLocks, type StockLockPreview1, type StockLocks } from "./program-wasi-locks.ts"

export { ENOSYS }
const unsupported = () => ENOSYS

/** The Preview 1 calls a stock host serves the profile's opens and truncates with. */
export interface StockPreview1 {
  path_open(
    fd: number,
    dirflags: number,
    path: number,
    pathLength: number,
    oflags: number,
    rightsBase: bigint,
    rightsInheriting: bigint,
    fdflags: number,
    opened: number,
  ): number
  fd_filestat_set_size(fd: number, size: bigint): number
  fd_close(fd: number): number
}

const FD_BYTES = 4

/**
 * The `runtime_fs` imports of Waffle's libc profile (`waffle-command-cwd.o`) for a stock host,
 * which keeps no modes, owners or umask. The open and truncate hooks' answers are final, so the
 * host serves them through its own Preview 1: `path_open_mode` drops the mode and the profile's
 * private flag bits, and `path_truncate` opens the file for writing and sets its size, as libc
 * does without the profile. Every other import reports `ENOSYS`, and libc falls back to plain
 * Preview 1: the host's default creation modes, no ownership, and a fixed `022` umask.
 */
export function stockRuntimeFs(preview1: () => StockPreview1, memory: () => WebAssembly.Memory) {
  return {
    nprocessors: unsupported,
    uname_release: unsupported,
    umask: unsupported,
    path_open_mode: (
      fd: number,
      dirflags: number,
      path: number,
      pathLength: number,
      oflags: number,
      rightsBase: bigint,
      rightsInheriting: bigint,
      fdflags: number,
      _mode: number,
      opened: number,
    ) =>
      preview1().path_open(
        fd,
        dirflags,
        path,
        pathLength,
        oflags & PREVIEW1_OFLAGS,
        rightsBase,
        rightsInheriting,
        fdflags,
        opened,
      ),
    path_create_directory_mode: unsupported,
    path_mkfifo: unsupported,
    path_truncate: (fd: number, path: number, pathLength: number, size: bigint) =>
      stockTruncate(preview1(), memory(), fd, path >>> 0, pathLength, size),
    fd_filestat_ext: unsupported,
    path_filestat_ext: unsupported,
    path_access: unsupported,
    fd_filestat_set_mode: unsupported,
    path_filestat_set_mode: unsupported,
    chdir: unsupported,
    fchdir: unsupported,
    getcwd: unsupported,
  }
}

/**
 * Truncate by path through Preview 1, which has no such call: open, set the size, close. The
 * opened descriptor is written over the first bytes of the guest's own path, which Preview 1 has
 * read by then, and those bytes are put back; the guest is blocked in this call meanwhile.
 */
function stockTruncate(
  preview1: StockPreview1,
  memory: WebAssembly.Memory,
  dirfd: number,
  path: number,
  pathLength: number,
  size: bigint,
): number {
  if (path + Math.max(pathLength, FD_BYTES) > memory.buffer.byteLength) return EFAULT
  const view = new DataView(memory.buffer)
  const saved = view.getUint32(path, true)
  const rights = RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_SET_SIZE
  const opened = preview1.path_open(
    dirfd,
    LOOKUP_SYMLINK_FOLLOW,
    path,
    pathLength,
    0,
    rights,
    0n,
    0,
    path,
  )
  const fd = view.getUint32(path, true)
  view.setUint32(path, saved, true)
  if (opened !== 0) return opened
  const resized = preview1.fd_filestat_set_size(fd, size)
  const closed = preview1.fd_close(fd)
  return resized === 0 ? closed : resized
}

/**
 * The `runtime_net` imports of Waffle's sockets object (`waffle-sockets.o`) for a stock host,
 * which has no kernel sockets. Each returns the positive WASI errno `ENOSYS`, as the `runtime_net`
 * ABI does, so `socket()` and every other socket call fail with `ENOSYS`.
 */
export const stockRuntimeNet = Object.fromEntries(
  [
    "socket",
    "socketpair",
    "bind",
    "listen",
    "connect",
    "accept4",
    "getsockname",
    "getpeername",
    "getsockopt",
    "setsockopt",
    "send",
    "recv",
    "sendto",
    "recvfrom",
    "shutdown",
  ].map((name) => [name, unsupported]),
)

export function commandCwdImport(memory: () => WebAssembly.Memory, cwd: string) {
  if (!cwd.startsWith("/") || cwd.includes("\0") || !cwd.isWellFormed())
    throw new Error("Expected an absolute, well-formed guest cwd without NUL bytes")
  const bytes = new TextEncoder().encode(cwd)
  return (ptr: number, capacity: number): number => {
    ptr >>>= 0
    capacity >>>= 0
    const buffer = memory().buffer
    if (ptr + capacity > buffer.byteLength) return -EFAULT
    if (capacity >= bytes.length) new Uint8Array(buffer, ptr, bytes.length).set(bytes)
    return bytes.length
  }
}

/** A command ended by a signal's default action. Its shell status is `128 + signal`. */
export class CommandSignalExit extends Error {
  readonly signal: number
  readonly status: number
  constructor(signal: number) {
    super(`terminated by signal ${signal}`)
    this.signal = signal
    this.status = 128 + signal
  }
}

function signalResult(run: () => number): number {
  try {
    return run()
  } catch (error) {
    if (error instanceof ProcessError) return -error.errno
    throw error
  }
}

function dispatchStandaloneSignals(
  getDispatch: (() => unknown) | undefined,
  counters: { criticalDepth: number; hostDepth: number },
): void {
  const fn = getDispatch?.()
  if (typeof fn !== "function" || counters.criticalDepth > 0) return
  const dispatch = fn as () => number
  while (counters.criticalDepth === 0 && counters.hostDepth < MAX_SIGNAL_NESTING) {
    const savedCritical = counters.criticalDepth
    counters.criticalDepth = savedCritical + 1
    counters.hostDepth++
    let flags = 0
    try {
      flags = dispatch() | 0
    } finally {
      counters.hostDepth--
      counters.criticalDepth = savedCritical
    }
    if ((flags & DispatchFlags.RAN) === 0) break
  }
}

/**
 * `runtime_proc` signal imports (`signal`, `signal_mask`, `signal_pending`, `claim_signal`,
 * `sigsuspend`) for one command outside Waffle, over the kernel's own signal cells. Waffle's libc
 * links them for `abort()` and the POSIX signal calls. A default action that ends the command
 * throws `CommandSignalExit`.
 */
export function commandSignalImports(
  memory: () => WebAssembly.Memory,
  getDispatch?: () => unknown,
) {
  const state = createSignalState()
  const counters = { criticalDepth: 0, hostDepth: 0 }
  const view = (ptr: number, length = SIGSET_BYTES) => {
    ptr >>>= 0
    const buffer = memory().buffer
    if (ptr + length > buffer.byteLength) return undefined
    return new DataView(buffer, ptr, length)
  }
  return {
    signal(signal: number, mode: number): number {
      if (signal === 0) {
        if (mode === RuntimeSignalMode.DEFAULT) return takeSignal(state)
        if (mode === RuntimeSignalMode.CHECK_FATAL) return 0
        if (mode === RuntimeSignalMode.CRITICAL_ENTER) {
          counters.criticalDepth++
          return 0
        }
        if (mode === RuntimeSignalMode.CRITICAL_EXIT) {
          if (counters.criticalDepth > 0) counters.criticalDepth--
          return 0
        }
        if (mode === RuntimeSignalMode.CRITICAL_EXIT_DISPATCH) {
          if (counters.criticalDepth > 0) counters.criticalDepth--
          dispatchStandaloneSignals(getDispatch, counters)
          return 0
        }
        return -EINVAL
      }
      return signalResult(() => {
        if (mode === RuntimeSignalMode.ABORT) {
          if (signal !== Signal.SIGABRT) return -EINVAL
          throw new CommandSignalExit(Signal.SIGABRT)
        }
        if (mode === RuntimeSignalMode.QUERY) return signalDisposition(state, signal)
        const chldFlags = mode & RuntimeSignalFlags.CHLD_MASK
        const baseMode = mode & ~RuntimeSignalFlags.CHLD_MASK
        if (baseMode < RuntimeSignalMode.DEFAULT || baseMode > RuntimeSignalMode.RAISE) {
          return -EINVAL
        }
        if (
          chldFlags !== 0 &&
          (signal !== Signal.SIGCHLD || baseMode === RuntimeSignalMode.RAISE)
        ) {
          return -EINVAL
        }
        if (baseMode === RuntimeSignalMode.RAISE) {
          if (publishSignal(state, signal) === "default") throw new CommandSignalExit(signal)
          dispatchStandaloneSignals(getDispatch, counters)
          return 0
        }
        if (baseMode > RuntimeSignalMode.HANDLE) return -EINVAL
        if (setSignalDisposition(state, signal, baseMode)) throw new CommandSignalExit(signal)
        return 0
      })
    },
    signal_mask(how: number, setPtr: number, oldPtr: number): number {
      const noDispatch = (how & RuntimeSigmaskFlags.NO_DISPATCH) !== 0
      const baseHow = how & ~RuntimeSigmaskFlags.NO_DISPATCH
      const old = oldPtr === 0 ? undefined : view(oldPtr)
      const set = setPtr === 0 ? undefined : view(setPtr)
      if ((oldPtr !== 0 && !old) || (setPtr !== 0 && !set)) return -EFAULT
      return signalResult(() => {
        const change = set
          ? changeSignalMask(state, baseHow, set.getBigUint64(0, true))
          : { previous: signalMask(state), fatal: 0 }
        old?.setBigUint64(0, change.previous, true)
        if (change.fatal) throw new CommandSignalExit(change.fatal)
        if (set && !noDispatch) dispatchStandaloneSignals(getDispatch, counters)
        return 0
      })
    },
    signal_pending(ptr: number): number {
      const target = view(ptr)
      if (!target) return -EFAULT
      target.setBigUint64(0, blockedPendingSignals(state), true)
      return 0
    },
    claim_signal(infoPtr: number): number {
      const target = view(infoPtr, RAW_SIGINFO_BYTES)
      if (!target) return -EFAULT
      const sig = takeSignal(state)
      if (sig === 0) return 0
      for (let offset = 0; offset < RAW_SIGINFO_BYTES; offset += 4) {
        target.setInt32(offset, 0, true)
      }
      return sig
    },
    sigsuspend(maskPtr: number, maskLen: number): number {
      const len = maskLen >>> 0
      if (len !== 0 && len !== SIGSET_BYTES) return -EINVAL
      const maskView = len === SIGSET_BYTES ? view(maskPtr, SIGSET_BYTES) : undefined
      if (len === SIGSET_BYTES && !maskView) return -EFAULT
      return signalResult(() => {
        const oldMask = maskView
          ? changeSignalMask(state, SignalMaskHow.SETMASK, maskView.getBigUint64(0, true))
          : undefined
        if (oldMask?.fatal) throw new CommandSignalExit(oldMask.fatal)
        dispatchStandaloneSignals(getDispatch, counters)
        if (oldMask) {
          const restored = changeSignalMask(state, SignalMaskHow.SETMASK, oldMask.previous)
          if (restored.fatal) throw new CommandSignalExit(restored.fatal)
          dispatchStandaloneSignals(getDispatch, counters)
        }
        return -EINTR
      })
    },
  }
}

const noSystem = () => -ENOSYS

/**
 * The interval and POSIX timer imports libc.a's `alarm`, `setitimer` and `timer_*` link. Outside
 * Waffle no timer can deliver a signal, so each reports `ENOSYS`.
 */
const unsupportedTimers = {
  itimer_get: noSystem,
  itimer_set: noSystem,
  timer_create: noSystem,
  timer_settime: noSystem,
  timer_gettime: noSystem,
  timer_getoverrun: noSystem,
  timer_delete: noSystem,
}

/**
 * The `runtime_proc` namespace a Waffle command needs outside Waffle: its cwd, signals, the
 * prepared program's interrupt checkpoint, and TTY and timer stubs.
 */
export function commandProcessImports(
  memory: () => WebAssembly.Memory,
  cwd: string,
  getDispatch?: () => unknown,
) {
  return {
    cwd: commandCwdImport(memory, cwd),
    ...commandSignalImports(memory, getDispatch),
    // Nothing outside Waffle can end the command between calls. A raised signal dispatches at
    // once, or stays pending while the guest is in a critical section or blocks it and dispatches
    // when the guest leaves the section or changes its mask, so a checkpoint never has an outcome
    // to report.
    [WASM_FATAL_IMPORT]: () => 0,
    ...unsupportedTimers,
    tty_openpt: noSystem,
    tty_open_peer: noSystem,
    tty_ioctl: () => -ENOTTY,
  }
}

interface WasiCommandOptions {
  readonly cwd: string
  readonly args: string[]
  readonly env: Readonly<Record<string, string>>
  readonly preopens: Readonly<Record<string, string>>
  /** The lock table from `loadStockLocks`, loaded once before the first command runs. */
  readonly locks: StockLocks
}

export function runWasiCommand(module: WebAssembly.Module, options: WasiCommandOptions): number {
  const { args, env, preopens, cwd } = options
  const wasi = new WASI({ version: "preview1", args, env, preopens, returnOnExit: true })
  // A Wasm start section can call an import before the instance exposes its exports.
  const guest: { memory?: WebAssembly.Memory; dispatch?: unknown } = {}
  const guestMemory = () => {
    if (!guest.memory) throw new Error("WASI command memory is required before a Waffle import")
    return guest.memory
  }
  const preview1 = wasi.wasiImport as unknown as StockPreview1 & StockLockPreview1
  const locks = options.locks(() => preview1, guestMemory)
  const instance = new WebAssembly.Instance(module, {
    wasi_snapshot_preview1: { ...wasi.wasiImport, ...locks.preview1 },
    runtime_proc: commandProcessImports(guestMemory, cwd, () => guest.dispatch),
    runtime_fs: { ...stockRuntimeFs(() => preview1, guestMemory), ...locks.runtimeFs },
    runtime_net: stockRuntimeNet,
  })
  if (!(instance.exports.memory instanceof WebAssembly.Memory))
    throw new Error("Expected a WASI command exporting memory")
  guest.memory = instance.exports.memory
  guest.dispatch = instance.exports.__waffle_signal_dispatch
  try {
    return wasi.start(instance)
  } catch (error) {
    if (error instanceof CommandSignalExit) return error.status
    throw error
  }
}

function assignments(values: readonly string[], option: string): Record<string, string> {
  return Object.fromEntries(
    values.map((pair) => {
      const separator = pair.indexOf("=")
      if (separator < 1) throw new Error(`Expected ${option} NAME=VALUE`)
      return [pair.slice(0, separator), pair.slice(separator + 1)]
    }),
  )
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      cwd: { type: "string", default: "/" },
      argv0: { type: "string" },
      env: { type: "string", multiple: true, default: [] },
      dir: { type: "string", multiple: true, default: [] },
    },
  })
  const [path, ...args] = positionals
  if (!path) throw new Error("Pass -- COMMAND.wasm [ARG ...]")
  const module = new WebAssembly.Module(readFileSync(path))
  process.exitCode = runWasiCommand(module, {
    cwd: values.cwd,
    args: [values.argv0 ?? path].concat(args),
    env: assignments(values.env, "--env"),
    preopens: assignments(values.dir, "--dir"),
    locks: await loadStockLocks(),
  })
}
