import { serveGroupRequest } from "../../proc/owner/groups.js";
import { OwnerLaneView } from "../../proc/owner/request.js";

/**
 * Serves a guest's owner request on the posting thread, as the page owner would. In-process
 * bootstrap tests have no broker, so their host answers the lane before the guest waits on it.
 */
export function serveOwnerRequestInline(message: {
  readonly type: string;
  readonly operation?: string;
  readonly transport?: unknown;
  readonly lane?: unknown;
  readonly id?: unknown;
}): void {
  if (message.type !== "runtime-proc" || message.operation !== "request") return;
  const lane = OwnerLaneView.attach(message.lane);
  const claim = lane?.claim(message.id);
  if (!lane || !claim) return;
  const sender = message.transport as Parameters<typeof serveGroupRequest>[0];
  lane.complete(
    claim.id,
    serveGroupRequest(sender, claim, () => {
      throw new Error("in-process owner fixtures do not deliver group signals");
    }),
  );
}
