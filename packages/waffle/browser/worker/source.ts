/** A module worker URL or a factory that returns a fresh worker on every call. */
export type WorkerSource = string | URL | (() => Worker);

/** Where a host without a DOM `Worker`, such as Node, gets the runtime's Worker factories. */
const NODE_WORKERS_REMEDY = "on Node, workers: nodeWorkers() from @waffle-os/runtime/adapter/node";

function hasDomWorker(): boolean {
  return typeof globalThis.Worker === "function";
}

/** Starts `source`: a factory runs as given; a URL needs the host's DOM `Worker`. */
export function createModuleWorker(source: WorkerSource): Worker {
  if (typeof source === "function") return source();
  if (!hasDomWorker())
    throw new TypeError(
      `This host has no DOM Worker to start ${String(source)}: pass a Worker factory (${NODE_WORKERS_REMEDY})`,
    );
  return new Worker(source, { type: "module" });
}

/** The runtime's service Workers, by their `workers` option key. */
export const RuntimeService = {
  Filesystem: "fs",
  ProcessOwner: "processOwner",
  Preview1: "preview1",
  Notification: "notification",
  Gpu: "gpu",
} as const;
export type RuntimeService = (typeof RuntimeService)[keyof typeof RuntimeService];

/**
 * Each service's browser default: its own entry, written as `new Worker(new URL(...))` so a
 * bundler emits it as JavaScript. One function per service, so every default use shares it.
 */
const browserDefaults: Readonly<Record<RuntimeService, () => Worker>> = {
  fs: () =>
    new Worker(new URL("../fs-worker.ts", import.meta.url), { type: "module", name: "waffle-fs" }),
  processOwner: () =>
    new Worker(new URL("../process-owner-worker.ts", import.meta.url), {
      type: "module",
      name: "waffle-process-owner",
    }),
  preview1: () =>
    new Worker(new URL("../preview1-worker.ts", import.meta.url), {
      type: "module",
      name: "waffle-preview1",
    }),
  notification: () =>
    new Worker(new URL("../notification-worker.ts", import.meta.url), {
      type: "module",
      name: "waffle-notify",
    }),
  gpu: () =>
    new Worker(new URL("../gpu/service-worker.ts", import.meta.url), {
      type: "module",
      name: "waffle-gpu",
    }),
};

/**
 * The source a page starts `service` from: the embedder's, else the browser default. A host with
 * no DOM `Worker`, such as Node, has no default and passes each source it starts; `nodeWorkers()`
 * from `@waffle-os/runtime/adapter/node` supplies every service but the browser-only GPU.
 */
export function serviceWorkerSource(
  service: RuntimeService,
  source: WorkerSource | undefined,
): WorkerSource {
  if (source !== undefined) return source;
  if (hasDomWorker()) return browserDefaults[service];
  // nodeWorkers() has no GPU entry: the GPU service runs only where the host provides WebGPU.
  const remedy =
    service === RuntimeService.Gpu
      ? "the GPU service is browser-only, so pass workers.gpu as a Worker factory"
      : `pass workers.${service} (${NODE_WORKERS_REMEDY})`;
  throw new TypeError(`This host has no DOM Worker to start the ${service} service: ${remedy}`);
}
