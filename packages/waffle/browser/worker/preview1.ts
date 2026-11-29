import type { RuntimeWorkerRequest, WorkerExecutor } from "../worker.js";

export const preview1Executor: WorkerExecutor = { run: (_context, exited) => exited ?? 0 };

export async function resolvePreview1Executor(
  request: RuntimeWorkerRequest,
): Promise<WorkerExecutor> {
  const data = request?.runtimeProcess?.data;
  if (!data || typeof data !== "object") return preview1Executor;
  const context = "terminalContext" in data ? data.terminalContext : undefined;
  const input = "terminalInput" in data ? data.terminalInput : undefined;
  if (context === undefined && input === undefined) return preview1Executor;
  const { terminalPreview1Executor } = await import("./preview1-terminal.js");
  return terminalPreview1Executor(preview1Executor, request, context, input);
}
