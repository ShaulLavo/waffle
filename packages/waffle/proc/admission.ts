import { objectFreeze } from "./intrinsics.ts";
/** Opt-in process admission diagnostics. Reservations and launch requests are not proof that
 * a worker started; only `launched` records successful completion of the adapter launch.
 * `skipped` samples an outcome already selected when admission requests startup; cancellation
 * during module resolution may leave history at `starting`. No teardown lifecycle is reported. */
/** Admission history stages, in the order a successful launch reports them. */
export const ProcessAdmissionStage = objectFreeze({
  QUEUED: "queued",
  RESERVED: "reserved",
  BOUND: "bound",
  STARTING: "starting",
  SKIPPED: "skipped",
  LAUNCHING: "launching",
  LAUNCHED: "launched",
  REJECTED: "rejected",
  DROPPED: "dropped",
} as const);
export type ProcessAdmissionStage =
  (typeof ProcessAdmissionStage)[keyof typeof ProcessAdmissionStage];

export interface ProcessAdmissionEvent {
  readonly pid: number;
  readonly parentPid: number;
  readonly job: number;
  /** Opaque shared-directory identity, present for transport-backed events. Never a buffer. */
  readonly directory?: string;
  readonly stage: ProcessAdmissionStage;
  readonly reason?:
    | "broker-disposed"
    | "stale-image"
    | "unknown-parent"
    | "admission-failed"
    | "activation-failed"
    | "reservation-failed"
    | "binding-failed"
    | "attach-failed"
    | "start-failed"
    | "preselected-exit"
    | "preselected-signal"
    | "preselected-start-failed";
}
export type ProcessAdmissionObserver = (event: ProcessAdmissionEvent) => void | PromiseLike<void>;

/** Diagnostic observers never own resources, admission decisions, or failure reporting. */
export function reportProcessAdmission(
  observer: ProcessAdmissionObserver | undefined,
  identity: Pick<ProcessAdmissionEvent, "pid" | "parentPid" | "job">,
  stage: ProcessAdmissionEvent["stage"],
  reason?: ProcessAdmissionEvent["reason"],
  directory?: string,
): void {
  if (!observer) return;
  try {
    const pending = observer(
      objectFreeze({
        pid: identity.pid,
        parentPid: identity.parentPid,
        job: identity.job,
        stage,
        ...(reason ? { reason } : {}),
        ...(directory !== undefined ? { directory } : {}),
      }),
    );
    if (pending) void Promise.resolve(pending).catch(() => {});
  } catch {
    /* Observability must not change process ownership or cleanup. */
  }
}
