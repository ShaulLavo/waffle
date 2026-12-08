import type { RuntimeWorkerRequest, WorkerExecutor } from "../worker.js";

export const preview1Executor: WorkerExecutor = { run: (_context, exited) => exited ?? 0 };

export function resolvePreview1Executor(_request: RuntimeWorkerRequest): Promise<WorkerExecutor> {
  return Promise.resolve(preview1Executor);
}
