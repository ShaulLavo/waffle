import { type TaggedCells, controlLoad, packedControl } from "../control.js"
import { atomicsStore, objectFreeze } from "../intrinsics.ts"
import { copyForkChildSignals } from "../signals.js"
import { ProcessExitKind, type ProcessExit } from "../types.js"
import { ProcessRow, PROCESS_SIGCHLD_FLAGS, SIGNAL_STATE_WORDS } from "./admission.js"
import { cells, type directoryState } from "./state.js"

/** A fork can publish an exit, a replacement image, or a restored copy of the caller. */
export const RowPublishKind = objectFreeze({
  PRESET_OUTCOME: "preset-outcome",
  RESTORE: "restore",
  EXEC: "exec",
} as const)

export type ReservedRowPublishMode =
  | {
      readonly kind: typeof RowPublishKind.RESTORE
      /** Sticky failure record, read on each side of publication. */
      readonly failed: () => boolean
      readonly beforeObservation?: () => void
    }
  | {
      readonly kind: typeof RowPublishKind.PRESET_OUTCOME
      readonly outcome: Pick<ProcessExit, "kind" | "code">
    }
  | {
      readonly kind: typeof RowPublishKind.EXEC
      readonly initializeSignals: (signalCells: TaggedCells) => {
        readonly fatal: number
        readonly stop: number
      }
    }

function encodePresetOutcome(outcome: Pick<ProcessExit, "kind" | "code">): bigint {
  let tag = 3n
  if (outcome.kind === ProcessExitKind.EXITED) tag = 1n
  else if (outcome.kind === ProcessExitKind.SIGNALED) tag = 2n
  // Fork children already ran inside the parent Worker, so STARTED (4n) is set.
  return (BigInt(outcome.code) << 3n) | 4n | tag
}

export function initializeReservedRow(
  raw: BigInt64Array,
  pid: number,
  parent: ReturnType<typeof directoryState>,
  mode: ReservedRowPublishMode,
): number {
  if (mode.kind === RowPublishKind.PRESET_OUTCOME) {
    atomicsStore(raw, ProcessRow.OUTCOME, encodePresetOutcome(mode.outcome))
    return 0
  }
  const signals = cells(raw, pid, ProcessRow.SIGNAL_STATE, SIGNAL_STATE_WORDS)
  atomicsStore(raw, ProcessRow.OUTCOME, BigInt(pid) << 3n)
  if (mode.kind === RowPublishKind.RESTORE) {
    copyForkChildSignals(parent.signals.signalState, signals)
    atomicsStore(raw, PROCESS_SIGCHLD_FLAGS, packedControl(pid, controlLoad(parent.sigchldFlags)))
    return 0
  }
  const { fatal, stop } = mode.initializeSignals(signals)
  if (!fatal) return stop
  atomicsStore(raw, ProcessRow.OUTCOME, (BigInt(fatal) << 3n) | 2n)
  return 0
}
