import { objectFreeze } from "../../proc/intrinsics/core.ts";

/** How a fork child leaves child mode: it exits, or an exec commit retires it into the new image. */
export const ForkExitMode = objectFreeze({
  EXIT: "exit",
  EXEC_COMMIT: "exec-commit",
});
export type ForkExitMode = (typeof ForkExitMode)[keyof typeof ForkExitMode];
