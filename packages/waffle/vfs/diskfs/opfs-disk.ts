import { Errno, VfsErrnoError } from "../errno.js";
import { BLOCK_SIZE } from "../types.js";
import type { ExtentDisk, ExtentWriteBatchItem } from "./disk.js";
import { CorruptDiskError, type BlockAddress } from "./format.js";
import type { OpfsIoRequest, OpfsIoResponse } from "./opfs-io-worker.js";

/**
 * Aggregate OPFS sync-handle budget shared across all open volumes in a runtime (§6.2).
 * Enforces total active handles across multiple OPFS I/O workers before any volume opens.
 */
export class OpfsHandleBudget {
  readonly maxTotalHandles: number;
  private reserved = 0;

  constructor(maxTotalHandles = 16) {
    if (!Number.isInteger(maxTotalHandles) || maxTotalHandles < 2) {
      throw new VfsErrnoError(Errno.EINVAL, "Aggregate OPFS handle budget must be >= 2");
    }
    this.maxTotalHandles = maxTotalHandles;
  }

  get reservedHandles(): number {
    return this.reserved;
  }

  reserve(count: number): void {
    if (!Number.isInteger(count) || count < 2) {
      throw new VfsErrnoError(Errno.EINVAL, "Volume handle reservation must be >= 2");
    }
    if (this.reserved + count > this.maxTotalHandles) {
      throw new VfsErrnoError(
        Errno.EMFILE,
        `Aggregate OPFS handle limit (${this.maxTotalHandles}) exceeded`,
      );
    }
    this.reserved += count;
  }

  release(count: number): void {
    this.reserved = Math.max(0, this.reserved - count);
  }
}

/** Single runtime-wide OPFS handle budget (Spec §6.2: 16 handles aggregate cap across all volumes). */
const RUNTIME_OPFS_HANDLE_BUDGET = new OpfsHandleBudget(16);

export interface OpfsExtentDiskOptions {
  readonly port: MessagePort;
  readonly dirName: string;
  readonly incarnation: number;
  readonly create?: boolean;
  readonly readOnly?: boolean;
  readonly maxHandles?: number;
  readonly handleBudget?: OpfsHandleBudget;
}

/**
 * Kernel-worker client for the sibling OPFS I/O Worker (Spec Sections 3, 6.2, 7.1).
 * Never calls FileSystemSyncAccessHandle on the kernel thread; transfers bounded
 * 4 KiB block buffers asynchronously over a dedicated MessagePort.
 */
export class OpfsExtentDisk implements ExtentDisk {
  readonly backend = "opfs" as const;
  readonly readOnly: boolean;

  private readonly port: MessagePort;
  private readonly incarnation: number;
  private readonly extraHandleBudget: OpfsHandleBudget | undefined;
  private readonly reservedHandles: number;
  private readonly pending = new Map<
    number,
    { resolve: (res: OpfsIoResponse) => void; reject: (err: Error) => void }
  >();
  private nextId = 1;
  private closed = false;
  private _faulted = false;

  private constructor(
    port: MessagePort,
    incarnation: number,
    readOnly: boolean,
    extraHandleBudget: OpfsHandleBudget | undefined,
    reservedHandles: number,
  ) {
    this.port = port;
    this.incarnation = incarnation;
    this.readOnly = readOnly;
    this.extraHandleBudget = extraHandleBudget;
    this.reservedHandles = reservedHandles;
    this.port.onmessage = (event: MessageEvent) => {
      const msg = event.data as OpfsIoResponse;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      entry.resolve(msg);
    };
  }

  get faulted(): boolean {
    return this._faulted;
  }

  static async open(options: OpfsExtentDiskOptions): Promise<OpfsExtentDisk> {
    const readOnly = Boolean(options.readOnly);
    const create = options.create ?? !readOnly;
    if (readOnly && create) {
      throw new VfsErrnoError(Errno.EROFS, "Cannot open read-only OPFS volume with create: true");
    }
    const maxHandles = options.maxHandles ?? 16;
    if (!Number.isInteger(maxHandles) || maxHandles < 2) {
      throw new VfsErrnoError(Errno.EINVAL, "OPFS maxHandles must be an integer >= 2");
    }
    // Always reserve against the single runtime-wide OPFS handle cap AND any narrower caller budget.
    const extraBudget =
      options.handleBudget && options.handleBudget !== RUNTIME_OPFS_HANDLE_BUDGET
        ? options.handleBudget
        : undefined;
    RUNTIME_OPFS_HANDLE_BUDGET.reserve(maxHandles);
    try {
      extraBudget?.reserve(maxHandles);
    } catch (err) {
      RUNTIME_OPFS_HANDLE_BUDGET.release(maxHandles);
      throw err;
    }
    const disk = new OpfsExtentDisk(
      options.port,
      options.incarnation,
      readOnly,
      extraBudget,
      maxHandles,
    );
    try {
      await disk.send({
        id: 0,
        incarnation: options.incarnation,
        kind: "open",
        dirName: options.dirName,
        create,
        readOnly,
        maxHandles,
      });
      return disk;
    } catch (err) {
      extraBudget?.release(maxHandles);
      RUNTIME_OPFS_HANDLE_BUDGET.release(maxHandles);
      throw err;
    }
  }

  async provisionExtent(extent: number): Promise<void> {
    this.assertWritable();
    await this.send({ id: 0, incarnation: this.incarnation, kind: "provision", extent });
  }

  async read(address: BlockAddress, into: Uint8Array): Promise<void> {
    this.assertOpen();
    if (into.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Read buffer must be 4 KiB");
    }
    const res = await this.send({
      id: 0,
      incarnation: this.incarnation,
      kind: "read",
      extent: address.extent,
      block: address.block,
    });
    if (!res.bytes || res.bytes.byteLength !== BLOCK_SIZE) {
      throw new CorruptDiskError("CORRUPT_DISK", "Short OPFS block read");
    }
    into.set(new Uint8Array(res.bytes), 0);
  }

  async write(address: BlockAddress, bytes: Uint8Array): Promise<void> {
    await this.writeBatch([{ address, bytes }]);
  }

  async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    this.assertWritable();
    if (items.length === 0) return;
    const wireItems = items.map((item) => {
      const copy = new Uint8Array(item.bytes);
      return { extent: item.address.extent, block: item.address.block, bytes: copy.buffer };
    });
    const transfer = wireItems.map((i) => i.bytes);
    await this.send(
      { id: 0, incarnation: this.incarnation, kind: "write-batch", items: wireItems },
      transfer,
    );
  }

  async readMeta(slot: 0 | 1, into: Uint8Array): Promise<void> {
    this.assertOpen();
    if (into.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Meta buffer must be 4 KiB");
    }
    const res = await this.send({ id: 0, incarnation: this.incarnation, kind: "read-meta", slot });
    if (!res.bytes || res.bytes.byteLength !== BLOCK_SIZE) {
      throw new CorruptDiskError("CORRUPT_DISK", "Short OPFS meta read");
    }
    into.set(new Uint8Array(res.bytes), 0);
  }

  async publishRoot(
    expectedSequence: bigint,
    slot: 0 | 1,
    bytes: Uint8Array,
    finalBatch?: readonly ExtentWriteBatchItem[],
  ): Promise<void> {
    this.assertWritable();
    const slotCopy = new Uint8Array(bytes);
    const wireBatch = (finalBatch ?? []).map((item) => {
      const copy = new Uint8Array(item.bytes);
      return { extent: item.address.extent, block: item.address.block, bytes: copy.buffer };
    });
    const transfer: Transferable[] = [slotCopy.buffer].concat(wireBatch.map((i) => i.bytes));
    await this.send(
      {
        id: 0,
        incarnation: this.incarnation,
        kind: "publish-root",
        expectedSequence: expectedSequence.toString(),
        slot,
        bytes: slotCopy.buffer,
        finalBatch: wireBatch,
      },
      transfer,
    );
  }

  async truncateExtent(extent: number, blockCount: number): Promise<void> {
    this.assertWritable();
    await this.send({
      id: 0,
      incarnation: this.incarnation,
      kind: "truncate-extent",
      extent,
      blockCount,
    });
  }

  async reclaimExtent(extent: number): Promise<void> {
    this.assertWritable();
    await this.send({ id: 0, incarnation: this.incarnation, kind: "reclaim-extent", extent });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.send({ id: 0, incarnation: this.incarnation, kind: "close" }).catch(() => {});
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.reject(new VfsErrnoError(Errno.EIO, "OPFS disk closed"));
    }
    this.port.close();
    this.extraHandleBudget?.release(this.reservedHandles);
    RUNTIME_OPFS_HANDLE_BUDGET.release(this.reservedHandles);
  }

  private assertOpen(): void {
    if (this.closed) throw new VfsErrnoError(Errno.EIO, "OPFS disk is closed");
  }

  private assertWritable(): void {
    this.assertOpen();
    if (this._faulted) {
      throw new VfsErrnoError(
        Errno.EIO,
        "OPFS volume faulted after flush failure; reopen required",
      );
    }
    if (this.readOnly) throw new VfsErrnoError(Errno.EROFS, "OPFS disk is read-only");
  }

  private async send(
    req: OpfsIoRequest,
    transfer: Transferable[] = [],
  ): Promise<Extract<OpfsIoResponse, { ok: true }>> {
    const id = this.nextId++;
    const payload = { ...req, id } as OpfsIoRequest;
    const response = await new Promise<OpfsIoResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.port.postMessage(payload, transfer);
    });
    if (!response.ok) {
      if (response.fatalFault) this._faulted = true;
      if (response.code === "EBUSY") throw new VfsErrnoError(Errno.EBUSY, response.message);
      if (response.code === "ESTALE") throw new VfsErrnoError(Errno.ESTALE, response.message);
      if (response.code === "ENOSPC") throw new VfsErrnoError(Errno.ENOSPC, response.message);
      throw new VfsErrnoError(Errno.EIO, response.message);
    }
    return response;
  }
}
