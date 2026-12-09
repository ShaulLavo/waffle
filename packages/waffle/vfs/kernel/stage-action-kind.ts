/** Kinds of the ordered file actions staged onto a spawned process's descriptor table. */
export const StageActionKind = {
  OPEN: "open",
  CLOSE: "close",
  DUP2: "dup2",
  CHDIR: "chdir",
  FCHDIR: "fchdir",
  CLOSEFROM: "closefrom",
  GUEST_CLOSE: "guestClose",
  GUEST_DUP2: "guestDup2",
  GUEST_CLOSE_FROM: "guestCloseFrom",
} as const;
