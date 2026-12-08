import { expect, test } from "bun:test";
import {
  requireIntegrationAdapter,
  assertScenePixels,
  assertControlAccounting,
  summarizeGpuStagePass,
} from "./gpu-browser-runner.js";

test("Chromium acceptance requires the actual designated SwiftShader adapter", () => {
  expect(
    requireIntegrationAdapter("chromium", {
      adapter: { kind: "available", architecture: "swiftshader" },
    }),
  ).toBe(true);
  expect(() =>
    requireIntegrationAdapter("chromium", {
      adapter: { kind: "available", architecture: "nvidia" },
    }),
  ).toThrow("SwiftShader");
  expect(() => requireIntegrationAdapter("chromium", { adapter: { kind: "available" } })).toThrow(
    "SwiftShader",
  );
  expect(() =>
    requireIntegrationAdapter("chromium", { adapter: { kind: "no-adapter" } }),
  ).toThrow();
});

test("unsupported engines keep their real no-WebGPU and no-adapter paths", () => {
  expect(requireIntegrationAdapter("firefox", { adapter: { kind: "no-adapter" } })).toBe(false);
  expect(requireIntegrationAdapter("webkit", { adapter: { kind: "missing-webgpu" } })).toBe(false);
});

test("compiled scene pixel gate distinguishes upload, binding and depth controls", () => {
  const normal = { left: [255, 0, 0, 255], right: [128, 0, 0, 255], corner: [0, 0, 255, 255] };
  const noDepth = { ...normal, left: [0, 255, 0, 255], right: [0, 128, 0, 255] };
  const black = { ...normal, left: [0, 0, 0, 255], right: [0, 0, 0, 255] };
  expect(() => assertScenePixels(normal)).not.toThrow();
  expect(() => assertScenePixels(noDepth, "no-depth")).not.toThrow();
  expect(() => assertScenePixels(black, "black-texture")).not.toThrow();
  expect(() => assertScenePixels(noDepth)).toThrow("Compiled scene pixel failure");
  expect(() => assertScenePixels(black)).toThrow("Compiled scene pixel failure");
  expect(() => assertScenePixels({ ...normal, right: normal.left })).toThrow();
  expect(() => assertScenePixels({ ...black, corner: black.left }, "black-texture")).toThrow();
});

test("compiled guest control accounting includes its one MiB payload arena", () => {
  const snapshot = (length: number) => ({
    platform: { kind: "bounded" },
    holders: [
      {
        label: "guest-control",
        state: "live",
        shape: { kind: "fixed-buffer", length: 67_108_864 },
      },
      { label: "guest-control", state: "debt", shape: { kind: "fixed-buffer", length } },
    ],
  });
  expect(() => assertControlAccounting(snapshot(5_505_216))).not.toThrow();
  expect(() => assertControlAccounting(snapshot(4_456_640))).toThrow(
    "GPU fixed backing charge missing",
  );
  expect(() => assertControlAccounting(snapshot(5_505_215))).toThrow(
    "GPU fixed backing charge missing",
  );
});

test("GPU pass summaries omit skipped stages and retain unsupported proof outcomes", () => {
  expect(summarizeGpuStagePass("firefox", "payload-pressure", undefined, false)).toBeUndefined();
  expect(
    summarizeGpuStagePass(
      "firefox",
      "regrant",
      { kind: "unsupported", implementedProofExecuted: false },
      false,
    ),
  ).toEqual({
    engine: "firefox",
    stage: "regrant",
    ok: true,
    available: false,
    kind: "unsupported",
    implementedProofExecuted: false,
    keys: ["implementedProofExecuted", "kind"],
  });
  expect(
    summarizeGpuStagePass("chromium", "regrant", { kind: "regrant", token: "abc", extra: 1 }, true),
  ).toEqual({
    engine: "chromium",
    stage: "regrant",
    ok: true,
    available: true,
    kind: "regrant",
    keys: ["extra", "kind", "token"],
  });
  expect(summarizeGpuStagePass("firefox", "fairness", [{ unsupported: true }], false)).toEqual({
    engine: "firefox",
    stage: "fairness",
    ok: true,
    available: false,
    count: 1,
  });
});
