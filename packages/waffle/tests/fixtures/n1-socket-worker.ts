import {
  attachKernelSockets,
  createRuntimeNetImports,
  INITIAL_WASI_SOCKET_RIGHTS,
  type RuntimeNetImports,
} from "../../browser/worker/socket-abi.js"
import { KernelSocketClient } from "../../browser/worker/socket-client.js"
import { DispatchFlags } from "../../core/control/signal-restart.js"
import { PollKind, sameWord } from "../../proc/abi/poll.js"
import { SignalDispatcher } from "../../proc/abi/signal-dispatcher.js"
import type { SocketLaneConnection } from "../../browser/net/socket-lane-layout.js"
import { OpenDescription } from "../../core/descriptors.js"
import { ExecutionUnwind } from "../../core/unwind.js"
import type {
  EVENTTYPE_FD_READ,
  EVENTTYPE_FD_STATE,
  EVENTTYPE_FD_WRITE,
} from "../../core/wasi/constants.js"
import { Wasi } from "../../core/wasi.js"
import { ProcessABI } from "../../proc/abi.js"
import { controlLoad, controlWait, type ControlCells } from "../../proc/control.js"
import { directoryState } from "../../proc/directory.js"
import { KickFlag } from "../../proc/intrinsics/host.js"
import {
  readOutcome,
  reviveOutcome,
  type OutcomeTransfer,
  type OutcomeWord,
} from "../../proc/outcome.js"
import {
  changeSignalMask,
  createLocalSignalTransport,
  requestSignal,
  setSignalDisposition,
  signalPending,
  SignalDisposition,
  SignalMaskHow,
  takeSignal,
  type SignalTransport,
} from "../../proc/signals.js"
import { Signal } from "../../proc/types.js"
import { Errno, VfsErrnoError } from "../../vfs/errno.js"
import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js"
import {
  StatFlagBit,
  VfsOpcode,
  WATCH_CELL_SEQ,
  WORD_WATCH_CELLS_BASE,
  WORD_WATCH_KICK_ARMED,
} from "../../vfs/transport/lane-layout.js"
import { guestModule } from "./publication-wasm.js"
import { GateState, OpenGate } from "./sibling-open-gate.js"

const wasiSocketModule = guestModule("wasi_snapshot_preview1", [
  { name: "fd_close", parameters: ["i32"] },
  { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_fdstat_get", parameters: ["i32", "i32"] },
  { name: "fd_fdstat_set_flags", parameters: ["i32", "i32"] },
  { name: "sock_accept", parameters: ["i32", "i32", "i32"] },
  { name: "sock_recv", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
  { name: "sock_send", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "sock_shutdown", parameters: ["i32", "i32"] },
  { name: "poll_oneoff", parameters: ["i32", "i32", "i32", "i32"] },
])

export interface SocketWorkerInit {
  readonly type: "init"
  readonly filesystem: VfsConnection
  readonly socketLane: SocketLaneConnection
  /** Optional standalone or directory-backed signal transport. */
  readonly signals?:
    | {
        readonly signalState: SharedArrayBuffer
        readonly interrupt: SharedArrayBuffer
        readonly requestedSignal: SharedArrayBuffer
        readonly outcome: OutcomeTransfer
        readonly isThreadMember?: boolean
      }
    | {
        readonly directory: SharedArrayBuffer
        readonly slot: number
        readonly pid: number
        readonly isThreadMember?: boolean
      }
  readonly restartPolicy?: "eintr" | "restart-allowed"
  readonly memoryPages?: number
  readonly park?: SharedArrayBuffer
  readonly waitStats?: SharedArrayBuffer
  readonly pollGate?: Int32Array<SharedArrayBuffer>
}

export type SocketWorkerCommandBody =
  | {
      readonly op: "socket"
      readonly domain: number
      readonly type: number
      readonly protocol: number
    }
  | {
      readonly op: "socketpair"
      readonly domain: number
      readonly type: number
      readonly protocol: number
    }
  | { readonly op: "bind"; readonly fd: number; readonly addr: Uint8Array }
  | { readonly op: "listen"; readonly fd: number; readonly backlog: number }
  | { readonly op: "connect"; readonly fd: number; readonly addr: Uint8Array }
  | {
      readonly op: "accept4"
      readonly fd: number
      readonly flags: number
      readonly addrBufLen?: number
      readonly omitAddr?: boolean
    }
  | {
      readonly op: "getsockname"
      readonly fd: number
      readonly bufLen: number
      readonly omitAddr?: boolean
    }
  | {
      readonly op: "getpeername"
      readonly fd: number
      readonly bufLen: number
      readonly omitAddr?: boolean
    }
  | {
      readonly op: "getsockopt"
      readonly fd: number
      readonly level: number
      readonly optname: number
      readonly bufLen: number
    }
  | {
      readonly op: "setsockopt"
      readonly fd: number
      readonly level: number
      readonly optname: number
      readonly value: Uint8Array
    }
  | { readonly op: "send"; readonly fd: number; readonly data: Uint8Array; readonly flags: number }
  | { readonly op: "recv"; readonly fd: number; readonly len: number; readonly flags: number }
  | {
      readonly op: "sendto"
      readonly fd: number
      readonly data: Uint8Array
      readonly flags: number
      /** Destination wire address; omitted sends with a zero-length address. */
      readonly addr?: Uint8Array
    }
  | {
      readonly op: "recvfrom"
      readonly fd: number
      readonly len: number
      readonly flags: number
      readonly addrBufLen?: number
      readonly omitAddr?: boolean
      /** Point this output past the end of memory to probe EFAULT before any record is taken. */
      readonly fault?: "outLen" | "outFlags" | "addr"
    }
  | { readonly op: "shutdown"; readonly fd: number; readonly how: number }
  | { readonly op: "close"; readonly fd: number }
  | { readonly op: "dup"; readonly fd: number }
  | { readonly op: "setRights"; readonly fd: number; readonly rightsHex: string }
  | { readonly op: "wasiRead"; readonly fd: number; readonly len: number }
  | { readonly op: "wasiWrite"; readonly fd: number; readonly data: Uint8Array }
  | { readonly op: "wasiFdstatGet"; readonly fd: number }
  | { readonly op: "wasiFdstatSetFlags"; readonly fd: number; readonly fdflags: number }
  | { readonly op: "wasiSockAccept"; readonly fd: number; readonly flags: number }
  | {
      readonly op: "wasiSockRecv"
      readonly fd: number
      readonly len: number
      readonly flags: number
    }
  | { readonly op: "wasiSockSend"; readonly fd: number; readonly data: Uint8Array }
  | { readonly op: "wasiSockShutdown"; readonly fd: number; readonly how: number }
  | {
      readonly op: "wasiPollOneoff"
      readonly fd: number
      readonly eventType:
        | typeof EVENTTYPE_FD_READ
        | typeof EVENTTYPE_FD_WRITE
        | typeof EVENTTYPE_FD_STATE
      readonly timeoutNs?: string
    }
  | {
      readonly op: "procPoll"
      readonly fd: number
      readonly kind: 0 | 1
      readonly timeoutMs: number
    }
  | { readonly op: "fdKind"; readonly fd: number }
  | { readonly op: "setSigpipeMode"; readonly mode: "default" | "ignore" | "handle" | "block" }
  | { readonly op: "sigpipePending" }
  | { readonly op: "enterForkChild" }
  | { readonly op: "exitForkChild" }
  | { readonly op: "efaultProbes"; readonly fd: number }
  | { readonly op: "kernelFdOf"; readonly fd: number }
  | { readonly op: "adoptSocket"; readonly kernelFd: number; readonly slotIncarnation: number }
  | {
      readonly op: "rawSend"
      readonly grant: {
        readonly kernelFd: number
        readonly descId: number
        readonly slotIncarnation: number
      }
      readonly data: Uint8Array
      readonly flags: number
    }
  | {
      readonly op: "rawRecv"
      readonly grant: {
        readonly kernelFd: number
        readonly descId: number
        readonly slotIncarnation: number
      }
      readonly len: number
      readonly flags: number
    }
  | { readonly op: "fsClose"; readonly fd: number }
  | { readonly op: "fsCycle"; readonly prefix: string; readonly count: number }
  | { readonly op: "fillFds"; readonly seedPath: string }
  | { readonly op: "closeFds"; readonly fds: readonly number[] }
  | {
      readonly op: "mixedWatchPoll"
      readonly dirPath: string
      readonly directoryWake: SharedArrayBuffer
      readonly directoryWakeByteOffset: number
      readonly laneSab: SharedArrayBuffer
      readonly gate: Int32Array<SharedArrayBuffer>
      readonly timeoutMs: number
    }
  | { readonly op: "dispose" }

export type SocketWorkerCommand = SocketWorkerCommandBody & { readonly id: number }

class FatalSignalUnwind extends ExecutionUnwind {
  constructor(readonly signal: number) {
    super(`fatal signal ${signal}`)
  }
}

interface WorkerEnv {
  readonly fs: VfsRuntimeClient
  readonly wasi: Wasi
  readonly memory: WebAssembly.Memory
  readonly client: KernelSocketClient
  readonly net: RuntimeNetImports
  readonly createStream: (
    handle: number,
  ) => ReturnType<ReturnType<typeof attachKernelSockets>["createStream"]>
  readonly wasiImports: Record<string, (...args: number[]) => number>
  readonly signals: SignalTransport | undefined
  readonly isThreadMember: boolean
  readonly sigpipeCount: { value: number }
  readonly park: Int32Array | undefined
  wait(word: ControlCells, expected: number, ms: number): void
}

let env: WorkerEnv | undefined

function requireEnv(): WorkerEnv {
  if (!env) throw new Error("socket worker is not initialized")
  return env
}

function buildSignalTransport(init: SocketWorkerInit["signals"]): SignalTransport | undefined {
  if (!init) return undefined
  if ("directory" in init) {
    return directoryState({
      directory: init.directory,
      slot: init.slot,
      pid: init.pid,
    }).signals
  }
  const outcome: OutcomeWord = reviveOutcome(init.outcome)
  return {
    signalState: new Int32Array(init.signalState) as ControlCells,
    interrupt: new Int32Array(init.interrupt) as ControlCells,
    requestedSignal: new Int32Array(init.requestedSignal) as ControlCells,
    outcome,
  }
}

const POLL_GATE_TIMEOUT_MS = 20_000
const WaitStat = { ENTERED: 0, WOKEN: 1, CHANGED: 2, TIMED_OUT: 3, WORDS: 4 } as const

function waitAfterWake(
  gate: Int32Array,
  target: Int32Array | undefined,
  word: ControlCells,
  expected: number,
  ms: number,
): string {
  if (!(word instanceof Int32Array) || !sameWord(target, word))
    throw new Error("poll chose the wrong wake word")
  if (Atomics.load(word, 0) !== expected) throw new Error("poll sampled a stale sequence")
  if (Atomics.exchange(gate, OpenGate.READY, GateState.OPEN) !== GateState.CLOSED)
    throw new Error("poll entered wait more than once")
  Atomics.notify(gate, OpenGate.READY)
  const release = Atomics.wait(gate, OpenGate.GO, GateState.CLOSED, POLL_GATE_TIMEOUT_MS)
  if (release === "timed-out") throw new Error("poll gate timed out")
  if (Atomics.load(word, 0) === expected) throw new Error("poll released before the wake")
  return controlWait(word, 0, expected, ms)
}

function initWorker(msg: SocketWorkerInit): void {
  const fs = new VfsRuntimeClient(msg.filesystem)
  const memory = new WebAssembly.Memory({ initial: msg.memoryPages ?? 32 })
  const signals = buildSignalTransport(msg.signals)
  const isThreadMember = msg.signals?.isThreadMember === true
  const sigpipeCount = { value: 0 }

  const checkActive = () => {
    if (!signals) return
    const outcome = readOutcome(signals.outcome)
    if (outcome?.kind === "signaled") throw new FatalSignalUnwind(outcome.code)
    if (controlLoad(signals.requestedSignal, 0) === Signal.SIGKILL) {
      throw new FatalSignalUnwind(Signal.SIGKILL)
    }
  }
  const interruptPending = () => (signals ? signalPending(signals) : false)
  let signalDispatcher: SignalDispatcher | undefined
  if (signals && msg.restartPolicy === "restart-allowed") {
    const signalView = {
      physicalOutcome: signals.outcome,
      physicalInterrupt: signals.interrupt,
      signals,
      spawnDiagnostic: "",
    }
    signalDispatcher = new SignalDispatcher({
      signalView: () => signalView,
      checkFatal: checkActive,
    })
    signalDispatcher.bind(() => {
      const sig = takeSignal(signals.signalState, signals.interrupt)
      return sig > 0 ? DispatchFlags.RAN | DispatchFlags.SA_RESTART : DispatchFlags.NONE
    })
  }

  const park = msg.park ? new Int32Array(msg.park, 0, 1) : undefined
  const { pollGate } = msg
  const stats = msg.waitStats ? new Int32Array(msg.waitStats, 0, WaitStat.WORDS) : undefined
  const wait = (word: ControlCells, expected: number, ms: number): void => {
    if (pollGate && ms !== Infinity) throw new Error("idle socket poll requested a bounded rescan")
    if (stats) Atomics.add(stats, WaitStat.ENTERED, 1)
    const result = pollGate
      ? waitAfterWake(pollGate, park, word, expected, ms)
      : controlWait(word, 0, expected, ms)
    if (pollGate && result !== "not-equal")
      throw new Error(`idle socket poll wait returned ${result}`)
    if (!stats) return
    if (result === "ok") Atomics.add(stats, WaitStat.WOKEN, 1)
    else if (result === "not-equal") Atomics.add(stats, WaitStat.CHANGED, 1)
    else Atomics.add(stats, WaitStat.TIMED_OUT, 1)
  }
  const raiseSigpipe = () => {
    sigpipeCount.value++
    if (isThreadMember || !signals) return
    requestSignal(signals, Signal.SIGPIPE)
  }
  const client = new KernelSocketClient({
    connection: msg.socketLane,
    ...(park ? { park } : {}),
    checkActive,
    interruptPending,
    raiseSigpipe,
    ...(signalDispatcher ? { signalDispatcher } : {}),
  })

  const wasi = new Wasi({
    args: ["n1-socket-worker"],
    env: {},
    fs,
    preopens: { "/": "/" },
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
    checkActive,
    raiseSigpipe,
    ...(park ? { park } : {}),
    ...(signals ? { interrupt: signals.interrupt, interruptPending } : {}),
    wait: (word, expected, ms) => {
      checkActive()
      wait(word, expected, ms)
      checkActive()
    },
  })
  wasi.bindMemory(memory)
  const attached = attachKernelSockets({
    client,
    host: fs,
    descriptors: wasi.descriptors,
    memory: () => memory,
    checkActive,
  })
  const wasiImports = (
    wasi.imports(wasiSocketModule, { env: { memory } }) as {
      wasi_snapshot_preview1: Record<string, (...args: number[]) => number>
    }
  ).wasi_snapshot_preview1
  // Keep reference to createRuntimeNetImports clean.
  void createRuntimeNetImports

  env = {
    fs,
    wasi,
    memory,
    client,
    net: attached.imports,
    createStream: attached.createStream,
    wasiImports,
    signals,
    isThreadMember,
    sigpipeCount,
    park,
    wait,
  }
}

const SCRATCH_OUT = 64
const SCRATCH_LEN = 80
const SCRATCH_BUF = 4096
/** Socket syscalls, served by `runNetCommand`. */
const NET_OPS = [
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
] as const
type NetCommand = Extract<SocketWorkerCommand, { readonly op: (typeof NET_OPS)[number] }>
const netOps: ReadonlySet<string> = new Set(NET_OPS)
function isNetCommand(cmd: SocketWorkerCommand): cmd is NetCommand {
  return netOps.has(cmd.op)
}

/** Kernel descriptor and filesystem fixture operations, served by `runFsFixtureCommand`. */
const FS_FIXTURE_OPS = [
  "kernelFdOf",
  "adoptSocket",
  "rawSend",
  "rawRecv",
  "fsClose",
  "fsCycle",
  "fillFds",
  "closeFds",
] as const
type FsFixtureCommand = Extract<
  SocketWorkerCommand,
  { readonly op: (typeof FS_FIXTURE_OPS)[number] }
>
const fsFixtureOps: ReadonlySet<string> = new Set(FS_FIXTURE_OPS)
function isFsFixtureCommand(cmd: SocketWorkerCommand): cmd is FsFixtureCommand {
  return fsFixtureOps.has(cmd.op)
}

const SCRATCH_ADDR = 2048
const SCRATCH_FLAGS = 72
const OUT_OF_RANGE = 0xffff_fff0

function runRecvFrom(
  e: WorkerEnv,
  view: DataView,
  bytes: Uint8Array,
  cmd: Extract<SocketWorkerCommand, { readonly op: "recvfrom" }>,
): unknown {
  const maxLen = cmd.addrBufLen ?? 128
  if (!cmd.omitAddr) view.setUint32(SCRATCH_LEN, maxLen, true)
  view.setUint32(SCRATCH_FLAGS, 0xdead, true)
  const addrPtr = cmd.omitAddr ? 0 : SCRATCH_ADDR
  const errno = e.net.recvfrom!(
    cmd.fd,
    SCRATCH_BUF,
    cmd.len,
    cmd.flags,
    cmd.fault === "addr" ? OUT_OF_RANGE : addrPtr,
    cmd.omitAddr ? 0 : SCRATCH_LEN,
    cmd.fault === "outLen" ? OUT_OF_RANGE : SCRATCH_OUT,
    cmd.fault === "outFlags" ? OUT_OF_RANGE : SCRATCH_FLAGS,
  )
  if (errno !== 0)
    return {
      errno,
      read: 0,
      data: new Uint8Array(0),
      outFlags: 0,
      addr: new Uint8Array(0),
      addrLen: 0,
    }
  const read = view.getUint32(SCRATCH_OUT, true)
  const addrLen = cmd.omitAddr ? 0 : view.getUint32(SCRATCH_LEN, true)
  return {
    errno,
    read,
    data: bytes.slice(SCRATCH_BUF, SCRATCH_BUF + Math.min(read, cmd.len)),
    outFlags: view.getUint32(SCRATCH_FLAGS, true),
    addr: bytes.slice(SCRATCH_ADDR, SCRATCH_ADDR + Math.min(maxLen, addrLen)),
    addrLen,
  }
}

function runNetCommand(e: WorkerEnv, view: DataView, bytes: Uint8Array, cmd: NetCommand): unknown {
  switch (cmd.op) {
    case "socket": {
      const errno = e.net.socket!(cmd.domain, cmd.type, cmd.protocol, SCRATCH_OUT)
      return { errno, fd: errno === 0 ? view.getUint32(SCRATCH_OUT, true) : -1 }
    }
    case "socketpair": {
      const errno = e.net.socketpair!(cmd.domain, cmd.type, cmd.protocol, SCRATCH_OUT)
      return {
        errno,
        fds:
          errno === 0
            ? [view.getUint32(SCRATCH_OUT, true), view.getUint32(SCRATCH_OUT + 4, true)]
            : [],
      }
    }
    case "bind": {
      bytes.set(cmd.addr, SCRATCH_BUF)
      const errno = e.net.bind!(cmd.fd, SCRATCH_BUF, cmd.addr.byteLength)
      return { errno }
    }
    case "listen": {
      return { errno: e.net.listen!(cmd.fd, cmd.backlog) }
    }
    case "connect": {
      bytes.set(cmd.addr, SCRATCH_BUF)
      const errno = e.net.connect!(cmd.fd, SCRATCH_BUF, cmd.addr.byteLength)
      return { errno }
    }
    case "accept4": {
      const addrPtr = cmd.omitAddr ? 0 : SCRATCH_BUF
      const addrLenPtr = cmd.omitAddr ? 0 : SCRATCH_LEN
      const maxLen = cmd.addrBufLen ?? 128
      if (!cmd.omitAddr) view.setUint32(SCRATCH_LEN, maxLen, true)
      const errno = e.net.accept4!(cmd.fd, addrPtr, addrLenPtr, cmd.flags, SCRATCH_OUT)
      if (errno !== 0) return { errno, fd: -1, peerAddr: new Uint8Array(0), fullLen: 0 }
      const fd = view.getUint32(SCRATCH_OUT, true)
      const fullLen = cmd.omitAddr ? 0 : view.getUint32(SCRATCH_LEN, true)
      const copyLen = Math.min(maxLen, fullLen)
      const peerAddr = cmd.omitAddr
        ? new Uint8Array(0)
        : bytes.slice(SCRATCH_BUF, SCRATCH_BUF + copyLen)
      return { errno, fd, peerAddr, fullLen }
    }
    case "getsockname":
    case "getpeername": {
      const addrPtr = cmd.omitAddr ? 0 : SCRATCH_BUF
      const addrLenPtr = cmd.omitAddr ? 0 : SCRATCH_LEN
      if (!cmd.omitAddr) view.setUint32(SCRATCH_LEN, cmd.bufLen, true)
      const fn = cmd.op === "getsockname" ? e.net.getsockname! : e.net.getpeername!
      const errno = fn(cmd.fd, addrPtr, addrLenPtr)
      if (errno !== 0) return { errno, addr: new Uint8Array(0), fullLen: 0 }
      const fullLen = cmd.omitAddr ? 0 : view.getUint32(SCRATCH_LEN, true)
      const copyLen = Math.min(cmd.bufLen, fullLen)
      return {
        errno,
        addr: cmd.omitAddr ? new Uint8Array(0) : bytes.slice(SCRATCH_BUF, SCRATCH_BUF + copyLen),
        fullLen,
      }
    }
    case "getsockopt": {
      view.setUint32(SCRATCH_LEN, cmd.bufLen, true)
      const errno = e.net.getsockopt!(cmd.fd, cmd.level, cmd.optname, SCRATCH_BUF, SCRATCH_LEN)
      if (errno !== 0) return { errno, value: new Uint8Array(0), fullLen: 0 }
      const fullLen = view.getUint32(SCRATCH_LEN, true)
      const copyLen = Math.min(cmd.bufLen, fullLen)
      return { errno, value: bytes.slice(SCRATCH_BUF, SCRATCH_BUF + copyLen), fullLen }
    }
    case "setsockopt": {
      bytes.set(cmd.value, SCRATCH_BUF)
      const errno = e.net.setsockopt!(
        cmd.fd,
        cmd.level,
        cmd.optname,
        SCRATCH_BUF,
        cmd.value.byteLength,
      )
      return { errno }
    }
    case "send": {
      bytes.set(cmd.data, SCRATCH_BUF)
      const errno = e.net.send!(cmd.fd, SCRATCH_BUF, cmd.data.byteLength, cmd.flags, SCRATCH_OUT)
      return {
        errno,
        written: errno === 0 ? view.getUint32(SCRATCH_OUT, true) : 0,
        sigpipeCount: e.sigpipeCount.value,
      }
    }
    case "recv": {
      const errno = e.net.recv!(cmd.fd, SCRATCH_BUF, cmd.len, cmd.flags, SCRATCH_OUT)
      const read = errno === 0 ? view.getUint32(SCRATCH_OUT, true) : 0
      return { errno, read, data: bytes.slice(SCRATCH_BUF, SCRATCH_BUF + read) }
    }
    case "sendto": {
      bytes.set(cmd.data, SCRATCH_BUF)
      const addr = cmd.addr ?? new Uint8Array(0)
      bytes.set(addr, SCRATCH_ADDR)
      const errno = e.net.sendto!(
        cmd.fd,
        SCRATCH_BUF,
        cmd.data.byteLength,
        cmd.flags,
        SCRATCH_ADDR,
        addr.byteLength,
        SCRATCH_OUT,
      )
      return { errno, written: errno === 0 ? view.getUint32(SCRATCH_OUT, true) : 0 }
    }
    case "recvfrom":
      return runRecvFrom(e, view, bytes, cmd)
    case "shutdown":
      return { errno: e.net.shutdown!(cmd.fd, cmd.how) }
  }
}

function runFsCycle(e: WorkerEnv, prefix: string, count: number): { readonly count: number } {
  const enc = new TextEncoder()
  for (let i = 0; i < count; i++) {
    const p = `${prefix}-${i}.txt`
    const fd = e.fs.client.openSync(p, { access: "readwrite", create: true, exclusive: true })
    const payload = enc.encode(`v-${i}`)
    e.fs.client.writevSync(fd, [payload])
    e.fs.client.closeFdSync(fd)
    const st = e.fs.client.statSync(p)
    if (st.size !== BigInt(payload.byteLength)) {
      throw new Error(`unexpected size ${st.size} for ${p}`)
    }
    const unlinkReply = e.fs.client.invokeSync(
      VfsOpcode.UNLINK_AT,
      StatFlagBit.ROOTED,
      -1n,
      0n,
      0n,
      enc.encode(p),
    )
    if (unlinkReply.errno !== 0) {
      throw new Error(`unlink ${p} failed: errno ${unlinkReply.errno}`)
    }
  }
  return { count }
}

function tryDupFd(e: WorkerEnv, base: number): number | undefined {
  try {
    return e.fs.client.dupSync(base)
  } catch (err) {
    if (err instanceof VfsErrnoError && err.errno === Errno.EMFILE) return undefined
    throw err
  }
}

function fillProcessFds(e: WorkerEnv, seedPath: string): { readonly fds: number[] } {
  const base = e.fs.client.openSync(seedPath, { access: "read", create: true, exclusive: true })
  const fds = [base]
  for (;;) {
    const next = tryDupFd(e, base)
    if (next === undefined) return { fds }
    fds.push(next)
  }
}

function runFsFixtureCommand(e: WorkerEnv, cmd: FsFixtureCommand): unknown {
  switch (cmd.op) {
    case "kernelFdOf": {
      const entry = e.wasi.descriptors.get(cmd.fd)
      const handle = entry?.resource.kind === "socket" ? entry.resource.kernelHandle : undefined
      const binding =
        handle !== undefined ? e.fs.descriptorControl.inspectHandle(handle) : undefined
      return {
        kernelFd: binding?.kernelFd ?? -1,
        descId: binding?.snapshot?.descId ?? 0,
        slotIncarnation: binding?.snapshot?.slotIncarnation ?? 0,
      }
    }
    case "adoptSocket": {
      const handle = e.fs.adoptKernelFd(cmd.kernelFd, "socket", cmd.slotIncarnation)
      const stream = e.createStream(handle)
      const desc = new OpenDescription(stream, () => {
        e.fs.release(handle)
      })
      const fd = e.wasi.descriptors.add(desc, {
        rightsBase: INITIAL_WASI_SOCKET_RIGHTS,
        rightsInheriting: 0n,
      })
      return { fd }
    }
    case "rawSend": {
      const res = e.client.send(cmd.grant, cmd.data, cmd.flags)
      return { errno: res.errno, written: res.count }
    }
    case "rawRecv": {
      const buf = new Uint8Array(cmd.len)
      const res = e.client.recv(cmd.grant, buf, cmd.flags)
      return { errno: res.errno, read: res.count, data: buf.slice(0, res.count) }
    }
    case "fsClose":
      e.fs.client.closeFdSync(cmd.fd)
      return { ok: true }
    case "fsCycle":
      return runFsCycle(e, cmd.prefix, cmd.count)
    case "fillFds":
      return fillProcessFds(e, cmd.seedPath)
    case "closeFds":
      for (const fd of cmd.fds) e.fs.client.closeFdSync(fd)
      return { closed: cmd.fds.length }
  }
}

function runCommand(cmd: SocketWorkerCommand): unknown {
  const e = requireEnv()
  const view = new DataView(e.memory.buffer)
  const bytes = new Uint8Array(e.memory.buffer)
  if (isNetCommand(cmd)) return runNetCommand(e, view, bytes, cmd)
  if (isFsFixtureCommand(cmd)) return runFsFixtureCommand(e, cmd)

  switch (cmd.op) {
    case "close":
      return { errno: e.wasiImports.fd_close!(cmd.fd) }
    case "dup":
      return { fd: e.wasi.descriptors.dup(cmd.fd) }
    case "setRights":
      return { ok: e.wasi.descriptors.setRights(cmd.fd, BigInt(cmd.rightsHex), 0n) }
    case "wasiRead": {
      view.setUint32(SCRATCH_OUT, SCRATCH_BUF, true)
      view.setUint32(SCRATCH_OUT + 4, cmd.len, true)
      const errno = e.wasiImports.fd_read!(cmd.fd, SCRATCH_OUT, 1, SCRATCH_LEN)
      const read = errno === 0 ? view.getUint32(SCRATCH_LEN, true) : 0
      return { errno, read, data: bytes.slice(SCRATCH_BUF, SCRATCH_BUF + read) }
    }
    case "wasiWrite": {
      bytes.set(cmd.data, SCRATCH_BUF)
      view.setUint32(SCRATCH_OUT, SCRATCH_BUF, true)
      view.setUint32(SCRATCH_OUT + 4, cmd.data.byteLength, true)
      const errno = e.wasiImports.fd_write!(cmd.fd, SCRATCH_OUT, 1, SCRATCH_LEN)
      const written = errno === 0 ? view.getUint32(SCRATCH_LEN, true) : 0
      return { errno, written, sigpipeCount: e.sigpipeCount.value }
    }
    case "wasiFdstatGet": {
      const errno = e.wasiImports.fd_fdstat_get!(cmd.fd, SCRATCH_BUF)
      return {
        errno,
        filetype: bytes[SCRATCH_BUF]!,
        fdflags: view.getUint16(SCRATCH_BUF + 2, true),
        rightsBase: view.getBigUint64(SCRATCH_BUF + 8, true).toString(16),
      }
    }
    case "wasiFdstatSetFlags":
      return { errno: e.wasiImports.fd_fdstat_set_flags!(cmd.fd, cmd.fdflags) }
    case "wasiSockAccept": {
      const errno = e.wasiImports.sock_accept!(cmd.fd, cmd.flags, SCRATCH_OUT)
      return { errno, fd: errno === 0 ? view.getUint32(SCRATCH_OUT, true) : -1 }
    }
    case "wasiSockRecv": {
      view.setUint32(SCRATCH_OUT, SCRATCH_BUF, true)
      view.setUint32(SCRATCH_OUT + 4, cmd.len, true)
      const errno = e.wasiImports.sock_recv!(
        cmd.fd,
        SCRATCH_OUT,
        1,
        cmd.flags,
        SCRATCH_LEN,
        SCRATCH_LEN + 8,
      )
      const read = errno === 0 ? view.getUint32(SCRATCH_LEN, true) : 0
      const roflags = errno === 0 ? view.getUint16(SCRATCH_LEN + 8, true) : 0
      return { errno, read, roflags, data: bytes.slice(SCRATCH_BUF, SCRATCH_BUF + read) }
    }
    case "wasiSockSend": {
      bytes.set(cmd.data, SCRATCH_BUF)
      view.setUint32(SCRATCH_OUT, SCRATCH_BUF, true)
      view.setUint32(SCRATCH_OUT + 4, cmd.data.byteLength, true)
      const errno = e.wasiImports.sock_send!(cmd.fd, SCRATCH_OUT, 1, 0, SCRATCH_LEN)
      const written = errno === 0 ? view.getUint32(SCRATCH_LEN, true) : 0
      return { errno, written, sigpipeCount: e.sigpipeCount.value }
    }
    case "wasiSockShutdown":
      return { errno: e.wasiImports.sock_shutdown!(cmd.fd, cmd.how) }
    case "wasiPollOneoff": {
      const inPtr = SCRATCH_BUF
      const outPtr = SCRATCH_BUF + 256
      bytes.fill(0, inPtr, inPtr + 128)
      view.setBigUint64(inPtr, 1n, true)
      view.setUint8(inPtr + 8, cmd.eventType)
      view.setUint32(inPtr + 16, cmd.fd, true)
      let nsubs = 1
      if (cmd.timeoutNs !== undefined) {
        const cOff = inPtr + 48
        view.setBigUint64(cOff, 2n, true)
        view.setUint8(cOff + 8, 0)
        view.setUint32(cOff + 16, 1, true)
        view.setBigUint64(cOff + 24, BigInt(cmd.timeoutNs), true)
        nsubs = 2
      }
      const errno = e.wasiImports.poll_oneoff!(inPtr, outPtr, nsubs, SCRATCH_LEN)
      const nevents = errno === 0 ? view.getUint32(SCRATCH_LEN, true) : 0
      const events: { userdata: number; error: number; type: number; flags: number }[] = []
      for (let i = 0; i < nevents; i++) {
        const off = outPtr + i * 32
        events.push({
          userdata: Number(view.getBigUint64(off, true)),
          error: view.getUint16(off + 8, true),
          type: view.getUint8(off + 10),
          flags: view.getUint16(off + 24, true),
        })
      }
      return { errno, nevents, events }
    }
    case "procPoll": {
      const wake = new Int32Array(new SharedArrayBuffer(4))
      const waitTimeouts: number[] = []
      const procAbi = new ProcessABI({
        pid: 1,
        processIdentity: { pid: 1, parentPid: 0 },
        memory: () => e.memory,
        descriptors: e.wasi.descriptors,
        fs: e.fs as never,
        service: { wake } as never,
        signals: e.signals ?? createLocalSignalTransport(),
        wake,
        ...(e.park ? { park: e.park } : {}),
        wait: (ms, word, expected) => {
          waitTimeouts.push(ms)
          e.wait(word, expected, ms)
        },
      })
      const inPtr = SCRATCH_BUF
      const outPtr = SCRATCH_BUF + 256
      view.setUint32(inPtr, cmd.kind, true)
      view.setUint32(inPtr + 4, cmd.fd, true)
      view.setBigUint64(inPtr + 8, 99n, true)
      const count = procAbi.imports.poll!(inPtr, 1, cmd.timeoutMs, outPtr)
      const userdata = count > 0 ? Number(view.getBigUint64(outPtr, true)) : 0
      const flags = count > 0 ? view.getUint32(outPtr + 12, true) : 0
      return { count, userdata, flags, waitTimeouts }
    }
    case "mixedWatchPoll": {
      const dirHandle = e.fs.preopen(cmd.dirPath)
      const watchId = e.fs.watches!.open(dirHandle, false, 0)
      const ctrl = new Int32Array(cmd.laneSab, 0, 64)
      const watchSeqIndex = WORD_WATCH_CELLS_BASE + WATCH_CELL_SEQ
      const watchBefore = Atomics.load(ctrl, watchSeqIndex)
      const dirWake = new Int32Array(cmd.directoryWake, cmd.directoryWakeByteOffset, 1)
      const { gate } = cmd
      // The ABI's optional directory-watch readiness hook, which the kernel client does not define.
      const watched: VfsRuntimeClient & { readiness?: () => { ready: boolean } } = e.fs
      watched.readiness = () => ({ ready: Atomics.load(ctrl, watchSeqIndex) !== watchBefore })
      const waits: { armed: boolean; result: string }[] = []
      const procAbi = new ProcessABI({
        pid: 1,
        processIdentity: { pid: 1, parentPid: 0 },
        memory: () => e.memory,
        descriptors: e.wasi.descriptors,
        fs: e.fs as never,
        service: { wake: dirWake, childExited: () => false } as never,
        signals: e.signals ?? createLocalSignalTransport(),
        wake: dirWake,
        ...(e.park ? { park: e.park } : {}),
        wait: (ms, word, expected) => {
          const armed = Atomics.load(ctrl, WORD_WATCH_KICK_ARMED) === KickFlag.ARMED
          waits.push({ armed, result: waitAfterWake(gate, dirWake, word, expected, ms) })
        },
      })
      const inPtr = SCRATCH_BUF
      const outPtr = SCRATCH_BUF + 256
      view.setUint32(inPtr, PollKind.FS_COMPLETION, true)
      view.setUint32(inPtr + 4, watchId, true)
      view.setBigUint64(inPtr + 8, 111n, true)
      view.setUint32(inPtr + 16, PollKind.CHILD_EXIT, true)
      view.setUint32(inPtr + 20, 999, true)
      view.setBigUint64(inPtr + 24, 222n, true)
      try {
        const count = procAbi.imports.poll!(inPtr, 2, cmd.timeoutMs, outPtr)
        return {
          count,
          userdata: count > 0 ? Number(view.getBigUint64(outPtr, true)) : 0,
          waits,
          watchSeqAfter: Atomics.load(ctrl, watchSeqIndex),
          watchSeqBefore: watchBefore,
          kickArmedAfter: Atomics.load(ctrl, WORD_WATCH_KICK_ARMED),
        }
      } finally {
        e.fs.watches!.close(watchId)
      }
    }
    case "fdKind":
      return { kind: e.wasi.descriptors.kind(cmd.fd) }
    case "setSigpipeMode": {
      if (!e.signals) return { ok: false }
      if (cmd.mode === "block") {
        changeSignalMask(
          e.signals.signalState,
          SignalMaskHow.BLOCK,
          1n << BigInt(Signal.SIGPIPE - 1),
          e.signals.interrupt,
        )
        return { ok: true }
      }
      changeSignalMask(
        e.signals.signalState,
        SignalMaskHow.UNBLOCK,
        1n << BigInt(Signal.SIGPIPE - 1),
        e.signals.interrupt,
      )
      let disp: number = SignalDisposition.DEFAULT
      if (cmd.mode === "ignore") disp = SignalDisposition.IGNORE
      else if (cmd.mode === "handle") disp = SignalDisposition.HANDLE
      setSignalDisposition(e.signals.signalState, Signal.SIGPIPE, disp)
      return { ok: true }
    }
    case "sigpipePending": {
      if (!e.signals) return { pending: false }
      const cell = controlLoad(e.signals.signalState, Signal.SIGPIPE)
      return { pending: (cell & 4) !== 0, interrupt: controlLoad(e.signals.interrupt, 0) }
    }
    case "enterForkChild":
      e.wasi.descriptors.enterForkChild()
      return { ok: true }
    case "exitForkChild":
      e.wasi.descriptors.exitForkChild()
      return { ok: true }
    case "efaultProbes": {
      const oob = e.memory.buffer.byteLength + 16
      return {
        socketOob: e.net.socket!(1, 1, 0, oob),
        socketpairOob: e.net.socketpair!(3, 1, 0, oob),
        bindOob: e.net.bind!(cmd.fd, oob, 7),
        connectOob: e.net.connect!(cmd.fd, oob, 7),
        acceptOob: e.net.accept4!(cmd.fd, 0, 0, 0, oob),
        getsocknameOob: e.net.getsockname!(cmd.fd, oob, SCRATCH_LEN),
        getsockoptOob: e.net.getsockopt!(cmd.fd, 1, 3, SCRATCH_BUF, oob),
        setsockoptOob: e.net.setsockopt!(cmd.fd, 1, 2, oob, 4),
        sendOob: e.net.send!(cmd.fd, oob, 4, 0, SCRATCH_OUT),
        recvOob: e.net.recv!(cmd.fd, oob, 4, 0, SCRATCH_OUT),
      }
    }
    case "dispose": {
      e.wasi.descriptors.dispose()
      e.client.dispose()
      e.fs.dispose()
      env = undefined
      return { ok: true }
    }
  }
}

self.onmessage = (event: MessageEvent<SocketWorkerInit | SocketWorkerCommand>) => {
  const msg = event.data
  if ("type" in msg && msg.type === "init") {
    try {
      initWorker(msg)
      self.postMessage({ type: "ready" })
    } catch (error) {
      self.postMessage({ type: "init-error", error: String(error) })
    }
    return
  }
  try {
    const result = runCommand(msg)
    self.postMessage({ id: msg.id, ok: true, result })
  } catch (error) {
    if (error instanceof FatalSignalUnwind) {
      self.postMessage({ id: msg.id, ok: true, result: { fatalSignal: error.signal } })
      return
    }
    self.postMessage({ id: msg.id, ok: false, error: String(error) })
  }
}
