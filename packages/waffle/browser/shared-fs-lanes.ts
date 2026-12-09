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
  slotTable?: ChargedLane;
  kernel?: Promise<void>;
  kernelReleased?: boolean;
  /** Survives disposal so a late positive exit proof still lifts the guest hold on exposed backings. */
  exposed?: boolean;
}
