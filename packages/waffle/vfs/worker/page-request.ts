import type { KernelEventSink, KernelWorkerNotification } from "./protocol.js";

/**
 * The kernel's requests the page answers by id (`ANSWER_PAGE_REQUEST`), on the channel the page
 * sends every request on. A one-shot reply port could not carry an answer holding shared memory:
 * Firefox fails to deliver a `SharedArrayBuffer` posted on a port its sender then closes in the same
 * task, and that channel stays open.
 */
export class PageRequests {
  private next = 0;
  private stopped = false;
  private readonly waiting = new Map<number, (value: unknown) => void>();

  constructor(private readonly emit: () => KernelEventSink | undefined) {}

  /**
   * Post `message`, built around its request id, and resolve with what the page answers for it.
   * Resolves `undefined` at once when no page listens or the kernel stopped.
   */
  ask<T>(message: (request: number) => KernelWorkerNotification): Promise<T | undefined> {
    const emit = this.emit();
    if (!emit || this.stopped) return Promise.resolve(undefined);
    const request = ++this.next;
    return new Promise((resolve) => {
      // The page answers whatever the request names; this is the one place that trusts it.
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

  /** The kernel is stopping: every pending request resolves `undefined`, as later ones do. */
  stop(): void {
    this.stopped = true;
    const pending = Array.from(this.waiting.values());
    this.waiting.clear();
    for (const resolve of pending) resolve(undefined);
  }
}
