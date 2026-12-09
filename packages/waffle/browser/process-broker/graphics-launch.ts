import { bindGraphicsLaunch } from "../display/launch-retention.js";
import type { GraphicsGrant } from "../display/protocol.js";
import type { Ticket } from "../../memory/reservations.js";

const originalGraphicsGrants = new WeakMap<GraphicsGrant, GraphicsGrant>();

/** Remember the grant a launch's graphics grant was derived from, so both bind to one retention. */
export function rememberOriginalGraphicsGrant(
  graphics: GraphicsGrant,
  original: GraphicsGrant,
): void {
  originalGraphicsGrants.set(graphics, original);
}

/** Bind the graphics launch to the ticket's retained controls; a failure aborts the ticket. */
export function retainGraphicsControls(ticket: Ticket, graphics: GraphicsGrant): void {
  try {
    const retention = ticket.retainControlsForGraphics();
    bindGraphicsLaunch(graphics, retention);
    const original = originalGraphicsGrants.get(graphics);
    if (original) bindGraphicsLaunch(original, retention);
  } catch (error) {
    ticket.abort();
    throw error;
  }
}
