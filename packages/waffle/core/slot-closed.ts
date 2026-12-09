/** What a lock-free slot read returns for a slot the owner explicitly cleared, as distinct from
 * `undefined` (unattached, revoked, out of bounds or retry-exhausted). */
export const SLOT_CLOSED = "closed";
export type SlotClosed = typeof SLOT_CLOSED;
