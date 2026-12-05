import { expect, setDefaultTimeout, test } from "bun:test";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserRunnerLifecycle } from "../testing/browser-runner-lifecycle.js";
import { GpuQualificationLifecycle } from "./gpu-browser-qualification.js";
import {
  gpuMeasurementRoutes,
  runGpuMeasurementBrowser,
  measurementFailed,
  desktopSafariCapabilities,
  prepareGpuMeasurement,
  SafariMeasurementLifecycle,
  runGpuMeasurementSafari,
} from "../tooling/gpu-measure.js";
import {
  assertImagePixel,
  assertUpload,
  assertWake,
  defaultMeasurementOptions,
  distribution,
  measure,
  measurementOptions,
  measurementRequest,
  unavailableMemory,
} from "./fixtures/gpu/measurement-contract.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

const options = { ...defaultMeasurementOptions, trials: 2, warmup: 0, extraWorkers: 1 };
test("bounded options reject non-integers, unbounded trials and malformed commands", () => {
  expect(measurementOptions(options)).toEqual(options);
  for (const patch of [
    { trials: 0 },
    { trials: 31 },
    { warmup: 6 },
    { extraWorkers: 5 },
    { timeoutMs: Infinity },
    { runtimeFixture: "yes" },
  ])
    expect(() => measurementOptions({ ...options, ...patch })).toThrow();
  expect(measurementRequest({ kind: "device" })).toEqual({ kind: "device" });
  expect(() =>
    measurementRequest({
      kind: "image",
      options,
      width: 100_000,
      height: 100_000,
      suppress: false,
    }),
  ).toThrow("bounded");
  expect(() =>
    measurementRequest({ kind: "wait", control: new SharedArrayBuffer(8), timeoutMs: 100 }),
  ).toThrow("16-byte");
  expect(() => measurementRequest({ kind: "upload", options, corrupt: "yes" })).toThrow();
});
test("raw samples are retained and quantiles never mutate caller order", () => {
  const samples = [9, 1, 3, 2, 4];
  expect(distribution(samples)).toEqual({
    samplesMs: samples,
    count: 5,
    minMs: 1,
    medianMs: 3,
    p95Ms: 9,
    maxMs: 9,
  });
  expect(samples).toEqual([9, 1, 3, 2, 4]);
  for (const input of [[], [-1], [NaN], [Infinity]]) expect(() => distribution(input)).toThrow();
});
test("oracles reject corrupt upload, missing pixels and unnotified or synchronous waits", () => {
  assertUpload(new Uint32Array([1, 2]), new Uint32Array([1, 2]));
  expect(() => assertUpload(new Uint32Array([1, 3]), new Uint32Array([1, 2]))).toThrow(
    "readback differs",
  );
  assertImagePixel([255, 0, 0, 255], 255);
  expect(() => assertImagePixel([0, 0, 0, 0], 255)).toThrow();
  expect(assertWake({ async: true, result: "ok", notified: 1, elapsedMs: 0.25 })).toBe(0.25);
  for (const patch of [
    { async: false },
    { result: "not-equal" },
    { result: "timed-out" },
    { notified: 0 },
    { elapsedMs: -1 },
  ])
    expect(() =>
      assertWake({ async: true, result: "ok", notified: 1, elapsedMs: 1, ...patch }),
    ).toThrow();
});
test("failed controls remain explicit and unknown physical memory is never estimated", async () => {
  expect(
    await measure(async () => {
      throw new Error("actual failure");
    }),
  ).toEqual({ kind: "failed", reason: "Error: actual failure" });
  expect(measurementFailed({ native: { kind: "failed", reason: "x" } })).toBe(true);
  expect(
    measurementFailed({
      uploadControl: { kind: "failed" },
      imageControl: { kind: "failed" },
      other: { kind: "unsupported" },
    }),
  ).toBe(false);
  expect(unavailableMemory().kind).toBe("unavailable");
  expect(unavailableMemory()).not.toHaveProperty("bytes");
});
test("Safari evidence rejects Playwright WebKit, iOS and simulator sessions", () => {
  expect(
    desktopSafariCapabilities({ browserName: "Safari", platformName: "macOS" }).platformName,
  ).toBe("macOS");
  for (const capabilities of [
    { browserName: "webkit", platformName: "mac" },
    { browserName: "Safari", platformName: "iOS" },
    { browserName: "Safari", platformName: "mac", "safari:useSimulator": true },
  ])
    expect(() => desktopSafariCapabilities(capabilities)).toThrow("desktop");
});
test("native routes bundle independently and own isolated server teardown", async () => {
  const runner = new BrowserRunnerLifecycle(30_000);
  let url = "";
  try {
    await runner.init(process.env.GPU_MEASURE_SCRATCH_ROOT ?? tmpdir());
    const routes = await gpuMeasurementRoutes(options);
    const source = await new Response(routes["/measurement-worker.js"]).text();
    expect(source).toContain("writeBuffer");
    expect(source).toContain("getMappedRange");
    expect(source).not.toContain("createRuntime");
    url = runner.serve(routes);
    const response = await fetch(url);
    expect(response.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
    expect((await fetch(`${url}/unknown`)).status).toBe(404);
    await expect(gpuMeasurementRoutes({ ...options, runtimeFixture: true })).rejects.toThrow(
      "GPU_FIXTURE_DIR",
    );
  } finally {
    await runner.close();
  }
  await expect(access(runner.scratch)).rejects.toThrow();
  await expect(fetch(url)).rejects.toThrow();
});
test("portable packet includes standalone Safari driver and exact options", async () => {
  const directory = await mkdtemp(join(process.env.GPU_MEASURE_SCRATCH_ROOT ?? tmpdir(), "gm-"));
  try {
    await prepareGpuMeasurement(directory, options);
    expect(await Bun.file(join(directory, "measurement-options.json")).json()).toEqual(options);
    const source = await Bun.file(join(directory, "runner.mjs")).text();
    expect(source).toContain("Safari-only");
    expect(source).not.toContain('from "playwright"');
    const child = Bun.spawn(
      [process.execPath, join(directory, "runner.mjs"), "--packet", directory],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(await child.exited).not.toBe(0);
    expect(await new Response(child.stderr).text()).toContain("requires --safari");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
const browserTest = process.env.GPU_MEASURE_BROWSER_TESTS === "1" ? test : test.skip;
for (const engine of ["chromium", "firefox", "webkit"] as const)
  browserTest(
    `real ${engine} measurements run controls without fake guest streams`,
    async () => {
      const runner =
        engine === "chromium"
          ? new GpuQualificationLifecycle(120_000)
          : new BrowserRunnerLifecycle(120_000);
      try {
        await runner.init(process.env.GPU_MEASURE_SCRATCH_ROOT ?? tmpdir());
        const url = runner.serve(await gpuMeasurementRoutes(options));
        const result = await runGpuMeasurementBrowser(runner, engine, url, options);
        expect(result.report.schema).toBe("waffle-gpu-measure-v1");
        expect(result.report.cleanup).toEqual({ workersLive: 0 });
        expect(measurementFailed(result), JSON.stringify(result)).toBe(false);
        if (engine === "chromium") {
          const native = result.report.native;
          expect(native).toHaveProperty("kind", "measured");
          expect(native).toHaveProperty("value.sabUpload.kind", "measured");
          expect(native).toHaveProperty("value.image1080p.kind", "measured");
          expect(native).toHaveProperty("value.image4k.kind", "measured");
          expect(native).toHaveProperty("value.wakeLatency.kind", "measured");
        }
      } finally {
        await runner.close();
      }
    },
    120_000,
  );

test("Safari capability rejection deletes only the allocated session and closes the shared lifecycle", async () => {
  const deleted: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "DELETE") {
        deleted.push(path);
        return Response.json({ value: null });
      }
      return Response.json({
        value: {
          sessionId: "owned-session",
          capabilities: { browserName: "Safari", platformName: "iOS" },
        },
      });
    },
  });
  const runner = new SafariMeasurementLifecycle(30_000);
  try {
    await expect(
      runGpuMeasurementSafari(
        runner,
        `http://127.0.0.1:${server.port}`,
        "http://127.0.0.1:1",
        options,
      ),
    ).rejects.toThrow("desktop");
    await runner.close();
    expect(deleted).toEqual(["/session/owned-session"]);
  } finally {
    await runner.close();
    server.stop(true);
  }
});

test("a definitive Safari session rejection leaves no session to clean up", async () => {
  const deleted: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.method === "DELETE") deleted.push(new URL(request.url).pathname);
      return Response.json(
        { value: { error: "session not created", message: "No compatible Safari became ready" } },
        { status: 500 },
      );
    },
  });
  const runner = new SafariMeasurementLifecycle(30_000);
  try {
    await expect(
      runGpuMeasurementSafari(
        runner,
        `http://127.0.0.1:${server.port}`,
        "http://127.0.0.1:1",
        options,
      ),
    ).rejects.toThrow("session not created");
    await expect(runner.close()).resolves.toBeUndefined();
    expect(deleted).toEqual([]);
  } finally {
    await runner.close().catch(() => {});
    server.stop(true);
  }
});

test("unknown Safari allocation failures keep cleanup uncertainty visible", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return Response.json(
        { value: { error: "unknown error", message: "Allocation outcome unknown" } },
        { status: 500 },
      );
    },
  });
  const runner = new SafariMeasurementLifecycle(30_000);
  try {
    await expect(
      runGpuMeasurementSafari(
        runner,
        `http://127.0.0.1:${server.port}`,
        "http://127.0.0.1:1",
        options,
      ),
    ).rejects.toThrow("unknown error");
    await expect(runner.close()).rejects.toThrow("cleanup failed");
  } finally {
    await runner.close().catch(() => {});
    server.stop(true);
  }
});
