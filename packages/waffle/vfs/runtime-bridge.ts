import { FilesystemError, type WatchBatch } from "../core/filesystem.js";
import { isRevoked } from "../core/filesystem-section.js";
import { claimBootstrap } from "../core/control/bootstrap-claim.ts";
import {
  Int32ArrayConstructor,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
} from "../proc/intrinsics/core.js";
import {
  SharedArrayBufferConstructor,
  atomicsWaitAsync,
  sharedArrayBufferByteLength,
} from "../proc/intrinsics/host.js";
import { VfsErrnoError, isVfsErrnoError } from "./errno.js";
import { MAX_OPEN_FDS_PER_PROCESS, slotTableByteLength } from "./kernel/slot-table.js";
import { VfsGuestClient } from "./transport/guest-client.js";
import {
  DoorbellState,
  ERRNO_OWNER_LOST,
  LANE_TOTAL_BYTES,
  LaneState,
  NAMESPACE_EPOCH_DISABLED,
  WORD_ATTACH_GENERATION,
  WORD_DOORBELL_STATE,
  WORD_ERRNO,
  WORD_NAMESPACE_EPOCH,
  WORD_OWNER_EPOCH,
  WORD_PIN_DESC_ID,
  WORD_STATE,
  WORD_TARGET_GENERATION,
  maxAttachGeneration,
  nextAttachGeneration,
  wakeLaneWaiters,
  wakeWatchWaiters,
} from "./transport/lane-layout.js";
import { ROOT_CALLER, type CallerContext } from "./types.js";
import { VfsWasiFileSystem } from "./wasi/adapter.js";
import { posixToWasiErrno } from "./wasi/errno-map.js";
import { UnsupportedFormatError } from "./worker/protocol.js";

export { UnsupportedFormatError };

export const VFS_LANE_BYTES = LANE_TOTAL_BYTES;
export const VFS_SLOT_TABLE_BYTES = slotTableByteLength(MAX_OPEN_FDS_PER_PROCESS);
export const VFS_PAGE_BYTES = 4096;

export type VfsErrorCode =
  | "INVALID_VFS_SETTINGS"
  | "STORAGE_UNAVAILABLE"
  | "WORKSPACE_BUSY"
  | "UNSUPPORTED_FORMAT"
  | "OWNER_LOST"
  | "IO_ERROR";

export class VfsError extends Error {
  override readonly name = "VfsError";
  constructor(
    readonly code: VfsErrorCode,
    readonly vfs: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class FileSizeLimitError extends Error {
  override readonly name = "FileSizeLimitError";
  readonly code = "FILE_SIZE_LIMIT_EXCEEDED" as const;
  constructor(
    readonly path: string,
    readonly size: number,
    readonly maxBytes: number,
  ) {
    super(`File ${path} (${size} bytes) exceeds limit (${maxBytes} bytes)`);
  }
}

export interface ReadFileOptions {
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export interface WriteFileOptions {
  readonly mode?: number;
  readonly exclusive?: boolean;
  readonly durable?: boolean;
  readonly ifContent?: Uint8Array;
}

export interface DurableWriteReceipt {
  readonly path: string;
  readonly durable: true;
}

export class DurableWriteError extends Error {
  override readonly name = "DurableWriteError";
  constructor(
    readonly path: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export type RuntimeStartupStage =
  | "opening"
  | "lock-acquired"
  | "storage-ready"
  | "ready"
  | "failed";

export type RuntimeStartupObserver = (stage: RuntimeStartupStage, detail?: unknown) => void;

export interface VfsDescriptor {
  readonly implementation: string;
  readonly persistent: boolean;
  readonly storage: "opfs" | "indexeddb" | "memory";
}

/**
 * Shared process-scoped filesystem identity carried across page and worker boundaries.
 * Replaces legacy `FilesystemIdentity` with a single 68 KiB fixed SAB lane + revocation cell.
 */
export interface VfsIdentity {
  readonly owner: number;
  readonly laneId: number;
  readonly pid: number;
  readonly ownerEpoch: number;
  readonly sab: SharedArrayBuffer;
  readonly slotTable: SharedArrayBuffer;
  readonly ownerStates: SharedArrayBuffer;
  readonly sections: SharedArrayBuffer;
  readonly revocations: readonly SharedArrayBuffer[];
  readonly allocator: SharedArrayBuffer;
  readonly caller: CallerContext;
  readonly machineId?: string;
  /** The Worker image's claim word on a bootstrap's own connection; see bootstrap-claim. */
  readonly bootstrapClaim?: SharedArrayBuffer;
}

/**
 * Connected guest worker filesystem capability carrying the transferred doorbell `MessagePort`.
 * Replaces legacy `FilesystemConnection`. Note: `port` is transferred by `worker-image.ts`.
 */
export interface VfsConnection extends VfsIdentity {
  readonly port: MessagePort;
  /** Monotonic attachment generation this connection waits for before publishing on the lane. */
  readonly attachGeneration?: number;
}

const VFS_OWNER_STATE_SLOTS = 4096;

/** Returns one fresh `VFS_LANE_BYTES` shared buffer for a guest lane. */
export type LaneAllocator = () => SharedArrayBuffer;
/** Returns one fresh `VFS_SLOT_TABLE_BYTES` shared buffer for a context descriptor slot table. */
export type SlotTableAllocator = () => SharedArrayBuffer;

/** One idle lane serving `ownerEpoch`, from `allocateLane` or, without a ledger, fresh. */
export function initializeLane(allocateLane: LaneAllocator | undefined, ownerEpoch: number) {
  const sab = allocateLane ? allocateLane() : new SharedArrayBufferConstructor(LANE_TOTAL_BYTES);
  if (sharedArrayBufferByteLength(sab) !== LANE_TOTAL_BYTES)
    throw new RangeError("VFS lane has the wrong size");
  const ctrl = new Int32ArrayConstructor(sab, 0, 64);
  atomicsStore(ctrl, WORD_STATE, LaneState.IDLE);
  atomicsStore(ctrl, WORD_DOORBELL_STATE, DoorbellState.IDLE);
  atomicsStore(ctrl, WORD_OWNER_EPOCH, ownerEpoch);
  atomicsStore(ctrl, WORD_NAMESPACE_EPOCH, NAMESPACE_EPOCH_DISABLED);
  atomicsStore(ctrl, WORD_ATTACH_GENERATION, 0);
  atomicsStore(ctrl, WORD_TARGET_GENERATION, 0);
  atomicsStore(ctrl, WORD_PIN_DESC_ID, 0);
  return sab;
}

function initializeSlotTable(allocateSlotTable: SlotTableAllocator | undefined): SharedArrayBuffer {
  const sab = allocateSlotTable
    ? allocateSlotTable()
    : new SharedArrayBufferConstructor(VFS_SLOT_TABLE_BYTES);
  if (sharedArrayBufferByteLength(sab) !== VFS_SLOT_TABLE_BYTES) {
    throw new RangeError("VFS slot table has the wrong size");
  }
  return sab;
}

/** Claim the next non-zero signed Int32 attachment generation before posting attach to the kernel. */
export function beginLaneAttach(sab: SharedArrayBuffer): number {
  const ctrl = new Int32ArrayConstructor(sab, 0, 64);
  for (;;) {
    const target = atomicsLoad(ctrl, WORD_TARGET_GENERATION);
    const ack = atomicsLoad(ctrl, WORD_ATTACH_GENERATION);
    const next = nextAttachGeneration(maxAttachGeneration(target, ack));
    if (atomicsCompareExchange(ctrl, WORD_TARGET_GENERATION, target, next) === target) {
      return next;
    }
  }
}

/** Latest attachment generation assigned to `sab`. */
export function laneTargetGeneration(sab: SharedArrayBuffer): number {
  return atomicsLoad(new Int32ArrayConstructor(sab, 0, 64), WORD_TARGET_GENERATION);
}

/** Allocate the 8-byte atomic counter SAB shared by one `SharedFilesystem` instance. */
export function createIdentityAllocator(): SharedArrayBuffer {
  const sab = new SharedArrayBufferConstructor(8);
  const view = new Int32ArrayConstructor(sab);
  atomicsStore(view, 0, 1); // next laneId
  atomicsStore(view, 1, 2); // next pid (pid 1 = host root)
  return sab;
}

/** Allocate the shared owner-state table (1 word per owner slot) for one `SharedFilesystem`. */
export function createOwnerStatesBuffer(): SharedArrayBuffer {
  return new SharedArrayBufferConstructor(VFS_OWNER_STATE_SLOTS * 4);
}

/** Synchronously allocate a new `VfsIdentity` (safe from both page and guest workers). */
export function allocateVfsIdentity(options: {
  readonly allocator: SharedArrayBuffer;
  readonly ownerEpoch: number;
  readonly rootRevocation: SharedArrayBuffer;
  readonly ownerStates?: SharedArrayBuffer;
  readonly machineId?: string;
  readonly caller?: Partial<CallerContext>;
  /** Supplies the 68 KiB lane, e.g. from the runtime's shared-memory ledger. */
  readonly allocateLane?: LaneAllocator;
  /** Supplies the 64 KiB shared slot table, e.g. from the runtime's shared-memory ledger. */
  readonly allocateSlotTable?: SlotTableAllocator;
  /** Releases a freshly allocated lane if `allocateSlotTable` throws before IDs are drawn. */
  readonly releaseLaneOnRollback?: (sab: SharedArrayBuffer) => void;
  /** A pid already drawn from `allocator`, such as one the process owner issued. */
  readonly pid?: number;
}): VfsIdentity {
  // Allocate both shared backings before taking ids, so a refused reservation consumes nothing.
  const sab = initializeLane(options.allocateLane, options.ownerEpoch);
  let slotTable: SharedArrayBuffer;
  try {
    slotTable = initializeSlotTable(options.allocateSlotTable);
  } catch (error) {
    options.releaseLaneOnRollback?.(sab);
    throw error;
  }
  const counter = new Int32ArrayConstructor(options.allocator);
  const laneId = atomicsAdd(counter, 0, 1);
  const pid = options.pid ?? atomicsAdd(counter, 1, 1);
  const owner = ((laneId - 1) % (VFS_OWNER_STATE_SLOTS - 1)) + 1;
  const ownerStates = options.ownerStates ?? createOwnerStatesBuffer();
  atomicsStore(new Int32ArrayConstructor(ownerStates), owner, 1);
  const sections = new SharedArrayBufferConstructor(4);
  const ownRevocation = new SharedArrayBufferConstructor(4);
  const caller: CallerContext = {
    uid: options.caller?.uid ?? ROOT_CALLER.uid,
    gid: options.caller?.gid ?? ROOT_CALLER.gid,
    groups: options.caller?.groups ? Array.from(options.caller.groups) : [],
    pid,
    umask: options.caller?.umask ?? ROOT_CALLER.umask,
  };
  return {
    owner,
    laneId,
    pid,
    ownerEpoch: options.ownerEpoch,
    sab,
    slotTable,
    ownerStates,
    sections,
    revocations: [options.rootRevocation, ownRevocation],
    allocator: options.allocator,
    caller,
    ...(options.machineId !== undefined ? { machineId: options.machineId } : {}),
  };
}

/**
 * Mint an exec successor's `VfsIdentity` from its source's allocator, on the page. The page
 * passes its own reservations as `allocateLane` and `allocateSlotTable`, so both are charged.
 */
export function createProcessVfsIdentity(
  parent: VfsIdentity,
  allocateLane?: LaneAllocator,
  allocateSlotTable?: SlotTableAllocator,
  releaseLaneOnRollback?: (sab: SharedArrayBuffer) => void,
): VfsIdentity {
  return allocateVfsIdentity({
    ...(allocateLane ? { allocateLane } : {}),
    ...(allocateSlotTable ? { allocateSlotTable } : {}),
    ...(releaseLaneOnRollback ? { releaseLaneOnRollback } : {}),
    allocator: parent.allocator,
    ownerEpoch: parent.ownerEpoch,
    rootRevocation: parent.revocations[0]!,
    ownerStates: parent.ownerStates,
    ...(parent.machineId !== undefined ? { machineId: parent.machineId } : {}),
    caller: parent.caller,
  });
}

/**
 * The identity of a spawned child whose VFS pid the process owner already drew from the
 * shared allocator. It hangs off the root revocation, never off its parent's.
 */
export function createSpawnedVfsIdentity(
  template: VfsIdentity,
  pid: number,
  caller: CallerContext,
  allocateLane?: LaneAllocator,
  allocateSlotTable?: SlotTableAllocator,
  releaseLaneOnRollback?: (sab: SharedArrayBuffer) => void,
): VfsIdentity {
  return allocateVfsIdentity({
    ...(allocateLane ? { allocateLane } : {}),
    ...(allocateSlotTable ? { allocateSlotTable } : {}),
    ...(releaseLaneOnRollback ? { releaseLaneOnRollback } : {}),
    allocator: template.allocator,
    ownerEpoch: template.ownerEpoch,
    rootRevocation: template.revocations[0]!,
    ownerStates: template.ownerStates,
    ...(template.machineId !== undefined ? { machineId: template.machineId } : {}),
    caller,
    pid,
  });
}

/** Create a sibling VFS lane identity for another thread in the same process (`pid`). */
export function createSiblingVfsIdentity(
  parent: VfsIdentity,
  allocateLane?: LaneAllocator,
): VfsIdentity {
  const sab = initializeLane(allocateLane, parent.ownerEpoch);
  const counter = new Int32ArrayConstructor(parent.allocator);
  const laneId = atomicsAdd(counter, 0, 1);
  return {
    owner: parent.owner,
    laneId,
    pid: parent.pid,
    ownerEpoch: parent.ownerEpoch,
    sab,
    slotTable: parent.slotTable,
    ownerStates: parent.ownerStates,
    sections: parent.sections,
    revocations: parent.revocations,
    allocator: parent.allocator,
    caller: parent.caller,
    ...(parent.machineId !== undefined ? { machineId: parent.machineId } : {}),
    // It shares the parent's section count, so it carries the parent image's claim.
    ...(parent.bootstrapClaim !== undefined ? { bootstrapClaim: parent.bootstrapClaim } : {}),
  };
}

/** Mark one lane SAB as owner-lost and wake waiters without revoking sibling lanes. */
export function wakeVfsLaneLost(identity: Pick<VfsIdentity, "sab">): void {
  const ctrl = new Int32Array(identity.sab, 0, 64);
  Atomics.store(ctrl, WORD_NAMESPACE_EPOCH, NAMESPACE_EPOCH_DISABLED);
  Atomics.store(ctrl, WORD_OWNER_EPOCH, 0);
  Atomics.store(ctrl, WORD_ERRNO, ERRNO_OWNER_LOST);
  Atomics.store(ctrl, WORD_STATE, LaneState.OWNER_LOST);
  wakeLaneWaiters(ctrl);
  wakeWatchWaiters(ctrl);
}

/** Check whether a `VfsIdentity` has been revoked or its owner epoch terminated. */
export function isVfsIdentityRevoked(identity: VfsIdentity): boolean {
  return isRevoked(identity);
}

/**
 * Whether the runtime revoked every identity `template` can mint. A spawned child inherits
 * only that runtime-wide revocation, so the template root's own revocation, set when that
 * root exits, never stops its surviving descendants from spawning.
 */
export function isVfsTemplateRevoked(template: VfsIdentity): boolean {
  const runtime = template.revocations[0];
  return runtime !== undefined && Atomics.load(new Int32Array(runtime), 0) !== 0;
}

/** Synchronously fence and wake a `VfsIdentity` (safe from page or guest worker). */
export function revokeVfsIdentity(identity: VfsIdentity): void {
  const ownRevocation = identity.revocations[identity.revocations.length - 1];
  // A later revoke must never undo a reap: quiescence would then join abandoned sections.
  if (ownRevocation) Atomics.compareExchange(new Int32Array(ownRevocation), 0, 0, 1);
  const states = new Int32Array(identity.ownerStates);
  if (identity.owner < states.length) {
    Atomics.store(states, identity.owner, 2);
  }
  wakeVfsLaneLost(identity);
}

/** Revoke and mark the identity proven dead: a stopped worker can leave a section unfinished. */
export function reapVfsIdentity(identity: VfsIdentity): void {
  revokeVfsIdentity(identity);
  const ownRevocation = identity.revocations[identity.revocations.length - 1];
  if (ownRevocation) Atomics.store(new Int32Array(ownRevocation), 0, 2);
  Atomics.notify(new Int32Array(identity.sections), 0);
}

/**
 * Revoke, then wait without blocking the caller's event loop until every admitted
 * `FilesystemSection` of this identity has exited, or the identity is reaped. Resolving proves
 * the identity cannot touch shared filesystem state again even if its worker is still alive.
 * Descendants have their own sections; their controllers quiesce each identity separately.
 */
export async function waitForVfsQuiescence(identity: VfsIdentity): Promise<void> {
  revokeVfsIdentity(identity);
  const cells = new Int32Array(identity.sections);
  const ownRevocation = identity.revocations[identity.revocations.length - 1];
  const revocation = ownRevocation ? new Int32Array(ownRevocation) : undefined;
  const reaped = () => revocation !== undefined && Atomics.load(revocation, 0) === 2;
  for (;;) {
    const observed = Atomics.load(cells, 0);
    if (!observed || reaped()) return;
    const waiting = atomicsWaitAsync(cells, 0, observed);
    // A reap may notify between the check and registration without changing an abandoned
    // count. Recheck after registration and release that waiter too.
    if (reaped()) {
      Atomics.notify(cells, 0);
      return;
    }
    if (waiting.async) await waiting.value;
  }
}

/** Convert any thrown error into a positive WASI Preview1 errno code. */
export function fsErrno(error: unknown): number {
  if (error instanceof FilesystemError) return error.errno;
  if (isVfsErrnoError(error)) return posixToWasiErrno(error.errno);
  if (error instanceof VfsErrnoError) return posixToWasiErrno(error.errno);
  return 29; // WASI EIO
}

export function getVfsDescriptor(
  storage: "opfs" | "indexeddb" | "memory" = "memory",
): VfsDescriptor {
  return Object.freeze({
    implementation: `waffle-vfs-${storage}`,
    persistent: storage !== "memory",
    storage,
  });
}

/**
 * Guest-worker runtime client wrapping `VfsGuestClient` + `VfsWasiFileSystem`.
 * Replaces legacy `FilesystemClient` inside guest workers (`browser/worker.ts`).
 */
export class VfsRuntimeClient extends VfsWasiFileSystem {
  readonly connection: VfsConnection;
  private disposed = false;

  constructor(connection: VfsConnection) {
    // A bootstrap's own connection opens nothing once the broker retired its Worker image.
    if (!claimBootstrap(connection))
      throw new FilesystemError(11, "Filesystem image was retired before it started");
    const guest = new VfsGuestClient({
      laneId: connection.laneId,
      sab: connection.sab,
      doorbellPort: connection.port,
      ownerEpoch: connection.ownerEpoch,
      caller: connection.caller,
      attachGeneration: connection.attachGeneration,
      slotTable: connection.slotTable,
    });
    super(guest, connection.machineId !== undefined ? { machineId: connection.machineId } : {});
    this.connection = connection;
  }

  get revoked(): boolean {
    return this.disposed || isVfsIdentityRevoked(this.connection);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.close();
  }
}

export interface FilesystemWatchHandle {
  readonly closed: Promise<void>;
  close(): void;
}

export interface FilesystemWatchOptions {
  readonly recursive?: boolean;
  readonly onBatch?: (batch: WatchBatch) => void;
  readonly onEvent?: (batch: WatchBatch) => void;
  readonly onError?: (error: Error) => void;
  readonly onClose?: () => void;
}
