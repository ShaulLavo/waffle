import type { ProcessFilesystem } from "../../browser/process-broker/contracts.js";

/** The filesystem of a broker whose test never attaches a process lane: connecting throws. */
export function unusedProcessFilesystem(): ProcessFilesystem {
  return {
    serveKernelEndpoints: () => Promise.resolve(),
    connect() {
      throw new Error("unused");
    },
    revoke() {},
    reap() {},
    async quiesce() {},
  };
}
