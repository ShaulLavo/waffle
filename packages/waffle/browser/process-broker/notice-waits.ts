/** A kernel request waiting for a notice, bound to its installer's root when known. */
interface Waiter {
  readonly rootPid: number | undefined;
  readonly wake: () => void;
}

export interface NoticeWaitsHost {
  /** The root of the live process with fs context `context`; `undefined` once it is gone. */
  rootOf(context: number): number | undefined;
  /**
   * Every live image of root `rootPid` (of every root, when `undefined`) has had each notice it
   * counted dispatched. An image whose join released before then lost the rest with it.
   */
  noticesArrived(rootPid: number | undefined): boolean;
}

/**
 * Kernel requests for something a lane sends the page on its image's attachment port: a pipe's
 * notice or a synthetic file's cursor cell. The lane counts the notice before it installs the
 * slot that names it, and the kernel asks only after the install, on another channel, so a
 * request can arrive first and waits for the notice.
 *
 * Each wait ends. While some image of the installer's root still has counted notices in flight,
 * the notice may be among them and the request waits. Once none does, a notice that has not
 * arrived can no longer arrive: the image that counted it stopped, and its join released, before
 * the notice was delivered. When the installer's process is gone, every root's images are checked.
 */
export class NoticeWaits {
  readonly #waiting = new Map<string, Waiter[]>();

  constructor(private readonly host: NoticeWaitsHost) {}

  /**
   * Settles once `id`'s notice arrived (`arrived`), or once no image of root `rootPid` has a
   * counted notice in flight. The caller then looks `id` up again.
   */
  until(id: string, rootPid: number | undefined): Promise<void> {
    if (this.host.noticesArrived(rootPid)) return Promise.resolve();
    return new Promise((wake) => {
      const waiter = { rootPid, wake };
      const waiting = this.#waiting.get(id);
      if (waiting) waiting.push(waiter);
      else this.#waiting.set(id, [waiter]);
    });
  }

  /** `id`'s notice arrived, or `id` was settled otherwise: its requests look it up again. */
  arrived(id: string): void {
    const waiting = this.#waiting.get(id);
    if (!waiting) return;
    this.#waiting.delete(id);
    for (const waiter of waiting) waiter.wake();
  }

  /**
   * An image of root `rootPid` had a notice dispatched or its join released: a request of that
   * root, or of an unknown one, whose notice can no longer arrive looks its id up again.
   */
  noticed(rootPid: number): void {
    for (const [id, waiting] of this.#waiting) {
      const kept = waiting.filter((waiter) => !this.#lost(waiter, rootPid));
      if (kept.length === waiting.length) continue;
      if (kept.length) this.#waiting.set(id, kept);
      else this.#waiting.delete(id);
    }
  }

  /** Wakes `waiter` when its notice can no longer arrive. */
  #lost(waiter: Waiter, rootPid: number): boolean {
    if (waiter.rootPid !== undefined && waiter.rootPid !== rootPid) return false;
    if (!this.host.noticesArrived(waiter.rootPid)) return false;
    waiter.wake();
    return true;
  }
}
