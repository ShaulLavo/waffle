import { objectFreeze } from "../../proc/intrinsics/core.js";

/**
 * Kinds of the ordered file actions staged onto a spawned process's descriptor table. Frozen with
 * the captured `objectFreeze` because guest code in the Worker realm can import this module.
 */
export const StageActionKind = objectFreeze({
  OPEN: "open",
  CLOSE: "close",
  DUP2: "dup2",
  CHDIR: "chdir",
  FCHDIR: "fchdir",
  CLOSEFROM: "closefrom",
  GUEST_CLOSE: "guestClose",
  GUEST_DUP2: "guestDup2",
  GUEST_CLOSE_FROM: "guestCloseFrom",
} as const);
