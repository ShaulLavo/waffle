import type { PlanImage } from "../../link/image.js";
import type { SharedLinkPlan } from "../../link/index.js";

/** A received link plan as the structured-clone record it is, with every field forgeable. */
export type WireLinkPlan = { -readonly [Field in keyof PlanImage]: unknown };

/** View a structured clone of a shared plan as its wire record, so a test can forge fields. */
export function wireLinkPlan(received: SharedLinkPlan): WireLinkPlan {
  return received as unknown as WireLinkPlan;
}
