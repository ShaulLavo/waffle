/** A module worker URL or a factory that returns a fresh worker on every call. */
export type WorkerSource = string | URL | (() => Worker);

export function createModuleWorker(source: WorkerSource): Worker {
  if (typeof source === "function") return source();
  return new Worker(source, { type: "module" });
}
