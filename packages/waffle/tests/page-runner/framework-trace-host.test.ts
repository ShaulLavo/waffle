import { expect, test, setDefaultTimeout } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  createFrameworkHost,
  type FrameworkOptions,
  type TesterTraceCapture,
  type TraceCheckpoint,
  type TraceSettlement,
} from "../../testing/page-runner/framework.js";
import { SUBPROCESS_TEST_MS } from "../subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

test("an armed but unadmitted public host never waits for a hypothetical producer or restarts cleanup accounting", async () => {
  const priorRoot = process.env.STORAGE_SCRATCH_ROOT;
  const root = await mkdtemp(join(priorRoot ?? tmpdir(), "waffle-trace-host-"));
  let calls = 0;
  const options: FrameworkOptions = {
    suite: "trace-unadmitted-cpu",
    native: { udid: "not-launched" },
    expected: [
      {
        file: "cpu-only",
        fullName: "not executed",
        sourceKey: "cpu",
        timeoutMs: 15000,
        retries: 0,
      },
    ],
    scope: { kind: "root-selection", command: "test:browser", files: ["cpu-only"] },
    resultPath: join(root, "result.json"),
  };
  try {
    expect(dirname(root)).toBe(priorRoot ?? tmpdir());
    process.env.STORAGE_SCRATCH_ROOT = root;
    const host = createFrameworkHost(options);
    const capture = host.captureTesterTrace({
      collectorResponse: async () => {
        calls++;
        return "unchanged";
      },
    });
    expect(() => host.captureTesterTrace({ collectorResponse: async () => "unchanged" })).toThrow(
      "exactly once",
    );
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let closes = 0;
    const running = host.run(async (registerClose) => {
      entered.resolve();
      await release.promise;
      registerClose(async () => {
        closes++;
        void host.abort("late closer reentry");
      });
      return { status: "interrupted", errors: ["CPU only"] };
    });
    await Promise.race([
      entered.promise,
      running.then(() => {
        throw new Error("Framework ended before entering the CPU fixture");
      }),
    ]);
    const ownedScratch = (await readdir(root)).filter((name) =>
      name.startsWith("waffle-framework-"),
    );
    const before = performance.now();
    const aborted = host.abort("no admitted source");
    release.resolve();
    const result = await aborted;
    expect(await running).toBe(result);
    expect(ownedScratch).toHaveLength(1);
    expect(result.trace).toEqual({ status: "incomplete", reason: "not-admitted", retained: null });
    expect(result.cleanupDeadlineAt).toBeGreaterThanOrEqual(before + 60000);
    expect(result.cleanupDeadlineAt).toBeLessThan(before + 60100);
    expect(result.cleanup.session.status).toBe("not-created");
    expect(result.cleanup.context.status).toBe("confirmed");
    expect(result.cleanup.trace.status).toBe("confirmed");
    expect(result.cleanup.scratch.status).toBe("confirmed");
    expect(result.exit).toBe(2);
    expect(closes).toBe(1);
    expect(calls).toBe(0);
    expect(() => capture.checkpoint()).toThrow("not live");
    expect(JSON.parse(await readFile(options.resultPath, "utf8")).cleanupDeadlineAt).toBe(
      result.cleanupDeadlineAt,
    );
  } finally {
    if (priorRoot === undefined) delete process.env.STORAGE_SCRATCH_ROOT;
    else process.env.STORAGE_SCRATCH_ROOT = priorRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test("the public capture exposes only its two fixture operations, and checkpoints cannot confirm terminal evidence", () => {
  const operations: Record<keyof TesterTraceCapture, true> = {
    checkpoint: true,
    releaseOriginalRpc: true,
  };
  const checkpointIsTerminal: TraceCheckpoint extends Extract<
    TraceSettlement,
    { status: "confirmed" }
  >
    ? true
    : false = false;
  expect(Object.keys(operations)).toEqual(["checkpoint", "releaseOriginalRpc"]);
  expect(checkpointIsTerminal).toBe(false);
});
