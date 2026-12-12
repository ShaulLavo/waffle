import { PARK_LANE_BYTES, parkLaneStopAck, ParkLaneWord } from "../../core/control/park-lane.js"
import {
  allocateOwnerRequestArea,
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
} from "../../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../../proc/owner/message-types.js"
import type { OwnerControlMessage, OwnerPageMessage } from "../../proc/owner/service.js"
import { encodeOwnerThreadSpawn } from "../../proc/owner/thread-codec.js"
import type { ThreadLaunchPayload } from "../../proc/owner/thread-spawns.js"
import { PipePublicationRegistry } from "../../proc/pipe/registry.js"
import {
  setSignalDisposition,
  SignalDisposition,
  takeSignal,
  wakeParkWord,
} from "../../proc/signals.js"
import { workerProcessState } from "../../proc/owner/worker-transport.js"
import type { OwnerTtyTransport } from "../../proc/tty/endpoint.js"
import { allocateTtyTable, TtyTableView } from "../../proc/tty/table.js"
import { createWorkerProcessTransport } from "../../proc/worker-client.js"
import type { KernelLane } from "./kernel-lane.js"
import { openLaneCtty, openLanePty, openLaneSlave, ttyHost, type LanePty } from "./lane-pty.js"
import {
  eventually,
  withRelayLanes,
  type RelayLaneOptions,
  type RelayLanes,
} from "./relay-lanes.js"
import {
  ownerTtyTransport,
  TTY_OWNER_ECHO,
  type TtyLaneArea,
  type TtyOwnerMessage,
} from "./tty-lane-transport.js"

// Two lanes of one process in separate realms, as in `relay-lanes.ts`, whose process also has an
// image on the process owner for each lane: lane A's is the epoch's main image and lane B's a
// thread admitted into it. A terminal lane A opens is held by the epoch, and B reaches it through
// its own image's owner request area.

const ROOT_KEY = 1
const MAIN_IMAGE = 2
const THREAD_IMAGE = 3
/** The image an exec of the process starts, in an fs context of its own. */
const SUCCESSOR_IMAGE = 4
/** How far past the lanes' fs context the successor's is: any context no lane uses. */
const SUCCESSOR_CONTEXT_OFFSET = 1000
/** How long the owner thread gets to handle what it was sent before the test fails. */
const OWNER_CAP_MS = 10_000

/** The process owner on a thread of its own. */
class TtyOwner {
  /** Faults the owner reported. */
  readonly faults: string[] = []
  readonly #worker = new Worker(new URL("./tty-owner-worker.ts", import.meta.url).href, {
    type: "module",
  })
  readonly #echoes = new Map<number, () => void>()
  #nextEcho = 1
  readonly #transfers = new Map<number, (retained: RetainedTransfer) => void>()
  #nextTransfer = 1
  readonly #launches: ((payload: ThreadLaunchPayload) => void)[] = []

  constructor() {
    this.#worker.onmessage = ({ data }: MessageEvent<OwnerPageMessage | TtyOwnerMessage>) => {
      if (data.type === TTY_OWNER_ECHO) {
        this.#echoes.get(data.id)?.()
        this.#echoes.delete(data.id)
        return
      }
      if (data.type === OwnerPageType.FAULT) this.faults.push(data.message)
      if (data.type === OwnerPageType.THREAD_LAUNCH) this.#launches.shift()?.(data.payload)
      if (data.type !== OwnerPageType.TTY_TRANSFER_RETAINED) return
      const retained: RetainedTransfer = data.transfer
        ? { transferId: data.transfer.transferId }
        : { errno: data.errno }
      this.#transfers.get(data.id)?.(retained)
      this.#transfers.delete(data.id)
    }
    this.#worker.onerror = (event) => {
      event.preventDefault()
      this.faults.push(`owner thread failed: ${event.message}`)
    }
  }

  send(message: OwnerControlMessage): void {
    this.#worker.postMessage(message)
  }

  /** Settles once the owner handled every message sent before it. */
  settled(): Promise<void> {
    const id = this.#nextEcho++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the owner did not answer")), OWNER_CAP_MS)
      this.#echoes.set(id, () => {
        clearTimeout(timer)
        resolve()
      })
      this.#worker.postMessage({ type: TTY_OWNER_ECHO, id } satisfies TtyOwnerMessage)
    })
  }

  /** The next thread launch the owner asks the page for, as the page's thread images receive it. */
  nextThreadLaunch(): Promise<ThreadLaunchPayload> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("the owner launched no thread")),
        OWNER_CAP_MS,
      )
      this.#launches.push((payload) => {
        clearTimeout(timer)
        resolve(payload)
      })
    })
  }

  /**
   * A transfer hold of `endpointId` that image `imageKey`'s exec or spawn carries, as the page's
   * exec staging retains it; `undefined` when the owner refused it.
   */
  retainTransfer(imageKey: number, endpointId: number): Promise<RetainedTransfer> {
    const id = this.#nextTransfer++
    const retained = new Promise<RetainedTransfer>((resolve) => this.#transfers.set(id, resolve))
    this.send({
      type: OwnerControlType.TTY_RETAIN_TRANSFER,
      id,
      root: ROOT_KEY,
      imageKey,
      endpointId,
    })
    return retained
  }

  terminate(): void {
    this.#worker.terminate()
  }
}

/** What the owner answered a transfer retention: the transfer, or why it refused. */
interface RetainedTransfer {
  readonly transferId?: number
  readonly errno?: number | undefined
}

/** Terminal holds the kernel retired that the page has not handed the owner yet. */
interface HeldReleases {
  deliver(): void
}

export interface TtyLanes extends RelayLanes {
  readonly owner: TtyOwner
  /** The process both lanes belong to. */
  readonly pid: number
  /** Lane A's owner terminal transport. */
  readonly tty: OwnerTtyTransport
  /** The root's terminal table, which shows each pair's state. */
  readonly terminals: TtyTableView
  /** Each image's job-stop acknowledgement word, which its stop quorum reads. */
  readonly stopAcks: { readonly main: Int32Array; readonly thread: Int32Array }
  /**
   * A pty `lane` (A by default) opens and installs through lane A's transport, unlocked, with
   * neither end its controlling terminal. The process's epoch holds both ends.
   */
  openPty(lane?: KernelLane): LanePty
  /** Open the slave of `master` again on lane A: the epoch then holds the slave once more. */
  reopenSlave(master: number): number
  /** Open a pty whose slave becomes the process's controlling terminal, then `/dev/tty`, on A. */
  openCtty(): number
  /** Send `signal` to the process under its default disposition, as another process's kill does. */
  signal(signal: number): Promise<void>
  /** Install a handler for `signal`, then send it to the process. */
  signalCaught(signal: number): Promise<void>
  /** Take the process's next pending signal, as its main thread's handler delivery does; `0` if none. */
  takeSignal(): number
  /** Keep the page from handing the owner the terminal holds the kernel retires, until `deliver`. */
  holdReleases(): HeldReleases
  /** Retire lane B's thread image alone, as its thread's return does; the epoch goes on. */
  retireThread(): Promise<void>
  /**
   * End the epoch, as the process's exit does: its lanes see the exit, and both images retire. The
   * kernel still has the process's descriptors until the test reaps it.
   */
  endEpoch(): Promise<void>
  /** A transfer hold of `endpointId` that lane A's exec carries to its successor. */
  retainForExec(endpointId: number): Promise<number | undefined>
  /**
   * Register the exec successor's image, which adopts `transfers`, once the epoch ended: its
   * owner terminal transport and its fs context.
   */
  admitSuccessor(
    transfers: readonly number[],
  ): Promise<{ readonly tty: OwnerTtyTransport; readonly contextKey: number }>
}

/** An image's owner area, in the process `shared` names. */
function laneArea(
  shared: Pick<TtyLaneArea, "table" | "doorbell" | "fault" | "process" | "generation" | "ended">,
): TtyLaneArea {
  const area = allocateOwnerRequestArea()
  return {
    ...shared,
    lane: area.lane,
    body: area.body,
    park: new SharedArrayBuffer(PARK_LANE_BYTES),
  }
}

/** An image of the process in fs context `contextKey`, on owner area `area`. */
function imageMessage(
  process: ReturnType<typeof createWorkerProcessTransport>,
  contextKey: number,
  area: TtyLaneArea,
) {
  return {
    type: OwnerControlType.IMAGE,
    key: MAIN_IMAGE,
    root: ROOT_KEY,
    directory: process.directory,
    slot: process.slot,
    pid: process.pid,
    generation: process.generation,
    contextKey,
    caller: { contextKey, uid: 0, gid: 0, umask: 0o022 },
    lane: area.lane,
    body: area.body,
  } as const
}

/**
 * The process's two images on `owner`: the epoch's main image (lane A), and a thread (lane B) that
 * binds the reservation main's `thread-spawn` holds and reports its start, as a launched thread
 * image does.
 */
async function admitImages(
  owner: TtyOwner,
  process: ReturnType<typeof createWorkerProcessTransport>,
  contextKey: number,
  main: TtyLaneArea,
  thread: TtyLaneArea,
): Promise<void> {
  owner.send({ ...imageMessage(process, contextKey, main), parkLane: main.park })
  const spawner = new OwnerRequestLane({ lane: main.lane, body: main.body }, main.doorbell)
  const launched = owner.nextThreadLaunch()
  const spawn = spawner.publish(encodeOwnerThreadSpawn(0))
  const { ticket } = await launched
  owner.send({
    type: OwnerControlType.ADMIT_THREAD,
    key: THREAD_IMAGE,
    mainImage: MAIN_IMAGE,
    ticket,
    lane: thread.lane,
    body: thread.body,
    parkLane: thread.park,
  })
  owner.send({ type: OwnerControlType.THREAD_READY, key: THREAD_IMAGE })
  await eventually(() => spawner.result(spawn) !== undefined, true)
  const tid = spawner.result(spawn)!
  if (tid <= 0) throw new Error(`the thread spawn answered ${tid}`)
}

/**
 * The page's hand-off of each terminal hold the kernel retired to the owner, as the process broker
 * makes it, which a test can hold back.
 */
function terminalReleases(owner: TtyOwner) {
  let held: (() => void)[] | undefined
  return {
    released(endpointId: number, installer: number) {
      const release = () =>
        owner.send({ type: OwnerControlType.TTY_RELEASE_HOLD, contextKey: installer, endpointId })
      if (held) held.push(release)
      else release()
    },
    hold(): HeldReleases {
      const releases: (() => void)[] = []
      held = releases
      return {
        deliver() {
          held = undefined
          for (const release of releases) release()
        },
      }
    },
  }
}

/** What lane B's image carries besides its owner area (`RelayLaneOptions`). */
export interface TtyLaneOptions extends Pick<RelayLaneOptions, "bootstrapClaim" | "releaseGate"> {
  /** Share the process owner's registry with a real pipe created by the test. */
  readonly registry?: PipePublicationRegistry
}

export async function withTtyLanes(
  run: (lanes: TtyLanes) => Promise<void>,
  options: TtyLaneOptions = {},
): Promise<void> {
  const owner = new TtyOwner()
  const process = createWorkerProcessTransport({ capacity: 4 })
  const registry =
    options.registry ?? new PipePublicationRegistry({ processCapacity: 4, cellsPerProcess: 4 })
  registry.registerProcess(process.pid)
  const shared = {
    table: allocateTtyTable(),
    doorbell: new SharedArrayBuffer(OWNER_DOORBELL_BYTES),
    fault: new SharedArrayBuffer(4),
    process: { directory: process.directory, slot: process.slot, pid: process.pid },
    generation: process.generation,
    ended: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
  }
  const main = laneArea(shared)
  const thread = laneArea(shared)
  const releases = terminalReleases(owner)
  let signalId = 1
  const signals = () => workerProcessState(process).signals
  const signal = (number: number) => {
    const id = signalId++
    owner.send({
      type: OwnerControlType.SIGNAL_PID,
      id,
      root: ROOT_KEY,
      pid: process.pid,
      signal: number,
    })
    return owner.settled()
  }
  const endEpoch = () => {
    // The epoch ended: its lanes see it, and their waits on the owner end.
    Atomics.store(new Int32Array(shared.ended), 0, 1)
    for (const area of [main, thread])
      wakeParkWord(new Int32Array(area.park, ParkLaneWord.PARK * 4, 1))
    owner.send({ type: OwnerControlType.RETIRE_IMAGE, key: THREAD_IMAGE })
    owner.send({ type: OwnerControlType.RETIRE_IMAGE, key: MAIN_IMAGE })
    return owner.settled()
  }
  owner.send({ type: OwnerControlType.DOORBELL, doorbell: shared.doorbell })
  owner.send({
    type: OwnerControlType.ROOT,
    key: ROOT_KEY,
    directory: process.directory,
    slot: process.slot,
    pid: process.pid,
    contextKey: 0,
    identity: process.identity,
    pipeRegistry: registry.handle(),
    ttyTable: shared.table,
    vfsAllocator: new SharedArrayBuffer(8),
  })
  try {
    await withRelayLanes(
      async (lanes) => {
        await admitImages(owner, process, lanes.identity.contextKey, main, thread)
        const tty = ownerTtyTransport(main)
        const admitSuccessor = async (transfers: readonly number[]) => {
          const successor = laneArea({
            ...shared,
            ended: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
          })
          const contextKey = lanes.identity.contextKey + SUCCESSOR_CONTEXT_OFFSET
          owner.send({
            ...imageMessage(process, contextKey, successor),
            key: SUCCESSOR_IMAGE,
            parkLane: successor.park,
            ttyTransfers: transfers,
          })
          await owner.settled()
          return { tty: ownerTtyTransport(successor), contextKey }
        }
        await run({
          ...lanes,
          owner,
          pid: process.pid,
          tty,
          terminals: new TtyTableView(shared.table),
          stopAcks: { main: parkLaneStopAck(main.park), thread: parkLaneStopAck(thread.park) },
          openPty: (lane = lanes.a) => openLanePty(lane, tty, process.pid),
          reopenSlave: (master) => openLaneSlave(ttyHost(lanes.a, tty, process.pid), master),
          openCtty: () => openLaneCtty(lanes.a, tty, process.pid),
          signal,
          signalCaught: (number) => {
            setSignalDisposition(signals().signalState, number, SignalDisposition.HANDLE)
            return signal(number)
          },
          takeSignal: () => takeSignal(signals().signalState, signals().interrupt),
          holdReleases: () => releases.hold(),
          retireThread: () => {
            owner.send({ type: OwnerControlType.RETIRE_IMAGE, key: THREAD_IMAGE })
            return owner.settled()
          },
          endEpoch,
          retainForExec: async (endpointId) =>
            (await owner.retainTransfer(MAIN_IMAGE, endpointId)).transferId,
          admitSuccessor,
        })
      },
      { ...options, tty: thread, terminalReleased: releases.released },
    )
  } finally {
    owner.terminate()
  }
}
