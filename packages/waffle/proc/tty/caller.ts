/** Who is calling the terminal controller, and which process epoch holds its endpoints. */
export interface TtyCaller {
  /** The calling image: its parked waiters and job-stop routing are its own. */
  readonly imageKey: number;
  /**
   * The process epoch whose endpoint holds the caller uses: the epoch's main image key. Every
   * image of the epoch, its threads included, reaches the same holds.
   */
  readonly holder: number;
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

/**
 * Whether the caller's waits claim the process's catchable signals. Only an epoch's main image
 * does: a thread image is admitted with the main image's holder, and its terminal waits wake only
 * on process-wide events, leaving catchable signals pending for the main thread.
 */
export function claimsCatchableSignals(caller: TtyCaller): boolean {
  return caller.holder === caller.imageKey;
}

/** Synthetic image key reserved for page-held host masters opened via `runtime.openTerminal()`. */
export const HOST_TTY_IMAGE_KEY = -1;
export const HOST_TTY_CALLER: TtyCaller = Object.freeze({
  imageKey: HOST_TTY_IMAGE_KEY,
  holder: HOST_TTY_IMAGE_KEY,
  pid: 0,
  logicalPid: 0,
  pgid: 0,
  sid: 0,
  uid: 0,
  gid: 0,
});
