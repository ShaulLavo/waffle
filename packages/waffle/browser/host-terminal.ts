import { allocateSharedControl } from "../memory/control.js";
import type { RuntimeTerminalBackend } from "../core/terminal-handle.js";
import { commandTransferBytes } from "../proc/command-transfer.js";
import { atomicsWaitAsync } from "../proc/intrinsics/host.js";
import { TtyTableView, TTY_MASTER_INGRESS_CAP } from "../proc/tty/table.js";
import {
  createWorkerProcessTransport,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import type { Runtime } from "../runtime.js";
import {
  commandDisposalSignal,
  commandOwners,
  releaseCommandRoot,
  type CommandOwner,
} from "./command-owner.js";
import type { BrowserProcessBroker } from "./process-broker.js";
import { CommandPrograms } from "../proc/types.js";

const HOST_TTY_READ_CHUNK = 16_384;

export interface HostTerminalSpawnLease {
  readonly broker: BrowserProcessBroker;
  readonly root: WorkerProcessTransport;
  readonly slot: number;
  readonly generation: number;
  readonly masterEndpointId: number;
  release(): void;
}

interface OpenedHostTty {
  readonly broker: BrowserProcessBroker;
  readonly root: WorkerProcessTransport;
  readonly slot: number;
  readonly generation: number;
  readonly endpointId: number;
  readonly table: TtyTableView;
  readonly notify: Int32Array;
}

class HostTerminalBackend implements RuntimeTerminalBackend {
  private readonly disposeSignal: AbortSignal;
  private opened?: OpenedHostTty;
  private openError?: unknown;
  private readonly openPromise: Promise<OpenedHostTty>;
  private closed = false;
  private retiring = false;
  private activeLeases = 0;
  private inFlightWriteBytes = 0;
  private outputCancelled = false;
  private activeReadCancel?: () => void;
  private readonly closeWaiters = new Set<() => void>();
  private readonly cancelWaiters = new Set<() => void>();
  private readonly writableWaiters = new Set<() => void>();
  private readonly preOpenChunks: Uint8Array[] = [];
  private preOpenBytes = 0;
  private pendingCols: number;
  private pendingRows: number;
  private pendingResize = false;

  constructor(
    private readonly runtime: Runtime,
    initialCols: number,
    initialRows: number,
    private readonly isShellClosed: () => boolean,
  ) {
    this.pendingCols = initialCols;
    this.pendingRows = initialRows;
    this.disposeSignal = commandDisposalSignal(runtime);
    if (this.disposeSignal.aborted) {
      this.closed = true;
    } else {
      this.disposeSignal.addEventListener("abort", this.onRuntimeDispose, { once: true });
    }
    this.openPromise = this.open().catch((error) => {
      this.openError = error;
      this.disposeSignal.removeEventListener("abort", this.onRuntimeDispose);
      this.wakeWritableWaiters();
      throw error;
    });
    void this.openPromise.catch(() => {});
  }

  private drainWaiters(waiters: Set<() => void>): void {
    if (waiters.size === 0) return;
    const list = Array.from(waiters);
    waiters.clear();
    for (const wake of list) wake();
  }

  private async racePending<T>(
    promise: Promise<T>,
    includeCancel: boolean,
  ): Promise<T | undefined> {
    if (this.isClosedOrDisposed() || (includeCancel && this.outputCancelled)) return undefined;
    let wake!: () => void;
    const interrupt = new Promise<undefined>((resolve) => {
      wake = () => resolve(undefined);
    });
    this.closeWaiters.add(wake);
    if (includeCancel) this.cancelWaiters.add(wake);
    try {
      return await Promise.race([promise, interrupt]);
    } finally {
      this.closeWaiters.delete(wake);
      if (includeCancel) this.cancelWaiters.delete(wake);
    }
  }

  private async waitOpen(includeCancel: boolean): Promise<OpenedHostTty | undefined> {
    if (this.opened) return this.opened;
    return this.racePending(this.openPromise, includeCancel);
  }

  private readonly onRuntimeDispose = (): void => {
    this.closed = true;
    this.drainWaiters(this.closeWaiters);
    this.drainWaiters(this.cancelWaiters);
    this.activeReadCancel?.();
    this.activeReadCancel = undefined;
    this.wakeWritableWaiters();
  };

  private isClosedOrDisposed(): boolean {
    return this.closed || this.isShellClosed() || this.runtime.disposed;
  }

  private wakeWritableWaiters(): void {
    if (this.writableWaiters.size === 0) return;
    const waiters = Array.from(this.writableWaiters);
    this.writableWaiters.clear();
    for (const wake of waiters) wake();
  }

  private async open(): Promise<OpenedHostTty> {
    if (this.isClosedOrDisposed()) throw new Error("Terminal is closed");
    const channel = commandOwners.get(this.runtime);
    if (!channel) throw new Error("Runtime has no command owner");
    const owner = await channel();
    if (this.isClosedOrDisposed()) throw new Error("Terminal is closed");
    await owner.broker.ready();
    if (this.isClosedOrDisposed()) throw new Error("Terminal is closed");
    return this.adoptAndOpen(owner);
  }

  private async adoptAndOpen({ broker, identity }: CommandOwner): Promise<OpenedHostTty> {
    const transport = createWorkerProcessTransport({
      identity: this.runtime.identities.buffer,
      foreground: false,
    });
    const root: WorkerProcessTransport = {
      ...transport,
      commandTransfer: allocateSharedControl(commandTransferBytes(transport.directory)),
    };
    const filesystem = identity();
    let adopted = false;
    let openedEndpointId: number | undefined;
    let rootRetired = false;
    try {
      await broker.adoptCommandRoot(root, { filesystem, memory: [] }, CommandPrograms.BYTE_BACKED);
      adopted = true;
      if (this.isClosedOrDisposed()) {
        this.closed = true;
        this.retiring = true;
        rootRetired = true;
        await this.retireRootNow(broker, root);
        throw new Error("Terminal is closed");
      }
      const openCols = this.pendingCols;
      const openRows = this.pendingRows;
      this.pendingResize = false;
      const desc = await broker.hostTtyOpen(root.pid, openCols, openRows);
      openedEndpointId = desc.endpointId;
      const data = root.data as { readonly ttyTable?: { readonly buffer: SharedArrayBuffer } };
      const ttyTable = data?.ttyTable?.buffer;
      if (!ttyTable) throw new Error("Terminal root is missing TTY table");
      const table = new TtyTableView(ttyTable);
      const notify = table.notificationCell(desc.slot, "master");
      const opened: OpenedHostTty = {
        broker,
        root,
        slot: desc.slot,
        generation: desc.generation,
        endpointId: desc.endpointId,
        table,
        notify,
      };
      if (this.isClosedOrDisposed()) {
        this.closed = true;
        this.opened = opened;
        if (!this.runtime.disposed) broker.hostTtyClose(root.pid, desc.endpointId);
        rootRetired = true;
        this.maybeRetireRoot();
        throw new Error("Terminal is closed");
      }
      this.opened = opened;
      if (this.pendingResize) {
        this.pendingResize = false;
        broker.hostTtyResize(root.pid, desc.endpointId, this.pendingCols, this.pendingRows);
      }
      this.flushPreOpenWrites(opened);
      this.wakeWritableWaiters();
      return opened;
    } catch (error) {
      if (!adopted && !this.runtime.disposed) {
        this.runtime.filesystem.revoke(filesystem);
        this.runtime.filesystem.reap(filesystem);
        broker.commandRootFailed(root.pid, filesystem);
        releaseCommandRoot(root);
      } else if (adopted && !rootRetired && !this.retiring) {
        if (openedEndpointId !== undefined && !this.runtime.disposed) {
          broker.hostTtyClose(root.pid, openedEndpointId);
        }
        this.retiring = true;
        await this.retireRootNow(broker, root).catch(() => {});
      }
      throw error;
    }
  }

  private flushPreOpenWrites(opened: OpenedHostTty): void {
    const chunks = this.preOpenChunks.splice(0, this.preOpenChunks.length);
    this.preOpenBytes = 0;
    for (const chunk of chunks) {
      if (chunk.byteLength === 0) continue;
      this.sendWriteChunk(opened, chunk);
    }
  }

  private sendWriteChunk(opened: OpenedHostTty, chunk: Uint8Array): void {
    const length = chunk.byteLength;
    this.inFlightWriteBytes += length;
    void opened.broker
      .hostTtyWrite(opened.root.pid, opened.endpointId, chunk)
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        this.inFlightWriteBytes = Math.max(0, this.inFlightWriteBytes - length);
        this.wakeWritableWaiters();
      });
  }

  private availableIngress(opened: OpenedHostTty): number {
    const ownerSpace = opened.table.readSlot(opened.slot).masterIngressSpace;
    return Math.max(0, ownerSpace - this.inFlightWriteBytes);
  }

  write(bytes: Uint8Array): number {
    if (this.runtime.disposed) throw new Error("Runtime is disposed");
    if (this.isClosedOrDisposed()) throw new Error("Terminal is closed");
    if (bytes.byteLength === 0) return 0;
    const opened = this.opened;
    if (!opened) {
      if (this.openError) throw this.openError;
      const room = TTY_MASTER_INGRESS_CAP - this.preOpenBytes;
      if (room <= 0) return 0;
      const take = Math.min(bytes.byteLength, room);
      this.preOpenChunks.push(bytes.slice(0, take));
      this.preOpenBytes += take;
      return take;
    }
    const available = this.availableIngress(opened);
    if (available <= 0) return 0;
    const take = Math.min(bytes.byteLength, available);
    this.sendWriteChunk(opened, bytes.slice(0, take));
    return take;
  }

  async writable(): Promise<void> {
    if (this.runtime.disposed) throw new Error("Runtime is disposed");
    if (this.isClosedOrDisposed()) throw new Error("Terminal is closed");
    if (!this.opened && !this.openError && this.preOpenBytes < TTY_MASTER_INGRESS_CAP) return;
    const opened = await this.waitOpen(false);
    if (this.runtime.disposed) throw new Error("Runtime is disposed");
    if (!opened || this.isClosedOrDisposed()) throw new Error("Terminal is closed");
    for (;;) {
      if (this.runtime.disposed) throw new Error("Runtime is disposed");
      if (this.isClosedOrDisposed()) throw new Error("Terminal is closed");
      const observed = Atomics.load(opened.notify, 0);
      if (this.availableIngress(opened) > 0) return;
      const wait = atomicsWaitAsync(opened.notify, 0, observed);
      if (!wait.async) continue;
      let wakeLocal!: () => void;
      const local = new Promise<void>((resolve) => {
        wakeLocal = resolve;
      });
      this.writableWaiters.add(wakeLocal);
      try {
        await Promise.race([local, wait.value]);
      } finally {
        this.writableWaiters.delete(wakeLocal);
      }
    }
  }

  async pullOutput(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    if (this.outputCancelled) return;
    if (this.isClosedOrDisposed()) {
      controller.close();
      return;
    }
    let opened = this.opened;
    if (!opened) {
      try {
        opened = await this.waitOpen(true);
      } catch {
        if (this.outputCancelled) return;
        if (this.isClosedOrDisposed()) {
          controller.close();
          return;
        }
        throw this.openError ?? new Error("Terminal failed to open");
      }
      if (this.outputCancelled) return;
      if (!opened || this.isClosedOrDisposed()) {
        controller.close();
        return;
      }
    }
    const read = opened.broker.hostTtyRead(opened.root.pid, opened.endpointId, HOST_TTY_READ_CHUNK);
    const cancel = () => opened.broker.hostTtyReadCancel(opened.root.pid, read.id);
    this.activeReadCancel = cancel;
    try {
      const reply = await this.racePending(read.promise, true);
      if (this.outputCancelled) return;
      if (!reply || reply.eof || this.isClosedOrDisposed()) {
        controller.close();
        return;
      }
      if (reply.bytes.byteLength > 0) controller.enqueue(reply.bytes);
    } catch (error) {
      if (this.outputCancelled) return;
      if (this.isClosedOrDisposed()) {
        controller.close();
        return;
      }
      throw error;
    } finally {
      void read.promise.catch(() => {});
      if (this.activeReadCancel === cancel) this.activeReadCancel = undefined;
    }
  }

  cancelOutput(): void {
    this.outputCancelled = true;
    this.drainWaiters(this.cancelWaiters);
    this.activeReadCancel?.();
    this.activeReadCancel = undefined;
  }

  resize(cols: number, rows: number): void {
    if (this.isClosedOrDisposed()) return;
    this.pendingCols = cols;
    this.pendingRows = rows;
    if (!this.opened) {
      this.pendingResize = true;
      return;
    }
    this.opened.broker.hostTtyResize(this.opened.root.pid, this.opened.endpointId, cols, rows);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.preOpenChunks.length = 0;
    this.preOpenBytes = 0;
    this.disposeSignal.removeEventListener("abort", this.onRuntimeDispose);
    this.drainWaiters(this.closeWaiters);
    this.drainWaiters(this.cancelWaiters);
    this.wakeWritableWaiters();
    if (!this.opened) return;
    if (!this.runtime.disposed) {
      this.opened.broker.hostTtyClose(this.opened.root.pid, this.opened.endpointId);
    }
    this.maybeRetireRoot();
  }

  async acquireLease(): Promise<HostTerminalSpawnLease> {
    if (this.runtime.disposed) throw new Error("Runtime is disposed");
    if (this.isClosedOrDisposed()) throw new Error("Terminal is closed");
    const opened = await this.waitOpen(false);
    if (this.runtime.disposed) throw new Error("Runtime is disposed");
    if (!opened || this.isClosedOrDisposed()) throw new Error("Terminal is closed");
    this.activeLeases++;
    let released = false;
    return {
      broker: opened.broker,
      root: opened.root,
      slot: opened.slot,
      generation: opened.generation,
      masterEndpointId: opened.endpointId,
      release: () => {
        if (released) return;
        released = true;
        this.activeLeases = Math.max(0, this.activeLeases - 1);
        this.maybeRetireRoot();
      },
    };
  }

  private maybeRetireRoot(): void {
    if (!this.closed || this.retiring || this.activeLeases > 0 || !this.opened) return;
    if (this.runtime.disposed) return;
    this.retiring = true;
    const { broker, root } = this.opened;
    void this.retireRootNow(broker, root).catch(() => {});
  }

  private async retireRootNow(
    broker: BrowserProcessBroker,
    root: WorkerProcessTransport,
  ): Promise<void> {
    try {
      if (!this.runtime.disposed) await broker.retireCommandRoot(root);
    } finally {
      releaseCommandRoot(root);
    }
  }
}

export function createHostTerminalBackend(
  runtime: Runtime,
  cols: number,
  rows: number,
  isShellClosed: () => boolean,
): RuntimeTerminalBackend {
  return new HostTerminalBackend(runtime, cols, rows, isShellClosed);
}
