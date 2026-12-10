// A process-host seam for tests that drive the supervisor directly. The borrowed
// `RuntimeSupervisor` from `runtime.processes()` has no spawn, because embedders spawn only
// through the process owner; a test that reserves and starts children itself holds the raw
// supervisor of the host it injected.
import { BrowserProcessBroker } from "../../browser/process-broker.js";
import type { Runtime, RuntimeOptions } from "../../runtime.js";
import type { ProcessSupervisor } from "../../proc/supervisor.js";

export type ProcessHostFactory = NonNullable<RuntimeOptions["processHost"]>;

/** The host `createRuntime` builds when no `processHost` is injected. */
const defaultProcessHost: ProcessHostFactory = (options) => new BrowserProcessBroker(options);

export interface SupervisedHost {
  /** Pass as `createRuntime({ processHost })`. */
  readonly processHost: ProcessHostFactory;
  /** Activates the runtime's process service and returns the host's raw supervisor. */
  supervisor(runtime: Runtime): Promise<ProcessSupervisor>;
}

export function supervisedHost(factory: ProcessHostFactory = defaultProcessHost): SupervisedHost {
  let host: BrowserProcessBroker | undefined;
  return {
    processHost: async (options) => (host = await factory(options)),
    async supervisor(runtime) {
      await runtime.processes();
      if (!host) throw new Error("the process host never activated");
      return host.ready();
    },
  };
}
