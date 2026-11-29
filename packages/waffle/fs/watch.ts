import { FilesystemError, type WatchBatch } from "../core/filesystem.js";
import type { FilesystemClient } from "./client.js";
import { isRevoked } from "../core/filesystem-section.js";
import { atomicsLoad } from "../proc/intrinsics/core.js";
import { atomicsWaitAsync } from "../proc/intrinsics/host.js";
import type { FilesystemIdentity } from "./protocol.js";

export interface WatchOptions {
  readonly recursive?: boolean;
  readonly signal?: AbortSignal;
}
export type { WatchBatch, WatchEvent } from "../core/filesystem.js";

interface WatchClient {
  readonly connection: FilesystemIdentity;
  readonly shared: { readonly watch: { readonly cells: Int32Array; wake(): void } };
  asyncCall(operation: "watchRead", args: [number]): Promise<WatchBatch>;
  asyncCall(operation: "watchClose", args: [number]): Promise<void>;
}

/** Readiness is advisory. read() owns delivery; next() waits without polling or holding an RPC. */
export class FilesystemWatch {
  private readonly client: WatchClient;
  private closed = false;
  private closing?: Promise<void>;
  private waiting = false;
  private readonly abort = () => {
    void this.close().catch(() => {});
  };
  constructor(
    client: WatchClient,
    id: number,
    signal?: AbortSignal,
    onClose?: (watcher: FilesystemWatch) => void,
  );
  constructor(
    client: FilesystemClient,
    id: number,
    signal?: AbortSignal,
    onClose?: (watcher: FilesystemWatch) => void,
  );
  constructor(
    client: WatchClient,
    private readonly id: number,
    private readonly signal?: AbortSignal,
    private readonly onClose: (watcher: FilesystemWatch) => void = () => {},
  ) {
    this.client = client;
    signal?.addEventListener("abort", this.abort, { once: true });
    if (signal?.aborted) this.abort();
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
  close(): Promise<void> {
    return (this.closing ??= this.closeSubscription().catch((error) => {
      this.closing = undefined;
      throw error;
    }));
  }
  /** End the local wait before the owner starts the acknowledged close. */
  stopReads(): void {
    if (this.closed) return;
    this.closed = true;
    this.signal?.removeEventListener("abort", this.abort);
    this.client.shared.watch.wake();
    this.onClose(this);
  }
  private async closeSubscription(): Promise<void> {
    this.stopReads();
    if (!isRevoked(this.client.connection)) await this.client.asyncCall("watchClose", [this.id]);
  }
}
