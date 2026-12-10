// Lifecycle values of the shared-guest records `memory/shared-guest-backings.ts` owns.

/** How an alias stands against its backing. */
export const AliasPhase = {
  Reserved: "reserved",
  Transferred: "transferred",
  Stopped: "stopped",
  Aborted: "aborted",
  Retained: "retained",
} as const;
export type AliasPhase = (typeof AliasPhase)[keyof typeof AliasPhase];
/** How far a reserved alias got through process admission and launch. */
export const AliasAdmission = {
  Unclaimed: "unclaimed",
  Admitted: "admitted",
  Launched: "launched",
  Settled: "settled",
} as const;
export type AliasAdmission = (typeof AliasAdmission)[keyof typeof AliasAdmission];
export const ContinuationPhase = {
  Active: "active",
  Closing: "closing",
  Settled: "settled",
  Retained: "retained",
} as const;
export type ContinuationPhase = (typeof ContinuationPhase)[keyof typeof ContinuationPhase];
