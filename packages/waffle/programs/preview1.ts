import type { WorkerSource } from "../browser/worker/source.js";
import type { GuestLauncher, Runtime } from "../runtime.js";

/** Identifies the broker's built-in Preview 1 request protocol. */
export const preview1Launch = Symbol("Preview 1 package launch");

const defaultPreview1Worker = () =>
  new Worker(new URL("../browser/preview1-worker.ts", import.meta.url), {
    type: "module",
    name: "waffle-preview1",
  });

export const preview1Workers = new WeakMap<Runtime, WorkerSource>();

export function programLauncher(runtime: Runtime): GuestLauncher {
  const worker = preview1Workers.get(runtime) ?? defaultPreview1Worker;
  return (context, service) =>
    service.launchWorker(context, {
      [preview1Launch]: true,
      worker,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    });
}
