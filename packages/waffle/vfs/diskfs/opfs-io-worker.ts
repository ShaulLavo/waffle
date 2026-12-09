import {
  reportWorkerLifetime,
  WorkerLifetimeType,
  type HoldWorkerLifetime,
} from "../../core/worker-exit-lock.js";
import { BLOCK_SIZE } from "../types.js";
import { BLOCKS_PER_EXTENT, decodeSuperblockSlot } from "./format.js";
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  OpfsIoKind,
  opfsExtentFileName,
} from "./opfs-layout.js";

/**
 * Protocol messages between OpfsExtentDisk (Kernel Worker) and the sibling OPFS I/O Worker.
 * All synchronous FileSystemSyncAccessHandle operations execute strictly on the I/O Worker.
 */
export type OpfsIoRequest =
  | {
      readonly id: number;
      readonly incarnation: number;
      readonly kind: typeof OpfsIoKind.OPEN;
      readonly dirName: string;
      readonly create: boolean;
      readonly readOnly: boolean;
      readonly maxHandles: number;
    }
  | {
      readonly id: number;
      readonly incarnation: number;
      readonly kind: typeof OpfsIoKind.PROVISION;
      readonly extent: number;
    }
  | {
      readonly id: number;
      readonly incarnation: number;
      readonly kind: typeof OpfsIoKind.READ;
      readonly extent: number;
      readonly block: number;
    }
  | {
      readonly id: number;
      readonly incarnation: number;
      readonly kind: typeof OpfsIoKind.READ_BATCH;
      readonly addresses: readonly { readonly extent: number; readonly block: number }[];
    }
  | {
      readonly id: number;
      readonly incarnation: number;
      readonly kind: typeof OpfsIoKind.READ_AHEAD;
      readonly extent: number;
      readonly startBlock: number;
      readonly maxBlocks: number;
    }
  | {
      readonly id: number;
      readonly incarnation: number;
      readonly kind: typeof OpfsIoKind.WRITE_RUNS;
      readonly runs: readonly {
        readonly extent: number;
        readonly startBlock: number;
        readonly bytes: ArrayBuffer;
      }[];
    }
  | {
      readonly id: number;
      readonly incarnation: number;
      readonly kind: typeof OpfsIoKind.WRITE_BATCH;
      readonly items: readonly {
        readonly extent: number;
        readonly block: number;
        readonly bytes: ArrayBuffer;
      }[];
    }
  | {
      readonly id: number;
      readonly incarnation: number;
      readonly kind: typeof OpfsIoKind.READ_META;
      readonly slot: 0 | 1;
    }
  | {
      readonly id: number;
      readonly incarnation: number;
      readonly kind: typeof OpfsIoKind.PUBLISH_ROOT;
      readonly expectedSequence: string; // decimal bigint
      readonly slot: 0 | 1;
      readonly bytes: ArrayBuffer;
      readonly finalBatch: readonly {
        readonly extent: number;
        readonly block: number;
        readonly bytes: ArrayBuffer;
      }[];
    }
  | {
      readonly id: number;
      readonly incarnation: number;
      readonly kind: typeof OpfsIoKind.TRUNCATE_EXTENT;
      readonly extent: number;
      readonly blockCount: number;
    }
  | {
      readonly id: number;
      readonly incarnation: number;
      readonly kind: typeof OpfsIoKind.RECLAIM_EXTENT;
      readonly extent: number;
    }
  | {
      readonly id: number;
      readonly incarnation: number;
      readonly kind: typeof OpfsIoKind.CLOSE;
    };

export type OpfsIoResponse =
  | { readonly id: number; readonly ok: true; readonly bytes?: ArrayBuffer }
  | {
      readonly id: number;
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly fatalFault?: boolean;
    };

interface OpfsSyncAccessHandle {
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
}

interface OpfsSyncFileHandle extends FileSystemFileHandle {
  createSyncAccessHandle(): Promise<OpfsSyncAccessHandle>;
}

/**
 * A closing tab or terminated worker can leave native handles busy after its Web Lock is free.
 * The successor must acquire meta before it can use the volume. Give worker shutdown time to
 * release meta, then keep the shorter handoff window for the initial extent opens.
 */
const SYNC_META_HANDOFF_MS = 3_000;
const SYNC_HANDLE_HANDOFF_MS = 1_000;
const SYNC_HANDLE_RETRY_MS = 20;
const RETRYABLE_SYNC_HANDLE_ERRORS = new Set([
  "InvalidStateError",
  "NoModificationAllowedError",
  "NotReadableError",
]);

class OpfsMetadataBusyError extends Error {
  constructor() {
    super("OPFS metadata handle is busy. Retry opening the workspace.");
  }
}

function canRetrySyncHandleOpen(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { readonly name?: unknown }).name;
  return typeof name === "string" && RETRYABLE_SYNC_HANDLE_ERRORS.has(name);
}

async function isMetadataContention(file: FileSystemFileHandle, error: unknown): Promise<boolean> {
  if (!(error instanceof DOMException)) return false;
  if (error.name === "NoModificationAllowedError") return true;
  if (error.name !== "InvalidStateError") return false;
  // WebKit uses InvalidStateError for lock contention and for invalid file handles.
  // getFile checks the same handle without acquiring the sync access lock.
  return file.getFile().then(
    () => true,
    () => false,
  );
}

async function openSyncAccessHandle(
  handle: OpfsSyncFileHandle,
  handoffDeadline: number,
): Promise<OpfsSyncAccessHandle> {
  for (;;) {
    try {
      return await handle.createSyncAccessHandle();
    } catch (error) {
      if (!canRetrySyncHandleOpen(error) || performance.now() >= handoffDeadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, SYNC_HANDLE_RETRY_MS));
      if (performance.now() >= handoffDeadline) throw error;
    }
  }
}

interface ExtentHandleSlot {
  readonly extent: number;
  readonly handle: OpfsSyncAccessHandle;
  dirty: boolean;
  lastUsed: number;
}

/**
 * Stateful OPFS I/O Worker engine (Spec Sections 6.2 & 7.1):
 * - Reserving a handle permit BEFORE opening an extent (never opening first and evicting later).
 * - Meta sync handle acquired first and closed last.
 * - Flushing dirty extents before eviction close and before meta slot publication.
 */
export class OpfsIoWorkerEngine {
  private dirHandle: FileSystemDirectoryHandle | null = null;
  private metaHandle: OpfsSyncAccessHandle | null = null;
  private readonly extentHandles = new Map<number, ExtentHandleSlot>();
  private readonly touchedExtents = new Set<number>();
  private incarnation = 0;
  private readOnly = false;
  private faulted = false;
  private maxExtentHandles = 15;
  private pendingOpens = 0;
  private useClock = 0;

  private handoffDeadline = 0;

  async handle(
    req: OpfsIoRequest,
  ): Promise<{ readonly response: OpfsIoResponse; readonly transfer: Transferable[] }> {
    if (req.kind !== OpfsIoKind.OPEN && req.incarnation !== this.incarnation) {
      return {
        response: {
          id: req.id,
          ok: false,
          code: "ESTALE",
          message: "I/O worker incarnation mismatch",
        },
        transfer: [],
      };
    }
    try {
      return await this.dispatch(req);
    } catch (error) {
      const err = error as { name?: string; message?: string };
      let code = "EIO";
      if (error instanceof OpfsMetadataBusyError || err?.name === "NoModificationAllowedError") {
        code = "EBUSY";
      } else if (err?.name === "QuotaExceededError") code = "ENOSPC";
      return {
        response: {
          id: req.id,
          ok: false,
          code,
          message: String(err?.message ?? error),
          ...(this.faulted ? { fatalFault: true } : {}),
        },
        transfer: [],
      };
    }
  }

  private async dispatch(
    req: OpfsIoRequest,
  ): Promise<{ readonly response: OpfsIoResponse; readonly transfer: Transferable[] }> {
    switch (req.kind) {
      case OpfsIoKind.OPEN:
        await this.openVolume(
          req.dirName,
          req.create,
          req.readOnly,
          req.maxHandles,
          req.incarnation,
        );
        return { response: { id: req.id, ok: true }, transfer: [] };
      case OpfsIoKind.PROVISION:
        await this.provisionExtent(req.extent);
        return { response: { id: req.id, ok: true }, transfer: [] };
      case OpfsIoKind.READ: {
        const buf = await this.readBlock(req.extent, req.block);
        return { response: { id: req.id, ok: true, bytes: buf }, transfer: [buf] };
      }
      case OpfsIoKind.READ_BATCH: {
        const buf = await this.readBatch(req.addresses);
        return { response: { id: req.id, ok: true, bytes: buf }, transfer: [buf] };
      }
      case OpfsIoKind.READ_AHEAD: {
        const buf = await this.readAhead(req.extent, req.startBlock, req.maxBlocks);
        return { response: { id: req.id, ok: true, bytes: buf }, transfer: [buf] };
      }
      case OpfsIoKind.WRITE_RUNS:
        await this.writeRuns(req.runs);
        return { response: { id: req.id, ok: true }, transfer: [] };
      case OpfsIoKind.WRITE_BATCH:
        await this.writeBatch(req.items);
        return { response: { id: req.id, ok: true }, transfer: [] };
      case OpfsIoKind.READ_META: {
        const buf = this.readMeta(req.slot);
        return { response: { id: req.id, ok: true, bytes: buf }, transfer: [buf] };
      }
      case OpfsIoKind.PUBLISH_ROOT:
        await this.publishRoot(
          BigInt(req.expectedSequence),
          req.slot,
          new Uint8Array(req.bytes),
          req.finalBatch,
        );
        return { response: { id: req.id, ok: true }, transfer: [] };
      case OpfsIoKind.TRUNCATE_EXTENT:
        await this.truncateExtent(req.extent, req.blockCount);
        return { response: { id: req.id, ok: true }, transfer: [] };
      case OpfsIoKind.RECLAIM_EXTENT:
        await this.reclaimExtent(req.extent);
        return { response: { id: req.id, ok: true }, transfer: [] };
      case OpfsIoKind.CLOSE:
        this.closeAll();
        return { response: { id: req.id, ok: true }, transfer: [] };
    }
  }

  private async openVolume(
    dirName: string,
    create: boolean,
    readOnly: boolean,
    maxHandles: number,
    incarnation: number,
  ): Promise<void> {
    if (!Number.isInteger(maxHandles) || maxHandles < 2) {
      throw new Error("OPFS maxHandles must be an integer >= 2 (1 meta + >= 1 extent)");
    }
    if (readOnly && create) {
      throw new Error("Cannot open read-only OPFS volume with create: true");
    }
    this.closeAll();
    const root = await navigator.storage.getDirectory();
    const disksDir = await root.getDirectoryHandle(DISKFS_OPFS_ROOT, { create });
    const dir = await disksDir.getDirectoryHandle(dirName, { create });
    // Acquire meta sync handle FIRST (acts as exclusive physical ownership lease, §6.2).
    const metaFile = await dir.getFileHandle(DISKFS_OPFS_META, { create });
    const meta = await openSyncAccessHandle(
      metaFile as OpfsSyncFileHandle,
      performance.now() + SYNC_META_HANDOFF_MS,
    ).catch(async (error: unknown) => {
      if (!(await isMetadataContention(metaFile, error))) throw error;
      throw new OpfsMetadataBusyError();
    });
    this.handoffDeadline = performance.now() + SYNC_HANDLE_HANDOFF_MS;
    this.dirHandle = dir;
    this.metaHandle = meta;
    this.incarnation = incarnation;
    this.readOnly = readOnly;
    this.faulted = false;
    this.maxExtentHandles = maxHandles - 1;
  }

  private async reserveAndAcquireExtent(
    extent: number,
    create: boolean,
  ): Promise<ExtentHandleSlot> {
    const existing = this.extentHandles.get(extent);
    if (existing) {
      existing.lastUsed = ++this.useClock;
      return existing;
    }
    if (!this.dirHandle) throw new Error("OPFS volume is not open");
    const fileName = opfsExtentFileName(extent);
    // Reserve permit strictly BEFORE opening a new sync handle (Spec Section 5.1 & 6.2).
    while (this.extentHandles.size + this.pendingOpens >= this.maxExtentHandles) {
      this.evictOldest();
    }
    this.pendingOpens++;
    try {
      const fh = await this.dirHandle.getFileHandle(fileName, { create });
      const handle = await openSyncAccessHandle(fh as OpfsSyncFileHandle, this.handoffDeadline);
      const slot: ExtentHandleSlot = { extent, handle, dirty: false, lastUsed: ++this.useClock };
      this.extentHandles.set(extent, slot);
      return slot;
    } finally {
      this.pendingOpens--;
    }
  }

  private evictOldest(): void {
    let oldest: ExtentHandleSlot | null = null;
    for (const slot of this.extentHandles.values()) {
      if (!oldest || slot.lastUsed < oldest.lastUsed) oldest = slot;
    }
    if (!oldest) throw new Error("Handle pool exhausted");
    // Keep handle tracked in extentHandles & touchedExtents through flush; a flush error
    // faults the volume while ensuring closeAll() still closes the handle cleanly.
    if (oldest.dirty) {
      try {
        oldest.handle.flush();
      } catch (err) {
        this.faulted = true;
        throw err;
      }
      oldest.dirty = false;
      this.touchedExtents.delete(oldest.extent);
    }
    try {
      oldest.handle.close();
    } finally {
      this.extentHandles.delete(oldest.extent);
    }
  }

  private assertWritableVolume(): void {
    if (this.faulted) throw new Error("OPFS volume faulted after flush failure; reopen required");
    if (this.readOnly || !this.dirHandle) throw new Error("Read-only or closed volume");
  }

  private async provisionExtent(extent: number): Promise<void> {
    this.assertWritableVolume();
    const slot = await this.reserveAndAcquireExtent(extent, true);
    if (slot.handle.getSize() < BLOCK_SIZE) {
      const prefix = new Uint8Array(BLOCK_SIZE);
      const written = slot.handle.write(prefix, { at: 0 });
      if (written !== BLOCK_SIZE) throw new Error(`Short extent prefix write (${written})`);
      if (slot.handle.getSize() < BLOCK_SIZE) throw new Error("Short extent size after init");
      try {
        slot.handle.flush();
      } catch (err) {
        this.faulted = true;
        throw err;
      }
    }
    // Verify directory name resolves to the provisioned file (§6.2).
    await this.dirHandle!.getFileHandle(opfsExtentFileName(extent), { create: false });
  }

  private async readBlock(extent: number, block: number): Promise<ArrayBuffer> {
    if (block < 0 || block >= BLOCKS_PER_EXTENT) throw new Error("Block out of range");
    const slot = await this.reserveAndAcquireExtent(extent, false);
    const buf = new Uint8Array(BLOCK_SIZE);
    const n = slot.handle.read(buf, { at: block * BLOCK_SIZE });
    if (n !== BLOCK_SIZE) throw new Error(`Short block read (${n}) at e${extent}:${block}`);
    return buf.buffer;
  }

  private async readBatch(
    addresses: readonly { readonly extent: number; readonly block: number }[],
  ): Promise<ArrayBuffer> {
    const out = new Uint8Array(addresses.length * BLOCK_SIZE);
    for (let i = 0; i < addresses.length; i++) {
      const addr = addresses[i]!;
      if (addr.block < 0 || addr.block >= BLOCKS_PER_EXTENT) throw new Error("Block out of range");
      const slot = await this.reserveAndAcquireExtent(addr.extent, false);
      const slice = out.subarray(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE);
      const n = slot.handle.read(slice, { at: addr.block * BLOCK_SIZE });
      if (n !== BLOCK_SIZE) {
        throw new Error(`Short block read (${n}) at e${addr.extent}:${addr.block}`);
      }
    }
    return out.buffer;
  }

  private async readAhead(
    extent: number,
    startBlock: number,
    maxBlocks: number,
  ): Promise<ArrayBuffer> {
    if (startBlock < 0 || startBlock >= BLOCKS_PER_EXTENT) throw new Error("Block out of range");
    const slot = await this.reserveAndAcquireExtent(extent, false);
    const totalBlocks = Math.floor(slot.handle.getSize() / BLOCK_SIZE);
    const avail = totalBlocks - startBlock;
    if (avail <= 0) throw new Error(`Short block read (0) at e${extent}:${startBlock}`);
    const count = Math.min(Math.max(1, maxBlocks), BLOCKS_PER_EXTENT - startBlock, avail);
    const out = new Uint8Array(count * BLOCK_SIZE);
    const n = slot.handle.read(out, { at: startBlock * BLOCK_SIZE });
    if (n < BLOCK_SIZE) throw new Error(`Short block read (${n}) at e${extent}:${startBlock}`);
    const wholeBytes = Math.floor(n / BLOCK_SIZE) * BLOCK_SIZE;
    return wholeBytes === out.byteLength ? out.buffer : out.slice(0, wholeBytes).buffer;
  }

  private async writeRuns(
    runs: readonly {
      readonly extent: number;
      readonly startBlock: number;
      readonly bytes: ArrayBuffer;
    }[],
  ): Promise<void> {
    this.assertWritableVolume();
    for (const run of runs) {
      const slot = await this.reserveAndAcquireExtent(run.extent, false);
      const view = new Uint8Array(run.bytes);
      const n = slot.handle.write(view, { at: run.startBlock * BLOCK_SIZE });
      if (n !== view.byteLength) throw new Error(`Short block run write (${n}/${view.byteLength})`);
      slot.dirty = true;
      this.touchedExtents.add(run.extent);
    }
  }

  private async writeBatch(
    items: readonly {
      readonly extent: number;
      readonly block: number;
      readonly bytes: ArrayBuffer;
    }[],
  ): Promise<void> {
    this.assertWritableVolume();
    // Sort by (extent, block) to maximize handle locality and minimize dirty evictions (§6.3).
    const sorted = items.toSorted((a, b) => a.extent - b.extent || a.block - b.block);
    for (const item of sorted) {
      const slot = await this.reserveAndAcquireExtent(item.extent, false);
      const view = new Uint8Array(item.bytes);
      const n = slot.handle.write(view, { at: item.block * BLOCK_SIZE });
      if (n !== BLOCK_SIZE) throw new Error(`Short block write (${n})`);
      slot.dirty = true;
      this.touchedExtents.add(item.extent);
    }
  }

  private readMeta(slot: 0 | 1): ArrayBuffer {
    if (!this.metaHandle) throw new Error("Meta handle not open");
    const buf = new Uint8Array(BLOCK_SIZE);
    const offset = slot * BLOCK_SIZE;
    const size = this.metaHandle.getSize();
    if (size <= offset) return buf.buffer;
    if (size >= offset + BLOCK_SIZE) {
      const n = this.metaHandle.read(buf, { at: offset });
      if (n !== BLOCK_SIZE) throw new Error(`Short meta read (${n})`);
      return buf.buffer;
    }
    // Physically torn partial slot (1..4095 bytes): return an explicitly invalid, non-empty buffer
    // so it NEVER passes magic/CRC validation (even if a missing trailing CRC byte was 0x00) AND
    // NEVER appears all-zero to formatIfEmpty!
    buf.fill(0xff);
    return buf.buffer;
  }

  private flushTouchedExtents(): void {
    const touched = Array.from(this.touchedExtents).sort((a, b) => a - b);
    for (const extId of touched) {
      const existing = this.extentHandles.get(extId);
      if (!existing || !existing.dirty) continue;
      try {
        existing.handle.flush();
      } catch (err) {
        this.faulted = true;
        throw err;
      }
      existing.dirty = false;
    }
    this.touchedExtents.clear();
  }

  private async publishRoot(
    expectedSequence: bigint,
    slot: 0 | 1,
    bytes: Uint8Array,
    finalBatch: readonly {
      readonly extent: number;
      readonly block: number;
      readonly bytes: ArrayBuffer;
    }[],
  ): Promise<void> {
    this.assertWritableVolume();
    if (!this.metaHandle) throw new Error("Meta handle not open");
    if (finalBatch.length > 0) await this.writeBatch(finalBatch);

    // Verify expected predecessor sequence before publishing
    const curMax = this.currentMaxMetaSequence();
    if (curMax !== expectedSequence) {
      throw new Error(`Root CAS mismatch: expected ${expectedSequence}, current ${curMax}`);
    }

    // 1. Flush every touched extent before touching meta (§7.1)
    this.flushTouchedExtents();

    // 2. Write complete inactive 4 KiB meta slot, check length, and flush meta (§5.1, §7.1)
    try {
      const written = this.metaHandle.write(bytes, { at: slot * BLOCK_SIZE });
      if (written !== BLOCK_SIZE) throw new Error(`Short meta write (${written})`);
      this.metaHandle.flush();
    } catch (err) {
      this.faulted = true;
      throw err;
    }
  }

  private currentMaxMetaSequence(): bigint {
    const s0 = decodeSuperblockSlot(new Uint8Array(this.readMeta(0)));
    const s1 = decodeSuperblockSlot(new Uint8Array(this.readMeta(1)));
    if (s0 && s1)
      return s0.commitSequence >= s1.commitSequence ? s0.commitSequence : s1.commitSequence;
    if (s0) return s0.commitSequence;
    if (s1) return s1.commitSequence;
    return 0n;
  }

  private async truncateExtent(extent: number, blockCount: number): Promise<void> {
    this.assertWritableVolume();
    const slot = await this.reserveAndAcquireExtent(extent, false);
    slot.handle.truncate(blockCount * BLOCK_SIZE);
    try {
      slot.handle.flush();
    } catch (err) {
      this.faulted = true;
      throw err;
    }
    slot.dirty = false;
  }

  private async reclaimExtent(extent: number): Promise<void> {
    this.assertWritableVolume();
    const fileName = opfsExtentFileName(extent);
    const existing = this.extentHandles.get(extent);
    if (existing) {
      this.extentHandles.delete(extent);
      this.touchedExtents.delete(extent);
      existing.handle.close();
    }
    await this.dirHandle!.removeEntry(fileName).catch(() => {});
  }

  private closeAll(): void {
    // Close all extent handles BEFORE releasing meta (Spec Section 6.2 & 9.2).
    for (const slot of this.extentHandles.values()) {
      try {
        slot.handle.close();
      } catch {}
    }
    this.extentHandles.clear();
    this.touchedExtents.clear();
    if (this.metaHandle) {
      try {
        this.metaHandle.close();
      } catch {}
      this.metaHandle = null;
    }
    this.dirHandle = null;
  }
}

/** Attach an OpfsIoWorkerEngine to a DedicatedWorkerGlobalScope MessagePort. */
export function attachOpfsIoWorkerPort(port: MessagePort): OpfsIoWorkerEngine {
  const engine = new OpfsIoWorkerEngine();
  // Serialize incoming requests strictly in arrival order so async handle opens/evictions
  // never interleave with writeBatch, publishRoot, or closeAll across await boundaries.
  let queue: Promise<void> = Promise.resolve();
  port.onmessage = (event: MessageEvent) => {
    const req = event.data as OpfsIoRequest;
    queue = queue.then(async () => {
      const { response, transfer } = await engine.handle(req);
      port.postMessage(response, transfer);
    });
  };
  return engine;
}

/** Install the OPFS I/O Worker bootstrap listener on a DedicatedWorkerGlobalScope. */
export function installOpfsIoWorker(scope: {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage?(message: unknown, transfer?: Transferable[]): void;
}): void {
  scope.onmessage = (event: MessageEvent) => {
    const msg = event.data as
      | HoldWorkerLifetime
      | { readonly type?: string; readonly port?: MessagePort }
      | null;
    if (msg?.type === WorkerLifetimeType.HOLD && "arm" in msg) {
      reportWorkerLifetime(msg, (reply) => scope.postMessage?.(reply));
      return;
    }
    if (msg?.type === "attach-port" && "port" in msg && msg.port) {
      attachOpfsIoWorkerPort(msg.port);
    }
  };
}
