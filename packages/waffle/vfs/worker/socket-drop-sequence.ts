import { atomicsStore } from "../../proc/intrinsics/core.js"
import { Errno, VfsErrnoError } from "../errno.js"

/**
 * Numbers the socket drop events the kernel posts to the page and publishes each number into the
 * shared word of every registered page router once the event is posted.
 *
 * A drop event and the guest's next socket call reach the page on different channels: the event
 * on the kernel Worker's port, the call on the guest's lane port. A `close()` replies once its
 * drop is published here, so a router that reads the word when a later call arrives knows which
 * drop it must apply first. A number is published only after its event posted, so a post that
 * fails never leaves a router waiting for an event that will not come. That makes the closing end's state part of the close, as Linux's
 * `unix_release_sock` and `tcp_close` change the peer before `close()` returns.
 */
export class SocketDropSequence {
  private sequence = 0
  private readonly words = new Map<number, Int32Array>()

  /**
   * Publish drops into `sab`, a page router's one-word sequence, until `tableId` unregisters.
   * Returns the number the word starts at: the last drop numbered so far, which the router counts
   * as applied, since it had installed no socket that drop could concern.
   */
  register(tableId: number, sab: SharedArrayBuffer): number {
    if (!(sab instanceof SharedArrayBuffer) || sab.byteLength !== Int32Array.BYTES_PER_ELEMENT) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        "registerPinTable requires a one-word SharedArrayBuffer for the drop sequence",
      )
    }
    const word = new Int32Array(sab)
    atomicsStore(word, 0, this.sequence)
    this.words.set(tableId, word)
    return this.sequence
  }

  unregister(tableId: number): void {
    this.words.delete(tableId)
  }

  clear(): void {
    this.words.clear()
  }

  /** Number the next socket drop; `publish` it once its event is posted. */
  next(): number {
    this.sequence = (this.sequence + 1) | 0
    return this.sequence
  }

  /** Publish drop `sequence`, whose event the kernel posted, to every registered router. */
  publish(sequence: number): void {
    for (const word of this.words.values()) atomicsStore(word, 0, sequence)
  }
}
