import { expect, spyOn, test, setDefaultTimeout } from "bun:test";
import { storageCase, storageWorkerTimeoutMs } from "../../testing/page-runner/storage-worker.js";
import { SUBPROCESS_TEST_MS } from "../subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

class ReplyWorker {
  static terminated = 0;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  postMessage(): void {
    this.onmessage?.(new MessageEvent("message", { data: { result: "serialized reply" } }));
  }
  terminate(): void {
    ReplyWorker.terminated++;
  }
}
test("the exact page-evaluate Worker wrapper has no module-scoped runtime dependencies", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  Object.defineProperty(globalThis, "Worker", { value: ReplyWorker, configurable: true });
  const timer = spyOn(globalThis, "setTimeout");
  ReplyWorker.terminated = 0;
  try {
    const evaluate: unknown = new Function(`return (${storageCase.toString()})`)();
    if (typeof evaluate !== "function")
      throw new Error("Serialized storage wrapper is not callable");
    expect(await evaluate({ kind: "list" })).toBe("serialized reply");
    expect(timer.mock.calls[0]?.[1]).toBe(storageWorkerTimeoutMs);
    expect(ReplyWorker.terminated).toBe(1);
  } finally {
    timer.mockRestore();
    if (previous) Object.defineProperty(globalThis, "Worker", previous);
    else Reflect.deleteProperty(globalThis, "Worker");
  }
});
