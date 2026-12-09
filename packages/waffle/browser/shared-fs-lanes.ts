import { allocateSharedControl } from "../memory/control.js";
import { bytes, type BufferCharge, type RuntimeReservations } from "../memory/reservations.js";
import {
  VFS_CELL_BYTES,
  VFS_LANE_BYTES,
  VFS_SLOT_TABLE_BYTES,
  VfsBacking,
  type SharedBufferAllocator,
  type VfsIdentity,
  type VfsIdentityBackings,
} from "../vfs/runtime-bridge.js";

export interface ChargedLane {
  readonly charge: BufferCharge;
  /** Strong pin while the kernel may still map this lane; avoids premature GC receipts. */
  pinned?: SharedArrayBuffer;
  /** Guest Worker may still map this backing until `releaseLanes` proves or abandons exit. */
  deferred?: boolean;
}

/** A process's charged lanes, context slot table, and the kernel's release of its pid. */
export interface ChargedLanes {
  readonly lanes: Map<number, ChargedLane>;
  /** The context's slot table, charged with the section and revocation cells minted with it. */
  slotTable?: ChargedLane;
  /** Those cells' own charges: no kernel receives them, so exposure to one never holds them. */
  cells?: readonly BufferCharge[];
  kernel?: Promise<void>;
  kernelReleased?: boolean;
  /** Survives disposal so a late positive exit proof still lifts the guest hold on exposed backings. */
  exposed?: boolean;
}

/**
 * One charge over a context's slot table and its own section and revocation cells. Whatever can
 * reach the slot table can reach the cells, so they share every exposure, hold and release.
 */
export function contextCharge(charges: readonly BufferCharge[]): BufferCharge {
  const each = (act: (charge: BufferCharge) => void) => () => {
    for (const charge of charges) act(charge);
  };
  return {
    get charged() {
      return charges.some((charge) => charge.charged);
    },
    expose: each((charge) => charge.expose()),
    defer: each((charge) => charge.defer()),
    undefer: each((charge) => charge.undefer()),
    unproven: each((charge) => charge.unproven()),
    release: each((charge) => charge.release()),
  };
}

/** An identity's own section and revocation cells; `revocations[0]` is the runtime's. */
export function ownCells(identity: VfsIdentity): SharedArrayBuffer[] {
  return [identity.sections].concat(identity.revocations.slice(1));
}

/** The slot table's charge with the identity's own cells, and the cells' charges alone. */
export function chargeContext(
  reservations: RuntimeReservations,
  identity: VfsIdentity,
): { readonly charge: BufferCharge; readonly cells: readonly BufferCharge[] } | undefined {
  const slotTable = reservations.charge("filesystem-slot-table", identity.slotTable);
  if (!slotTable) return undefined;
  const cells = ownCells(identity).flatMap(
    (cell) => reservations.charge("filesystem-cell", cell) ?? [],
  );
  return { charge: contextCharge([slotTable].concat(cells)), cells };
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
  const fixed = (length: number) => ({ kind: "fixed-buffer" as const, length: bytes(length) });
  let laneFromSpare = false;
  return {
    allocateLane: () => {
      const spare = spareLanes.pop();
      laneFromSpare = spare !== undefined;
      return spare ?? reservations.buffer("filesystem-root", fixed(VFS_LANE_BYTES));
    },
    allocateSlotTable: () =>
      spareSlotTables.pop() ??
      reservations.buffer("filesystem-slot-table", fixed(VFS_SLOT_TABLE_BYTES)),
    allocateCell: () => reservations.buffer("filesystem-cell", fixed(VFS_CELL_BYTES)),
    rollback: (sab, kind) => {
      if (kind === VfsBacking.Cell) return reservations.release("filesystem-cell", sab);
      if (kind === VfsBacking.SlotTable) return reservations.release("filesystem-slot-table", sab);
      if (!laneFromSpare || !keepsSpare()) return reservations.release("filesystem-root", sab);
      new Uint8Array(sab).fill(0);
      spareLanes.push(sab);
    },
  };
}

/**
 * The identity counter, owner-state table and runtime revocation one filesystem shares with
 * every identity, and their ledger charges. Without a ledger they come from the realm's
 * installed allocator, if any.
 */
export class FilesystemBuffers {
  private readonly charges: BufferCharge[] = [];
  constructor(private readonly reservations: RuntimeReservations | undefined) {}

  allocator(label: "control" | "owner-states"): SharedBufferAllocator {
    const reservations = this.reservations;
    if (!reservations) return allocateSharedControl;
    return (length) => {
      const sab = reservations.buffer(label, { kind: "fixed-buffer", length: bytes(length) });
      const charge = reservations.charge(label, sab);
      if (charge) this.charges.push(charge);
      return sab;
    };
  }

  /** Startup failed before any Worker received them. */
  releaseUnpublished(): void {
    for (const charge of this.charges) charge.release();
  }

  /** A Worker that mapped them has an unproven exit: they stay charged as debt. */
  unproven(): void {
    for (const charge of this.charges) charge.unproven();
  }
}
