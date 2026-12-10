// A page runtime for browser libc runners, and programs registered in it whose launches carry
// a chosen egress record.
import type { NetworkEgress } from "../browser/net/outbound.js";
import { createRuntime } from "../runtime.js";

export type PageRuntime = ReturnType<typeof createRuntime>;

/** A memory-backed runtime whose Workers the runner page serves at its root. */
export function pageRuntime(): PageRuntime {
  return createRuntime({
    workers: {
      fs: "/fs-worker.js",
      preview1: "/preview1-worker.js",
      notification: "/notification-worker.js",
      processOwner: "/process-owner-worker.js",
    },
    filesystem: { storage: "memory" },
  });
}

/** Register `path` to run `source` in a Preview 1 Worker whose launch carries `record`. */
export async function registerEgressProgram(
  runtime: PageRuntime,
  path: string,
  source: Uint8Array,
  record: NetworkEgress | undefined,
): Promise<void> {
  const worker = new URL("/preview1-worker.js", location.href).href;
  const adapter = `egress:${path}`;
  runtime.registerAdapter(adapter, (context, service) =>
    service.launchWorker(context, {
      worker,
      ...(record ? { networkEgress: record } : {}),
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    }),
  );
  runtime.registerProgram(path, { adapter, source });
  await runtime.filesystem.writeFile(path, source, { mode: 0o755 });
}
