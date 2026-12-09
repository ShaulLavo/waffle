import { objectFreeze } from "../../proc/intrinsics/core.ts";

/** How a fork child leaves child mode: it exits, or an exec commit retires it into the new image. */
export const ForkExitMode = objectFreeze({
  EXIT: "exit",
  EXEC_COMMIT: "exec-commit",
});
export type ForkExitMode = (typeof ForkExitMode)[keyof typeof ForkExitMode];

/** The authority lane's numeric encoding of each mode (frame `arg2`). */
const ForkExitWire = objectFreeze({ EXIT: 0, EXEC_COMMIT: 1 });

/** The mode a lane word names, or undefined for a word no mode uses. */
export function forkExitModeFromWire(word: number): ForkExitMode | undefined {
  if (word === ForkExitWire.EXIT) return ForkExitMode.EXIT;
  if (word === ForkExitWire.EXEC_COMMIT) return ForkExitMode.EXEC_COMMIT;
  return undefined;
}

/** The lane word that carries a mode. */
export function forkExitModeToWire(mode: ForkExitMode): number {
  return mode === ForkExitMode.EXEC_COMMIT ? ForkExitWire.EXEC_COMMIT : ForkExitWire.EXIT;
}
