import { AttachmentPortType, type AttachmentPortMessage } from "../../proc/owner/attachment.js"
import { eventually } from "./relay-lanes.js"
import type { ThreadImageWorkers } from "../threads-runtime-images.js"

/**
 * Route the opener's real attachment messages through a port on the page. Hold the cursor until
 * stop closes admission. As on Firefox, terminating before delivery loses the queued message.
 */
export class PendingCursor {
  readonly #channel = new MessageChannel()
  #destination?: MessagePort
  #notice?: AttachmentPortMessage

  intercept = (port: MessagePort): MessagePort => {
    this.#destination = port
    this.#channel.port1.onmessage = ({ data }: MessageEvent<AttachmentPortMessage>) => {
      if (data.type === AttachmentPortType.CURSOR) this.#notice = data
      else port.postMessage(data)
    }
    return this.#channel.port2
  }

  async releaseOnStop(images: ThreadImageWorkers, resume: number): Promise<void> {
    await eventually(() => this.#notice !== undefined, true)
    const [opener] = images.tids
    if (!opener) throw new Error("no opener")
    const [worker, tid] = opener
    const claim = new Int32Array(images.claims.get(tid)!)
    const running = Atomics.load(claim, 0)
    images.signal(resume)
    await eventually(() => Atomics.load(claim, 0) !== running, true)
    if (images.stopped.has(worker)) throw new Error("opener terminated with cursor still queued")
    this.#destination!.postMessage(this.#notice)
    await eventually(() => images.retired(tid), true)
  }

  close(): void {
    this.#channel.port1.close()
    this.#channel.port2.close()
    this.#destination?.close()
  }
}
