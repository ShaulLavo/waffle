import {
  RuntimeService,
  serviceWorkerSource,
  type WorkerSource,
} from "../browser/worker/source.js";
import type { GuestLauncher, Runtime } from "../runtime.js";

/** Identifies the broker's built-in Preview 1 request protocol. */
export const preview1Launch = Symbol("Preview 1 package launch");

export const preview1Workers = new WeakMap<Runtime, WorkerSource>();

export function programLauncher(runtime: Runtime): GuestLauncher {
  const source = preview1Workers.get(runtime);
  // Resolved per launch: a host whose programs all use their own adapters needs no source.
  return (context, service) =>
    service.launchWorker(context, {
      [preview1Launch]: true,
      worker: serviceWorkerSource(RuntimeService.Preview1, source),
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    });
}
