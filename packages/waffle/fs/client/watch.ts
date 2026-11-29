import { isRevoked } from "../../core/filesystem-section.js";
import { FilesystemError, type WatchBatch } from "../../core/filesystem.js";
import { atomicsLoad } from "../../proc/intrinsics/core.js";
import { atomicsWaitAsync, unlistenAbort } from "../../proc/intrinsics/host.js";
import type { FilesystemClient } from "../client.js";
import type { FilesystemIdentity } from "../protocol.js";

export interface WatchOptions {
  readonly recursive?: boolean;
  readonly signal?: AbortSignal;
}

interface WatchClient {
  readonly connection: FilesystemIdentity;
  readonly shared: { readonly watch: { readonly cells: Int32Array; wake(): void } };
  asyncCall(operation: "watchRead", args: [number]): Promise<WatchBatch>;
  asyncCall(operation: "watchClose", args: [number]): Promise<void>;
}

function watchAbortRegistration(signal: AbortSignal, abort: (() => void) | undefined) {
  const listener = () => abort?.();
  return {
    listener,
    detach() {
      // An undetachable listener must no longer retain the watch or its client.
      abort = undefined;
      try {
        signal.removeEventListener("abort", listener);
      } catch {
        // Adapters can wrap listeners, but a failing adapter must not stop teardown.
      }
      try {
        unlistenAbort(signal, listener);
      } catch {
        // A forwarded signal need not accept a native EventTarget call.
      }
    },
  };
}

/** Detach the local waiter during client disposal. The service reaps the subscription. */
export let detachFilesystemWatch: (watcher: FilesystemWatch) => void;

/** Readiness is advisory. read() owns delivery; next() waits without polling or holding an RPC. */
export class FilesystemWatch {
  static {
    detachFilesystemWatch = (watcher) => watcher.#detach();
  }

  private readonly client: WatchClient;
  private readonly detachAbort?: () => void;
  private closed = false;
  private waiting = false;
  private readonly abort = () => {
    void this.close().catch(() => {});
  };
  constructor(
    client: FilesystemClient,
    private readonly id: number,
    signal?: AbortSignal,
    private readonly onClose: (watcher: FilesystemWatch) => void = () => {},
  ) {
    this.client = client;
    if (!signal) return;
    const registration = watchAbortRegistration(signal, this.abort);
    this.detachAbort = registration.detach;
    signal.addEventListener("abort", registration.listener, { once: true });
    if (signal.aborted) this.abort();
  }
  async read(): Promise<WatchBatch> {
    if (this.closed) return { kind: "closed", events: [] };
    if (isRevoked(this.client.connection)) {
      await this.close();
      throw new FilesystemError(11);
    }
    try {
      const batch: WatchBatch = await this.client.asyncCall("watchRead", [this.id]);
      return this.closed ? { kind: "closed", events: [] } : batch;
    } catch (error) {
      if (isRevoked(this.client.connection) && !this.closed) {
        await this.close();
        throw error;
      }
      if (this.closed) return { kind: "closed", events: [] };
      throw error;
    }
  }
  async next(): Promise<WatchBatch> {
    if (this.waiting) throw new FilesystemError(6, "watch already has a waiter");
    this.waiting = true;
    try {
      return await this.wait();
    } finally {
      this.waiting = false;
    }
  }
  private async wait(): Promise<WatchBatch> {
    const ring = this.client.shared.watch;
    for (;;) {
      const observed = atomicsLoad(ring.cells, 3);
      const batch = await this.read();
      if (batch.kind !== "events" || batch.events.length) return batch;
      const waiting = atomicsWaitAsync(ring.cells, 3, observed);
      if (this.closed || isRevoked(this.client.connection)) ring.wake();
      if (waiting.async) await waiting.value;
    }
  }
  async close(): Promise<void> {
    if (!this.#detach()) return;
    if (!isRevoked(this.client.connection)) await this.client.asyncCall("watchClose", [this.id]);
  }
  #detach(): boolean {
    if (this.closed) return false;
    this.closed = true;
    this.detachAbort?.();
    this.client.shared.watch.wake();
    this.onClose(this);
    return true;
  }
}
