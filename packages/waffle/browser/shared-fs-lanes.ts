import type { OwnedKernelInit } from "../vfs/worker/protocol.js"
import { reservationUpdates, runtimeBudgetBytes } from "../memory/runtime-budget.js"
import { allocateSharedControl } from "../memory/control.js"
import { bytes, type BufferCharge, type RuntimeReservations } from "../memory/reservations.js"
import {
  VFS_CELL_BYTES,
  VFS_LANE_BYTES,
  VFS_SLOT_TABLE_BYTES,
  VfsBacking,
  type SharedBufferAllocator,
  type VfsIdentity,
  type VfsIdentityBackings,
} from "../vfs/runtime-bridge.js"

interface ChargedLane {
  readonly charge: BufferCharge
  /** Strong pin while the kernel may still map this lane; avoids premature GC receipts. */
  pinned?: SharedArrayBuffer
  /** Guest Worker may still map this backing until `releaseLanes` proves or abandons exit. */
  deferred?: boolean
}

/** A context's charged lanes and slot table, and the kernel's release of that context. */
export interface ChargedLanes {
  readonly lanes: Map<number, ChargedLane>
  /** The context's slot table, charged with the section and revocation cells minted with it. */
  slotTable?: ChargedLane
  /** Those cells' own charges: no kernel receives them, so exposure to one never holds them. */
  cells?: readonly BufferCharge[]
  kernel?: Promise<void>
  kernelReleased?: boolean
  /** Survives disposal so a late positive exit proof still lifts the guest hold on exposed backings. */
  exposed?: boolean
}

/**
 * One charge over a context's slot table and its own section and revocation cells. Whatever can
 * reach the slot table can reach the cells, so they share every exposure, hold and release.
 */
function contextCharge(charges: readonly BufferCharge[]): BufferCharge {
  const each = (act: (charge: BufferCharge) => void) => () => {
    for (const charge of charges) act(charge)
  }
  return {
    get charged() {
      return charges.some((charge) => charge.charged)
    },
    expose: each((charge) => charge.expose()),
    defer: each((charge) => charge.defer()),
    undefer: each((charge) => charge.undefer()),
    unproven: each((charge) => charge.unproven()),
    release: each((charge) => charge.release()),
  }
}

/** An identity's own section and revocation cells; `revocations[0]` is the runtime's. */
export function ownCells(identity: VfsIdentity): SharedArrayBuffer[] {
  return [identity.sections].concat(identity.revocations.slice(1))
}

/** The slot table's charge with the identity's own cells, and the cells' charges alone. */
export function chargeContext(
  reservations: RuntimeReservations,
  identity: VfsIdentity,
): { readonly charge: BufferCharge; readonly cells: readonly BufferCharge[] } | undefined {
  const slotTable = reservations.charge("filesystem-slot-table", identity.slotTable)
  if (!slotTable) return undefined
  const cells = ownCells(identity).flatMap(
    (cell) => reservations.charge("filesystem-cell", cell) ?? [],
  )
  return { charge: contextCharge([slotTable].concat(cells)), cells }
}

/**
 * An identity's backings from the page's ledger. A rolled-back lane that came from the spare
 * pool goes back to it while `keepsSpare()` allows.
 */
export function ledgerBackings(
  reservations: RuntimeReservations,
  spareLanes: SharedArrayBuffer[],
  spareSlotTables: SharedArrayBuffer[],
  keepsSpare: () => boolean,
): VfsIdentityBackings {
  const fixed = (length: number) => ({ kind: "fixed-buffer" as const, length: bytes(length) })
  let laneFromSpare = false
  return {
    allocateLane: () => {
      const spare = spareLanes.pop()
      laneFromSpare = spare !== undefined
      return spare ?? reservations.buffer("filesystem-root", fixed(VFS_LANE_BYTES))
    },
    allocateSlotTable: () =>
      spareSlotTables.pop() ??
      reservations.buffer("filesystem-slot-table", fixed(VFS_SLOT_TABLE_BYTES)),
    allocateCell: () => reservations.buffer("filesystem-cell", fixed(VFS_CELL_BYTES)),
    rollback: (sab, kind) => {
      if (kind === VfsBacking.Cell) return reservations.release("filesystem-cell", sab)
      if (kind === VfsBacking.SlotTable) return reservations.release("filesystem-slot-table", sab)
      if (!laneFromSpare || !keepsSpare()) return reservations.release("filesystem-root", sab)
      new Uint8Array(sab).fill(0)
      spareLanes.push(sab)
    },
  }
}

/**
 * The identity counter, owner-state table and runtime revocation one filesystem shares with
 * every identity, and their ledger charges. Without a ledger they come from the realm's
 * installed allocator, if any.
 */
export class FilesystemBuffers {
  private readonly charges: BufferCharge[] = []
  // The kernel alone maps this view. A guest's failed exit cannot strand it as debt.
  private publication?: {
    readonly view: BigUint64Array<SharedArrayBuffer>
    readonly charge: BufferCharge
    readonly unsubscribe: () => void
  }

  constructor(
    private readonly reservations: RuntimeReservations | undefined,
    private readonly exposeOnDelivery: boolean,
  ) {
    if (!reservations) return
    const subscribe = reservationUpdates(reservations)
    if (!subscribe) return
    const buffer = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(BigUint64Array.BYTES_PER_ELEMENT),
    })
    try {
      const charge = reservations.charge("control", buffer)
      if (!charge) throw new Error("Missing reservation for kernel memory reporting")
      const view = new BigUint64Array(buffer)
      const unsubscribe = subscribe((total) => Atomics.store(view, 0, BigInt(total)))
      this.publication = { view, charge, unsubscribe }
    } catch (error) {
      reservations.release("control", buffer)
      throw error
    }
  }

  kernelMemory(): Pick<OwnedKernelInit, "memoryBytes" | "reservedBytes"> {
    if (!this.reservations) return {}
    const memoryBytes = runtimeBudgetBytes(this.reservations)
    if (memoryBytes === null) return {}
    if (!this.publication) return { memoryBytes }
    return { memoryBytes, reservedBytes: this.publication.view }
  }

  releaseKernelMemory(sent: boolean): void {
    const publication = this.publication
    if (!publication) return
    publication.unsubscribe()
    this.publication = undefined
    if (sent && this.exposeOnDelivery) publication.charge.expose()
    else publication.charge.release()
  }

  allocator(label: "control" | "owner-states"): SharedBufferAllocator {
    const reservations = this.reservations
    if (!reservations) return allocateSharedControl
    return (length) => {
      const sab = reservations.buffer(label, { kind: "fixed-buffer", length: bytes(length) })
      const charge = reservations.charge(label, sab)
      if (charge) this.charges.push(charge)
      return sab
    }
  }

  /** Startup failed before any Worker received them. */
  releaseUnpublished(): void {
    this.releaseKernelMemory(false)
    for (const charge of this.charges) charge.release()
  }

  /** A Worker that mapped them has an unproven exit: they stay charged as debt. */
  unproven(): void {
    for (const charge of this.charges) charge.unproven()
  }
}

/**
 * Ledger lane charge handles by the context whose Workers they were posted to, with which
 * contexts' lanes left the runtime. Each buffer stays pinned only while the kernel may still map
 * it, so finalization stays the backstop once the kernel lets go. `take` hands a context's charges
 * back once its Workers have physically stopped.
 */
export class ContextLaneCharges {
  private readonly byContext = new Map<number, ChargedLanes>()
  /**
   * Contexts whose lanes left the runtime through a public handle. Their lanes, and an exec
   * successor's, keep their charges until their own receipts.
   */
  private readonly exposedContexts = new Set<number>()
  /**
   * Contexts with a lane posted to an embedder's kernel Worker, which keeps what it is posted: those
   * lanes are never refunded or reused. Unlike exposure, an exec successor does not inherit it; its
   * own lane joins once that lane is posted.
   */
  private readonly postedContexts = new Set<number>()
  /**
   * One-way: the runtime handed its process service to embedder code, which can reach any
   * lane. From then on every lane, live or later, keeps its charge until its receipt.
   */
  private lanesHandedOut = false

  get handedOut(): boolean {
    return this.lanesHandedOut
  }

  get(context: number): ChargedLanes | undefined {
    return this.byContext.get(context)
  }

  /** `context` was exposed through a public handle. */
  exposed(context: number): boolean {
    return this.exposedContexts.has(context)
  }

  /** Record `identity`'s lane charge, and its context's slot table charge if it has none yet. */
  record(
    identity: VfsIdentity,
    charge: BufferCharge | undefined,
    context: ReturnType<typeof chargeContext>,
  ): void {
    const charged: ChargedLanes = this.byContext.get(identity.contextKey) ?? { lanes: new Map() }
    pruneDetachedLanes(charged)
    if (charge) charged.lanes.set(identity.laneId, { charge })
    if (context && !charged.slotTable) {
      charged.slotTable = { charge: context.charge }
      charged.cells = context.cells
    }
    this.byContext.set(identity.contextKey, charged)
    if (this.lanesHandedOut || this.exposedContexts.has(identity.contextKey) || charged.exposed) {
      charged.exposed = true
      charge?.expose()
      context?.charge.expose()
    }
  }

  canRefund(context: number): boolean {
    return (
      !this.lanesHandedOut &&
      !this.exposedContexts.has(context) &&
      !this.postedContexts.has(context) &&
      !this.byContext.get(context)?.exposed
    )
  }

  /** A guest Worker maps `identity`'s lane and slot table now: hold them until it is detached. */
  deferGuest(identity: VfsIdentity): void {
    const charged = this.byContext.get(identity.contextKey)
    deferLane(charged?.lanes.get(identity.laneId))
    deferLane(charged?.slotTable)
  }

  /**
   * The kernel confirmed `laneId` is unmapped (or never attached it). Clear its strong pin so
   * page wrappers can be collected; lift the guest-mapping hold only when the guest itself is
   * detached (`guestStopped`), never on a kernel attach refusal alone.
   */
  unpin(context: number, laneId: number, guestStopped: boolean): void {
    const charged = this.byContext.get(context)
    if (!charged) return
    const entry = charged.lanes.get(laneId)
    if (entry) {
      entry.pinned = undefined
      if (guestStopped && entry.deferred) {
        entry.deferred = false
        entry.charge.undefer()
      }
      if (guestStopped && !this.canRefund(context)) charged.lanes.delete(laneId)
    }
    if (charged.lanes.size === 0 && !charged.slotTable && !charged.kernel) {
      this.byContext.delete(context)
    }
  }

  /** Pin `identity`'s lane and slot table while the kernel may still map them. */
  pinPosted(identity: VfsIdentity): void {
    const charged = this.byContext.get(identity.contextKey)
    const entry = charged?.lanes.get(identity.laneId)
    if (entry) entry.pinned = identity.sab
    if (charged?.slotTable) charged.slotTable.pinned = identity.slotTable
  }

  /** `context`'s lane was posted to an embedder's kernel Worker, which keeps it. */
  postedToEmbedder(context: number): void {
    const charged = this.byContext.get(context)
    if (charged) charged.exposed = true
    this.postedContexts.add(context)
  }

  /** Every lane is reachable from embedder code from now on; false if that was already so. */
  handOut(): boolean {
    if (this.lanesHandedOut) return false
    this.lanesHandedOut = true
    return true
  }

  contexts(): IterableIterator<number> {
    return this.byContext.keys()
  }

  /** `context`'s lanes, later ones included, keep their charges until their receipts. */
  expose(context: number): void {
    this.exposedContexts.add(context)
    const charged = this.byContext.get(context)
    if (!charged) return
    charged.exposed = true
    for (const lane of charged.lanes.values()) lane.charge.expose()
    charged.slotTable?.charge.expose()
  }

  /** Forget `context`'s charges and hand them back. */
  takeCharges(context: number): ChargedLanes | undefined {
    const charged = this.byContext.get(context)
    this.byContext.delete(context)
    return charged
  }

  /** Forget `context` entirely: its charges, and whether its lanes left the runtime. */
  take(context: number): {
    readonly charged: ChargedLanes | undefined
    readonly leftRuntime: boolean
  } {
    const charged = this.takeCharges(context)
    const exposed = this.exposedContexts.delete(context)
    const posted = this.postedContexts.delete(context)
    return { charged, leftRuntime: this.lanesHandedOut || exposed || posted }
  }

  /** Disposal began: no context is exposed or posted any more. */
  clearExposure(): void {
    this.exposedContexts.clear()
    this.postedContexts.clear()
  }

  /**
   * The kernel stopped. Keep non-root charge handles, unpinned, so a late guest exit proof can
   * still refund them.
   */
  kernelStopped(rootContext: number): void {
    this.byContext.delete(rootContext)
    for (const charged of this.byContext.values()) {
      for (const lane of charged.lanes.values()) lane.pinned = undefined
      if (charged.slotTable) charged.slotTable.pinned = undefined
    }
  }
}

function pruneDetachedLanes(charged: ChargedLanes): void {
  for (const [laneId, lane] of charged.lanes) {
    if (!lane.pinned && !lane.charge.charged) charged.lanes.delete(laneId)
  }
  if (charged.slotTable && !charged.slotTable.pinned && !charged.slotTable.charge.charged) {
    charged.slotTable = undefined
  }
}

function deferLane(entry: ChargedLane | undefined): void {
  if (!entry) return
  entry.deferred = true
  entry.charge.defer()
}
