import { expect, setDefaultTimeout, test } from "bun:test";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";
import type { RuntimeWorkerMessage } from "../browser/worker.js";
import { readOutcome, readStartDiagnostic } from "../proc/outcome.js";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js";
import { standaloneRuntimeProcess } from "./fixtures/standalone-runtime-process.js";
import type {
  StartFailureIntrinsicsMessage,
  StartFailureIntrinsicsMetrics,
  StartFailureIntrinsicsRequest,
  StartFailureMode,
} from "./fixtures/preview1-start-failure-intrinsics-worker.js";
import { createTestVfsConnection } from "./vfs-test-fs.js";

setDefaultTimeout(SUBPROCESS_TEST_MS);

const cases = [
  {
    mode: "wasi-acces",
    expected: { kind: "start-failed", code: 13, error: "EACCES", status: null },
    diagnostic: "denied before entry",
  },
  {
    mode: "enoexec",
    expected: { kind: "start-failed", code: 8, error: "ENOEXEC", status: null },
    diagnostic: "invalid executable before entry",
  },
  {
    mode: "range-error",
    expected: { kind: "start-failed", code: 12, error: "ENOMEM", status: null },
    diagnostic: "startup allocation failed",
  },
  {
    mode: "generic",
    expected: { kind: "start-failed", code: 5, error: "EIO", status: null },
    diagnostic: "pre-entry failure",
  },
] as const satisfies readonly {
  mode: StartFailureMode;
  expected: { kind: "start-failed"; code: number; error: string; status: null };
  diagnostic: string;
}[];

async function runStartupFailure(mode: StartFailureMode) {
  const connection = createTestVfsConnection();
  const transport = createWorkerProcessTransport();
  const state = workerProcessState(transport);
  const messages: RuntimeWorkerMessage[] = [];
  const finished = Promise.withResolvers<StartFailureIntrinsicsMetrics>();
  const failure = Promise.withResolvers<never>();
  const worker = new Worker(
    new URL("./fixtures/preview1-start-failure-intrinsics-worker.ts", import.meta.url),
  );
  const timer = setTimeout(
    () => failure.reject(new Error("Preview 1 start-failure worker deadline")),
    10_000,
  );
  worker.onerror = (event) => failure.reject(new Error(event.message));
  worker.onmessage = ({ data }: MessageEvent<StartFailureIntrinsicsMessage>) => {
    if (data.type === "finished") return finished.resolve(data.metrics);
    if (data.type === "fixture-error") return failure.reject(new Error(data.message));
    messages.push(data);
  };
  try {
    const request: StartFailureIntrinsicsRequest = {
      mode,
      controlGrant: { kind: "unbounded" },
      args: ["fixture"],
      env: {},
      filesystem: connection.client,
      runtimeProcess: standaloneRuntimeProcess(transport),
    };
    worker.postMessage(request, [connection.client.port]);
    const metrics = await Promise.race([finished.promise, failure.promise]);
    return {
      metrics,
      messages,
      outcome: readOutcome(state.signals.outcome),
      diagnostic: readStartDiagnostic(state.signals.outcome),
    };
  } finally {
    clearTimeout(timer);
    await worker.terminate();
    connection.dispose();
  }
}

for (const entry of cases)
  test(`preview1 worker publishes ${entry.expected.error} after guest replaces Array.prototype.find and iterator (${entry.mode})`, async () => {
    const result = await runStartupFailure(entry.mode);
    expect(result.metrics).toEqual({ observed: 0, entered: false });
    expect(result.outcome).toEqual(entry.expected);
    expect(result.diagnostic).toContain(entry.diagnostic);
    expect(result.messages.filter((message) => message.type === "error")).toMatchObject([
      {
        type: "error",
        code: 126,
        errno: entry.expected.error,
        diagnostic: expect.stringContaining(entry.diagnostic),
      },
    ]);
  });
