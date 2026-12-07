import type { MemoryGroups } from "../group/state.js";
import { ExecutableFormatError } from "../proc/start-errno.js";
import type { SharedLinkPlan } from "./image.js";

const issued = new WeakMap<SharedLinkPlan, WebAssembly.Module>();
/** Group state, loaded by the first group plan this page prepares and by nothing else. */
let groupState: typeof MemoryGroups | undefined;

/**
 * Page preparation calls this only after every PIE member passed group admission, with the group
 * state it loaded. A page that never prepares a group plan never loads group state.
 */
export function issueGroupPlan(
  image: SharedLinkPlan,
  core: WebAssembly.Module,
  groups: typeof MemoryGroups,
): void {
  groupState = groups;
  issued.set(image, core);
}

/** Group state for admitting a member. Only an issued plan admits one, so it is loaded. */
export function issuedGroupState(): typeof MemoryGroups {
  if (!groupState) throw new ExecutableFormatError("memory group requires a page-prepared plan");
  return groupState;
}

/** Page-only check, before reservations. Clones and adopted records are never issued. */
export function requireGroupPlan(module: WebAssembly.Module, image: unknown): void {
  if (
    !(module instanceof WebAssembly.Module) ||
    !image ||
    typeof image !== "object" ||
    issued.get(image as SharedLinkPlan) !== module
  )
    throw new ExecutableFormatError("memory group requires its page-prepared module/linkPlan pair");
}
