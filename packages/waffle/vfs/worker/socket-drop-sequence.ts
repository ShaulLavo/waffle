import { atomicsStore } from "../../proc/intrinsics/core.js"
import { Errno, VfsErrnoError } from "../errno.js"

/**
 * Numbers the socket drop events the kernel posts to the page and publishes each number into the
 * shared word of every registered page router before the event posts.
 *
 * A drop event and the guest's next socket call reach the page on different channels: the event
 * on the kernel Worker's port, the call on the guest's lane port. A `close()` replies once its
 * drop is numbered here, so a router that reads the word when a later call arrives knows which
 * drop it must apply first. That makes the closing end's state part of the close, as Linux's
 * `unix_release_sock` and `tcp_close` change the peer before `close()` returns.
 */
export class SocketDropSequence {
  private sequence = 0
  private readonly words = new Map<number, Int32Array>()

  /** Publish drops into `sab`, a page router's one-word sequence, until `tableId` unregisters. */
  register(tableId: number, sab: SharedArrayBuffer): void {
    if (!(sab instanceof SharedArrayBuffer) || sab.byteLength !== Int32Array.BYTES_PER_ELEMENT) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        "registerPinTable requires a one-word SharedArrayBuffer for the drop sequence",
      )
    }
    // The word keeps the page's zero until the next drop: no router call can wait on a drop
    // numbered before its router registered, because the router had installed no socket yet.
    this.words.set(tableId, new Int32Array(sab))
  }

  unregister(tableId: number): void {
    this.words.delete(tableId)
  }

  clear(): void {
    this.words.clear()
  }

  /** Number the next socket drop and publish it before its event posts. */
  next(): number {
    this.sequence = (this.sequence + 1) | 0
    for (const word of this.words.values()) atomicsStore(word, 0, this.sequence)
    return this.sequence
  }
}
