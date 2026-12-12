import { objectFreeze } from "../../proc/intrinsics/core.ts"

/** The `type` of each message a runtime Worker posts to its page. */
export const WorkerMessageType = objectFreeze({
  REPLACED: "replaced",
  SHARED_CONTROL_ALLOCATION: "shared-control-allocation",
  PHASE: "phase",
  TERMINAL_OUTPUT: "terminal-output",
  EXIT: "exit",
  ERROR: "error",
  CLEANUP_ERROR: "cleanup-error",
  OBSERVATION_ERROR: "observation-error",
  DEFAULT_SIGNAL: "default-signal",
  THREAD_STARTED: "thread-started",
  THREAD_RETURNED: "thread-returned",
})

/** The two output streams a guest process writes to the host. */
export const OutputStream = objectFreeze({
  STDOUT: "stdout",
  STDERR: "stderr",
} as const)
export type OutputStream = (typeof OutputStream)[keyof typeof OutputStream]
