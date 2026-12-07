import { afterEach, expect, spyOn, test } from "bun:test";
import { storageCase, storageWorkerTimeoutMs } from "../../testing/page-runner/storage-worker.js";
import {
  onAbandonedTest,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "../helpers/test-worker.js";

useGlobalWorkerRestore(afterEach);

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
  const restoreWorker = swapGlobalWorker(ReplyWorker, { defineProperty: true });
  const timer = spyOn(globalThis, "setTimeout");
  const disarmTimer = onAbandonedTest(() => timer.mockRestore());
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
    restoreWorker();
    disarmTimer();
  }
});
