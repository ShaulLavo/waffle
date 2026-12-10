import type { ProcessFilesystem } from "../../browser/process-broker/contracts.js";

/** A root's record on a filesystem with no kernel, which keeps no records: nothing to set up. */
export async function noRootRecord(): ReturnType<ProcessFilesystem["initProcessCwd"]> {
  return { commit: async () => {}, rollback: async () => {} };
}

/** The filesystem of a broker whose test never attaches a process lane: connecting throws. */
export function unusedProcessFilesystem(): ProcessFilesystem {
  return {
    serveKernelEndpoints: () => Promise.resolve(),
    initProcessCwd: noRootRecord,
    connect() {
      throw new Error("unused");
    },
    revoke() {},
    reap() {},
    async quiesce() {},
  };
}
