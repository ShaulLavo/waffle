import type { KernelEventSink, KernelWorkerNotification } from "./protocol.js";

/**
 * The kernel's requests the page answers by id (`ANSWER_PAGE_REQUEST`), on the channel the page
 * sends every request on. A port the kernel made could carry no answer holding shared memory:
 * Firefox fails to deserialize a `SharedArrayBuffer` the page sends on a port a Worker made.
 */
export class PageRequests {
  private next = 0;
  private readonly waiting = new Map<number, (value: unknown) => void>();

  constructor(
    private readonly emit: () => KernelEventSink | undefined,
    private readonly active: () => boolean,
  ) {}

  /**
   * Post `message`, built around its request id, and resolve with what the page answers for it.
   * Resolves `undefined` at once when no page listens.
   */
  ask<T>(message: (request: number) => KernelWorkerNotification): Promise<T | undefined> {
    const emit = this.emit();
    if (!emit || !this.active()) return Promise.resolve(undefined);
    const request = ++this.next;
    return new Promise((resolve) => {
      this.waiting.set(request, (value) => resolve(value as T | undefined));
      emit(message(request));
    });
  }

  /** The page answered `request`; an answer nothing waits for is dropped. */
  answered(request: number, value: unknown): void {
    const resolve = this.waiting.get(request);
    if (!resolve) return;
    this.waiting.delete(request);
    resolve(value);
  }
}
