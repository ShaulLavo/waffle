/** Who is calling the terminal controller, and which process epoch holds its endpoints. */
export interface TtyCaller {
  readonly imageKey: number;
  /**
   * The image whose process epoch holds this caller's TTY endpoints: the main image of the
   * caller's process. Absent for a main image, which holds its own.
   */
  readonly holder?: number;
  readonly pid: number;
  readonly logicalPid: number;
  readonly pgid: number;
  readonly sid: number;
  readonly uid: number;
  readonly gid: number;
  readonly groups?: readonly number[];
  /** True while executing inside a Phase 1 fork child sharing the parent's image/lane. */
  readonly forkChild?: true;
  /** Child-mode request snapshot of `SIGTTIN` ignored/blocked state in the active child. */
  readonly forkChildSigttinSuppressed?: boolean;
  /** Child-mode request snapshot of `SIGTTIN` unblocked-handled state in the active child. */
  readonly forkChildSigttinHandled?: boolean;
  /** Child-mode request snapshot of `SIGTTOU` ignored/blocked state in the active child. */
  readonly forkChildSigttouSuppressed?: boolean;
  /** Child-mode request snapshot of `SIGTTOU` unblocked-handled state in the active child. */
  readonly forkChildSigttouHandled?: boolean;
}

/** The hold key of `caller`'s process epoch. */
export function holderOf(caller: TtyCaller): number {
  return caller.holder ?? caller.imageKey;
}

/** Synthetic image key reserved for page-held host masters opened via `runtime.openTerminal()`. */
export const HOST_TTY_IMAGE_KEY = -1;
export const HOST_TTY_CALLER: TtyCaller = Object.freeze({
  imageKey: HOST_TTY_IMAGE_KEY,
  pid: 0,
  logicalPid: 0,
  pgid: 0,
  sid: 0,
  uid: 0,
  gid: 0,
});
