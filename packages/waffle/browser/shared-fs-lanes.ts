import type { BufferCharge } from "../memory/reservations.js";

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
