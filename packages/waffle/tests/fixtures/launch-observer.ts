import type { RuntimeWorkerRequest } from "../../browser/worker/contracts.js"
import {
  ParkLaneWord,
  parkLaneWaitCells,
  readWaitRegistration,
} from "../../core/control/park-lane.js"
import { directoryState } from "../../proc/directory.js"
import { controlLoad } from "../../proc/control.js"
import { OwnerControlType } from "../../proc/owner/message-types.js"
import { PipeState, type PipeSharedHandle } from "../../proc/pipes.js"
import { beginLaneAttach } from "../../vfs/runtime-bridge.js"
import { KernelRequestType } from "../../vfs/worker/protocol.js"
import { ThreadImageWorkers } from "../threads-runtime-images.js"
import { ThreadedProgram } from "./threaded-program.js"
import { eventually } from "./relay-lanes.js"

export const Gate = {
  ATTACH: KernelRequestType.ATTACH_LANE,
  ADMISSION: OwnerControlType.ADMIT_THREAD,
  READY: OwnerControlType.THREAD_READY,
  BOOTSTRAP: "bootstrap",
} as const
type Gate = (typeof Gate)[keyof typeof Gate]

/** Observe actual launcher messages, holding at most one until the test opens its gate. */
export class LaunchObserver {
  readonly images = new ThreadImageWorkers()
  readonly program = new ThreadedProgram()
  readonly pipes: PipeState[] = []
  main?: RuntimeWorkerRequest
  sibling?: RuntimeWorkerRequest
  #resume: (() => void) | undefined
  #restore?: () => void
  #attachment?: { generation: number; creator?: { generation: number } }

  async start(source: Uint8Array<ArrayBuffer>, gate?: Gate) {
    this.images.intercept = (message, send) => {
      const at = this.#observe(message)
      if (gate !== undefined && at === gate) {
        if (gate === Gate.ATTACH) this.#attachment = message as { generation: number }
        gate = undefined
        this.#resume = send
        return
      }
      send()
    }
    this.#restore = this.images.install()
    const command = await this.program.start(source, { filesystem: { storage: "memory" } })
    await eventually(() => this.sibling !== undefined, true)
    return command
  }

  #observe(message: unknown) {
    if (!message || typeof message !== "object") return
    if ("type" in message) {
      // The main image has its own attachment. Only delay the later sibling.
      if (message.type === Gate.ATTACH && !this.main) return
      if (message.type === OwnerControlType.PIPE_REGISTER && "pipe" in message)
        this.pipes.push(new PipeState(message.pipe as PipeSharedHandle))
      return message.type
    }
    if (!("sharedMemory" in message) || !(message.sharedMemory instanceof WebAssembly.Memory))
      return
    const request = message as RuntimeWorkerRequest
    if (!request.threadEntry) {
      this.main = request
      return
    }
    this.sibling = request
    return Gate.BOOTSTRAP
  }

  held() {
    return this.#resume !== undefined
  }

  invalidateCreator() {
    const creator = this.#attachment?.creator
    if (!creator) throw new Error("no held creator")
    creator.generation++
    this.release()
  }

  /** Deliver the next generation instead of the one the sibling was given. */
  supersedeAttachment() {
    if (!this.#attachment || !this.sibling) throw new Error("no held sibling attachment")
    this.#attachment.generation = beginLaneAttach(this.sibling.filesystem.sab)
    this.release()
  }

  release() {
    this.#attachment = undefined
    const resume = this.#resume
    this.#resume = undefined
    resume?.()
  }

  get signals() {
    return directoryState(this.main!.runtimeProcess!).signals
  }
  get state() {
    return controlLoad(directoryState(this.main!.runtimeProcess!).runState, 0)
  }
  get permit() {
    return Atomics.load(new Int32Array(this.sibling!.parkLane!), ParkLaneWord.PERMIT)
  }
  waitOf(request: RuntimeWorkerRequest) {
    return readWaitRegistration(parkLaneWaitCells(request.parkLane!))
  }

  async dispose() {
    this.release()
    await this.program.dispose()
    this.#restore?.()
  }
}
