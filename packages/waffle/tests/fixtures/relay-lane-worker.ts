import { ProcessError } from "../../core/control/errors.js"
import {
  describeResource,
  descriptorKernelFd,
  descriptorSlotIncarnation,
  type Stream,
} from "../../core/descriptors.js"
import type { EndpointRelay } from "../../core/relay/endpoint.js"
import type { TerminalOutputConnection } from "../../browser/terminal-output.js"
import {
  createRuntimeTerminalCodec,
  installRuntimeTerminals,
} from "../../browser/runtime-terminals.js"
import { processBindingOptions } from "../../browser/worker/process-bindings.js"
import { hostOutputWriter } from "../../browser/worker/stdio.js"
import {
  createFilesystemDescriptorCodec,
  installWorkerBindings,
} from "../../proc/filesystem-codec.js"
import { ResourceKind } from "../../proc/owner/resource-kind.js"
import type { OwnerSpawnPlan } from "../../proc/owner/worker-transport.js"
import { attachPipeEndpoint, PipePublicationRegistry } from "../../proc/pipes.js"
import { SignalClaim } from "../../proc/signals.js"
import type { OwnerTtyTransport } from "../../proc/tty/endpoint.js"
import { installRelayedTerminals } from "../../proc/tty/relayed.js"
import { allocateTtyTable } from "../../proc/tty/table.js"
import { createWorkerPipeCodec, WorkerPipeHost } from "../../proc/worker-pipes.js"
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  ownerAttachmentPort,
  workerProcessPipeRegistry,
  workerProcessTtyTable,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js"
import type { VfsConnection } from "../../vfs/runtime-bridge.js"
import { endpointRelayClient } from "../../vfs/wasi/endpoint-relay-client.js"
import type { StageFileAction } from "../../vfs/kernel/process-table.js"
import { StageActionKind } from "../../vfs/kernel/stage-action-kind.js"
import { createKernelLane, type KernelLane } from "./kernel-lane.js"
import { openLanePty } from "./lane-pty.js"
import { ownerTtyTransport, type TtyLaneArea } from "./tty-lane-transport.js"
import {
  fdstatLane,
  fifoProfile,
  filestatLane,
  ioctlLane,
  PIPE_READ_RIGHTS,
  PIPE_WRITE_RIGHTS,
  mkfifoLane,
  openLane,
  relayLanePreview1,
  ReleaseGate,
  seekLane,
  tellLane,
  RelayControl,
  RelayIo,
  RelayLaneOp,
  type DescribedImage,
  type PipeFds,
  type PollResult,
  type ProcessAttempt,
  type RelayIoResult,
  type RelayLaneRequest,
} from "./relay-lane-ops.js"

interface Start {
  readonly type: "start"
  readonly connection: VfsConnection
  readonly wake: SharedArrayBuffer
  readonly control: SharedArrayBuffer
  /** Lane B's own terminal output buffer, which the page delivers to the root's destination. */
  readonly terminal: TerminalOutputConnection
  /**
   * Lane B's image's owner request area, when the process holds terminals: B reaches each one
   * through it, by the process's hold.
   */
  readonly tty?: TtyLaneArea
  /** Lane B's image's bootstrap claim word, which marks its release section. */
  readonly bootstrapClaim?: SharedArrayBuffer
  /** Where lane B stops between claiming a reply's releases and running them (`ReleaseGate`). */
  readonly releaseGate?: SharedArrayBuffer
  /** Lane B is a process of its own, with its own `/` preopen, not a sibling of lane A. */
  readonly own?: boolean
  /** The lane makes FIFOs: it links the libc profile with `path_mkfifo`. */
  readonly fifos?: boolean
}

/**
 * Start lane A instead, the lane that opens: it posts each synthetic file's offset cell to the page
 * as `{ cursor, cell }`, as its image's attachment port does, before the slot is installed.
 */
interface StartOpener {
  readonly type: "start-opener"
  readonly connection: VfsConnection
}

/** The process the spawn and exec attempts run as. */
const PID = 1
const IOVEC = 64
const NBYTES = 96
const DATA = 512
const RELAY_BYTES = 64
const SUBSCRIPTION = 1024
const EVENTS = 1152
const NEVENTS = 1280
const SUBSCRIPTION_BYTES = 48
const EVENT_BYTES = 32
const SUBSCRIPTION_TAG = 8
const SUBSCRIPTION_FD = 16
const EVENT_TYPE = 10
const EVENTTYPE_FD_READ = 1
const utf8 = new TextEncoder()
const text = new TextDecoder()

let lane: KernelLane | undefined
let relay: EndpointRelay | undefined
/** The control cells whose `SERVED` count this lane bumps; an opener lane has none. */
let served: Int32Array | undefined

/** The lane's current operation was answered, or found nothing to move and waits. */
function bumpServed(control: Int32Array): void {
  Atomics.add(control, RelayControl.SERVED, 1)
  Atomics.notify(control, RelayControl.SERVED)
}
/** Lane B's owner terminal transport, when the process holds terminals. */
let tty: OwnerTtyTransport | undefined

function setIovec(target: KernelLane, length: number): DataView {
  const view = new DataView(target.memory.buffer)
  view.setUint32(IOVEC, DATA, true)
  view.setUint32(IOVEC + 4, length, true)
  return view
}

function read(target: KernelLane, fd: number, count: number) {
  const view = setIovec(target, count)
  const errno = target.call("fd_read", fd, IOVEC, 1, NBYTES)
  const length = errno === 0 ? view.getUint32(NBYTES, true) : 0
  return {
    errno,
    // A copy: WebKit's decoder refuses a view of Wasm memory, which WebKit backs with a resizable
    // buffer.
    text: text.decode(new Uint8Array(target.memory.buffer).slice(DATA, DATA + length)),
  }
}

function write(target: KernelLane, fd: number, value: string) {
  const bytes = utf8.encode(value)
  new Uint8Array(target.memory.buffer, DATA, bytes.byteLength).set(bytes)
  const view = setIovec(target, bytes.byteLength)
  const errno = target.call("fd_write", fd, IOVEC, 1, NBYTES)
  return { errno, written: errno === 0 ? view.getUint32(NBYTES, true) : 0 }
}

function slotOf(target: KernelLane, fd: number) {
  const entry = target.wasi.descriptors.get(fd)!
  return { fd: descriptorKernelFd(entry)!, incarnation: descriptorSlotIncarnation(entry) ?? 0 }
}

function relayIo(request: RelayLaneRequest): RelayIoResult {
  const slot = request.slot!
  if (request.io === RelayIo.POLL) return { error: relay!.readiness(slot).error ?? 0 }
  if (request.io === RelayIo.SEEK)
    return offsetIo(relay!.seek(slot, request.offset ?? 0n, request.whence ?? 0))
  if (request.io === RelayIo.TELL) return offsetIo(relay!.tell(slot))
  if (request.io === RelayIo.WRITE)
    return { result: relay!.tryWrite(slot, [utf8.encode(request.text ?? "")]) }
  const buffer = new Uint8Array(RELAY_BYTES)
  const result = relay!.tryRead(slot, [buffer])
  return { result, text: text.decode(buffer.subarray(0, Math.max(result, 0))) }
}

/** A relayed offset, or the negative errno in its place. */
function offsetIo(offset: bigint | number): RelayIoResult {
  return typeof offset === "number" ? { result: offset } : { result: 0, offset }
}

/** A nonblocking read straight from `fd`'s stream, after the table refreshed its binding. */
function streamRead(target: KernelLane, fd: number): RelayIoResult {
  const stream = target.wasi.descriptors.get(fd)!.resource as Stream
  const buffer = new Uint8Array(RELAY_BYTES)
  const result = stream.tryRead!([buffer])
  return { result, text: text.decode(buffer.subarray(0, Math.max(result, 0))) }
}

/** `poll_oneoff` for `fd` readable, with no clock: it returns only once the end is readable. */
function poll(target: KernelLane, fd: number): PollResult {
  const view = new DataView(target.memory.buffer)
  new Uint8Array(target.memory.buffer, SUBSCRIPTION, SUBSCRIPTION_BYTES).fill(0)
  view.setUint8(SUBSCRIPTION + SUBSCRIPTION_TAG, EVENTTYPE_FD_READ)
  view.setUint32(SUBSCRIPTION + SUBSCRIPTION_FD, fd, true)
  const errno = target.call("poll_oneoff", SUBSCRIPTION, EVENTS, 1, NEVENTS)
  const count = errno === 0 ? view.getUint32(NEVENTS, true) : 0
  return {
    errno,
    events: Array.from({ length: count }, (_, index) =>
      view.getUint8(EVENTS + index * EVENT_BYTES + EVENT_TYPE),
    ),
  }
}

function processClient(
  target: KernelLane,
  posted: WorkerProcessMessage[],
  transport = createWorkerProcessTransport({ pid: PID, job: 1, cwd: "/" }),
): WorkerProcessClient {
  return new WorkerProcessClient({
    transport,
    descriptors: target.wasi.descriptors,
    // A thread's codec exports terminals through its own owner transport, as a launched one does.
    codec: createRuntimeTerminalCodec({
      fallback: createWorkerPipeCodec({
        fallback: createFilesystemDescriptorCodec(target.fs),
        ...(tty ? { ttyTransport: tty } : {}),
      }),
    }),
    postMessage: (message) => posted.push(message),
    registerRevocation: () => () => {},
    prepareExec: () => ({ data: {} }),
  })
}

/** The spawn or exec every attempt makes: of the exact descriptors, or `fd` as fd 1 (`legacy`). */
function nextImage(fd: number, legacy: boolean) {
  return {
    executable: "/bin/next",
    argv: ["next"],
    env: {},
    cwd: "/",
    ...(legacy ? { fds: [{ parent: fd, child: 1 }] } : { fds: [], exactDescriptors: true }),
  }
}

/** The bindings and descriptor tokens an exact exec of the process's descriptors posts. */
function describeExec(target: KernelLane): DescribedImage {
  const posted: WorkerProcessMessage[] = []
  processClient(target, posted).exec(PID, nextImage(0, false))
  const { bindings, resources } = (posted[0] as { transport: WorkerProcessTransport }).transport
  return { bindings, resources }
}

/**
 * The owner request a spawn publishes on `transport`'s lane: an exact one of the process's
 * descriptors, or with `legacy` one that names `fd` and stages a file action, `dup2(from, fd)` when
 * `from` is given.
 */
function planSpawn(
  target: KernelLane,
  transport: WorkerProcessTransport,
  fd: number,
  legacy: boolean,
  from: number | undefined,
): OwnerSpawnPlan {
  const action: StageFileAction =
    from === undefined
      ? { kind: StageActionKind.CHDIR, path: "/" }
      : { kind: StageActionKind.DUP2, oldFd: from, newFd: fd }
  return processClient(target, [], transport).ownerRequest(transport.pid, {
    ...nextImage(fd, legacy),
    ...(legacy ? { fileActions: [action] } : {}),
    job: -1,
  })
}

/**
 * Install a launched image's `bindings` and joined `resources` in `target`'s table, through the
 * process bindings a starting Worker builds, as `browser/worker.ts` does.
 */
function installBindings(
  target: KernelLane,
  request: RelayLaneRequest,
): { readonly errno: number } {
  const registry = new PipePublicationRegistry()
  registry.registerProcess(PID)
  const transport: WorkerProcessTransport = {
    ...createWorkerProcessTransport({ pid: PID, job: 1, cwd: "/" }),
    data: {
      pipeRegistry: registry.handle(),
      ttyTable: { buffer: allocateTtyTable() },
    },
    bindings: request.bindings!.slice(),
    resources: request.resources!.slice(),
    exactDescriptors: true,
  }
  const options = processBindingOptions(
    {
      fs: target.fs,
      transport,
      wasi: target.wasi,
      executor: {},
      hostOutput: undefined,
      output: (_stream, data) => data.length,
      cancellation: new AbortController(),
      signalClaim: SignalClaim.MAIN,
      allocateShared: (length) => new SharedArrayBuffer(length),
      postMessage() {},
      checkActive() {},
      checkIoActive() {},
      onExecCommit() {},
      onThreadSpawn() {},
    },
    {
      WorkerPipeHost,
      createFilesystemDescriptorCodec,
      createRuntimeTerminalCodec,
      workerProcessPipeRegistry,
      workerProcessTtyTable,
      ownerAttachmentPort,
    },
  )
  try {
    new WorkerProcessClient(options).installBindings()
  } catch (error) {
    if (!(error instanceof ProcessError)) throw error
    return { errno: error.errno }
  }
  return { errno: 0 }
}

/** A spawn or exec of the process's descriptors: refused, or planned and posted. */
function attempt(target: KernelLane, exec: boolean, request: RelayLaneRequest): ProcessAttempt {
  const posted: WorkerProcessMessage[] = []
  const image = nextImage(request.fd, request.legacy === true)
  let resources: readonly unknown[]
  try {
    const client = processClient(target, posted)
    if (exec) {
      client.exec(PID, image)
      resources = (posted[0] as { transport: { resources: readonly unknown[] } }).transport
        .resources
    } else {
      resources = client.ownerRequest(PID, { ...image, job: -1 }).request.resources
    }
  } catch (error) {
    if (!(error instanceof ProcessError)) throw error
    return { errno: error.errno, posted: posted.length }
  }
  return {
    errno: 0,
    posted: posted.length,
    resources: resources.map((token) => (token as { kind?: unknown } | null)?.kind),
  }
}

/** `count` rounds of writing `value` to `writeFd` and reading it back from `readFd`. */
function echoLoop(
  target: KernelLane,
  writeFd: number,
  readFd: number,
  value: string,
  count: number,
): { readonly errno: number; readonly ms: number } {
  const start = performance.now()
  for (let round = 0; round < count; round++) {
    const wrote = write(target, writeFd, value)
    if (wrote.errno !== 0) return { errno: wrote.errno, ms: 0 }
    const got = read(target, readFd, value.length)
    if (got.errno !== 0) return { errno: got.errno, ms: 0 }
  }
  return { errno: 0, ms: performance.now() - start }
}

/** Bind the endpoint slot `slot` at guest fd `fd` through the codec's endpoint import. */
function importEndpoint(
  target: KernelLane,
  slot: number,
  fd: number,
  rightsBase: bigint,
): { readonly errno: number } {
  const transport = createWorkerProcessTransport({ pid: PID, job: 1, cwd: "/" })
  const bindings = [{ fd, reference: 0, rightsBase, rightsInheriting: 0n }]
  try {
    installWorkerBindings(
      { ...transport, bindings, resources: [{ kind: ResourceKind.ENDPOINT, kernelFd: slot }] },
      target.wasi.descriptors,
      createFilesystemDescriptorCodec(target.fs, {
        importEndpoint: (kernelFd) => target.wasi.descriptors.adoptEndpoint(kernelFd),
      }),
    )
  } catch (error) {
    if (!(error instanceof ProcessError)) throw error
    return { errno: error.errno }
  }
  return { errno: 0 }
}

/** Install both ends of `request`'s pipe in `target`'s own table. */
function installPipe(target: KernelLane, request: RelayLaneRequest): PipeFds {
  const ends = request.pipe!
  const end = (handle: typeof ends.read) =>
    describeResource(attachPipeEndpoint(handle, { sharedDirectoryWake: true }))
  const [read, write] = target.wasi.descriptors.addPipe(end(ends.read), end(ends.write), {
    readBase: PIPE_READ_RIGHTS,
    writeBase: PIPE_WRITE_RIGHTS,
  })
  return { read, write }
}

/** Stop at `gate` until the test opens it, once the lane claimed a reply's releases. */
function parkAt(gate: Int32Array): () => void {
  return () => {
    Atomics.store(gate, ReleaseGate.PARKED, 1)
    Atomics.notify(gate, ReleaseGate.PARKED)
    while (Atomics.load(gate, ReleaseGate.OPEN) === 0) Atomics.wait(gate, ReleaseGate.OPEN, 0)
  }
}

function run(target: KernelLane, request: RelayLaneRequest): unknown {
  switch (request.op) {
    case RelayLaneOp.READ:
      return read(target, request.fd, request.count ?? 0)
    case RelayLaneOp.WRITE:
      return write(target, request.fd, request.text ?? "")
    case RelayLaneOp.CLOSE:
      return { errno: target.call("fd_close", request.fd) }
    case RelayLaneOp.DUP: {
      const fd = target.wasi.descriptors.dup(request.fd)
      return {
        fd,
        kernelFd: descriptorKernelFd(target.wasi.descriptors.peek(fd)!),
      }
    }
    case RelayLaneOp.READINESS:
      return (target.wasi.descriptors.get(request.fd)!.resource as Stream).readiness()
    case RelayLaneOp.SLOT:
      return slotOf(target, request.fd)
    case RelayLaneOp.RELAY:
      return relayIo(request)
    case RelayLaneOp.STREAM_READ:
      return streamRead(target, request.fd)
    case RelayLaneOp.POLL:
      return poll(target, request.fd)
    case RelayLaneOp.SPAWN:
      return attempt(target, false, request)
    case RelayLaneOp.EXEC:
      return attempt(target, true, request)
    case RelayLaneOp.DESCRIBE_EXEC:
      return describeExec(target)
    case RelayLaneOp.PLAN_SPAWN:
      return planSpawn(
        target,
        request.transport!,
        request.fd,
        request.legacy === true,
        request.target,
      )
    case RelayLaneOp.INSTALL_BINDINGS:
      return installBindings(target, request)
    case RelayLaneOp.SEEK:
      return seekLane(target, request.fd, request.offset ?? 0n, request.whence ?? 0)
    case RelayLaneOp.TELL:
      return tellLane(target, request.fd)
    case RelayLaneOp.FILESTAT:
      return filestatLane(target, request.fd)
    case RelayLaneOp.FDSTAT:
      return fdstatLane(target, request.fd)
    case RelayLaneOp.CLOEXEC:
      return { errno: target.wasi.descriptors.setCloexec(request.fd, true) }
    case RelayLaneOp.IOCTL:
      return ioctlLane(
        target,
        target.wasi.descriptors,
        request.fd,
        request.request ?? 0,
        request.payload,
      )
    case RelayLaneOp.PIPE:
      return installPipe(target, request)
    case RelayLaneOp.OPEN_PTY:
      return openLanePty(target, tty!, request.pid!)
    case RelayLaneOp.OPEN:
      return openLane(target, request.text ?? "", request)
    case RelayLaneOp.MKFIFO:
      return { errno: mkfifoLane(target, request.text ?? "") }
    case RelayLaneOp.IMPORT_ENDPOINT:
      return importEndpoint(
        target,
        request.fd,
        request.target ?? 0,
        request.rights ?? PIPE_WRITE_RIGHTS,
      )
    case RelayLaneOp.FORK_ENTER:
      target.wasi.descriptors.enterForkChild()
      return { errno: 0 }
    case RelayLaneOp.FORK_EXIT:
      target.wasi.descriptors.exitForkChild()
      return { errno: 0 }
    case RelayLaneOp.ECHO_LOOP:
      return echoLoop(
        target,
        request.fd,
        request.target ?? 0,
        request.text ?? "",
        request.count ?? 0,
      )
  }
}

async function start(data: Start): Promise<void> {
  const control = new Int32Array(data.control)
  served = control
  const interrupted = () => Atomics.load(control, RelayControl.INTERRUPT) !== 0
  const client = data.bootstrapClaim
    ? { ...data.connection, bootstrapClaim: data.bootstrapClaim }
    : data.connection
  lane = createKernelLane({ client, dispose() {} }, relayLanePreview1(), {
    sibling: data.own !== true,
    ...(data.fifos ? { profile: fifoProfile() } : {}),
    ...(data.releaseGate ? { onReleasesClaimed: parkAt(new Int32Array(data.releaseGate)) } : {}),
    // A pending signal also ends a FIFO open parked in the kernel, as a guest's does.
    interruptPending: interrupted,
  })
  // The raw relay requests some tests make go straight through a client of their own.
  relay = endpointRelayClient(lane.fs.client, lane.fs.descriptorControl)
  const output = hostOutputWriter(data.terminal, {
    checkActive() {},
    interrupted,
    // The page services the buffer when the test asks, so a write waits on credit alone.
    doorbell() {},
  })
  installRuntimeTerminals(lane.wasi.descriptors, output)
  if (data.tty) {
    tty = ownerTtyTransport(data.tty, { parkOnStop: true })
    installRelayedTerminals(lane.wasi.descriptors, tty)
  }
  ;(await lane.fs.relayedSyntheticFiles())(lane.wasi.descriptors)
  ;(await lane.fs.relayedEndpoints())(lane.wasi.descriptors, {
    wake: new Int32Array(data.wake),
    // A stopped job parks here until it continues, as a guest's stop check does.
    checkActive() {
      while (Atomics.load(control, RelayControl.STOP) !== 0) {
        Atomics.wait(control, RelayControl.STOP, 1)
      }
    },
    // Its only caller is `RelayedPipe.block` (core/relay/pipe.ts), which asks after a transfer
    // found nothing to move, just before the lane waits.
    interrupted: () => {
      bumpServed(control)
      return interrupted()
    },
  })
}

function startOpener(data: StartOpener): void {
  lane = createKernelLane({ client: data.connection, dispose() {} }, relayLanePreview1())
  lane.fs.publishCursors({
    post: (cell) => {
      const cursor = crypto.randomUUID()
      postMessage({ cursor, cell })
      return cursor
    },
    withdraw() {},
  })
}

// Lane B of a process on its own thread: a sibling lane that adopts the descriptors lane A, on
// the test's thread, creates, and runs each operation the test posts. Started as the opener, it is
// lane A instead, for a browser page, whose own thread cannot make a lane's blocking calls.
self.onmessage = async ({ data }: MessageEvent<Start | StartOpener | RelayLaneRequest>) => {
  const reply = await answer(data)
  // Served before the reply is posted, so a test blocked on `SERVED` never misses the answer.
  if (data.type === "op" && served) bumpServed(served)
  postMessage(reply)
}

async function answer(
  data: Start | StartOpener | RelayLaneRequest,
): Promise<{ readonly result: unknown } | { readonly error: string }> {
  try {
    if (data.type === "start-opener") {
      startOpener(data)
      return { result: true }
    }
    if (data.type === "start") {
      await start(data)
      return { result: true }
    }
    if (!lane) throw new Error("relay lane is not started")
    return { result: run(lane, data) }
  } catch (error) {
    return { error: error instanceof Error ? `${error}\n${error.stack}` : String(error) }
  }
}
