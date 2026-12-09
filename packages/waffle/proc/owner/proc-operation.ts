import { objectFreeze } from "../intrinsics/core.ts";

/** The `operation` of each runtime process request a guest posts to its page. */
export const ProcOperation = objectFreeze({
  EXEC: "exec",
  SIGNAL: "signal",
  EXIT: "exit",
  REAP_JOB: "reap-job",
  REAP_PROCESS: "reap-process",
  EXEC_ACCESS: "exec-access",
  FORK_EXEC_RESOLVE: "fork-exec-resolve",
});
