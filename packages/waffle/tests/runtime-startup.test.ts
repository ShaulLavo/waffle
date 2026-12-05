import { expect, test, setDefaultTimeout } from "bun:test";
import { SharedFilesystem, type SharedFilesystemState } from "../browser/shared-fs.js";
import { createRuntime } from "../runtime.js";
import { type RuntimeStartupStage } from "../vfs/runtime-bridge.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

// Phase 5 removed timestamped per-backend startup milestones and the old IndexedDB epoch API.
// The public contract now reports lifecycle stages and filesystem states instead.
test("runtime reports opening and ready after its filesystem is usable", async () => {
  const stages: RuntimeStartupStage[] = [];
  const runtime = createRuntime({ onStartupStage: (stage) => stages.push(stage) });
  try {
    expect(stages).toEqual(["opening"]);
    expect(await runtime.filesystem.listFiles()).toContain("/dev/null");
    expect(stages).toEqual(["opening", "ready"]);
  } finally {
    await runtime.dispose();
  }
});

test("filesystem state transitions through ready and disposed", async () => {
  const states: SharedFilesystemState[] = [];
  const fs = new SharedFilesystem({
    onStateChange: (state) => {
      states.push(state);
    },
  });
  try {
    expect(fs.state.status).toBe("opening");
    await fs.ready();
    expect(fs.state.status).toBe("ready");
    expect(Object.isFrozen(fs.state)).toBe(true);
  } finally {
    await fs.dispose();
  }
  expect(states.map((state) => state.status)).toEqual(["ready", "disposed"]);
});

test("worker startup failure reports its error and failed state", async () => {
  class FailedWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    postMessage() {}
    terminate() {}
    crash() {
      this.onerror?.({ message: "startup failure" } as ErrorEvent);
    }
  }
  const worker = new FailedWorker();
  const stages: RuntimeStartupStage[] = [];
  const fs = new SharedFilesystem({ worker: () => worker as unknown as Worker }, (stage) =>
    stages.push(stage),
  );
  try {
    worker.crash();
    await expect(fs.ready()).rejects.toThrow("startup failure");
    expect(fs.state.status).toBe("failed");
    expect(fs.state.error?.message).toBe("startup failure");
    expect(stages).toEqual(["opening", "failed"]);
  } finally {
    await fs.dispose();
  }
});
