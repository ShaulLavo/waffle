import { FilesystemError, type WatchBatch } from "../core/filesystem.js"
import { ECANCELED } from "../core/control/errno.js"
import { isRevoked } from "../core/filesystem-section.js"
import {
  OwnerState,
  RevocationState,
  REVOCATION_WORD,
  SECTION_COUNT_WORD,
} from "../core/shared-fs-cells.js"
import { claimBootstrap } from "../core/control/bootstrap-claim.ts"
import {
  Int32ArrayConstructor,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
} from "../proc/intrinsics/core.js"
import {
  SharedArrayBufferConstructor,
  atomicsWaitAsync,
  sharedArrayBufferByteLength,
} from "../proc/intrinsics/host.js"
import { MAX_OPEN_FDS_PER_PROCESS, slotTableByteLength } from "./kernel/slot-table.js"
import { VfsGuestClient, type GuestClientOptions } from "./transport/guest-client.js"
import type { RelayedEndpointInstall } from "./wasi/relayed-endpoints.js"
import type { RelayedSyntheticInstall } from "./wasi/relayed-synthetic-files.js"
import {
  ATTACH_GENERATION_UNSET,
  DoorbellState,
  ERRNO_OWNER_LOST,
  LANE_TOTAL_BYTES,
  LaneState,
  NAMESPACE_EPOCH_DISABLED,
  OWNER_EPOCH_NONE,
  PIN_DESC_NONE,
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
  IdentityCounter,
} from "./transport/lane-layout.js"
import { ROOT_CALLER, type CallerContext, StorageBackend } from "./types.js"
import { VfsWasiFileSystem } from "./wasi/adapter.js"
export { wasiErrnoFromError as fsErrno } from "./wasi/errno-map.js"
import { UnsupportedFormatError } from "./worker/protocol.js"

export { UnsupportedFormatError }

export const VFS_LANE_BYTES = LANE_TOTAL_BYTES
export const VFS_SLOT_TABLE_BYTES = slotTableByteLength(MAX_OPEN_FDS_PER_PROCESS)
export const VFS_PAGE_BYTES = 4096

export type VfsErrorCode =
  | "INVALID_VFS_SETTINGS"
  | "STORAGE_UNAVAILABLE"
  | "WORKSPACE_BUSY"
  | "UNSUPPORTED_FORMAT"
  | "OWNER_LOST"
  | "IO_ERROR"

export class VfsError extends Error {
  override readonly name = "VfsError"
  constructor(
    readonly code: VfsErrorCode,
    readonly vfs: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * The endpoint relay a process adopts relayed slots through did not load. Without it a FIFO end or
 * another lane's pipe end would bind as an unusable endpoint, so the process does not start.
 */
class EndpointRelayLoadError extends Error {
  constructor(cause: unknown) {
    super("The endpoint relay failed to load, so the process cannot adopt relayed descriptors", {
      cause,
    })
    this.name = "EndpointRelayLoadError"
  }
}

export class FileSizeLimitError extends Error {
  override readonly name = "FileSizeLimitError"
  readonly code = "FILE_SIZE_LIMIT_EXCEEDED" as const
  constructor(
    readonly path: string,
    readonly size: number,
    readonly maxBytes: number,
  ) {
    super(`File ${path} (${size} bytes) exceeds limit (${maxBytes} bytes)`)
  }
}

export interface ReadFileOptions {
  readonly maxBytes?: number
  readonly signal?: AbortSignal
}

export interface WriteFileOptions {
  readonly mode?: number
  readonly exclusive?: boolean
  readonly durable?: boolean
  readonly ifContent?: Uint8Array
}

export interface DurableWriteReceipt {
  readonly path: string
  readonly durable: true
}

export class DurableWriteError extends Error {
  override readonly name = "DurableWriteError"
  constructor(
    readonly path: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/** Where a filesystem startup is, as reported to a `RuntimeStartupObserver`. */
export const RuntimeStartupStage = {
  Opening: "opening",
  LockAcquired: "lock-acquired",
  StorageReady: "storage-ready",
  Ready: "ready",
  Failed: "failed",
} as const
export type RuntimeStartupStage = (typeof RuntimeStartupStage)[keyof typeof RuntimeStartupStage]

export type RuntimeStartupObserver = (stage: RuntimeStartupStage, detail?: unknown) => void

export interface VfsDescriptor {
  readonly implementation: string
  readonly persistent: boolean
  readonly storage: "opfs" | "indexeddb" | "memory"
}

/**
 * Shared process-scoped filesystem identity carried across page and worker boundaries.
 * Replaces legacy `FilesystemIdentity` with a single 68 KiB fixed SAB lane + revocation cell.
 */
export interface VfsIdentity {
  readonly owner: number
  readonly laneId: number
  /**
   * The filesystem context key this identity's lanes attach to, drawn from `allocator`. It is
   * never a process id: the process owner issues those and binds one to the context at spawn.
   */
  readonly contextKey: number
  readonly ownerEpoch: number
  readonly sab: SharedArrayBuffer
  readonly slotTable: SharedArrayBuffer
  readonly ownerStates: SharedArrayBuffer
  readonly sections: SharedArrayBuffer
  readonly revocations: readonly SharedArrayBuffer[]
  readonly allocator: SharedArrayBuffer
  readonly caller: CallerContext
  readonly machineId?: string
  /** The Worker image's claim word on a bootstrap's own connection; see bootstrap-claim. */
  readonly bootstrapClaim?: SharedArrayBuffer
}

/**
 * Connected guest worker filesystem capability carrying the transferred doorbell `MessagePort`.
 * Replaces legacy `FilesystemConnection`. Note: `port` is transferred by `worker-image.ts`.
 */
export interface VfsConnection extends VfsIdentity {
  readonly port: MessagePort
  /** Monotonic attachment generation this connection waits for before publishing on the lane. */
  readonly attachGeneration?: number
}

const VFS_OWNER_STATE_SLOTS = 4096
/** One `SharedFilesystem`'s owner-state table: one word per owner slot. */
export const VFS_OWNER_STATES_BYTES = VFS_OWNER_STATE_SLOTS * 4
/** One `SharedFilesystem`'s lane id and context key counter. */
export const VFS_IDENTITY_COUNTER_BYTES = 8
/** One identity's section count or revocation word. */
export const VFS_CELL_BYTES = 4

/** Returns one fresh `VFS_LANE_BYTES` shared buffer for a guest lane. */
export type LaneAllocator = () => SharedArrayBuffer
/** Returns one fresh fixed shared buffer of `length` bytes. */
export type SharedBufferAllocator = (length: number) => SharedArrayBuffer

/** Which of an identity's backings a rollback returns. */
export const VfsBacking = {
  Cell: "cell",
  Lane: "lane",
  SlotTable: "slot-table",
} as const
export type VfsBacking = (typeof VfsBacking)[keyof typeof VfsBacking]

/**
 * Where one identity's shared backings come from: the page runtime supplies its shared-memory
 * ledger. Without one, a standalone embedding constructs them natively.
 */
export interface VfsIdentityBackings {
  readonly allocateLane: LaneAllocator
  /** Returns one fresh `VFS_SLOT_TABLE_BYTES` shared buffer for a context descriptor slot table. */
  readonly allocateSlotTable: () => SharedArrayBuffer
  /** Returns one fresh `VFS_CELL_BYTES` section or revocation cell. */
  readonly allocateCell: () => SharedArrayBuffer
  /** Returns a backing this mint allocated when it or a later one is refused or malformed. */
  readonly rollback: (backing: SharedArrayBuffer, kind: VfsBacking) => void
}

const standaloneBuffer: SharedBufferAllocator = (length) => new SharedArrayBufferConstructor(length)
const standaloneBackings: VfsIdentityBackings = {
  allocateLane: () => standaloneBuffer(LANE_TOTAL_BYTES),
  allocateSlotTable: () => standaloneBuffer(VFS_SLOT_TABLE_BYTES),
  allocateCell: () => standaloneBuffer(VFS_CELL_BYTES),
  rollback: () => {},
}

/** One idle lane serving `ownerEpoch`, from `allocateLane` or, without a ledger, fresh. */
export function initializeLane(allocateLane: LaneAllocator | undefined, ownerEpoch: number) {
  return resetLane((allocateLane ?? standaloneBackings.allocateLane)(), ownerEpoch)
}

function resetLane(sab: SharedArrayBuffer, ownerEpoch: number): SharedArrayBuffer {
  sized(sab, LANE_TOTAL_BYTES, "VFS lane")
  const ctrl = new Int32ArrayConstructor(sab, 0, 64)
  atomicsStore(ctrl, WORD_STATE, LaneState.IDLE)
  atomicsStore(ctrl, WORD_DOORBELL_STATE, DoorbellState.IDLE)
  atomicsStore(ctrl, WORD_OWNER_EPOCH, ownerEpoch)
  atomicsStore(ctrl, WORD_NAMESPACE_EPOCH, NAMESPACE_EPOCH_DISABLED)
  atomicsStore(ctrl, WORD_ATTACH_GENERATION, ATTACH_GENERATION_UNSET)
  atomicsStore(ctrl, WORD_TARGET_GENERATION, ATTACH_GENERATION_UNSET)
  atomicsStore(ctrl, WORD_PIN_DESC_ID, PIN_DESC_NONE)
  return sab
}

function sized(sab: SharedArrayBuffer, length: number, name: string): SharedArrayBuffer {
  if (sharedArrayBufferByteLength(sab) !== length)
    throw new RangeError(`${name} has the wrong size`)
  return sab
}

interface IdentityBuffers {
  readonly sections: SharedArrayBuffer
  readonly ownRevocation: SharedArrayBuffer
  readonly sab: SharedArrayBuffer
  readonly slotTable: SharedArrayBuffer
}

/**
 * Allocate every backing of one identity before any id is drawn, so a refused reservation
 * consumes nothing: the slot table comes last, and a refusal rolls back what came before it.
 */
function allocateIdentityBuffers(
  backings: VfsIdentityBackings,
  ownerEpoch: number,
): IdentityBuffers {
  // Each backing is recorded before it is checked, so a malformed one is returned too.
  const allocated: { readonly sab: SharedArrayBuffer; readonly kind: VfsBacking }[] = []
  const keep = (sab: SharedArrayBuffer, kind: VfsBacking) => {
    allocated.push({ sab, kind })
    return sab
  }
  try {
    const sections = keep(backings.allocateCell(), VfsBacking.Cell)
    const ownRevocation = keep(backings.allocateCell(), VfsBacking.Cell)
    sized(sections, VFS_CELL_BYTES, "VFS cell")
    sized(ownRevocation, VFS_CELL_BYTES, "VFS cell")
    const sab = resetLane(keep(backings.allocateLane(), VfsBacking.Lane), ownerEpoch)
    const slotTable = keep(backings.allocateSlotTable(), VfsBacking.SlotTable)
    sized(slotTable, VFS_SLOT_TABLE_BYTES, "VFS slot table")
    return { sections, ownRevocation, sab, slotTable }
  } catch (error) {
    for (const { sab, kind } of allocated.reverse()) backings.rollback(sab, kind)
    throw error
  }
}

/** Claim the next non-zero signed Int32 attachment generation before posting attach to the kernel. */
export function beginLaneAttach(sab: SharedArrayBuffer): number {
  const ctrl = new Int32ArrayConstructor(sab, 0, 64)
  for (;;) {
    const target = atomicsLoad(ctrl, WORD_TARGET_GENERATION)
    const ack = atomicsLoad(ctrl, WORD_ATTACH_GENERATION)
    const next = nextAttachGeneration(maxAttachGeneration(target, ack))
    if (atomicsCompareExchange(ctrl, WORD_TARGET_GENERATION, target, next) === target) {
      return next
    }
  }
}

/** Latest attachment generation assigned to `sab`. */
export function laneTargetGeneration(sab: SharedArrayBuffer): number {
  return atomicsLoad(new Int32ArrayConstructor(sab, 0, 64), WORD_TARGET_GENERATION)
}

const FIRST_LANE_ID = 1
/** Context 1 is the host root's (`ROOT_CALLER`). */
const FIRST_GUEST_CONTEXT = 2

/** Allocate the 8-byte atomic counter SAB shared by one `SharedFilesystem` instance. */
export function createIdentityAllocator(
  allocate: SharedBufferAllocator = standaloneBuffer,
): SharedArrayBuffer {
  const sab = sized(allocate(VFS_IDENTITY_COUNTER_BYTES), VFS_IDENTITY_COUNTER_BYTES, "VFS counter")
  const view = new Int32ArrayConstructor(sab)
  atomicsStore(view, IdentityCounter.NEXT_LANE_ID, FIRST_LANE_ID)
  atomicsStore(view, IdentityCounter.NEXT_CONTEXT, FIRST_GUEST_CONTEXT)
  return sab
}

/** Allocate the shared owner-state table (1 word per owner slot) for one `SharedFilesystem`. */
export function createOwnerStatesBuffer(
  allocate: SharedBufferAllocator = standaloneBuffer,
): SharedArrayBuffer {
  return sized(allocate(VFS_OWNER_STATES_BYTES), VFS_OWNER_STATES_BYTES, "VFS owner states")
}

/** Synchronously allocate a new `VfsIdentity` (safe from both page and guest workers). */
export function allocateVfsIdentity(options: {
  readonly allocator: SharedArrayBuffer
  readonly ownerEpoch: number
  readonly rootRevocation: SharedArrayBuffer
  readonly ownerStates?: SharedArrayBuffer
  readonly machineId?: string
  readonly caller?: Partial<CallerContext>
  /** Supplies the lane, slot table and cells, e.g. from the runtime's shared-memory ledger. */
  readonly backings?: VfsIdentityBackings
  /** A context key already drawn from `allocator`, such as one the process owner drew. */
  readonly context?: number
}): VfsIdentity {
  const { sections, ownRevocation, sab, slotTable } = allocateIdentityBuffers(
    options.backings ?? standaloneBackings,
    options.ownerEpoch,
  )
  const counter = new Int32ArrayConstructor(options.allocator)
  const laneId = atomicsAdd(counter, IdentityCounter.NEXT_LANE_ID, 1)
  const context = options.context ?? atomicsAdd(counter, IdentityCounter.NEXT_CONTEXT, 1)
  const owner = ((laneId - 1) % (VFS_OWNER_STATE_SLOTS - 1)) + 1
  const ownerStates = options.ownerStates ?? createOwnerStatesBuffer()
  atomicsStore(new Int32ArrayConstructor(ownerStates), owner, OwnerState.LIVE)
  const caller: CallerContext = {
    uid: options.caller?.uid ?? ROOT_CALLER.uid,
    gid: options.caller?.gid ?? ROOT_CALLER.gid,
    groups: options.caller?.groups ? Array.from(options.caller.groups) : [],
    contextKey: context,
    umask: options.caller?.umask ?? ROOT_CALLER.umask,
  }
  return {
    owner,
    laneId,
    contextKey: context,
    ownerEpoch: options.ownerEpoch,
    sab,
    slotTable,
    ownerStates,
    sections,
    revocations: [options.rootRevocation, ownRevocation],
    allocator: options.allocator,
    caller,
    ...(options.machineId !== undefined ? { machineId: options.machineId } : {}),
  }
}

/**
 * Mint an exec successor's `VfsIdentity` from its source's allocator, on the page. The page
 * passes its own reservations as `backings`, so every new buffer is charged.
 */
export function createProcessVfsIdentity(
  parent: VfsIdentity,
  backings?: VfsIdentityBackings,
): VfsIdentity {
  return allocateVfsIdentity({
    ...(backings ? { backings } : {}),
    allocator: parent.allocator,
    ownerEpoch: parent.ownerEpoch,
    rootRevocation: parent.revocations[0]!,
    ownerStates: parent.ownerStates,
    ...(parent.machineId !== undefined ? { machineId: parent.machineId } : {}),
    caller: parent.caller,
  })
}

/**
 * The identity of a spawned child whose context key the process owner already drew from the
 * shared allocator. It hangs off the root revocation, never off its parent's.
 */
export function createSpawnedVfsIdentity(
  template: VfsIdentity,
  context: number,
  caller: CallerContext,
  backings?: VfsIdentityBackings,
): VfsIdentity {
  return allocateVfsIdentity({
    ...(backings ? { backings } : {}),
    allocator: template.allocator,
    ownerEpoch: template.ownerEpoch,
    rootRevocation: template.revocations[0]!,
    ownerStates: template.ownerStates,
    ...(template.machineId !== undefined ? { machineId: template.machineId } : {}),
    caller,
    context,
  })
}

/** Create a sibling VFS lane identity for another thread on the same context. */
export function createSiblingVfsIdentity(
  parent: VfsIdentity,
  allocateLane?: LaneAllocator,
): VfsIdentity {
  const sab = initializeLane(allocateLane, parent.ownerEpoch)
  const counter = new Int32ArrayConstructor(parent.allocator)
  const laneId = atomicsAdd(counter, IdentityCounter.NEXT_LANE_ID, 1)
  return {
    owner: parent.owner,
    laneId,
    contextKey: parent.contextKey,
    ownerEpoch: parent.ownerEpoch,
    sab,
    slotTable: parent.slotTable,
    ownerStates: parent.ownerStates,
    sections: parent.sections,
    revocations: parent.revocations,
    allocator: parent.allocator,
    caller: parent.caller,
    ...(parent.machineId !== undefined ? { machineId: parent.machineId } : {}),
    // No image claim word: a word fences one image's own lane, and a thread's stop is not that
    // image's stop (see core/control/bootstrap-claim).
  }
}

/** Mark one lane SAB as owner-lost and wake waiters without revoking sibling lanes. */
export function wakeVfsLaneLost(identity: Pick<VfsIdentity, "sab">, park?: Int32Array): void {
  const ctrl = new Int32Array(identity.sab, 0, 64)
  Atomics.store(ctrl, WORD_NAMESPACE_EPOCH, NAMESPACE_EPOCH_DISABLED)
  Atomics.store(ctrl, WORD_OWNER_EPOCH, OWNER_EPOCH_NONE)
  Atomics.store(ctrl, WORD_ERRNO, ERRNO_OWNER_LOST)
  Atomics.store(ctrl, WORD_STATE, LaneState.OWNER_LOST)
  wakeLaneWaiters(ctrl, park)
  wakeWatchWaiters(ctrl, park)
}

/** Check whether a `VfsIdentity` has been revoked or its owner epoch terminated. */
export function isVfsIdentityRevoked(identity: VfsIdentity): boolean {
  return isRevoked(identity)
}

/**
 * Whether the runtime revoked every identity `template` can mint. A spawned child inherits
 * only that runtime-wide revocation, so the template root's own revocation, set when that
 * root exits, never stops its surviving descendants from spawning.
 */
export function isVfsTemplateRevoked(template: VfsIdentity): boolean {
  const runtime = template.revocations[0]
  return (
    runtime !== undefined &&
    Atomics.load(new Int32Array(runtime), REVOCATION_WORD) !== RevocationState.LIVE
  )
}

/** Synchronously fence and wake a `VfsIdentity` (safe from page or guest worker). */
export function revokeVfsIdentity(identity: VfsIdentity): void {
  const ownRevocation = identity.revocations[identity.revocations.length - 1]
  // A later revoke must never undo a reap: quiescence would then join abandoned sections.
  if (ownRevocation) {
    Atomics.compareExchange(
      new Int32Array(ownRevocation),
      REVOCATION_WORD,
      RevocationState.LIVE,
      RevocationState.REVOKED,
    )
  }
  const states = new Int32Array(identity.ownerStates)
  if (identity.owner < states.length) {
    Atomics.store(states, identity.owner, OwnerState.REVOKED)
  }
  wakeVfsLaneLost(identity)
}

/** Revoke and mark the identity proven dead: a stopped worker can leave a section unfinished. */
export function reapVfsIdentity(identity: VfsIdentity): void {
  revokeVfsIdentity(identity)
  const ownRevocation = identity.revocations[identity.revocations.length - 1]
  if (ownRevocation) {
    Atomics.store(new Int32Array(ownRevocation), REVOCATION_WORD, RevocationState.REAPED)
  }
  Atomics.notify(new Int32Array(identity.sections), SECTION_COUNT_WORD)
}

/**
 * Revoke, then wait without blocking the caller's event loop until every admitted
 * `FilesystemSection` of this identity has exited, or the identity is reaped. Resolving proves
 * the identity cannot touch shared filesystem state again even if its worker is still alive.
 * Descendants have their own sections; their controllers quiesce each identity separately.
 */
export async function waitForVfsQuiescence(identity: VfsIdentity): Promise<void> {
  revokeVfsIdentity(identity)
  const cells = new Int32Array(identity.sections)
  const ownRevocation = identity.revocations[identity.revocations.length - 1]
  const revocation = ownRevocation ? new Int32Array(ownRevocation) : undefined
  const reaped = () =>
    revocation !== undefined && Atomics.load(revocation, REVOCATION_WORD) === RevocationState.REAPED
  for (;;) {
    const observed = Atomics.load(cells, SECTION_COUNT_WORD)
    if (!observed || reaped()) return
    const waiting = atomicsWaitAsync(cells, SECTION_COUNT_WORD, observed)
    // A reap may notify between the check and registration without changing an abandoned
    // count. Recheck after registration and release that waiter too.
    if (reaped()) {
      Atomics.notify(cells, SECTION_COUNT_WORD)
      return
    }
    if (waiting.async) await waiting.value
  }
}

export function getVfsDescriptor(
  storage: "opfs" | "indexeddb" | "memory" = "memory",
): VfsDescriptor {
  return Object.freeze({
    implementation: `waffle-vfs-${storage}`,
    persistent: storage !== StorageBackend.MEMORY,
    storage,
  })
}

/** Loads the chunk with the relay for pipe ends a process adopts from another realm. */
export type RelayedEndpointsLoader = () => Promise<typeof import("./wasi/relayed-endpoints.js")>

/** Loads the chunk with the relay for synthetic files a lane adopts from another realm. */
export type RelayedSyntheticFilesLoader = () => Promise<
  typeof import("./wasi/relayed-synthetic-files.js")
>

const importRelayedEndpoints: RelayedEndpointsLoader = () => import("./wasi/relayed-endpoints.js")
const importRelayedSyntheticFiles: RelayedSyntheticFilesLoader = () =>
  import("./wasi/relayed-synthetic-files.js")

/**
 * Guest-worker runtime client wrapping `VfsGuestClient` + `VfsWasiFileSystem`.
 * Replaces legacy `FilesystemClient` inside guest workers (`browser/worker.ts`).
 */
export class VfsRuntimeClient extends VfsWasiFileSystem {
  readonly connection: VfsConnection
  private disposed = false
  private readonly loadRelay: RelayedEndpointsLoader
  private readonly loadSyntheticRelay: RelayedSyntheticFilesLoader

  constructor(
    connection: VfsConnection,
    park?: Int32Array,
    hooks: Pick<GuestClientOptions, "onRequest" | "onReleasesClaimed"> & {
      /** Loads the pipe-end relay's chunk; the production import by default. */
      readonly loadRelay?: RelayedEndpointsLoader | undefined
      /** Loads the synthetic-file relay's chunk; the production import by default. */
      readonly loadSyntheticRelay?: RelayedSyntheticFilesLoader | undefined
    } = {},
  ) {
    // A bootstrap's own connection opens nothing once the broker retired its Worker image.
    if (!claimBootstrap(connection))
      throw new FilesystemError(ECANCELED, "Filesystem image was retired before it started")
    const guest = new VfsGuestClient({
      laneId: connection.laneId,
      sab: connection.sab,
      doorbellPort: connection.port,
      ownerEpoch: connection.ownerEpoch,
      caller: connection.caller,
      attachGeneration: connection.attachGeneration,
      slotTable: connection.slotTable,
      ...(park ? { park } : {}),
      bootstrapClaim: connection.bootstrapClaim,
      onRequest: hooks.onRequest,
      onReleasesClaimed: hooks.onReleasesClaimed,
    })
    super(guest, connection.machineId !== undefined ? { machineId: connection.machineId } : {})
    this.connection = connection
    this.loadRelay = hooks.loadRelay ?? importRelayedEndpoints
    this.loadSyntheticRelay = hooks.loadSyntheticRelay ?? importRelayedSyntheticFiles
  }

  get revoked(): boolean {
    return this.disposed || isVfsIdentityRevoked(this.connection)
  }

  /**
   * Load the relay for the pipe ends a table adopts from another realm through the kernel, over
   * this lane (`ENDPOINT_IO`), and return its installer: FIFO ends and other lanes' pipe ends,
   * waiting under `wait`. A process Worker starts the load first thing in its bootstrap and
   * installs before it adopts any slot.
   */
  async relayedEndpoints(): Promise<(...install: RelayedEndpointInstall) => void> {
    let loaded: typeof import("./wasi/relayed-endpoints.js")
    try {
      loaded = await this.loadRelay()
    } catch (cause) {
      throw new EndpointRelayLoadError(cause)
    }
    const { installRelayedEndpoints } = loaded
    return (...install) => installRelayedEndpoints(this.client, this.descriptorControl, ...install)
  }

  /**
   * Load the relay for synthetic files a table adopts from another realm, such as another lane's
   * `/etc/hosts`, and return its installer. No process Worker installs it by default: only a lane
   * that serves those files asks for it.
   */
  async relayedSyntheticFiles(): Promise<(...install: RelayedSyntheticInstall) => void> {
    let loaded: typeof import("./wasi/relayed-synthetic-files.js")
    try {
      loaded = await this.loadSyntheticRelay()
    } catch (cause) {
      throw new EndpointRelayLoadError(cause)
    }
    const { installRelayedSyntheticEndpoints } = loaded
    return (...install) =>
      installRelayedSyntheticEndpoints(
        this.client,
        this.descriptorControl,
        this.machineId,
        ...install,
      )
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.close()
  }
}

export interface FilesystemWatchHandle {
  readonly closed: Promise<void>
  close(): void
}

export interface FilesystemWatchOptions {
  readonly recursive?: boolean
  readonly onBatch?: (batch: WatchBatch) => void
  readonly onEvent?: (batch: WatchBatch) => void
  readonly onError?: (error: Error) => void
  readonly onClose?: () => void
}
