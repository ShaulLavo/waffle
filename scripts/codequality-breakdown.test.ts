import { expect, test } from "bun:test";
import { classifyPath, summarizeBreakdowns } from "./codequality-breakdown.ts";
import type { FileReport, FunctionReport } from "./codequality-report.ts";

function fn(cognitive: number, cyclomatic = cognitive + 1): FunctionReport {
  return { name: "sample", kind: "function", line: 1, cognitive, cyclomatic };
}

function file(path: string, functions: FunctionReport[] = []): FileReport {
  // File-level totals can include module scope; distributions must use functions only.
  return { path, cognitive: 999, cyclomatic: 999, functions };
}

test("test conventions take precedence over tooling and retain helpers and fixtures", () => {
  for (const path of [
    "scripts/codequality.test.ts",
    "tools/contracts.spec.mts",
    "tools/test-assert.ts",
    "packages/waffle/tests/browser-runner.ts",
    "packages/waffle/tests/fixtures/entry.ts",
    "packages/parser/test/runner.ts",
    "packages/parser/__tests__/runner.ts",
    "packages/parser/fixtures/input.ts",
    "packages/waffle-relay/conformance/meta/ids.ts",
    "packages/waffle-relay/conformance/rows/admission.test.ts",
    "packages/waffle-relay/conformance/lab/run.ts",
    "packages/waffle-relay/server/src/stream_upload_tests.rs",
    "packages/worker/src/worker_test.go",
  ]) {
    expect(classifyPath(path).area).toBe("tests");
  }
});

test("tooling conventions cover build and config files without swallowing application scripts", () => {
  for (const path of [
    "scripts/publish-runtime.ts",
    "tools/program-locales/generate.rs",
    "packages/git/scripts/build.ts",
    "packages/git/tools/metadata.ts",
    "packages/waffle/tooling/quality.ts",
    "packages/waffle/build.ts",
    "packages/waffle/prepare.ts",
    "packages/network/build.rs",
    "packages/waffle/knip.config.ts",
    "site/astro.config.ts",
    "site/scripts/performance.ts",
  ]) {
    expect(classifyPath(path).area).toBe("tooling");
  }
  for (const path of [
    "site/src/scripts/home/session.ts",
    "packages/waffle/testing/filesystem.ts",
    "packages/waffle/testing/page-runner/inspector-stream.ts",
    "packages/waffle/browser/runtime-terminals.ts",
    "packages/waffle/vite.ts",
    "packages/waffle-relay/server/src/config.rs",
    "packages/waffle-relay/src/cli-config.ts",
    "src/latest.ts",
    "src/special.ts",
    "src/contest/runner.ts",
    "src/fixtures-api.ts",
  ]) {
    expect(classifyPath(path).area).toBe("production");
  }
});

test("language classification retains declarations, JS variants, Rust, Go and unknown sources", () => {
  for (const extension of ["ts", "tsx", "mts", "cts", "d.ts"]) {
    expect(classifyPath(`src/entry.${extension}`).language).toBe("TypeScript");
  }
  for (const extension of ["js", "jsx", "mjs", "cjs"]) {
    expect(classifyPath(`src/entry.${extension}`).language).toBe("JavaScript");
  }
  expect(classifyPath("src/lib.rs").language).toBe("Rust");
  expect(classifyPath("src/main.go").language).toBe("Go");
  expect(classifyPath("src/future.language").language).toBe("Other");
});

test("module labels are stable across nesting and normalize analyzer path prefixes", () => {
  const examples = [
    ["./packages/waffle/core/wasi/paths.ts", "packages/waffle/core"],
    ["packages/waffle/browser/net/transport.ts", "packages/waffle/browser"],
    ["packages/waffle/runtime.ts", "packages/waffle"],
    ["packages/waffle-relay/server/src/main.rs", "packages/waffle-relay"],
    ["packages/git/src/refs.ts", "packages/git"],
    ["site/src/scripts/home/session.ts", "site"],
    ["tools/program-locales/generate.rs", "tools"],
    ["scripts/codequality.ts", "scripts"],
    ["src/deep/entry.ts", "src"],
    ["knip.config.ts", "(root)"],
  ] as const;
  for (const [path, module] of examples) expect(classifyPath(path).module).toBe(module);
  expect(classifyPath(".\\packages\\waffle\\tests\\fixture.ts")).toEqual({
    area: "tests",
    language: "TypeScript",
    module: "packages/waffle/tests",
  });
});

test("every file and recursive function is counted once in each independently scored breakdown", () => {
  const nested = fn(2, 3);
  nested.children = [{ ...fn(7, 4), children: [fn(11, 5)] }];
  const files = [
    file("packages/waffle/core/entry.ts", [nested, fn(0, 1)]),
    file("packages/waffle/core/types.d.ts"),
    file("tools/release.ts", [fn(3, 2)]),
    file("packages/waffle-relay/server/src/tests.rs", [fn(9, 8)]),
    file("packages/worker/src/main.go", [fn(4, 6)]),
    file("site/src/entry.js", [fn(1, 2)]),
    file("extra/source.unknown", [fn(5, 3)]),
  ];
  const original = JSON.stringify(files);
  const result = summarizeBreakdowns({ files });
  for (const groups of [result.areas, result.languages, result.modules]) {
    expect(groups.reduce((sum, group) => sum + group.fileCount, 0)).toBe(7);
    expect(groups.reduce((sum, group) => sum + group.functionCount, 0)).toBe(9);
    expect(groups.map((group) => group.label)).toEqual(groups.map((group) => group.label).sort());
  }
  expect(result.areas).toEqual([
    {
      label: "production",
      fileCount: 5,
      functionCount: 7,
      cognitive: { max: 11, p95: 11 },
      cyclomatic: { max: 6, p95: 6 },
    },
    {
      label: "tests",
      fileCount: 1,
      functionCount: 1,
      cognitive: { max: 9, p95: 9 },
      cyclomatic: { max: 8, p95: 8 },
    },
    {
      label: "tooling",
      fileCount: 1,
      functionCount: 1,
      cognitive: { max: 3, p95: 3 },
      cyclomatic: { max: 2, p95: 2 },
    },
  ]);
  expect(result.modules.find((group) => group.label === "packages/waffle/core")).toEqual({
    label: "packages/waffle/core",
    fileCount: 2,
    functionCount: 4,
    cognitive: { max: 11, p95: 11 },
    cyclomatic: { max: 5, p95: 5 },
  });
  expect(result.languages.find((group) => group.label === "TypeScript")).toEqual({
    label: "TypeScript",
    fileCount: 3,
    functionCount: 5,
    cognitive: { max: 11, p95: 11 },
    cyclomatic: { max: 5, p95: 5 },
  });
  expect(summarizeBreakdowns({ files: files.toReversed() })).toEqual(result);
  expect(JSON.stringify(files)).toBe(original);
});

test("P95 uses the nearest rank within each group, independently for both metrics", () => {
  const functions = Array.from({ length: 20 }, (_, index) => fn(index + 1, 40 - index));
  const result = summarizeBreakdowns({
    files: [file("src/main.ts", functions), file("tools/probe.rs", [fn(1000, 2000)])],
  });
  expect(result.areas[0]?.cognitive).toEqual({ max: 20, p95: 19 });
  expect(result.areas[0]?.cyclomatic).toEqual({ max: 40, p95: 39 });
  expect(result.languages.find((group) => group.label === "Rust")?.cognitive).toEqual({
    max: 1000,
    p95: 1000,
  });
  expect(result.modules.find((group) => group.label === "src")?.cognitive).toEqual({
    max: 20,
    p95: 19,
  });
});

test("type-only groups remain visible with zero functions and empty input has no groups", () => {
  const result = summarizeBreakdowns({ files: [file("packages/types/index.d.ts")] });
  for (const groups of [result.areas, result.languages, result.modules]) {
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      fileCount: 1,
      functionCount: 0,
      cognitive: { max: 0, p95: 0 },
      cyclomatic: { max: 0, p95: 0 },
    });
  }
  expect(summarizeBreakdowns({ files: [] })).toEqual({ areas: [], languages: [], modules: [] });
});
