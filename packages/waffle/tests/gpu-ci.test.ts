import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { OWNED_CLEANUP_MS } from "../scripts/owned-command.ts";
import { GPU_FIXTURE_INPUTS } from "../tooling/build-gpu-fixture.ts";
import { SubprocessBudget } from "./owned-subprocess.ts";
const workflow = readFileSync(
  new URL("../../../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
const parallelJobIndex = workflow.indexOf("\n  browser-parallel:\n");
const browserJobIndex = workflow.indexOf("\n  browser-webkit:\n");
const relayServerIndex = workflow.indexOf("\n  relay-server:\n");
const parallelJob = workflow.slice(parallelJobIndex, browserJobIndex);
const browserIndex = workflow.indexOf("Resolve the Playwright browser cache key", browserJobIndex);
const producer = workflow.slice(browserJobIndex, browserIndex);
const consumer = workflow.slice(browserIndex, relayServerIndex);
test("the producer restores the pinned SDK even when every compiled fixture cache hits", () => {
  const steps = producer.split(/(?=      - )/);
  const sdk = steps.find((step) => step.includes("id: sdk"));
  const install = steps.find((step) => step.includes("name: Install pinned wasi-sdk 34"));
  expect(sdk).toBeDefined();
  expect(sdk).toContain("need_browser_wasi_sdk == 'true'");
  // The SDK digest is pinned once in the workflow env; the cache key and the check read it.
  expect(workflow).toContain(
    "\n  WASI_SDK_SHA256: b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4\n",
  );
  expect(sdk).toContain("wasi-sdk-34-${{ env.WASI_SDK_SHA256 }}");
  expect(install).toContain('"$WASI_SDK_SHA256" wasi-sdk.tar.gz | sha256sum --check --status');
  expect(install).toContain("steps.sdk.outputs.cache-hit != 'true'");
  expect(install).not.toContain("steps.fixtures");
  expect(install).not.toContain("steps.gpu-fixture");
});
test("GPU source freshness covers schema, generated C layouts and the handwritten fixture", () => {
  for (const input of [
    "triangle.c",
    "scene.c",
    "scene_encode.h",
    "async.c",
    "async_encode.h",
    "async-expected.json",
    "webgpu.h",
    "gpu_fixture.h",
    "gpu_encode.h",
    "waffle_gpu_stream.h",
    "webgpu.yml",
    "stream.json",
    "tables.ts",
    "browser/gpu/codec.ts",
    "browser/gpu/metadata.ts",
    "browser/display/generated/graphics-layout.ts",
    "gpu-stream*.ts",
    "build-gpu-fixture.ts",
  ])
    expect(producer).toContain(input);
  expect(
    (
      producer.match(
        /run: bun packages\/waffle\/tooling\/build-gpu-fixture.ts "\$RUNNER_TEMP\/gpu-fixture"/g,
      ) ?? []
    ).length,
  ).toBe(1);
  expect(producer).toContain('build-gpu-fixture.ts --verify "$RUNNER_TEMP/gpu-fixture"');
});
test("browser steps consume the verified producer fixture without recompiling", () => {
  expect(consumer).toContain("GPU_FIXTURE_DIR: ${{ runner.temp }}/gpu-fixture");
  expect(consumer).not.toContain("build-gpu-fixture.ts");
  const parallelConsumer = parallelJob.slice(
    parallelJob.indexOf("Resolve the Playwright browser cache key"),
  );
  expect(parallelConsumer).toContain("GPU_FIXTURE_DIR: ${{ runner.temp }}/gpu-fixture");
  expect(parallelConsumer).not.toContain("build-gpu-fixture.ts");
  const producerKey = producer.match(/key: [^\n]*gpu-fixture-sdk34[^\n]*/)?.[0];
  const parallelKey = parallelJob.match(/key: [^\n]*gpu-fixture-sdk34[^\n]*/)?.[0];
  expect(parallelKey).toBe(producerKey);
  const parallelGpuStep = parallelJob
    .split(/(?=      - )/)
    .find((step) => step.includes("id: gpu-fixture"));
  expect(parallelGpuStep).toContain("actions/cache/restore@v4");
  expect(parallelJob).toContain('build-gpu-fixture.ts --verify "$RUNNER_TEMP/gpu-fixture"');
  const suites = readFileSync(new URL("../scripts/test-browser.ts", import.meta.url), "utf8");
  expect(suites).toContain('"tests/gpu-browser-runner.ts"');
});

test("GPU cache inputs match the fixture receipt and all generator freshness inputs and outputs", () => {
  const generator = readFileSync(new URL("../tooling/gpu-stream.ts", import.meta.url), "utf8");
  const fixed = generator.match(/const fixedInputs = \[([\s\S]*?)\n\];/)?.[1];
  const outputs = generator.match(/const outputs:[\s\S]*?= \[([\s\S]*?)\n\];/)?.[1];
  if (!fixed || !outputs) throw new Error("GPU fixture or generator inventory missing");
  const expected = Array.from(
    new Set(
      GPU_FIXTURE_INPUTS.concat(
        Array.from((fixed + outputs).matchAll(/"([^"]+)"/g), (match) => match[1]!),
      ).map((path) => `packages/waffle/${path}`),
    ),
  );
  const key = producer.match(/key: [^\n]*gpu-fixture-sdk34[^\n]*/)?.[0];
  if (!key) throw new Error("GPU fixture cache key missing");
  const patterns = Array.from(key.matchAll(/'([^']+)'/g), (match) => match[1]!);
  const inputs = patterns.flatMap((pattern) =>
    Array.from(
      new Bun.Glob(pattern).scanSync({
        cwd: resolve(import.meta.dir, "../../.."),
        onlyFiles: true,
      }),
    ),
  );
  expect(expected.length).toBeGreaterThan(0);
  expect(inputs.sort()).toEqual(expected.sort());
});

test("the producer runs only the compiled fixture suites with its verified artifact", () => {
  const step = producer
    .split(/(?=      - )/)
    .find((entry) => entry.includes("bun test packages/waffle/tests/gpu-fixture.test.ts"));
  expect(step).toBeDefined();
  expect(step).toContain("GPU_FIXTURE_DIR: ${{ runner.temp }}/gpu-fixture");
  expect(step).toContain("--test-name-pattern");
  expect(step).toContain("compiled Preview 1 C fixture");
  expect(step).toContain("compiled C completion handling");
  expect(step).toContain("bounded frame-mode wire controls");
  expect(step).toContain("gpu-scene-fixture.test.ts");
  expect(step).toContain("compiled textured depth scene");
  expect(step).toContain("gpu-fairness-fixture.test.ts");
  expect(step).toContain("compiled fairness fixture");
  expect(step).toContain("gpu-fixture-closed.test.ts");
  expect(step).toContain("compiled C closed replies during waits");
  expect(step).toContain("gpu-async-fixture.test.ts");
  expect(step).toContain("real compiled C decoder under protocol controls, not native acceptance");
  expect(step).toContain("--reporter=junit");
  expect(step).toContain("assert");
  expect(step).toContain("skipped");
  expect(step).not.toContain("WASI_SDK_PATH");
  expect(producer.indexOf("build-gpu-fixture.ts --verify")).toBeLessThan(producer.indexOf(step!));
});

// The report guards start python3 18 and 7 times: two 90 s shares, 20 s per start.
const budget = new SubprocessBudget("gpu-ci.test.ts", 200_000);

/** Run a report guard against one XML document; resolves to python3's exit code. */
function reportGuard(
  run: SubprocessBudget,
  code: string,
  report: string,
  wrap: (xml: string) => string,
) {
  return async (xml: string): Promise<number> => {
    writeFileSync(report, wrap(xml));
    return (await run.run(["python3", "-c", code, report], { limitMs: 20_000 })).exitCode;
  };
}

async function checkRequiredSuite(
  check: (xml: string) => Promise<number>,
  passing: string,
  name: string,
  count: number,
): Promise<void> {
  const suite = `<testsuite name="${name}">${"<testcase/>".repeat(count)}</testsuite>`;
  expect(passing).toContain(suite);
  expect(await check(passing.replace(suite, ""))).not.toBe(0);
  expect(await check(passing.replace(suite, `<testsuite name="${name}"/>`))).not.toBe(0);
  expect(await check(passing.replace(suite, suite.replace("<testcase/>", "")))).not.toBe(0);
  for (const tag of ["skipped", "failure", "error"])
    expect(
      await check(
        passing.replace(suite, suite.replace("<testcase/>", `<testcase><${tag}/></testcase>`)),
      ),
    ).not.toBe(0);
}

test("compiled-suite report guard rejects missing, empty, filtered or failed assertions", async () => {
  const step = producer
    .split(/(?=      - )/)
    .find((entry) => entry.includes("bun test packages/waffle/tests/gpu-fixture.test.ts"));
  const python = step?.match(/<<'PYTHON'\n([\s\S]*?)\n\s*PYTHON/)?.[1];
  if (!python) throw new Error("Compiled GPU report guard missing");
  const code = python
    .split("\n")
    .map((line) => line.replace(/^ {10}/, ""))
    .join("\n");
  const suites = [
    "compiled Preview 1 C fixture",
    "compiled C completion handling, not GPU acceptance",
    "bounded frame-mode wire controls, not native GPU acceptance",
    "compiled textured depth scene, protocol assertions",
    "compiled fairness fixture, protocol and deterministic scheduling",
    "real compiled C decoder under protocol controls, not native acceptance",
    "compiled C closed replies during waits",
  ];
  const counts = [31, 1, 1, 1, 1, 20, 84];
  const passing = suites
    .map(
      (name, index) =>
        `<testsuite name="${name}">${"<testcase/>".repeat(counts[index] ?? 1)}</testsuite>`,
    )
    .join("");
  const root = mkdtempSync(join(tmpdir(), "gpu-ci-report-"));
  const report = join(root, "report.xml");
  const check = reportGuard(
    budget.child("compiled-suite guard", 90_000),
    code,
    report,
    (xml) => `<testsuites>${xml}</testsuites>`,
  );
  try {
    expect(await check(passing + "<testcase><skipped/></testcase>")).toBe(0);
    expect(await check(passing.replace(/<testsuite[^>]*>[\s\S]*?<\/testsuite>/, ""))).not.toBe(0);
    expect(await check(passing.replace("<testcase/>", ""))).not.toBe(0);
    for (const tag of ["skipped", "failure", "error"])
      expect(
        await check(passing.replace("<testcase/>", `<testcase><${tag}/></testcase>`)),
      ).not.toBe(0);
    for (const [index, count] of [
      [5, 20],
      [6, 84],
    ] satisfies [number, number][]) {
      await checkRequiredSuite(check, passing, suites[index]!, count);
    }
  } finally {
    await budget.removeScratch(root);
  }
}, 105_000);

test("the GPU producer installs pinned generator tools before a cache-miss build", () => {
  const installation = producer.indexOf("run: bun install --frozen-lockfile --ignore-scripts");
  const build = producer.indexOf("name: Build the compiled GPU guest once");
  expect(installation).toBeGreaterThan(producer.indexOf("Verify exact-input network artifact"));
  expect(installation).toBeLessThan(build);
  const precedingStep = producer
    .slice(0, installation)
    .split(/(?=      - )/)
    .at(-1);
  expect(precedingStep).toBeDefined();
  expect(precedingStep).not.toContain("if:");
  expect(producer.slice(0, installation)).toContain("path: ~/.bun/install/cache");
});

const sourceName = "wasm32 C whole-map sentinel normalizes before widening against pinned header";
test("the SDK source sentinel executes once in the producer regardless of fixture cache hits", () => {
  const step = producer
    .split(/(?=      - )/)
    .find((entry) => entry.includes("gpu-async-stream.test.ts"));
  expect(step).toBeDefined();
  expect(step).toContain("libc_or_browser == 'true'");
  expect(step).not.toContain("cache-hit");
  expect(step).toContain("WASI_SDK_PATH: ${{ runner.temp }}/wasi-sdk-34.0-x86_64-linux");
  expect(step).toContain(`--test-name-pattern '^${sourceName}$'`);
  expect(step).toContain("--reporter=junit");
  expect(producer.split("bun test packages/waffle/tests/gpu-async-stream.test.ts")).toHaveLength(2);
  expect(consumer).not.toContain("gpu-async-stream.test.ts");
  expect(producer.indexOf("id: sdk")).toBeLessThan(producer.indexOf(step!));
});

test("the source sentinel JUnit guard rejects missing, duplicate, skipped or failed controls", async () => {
  const step = producer
    .split(/(?=      - )/)
    .find((entry) => entry.includes("gpu-async-stream.test.ts"));
  const python = step?.match(/<<'PYTHON'\n([\s\S]*?)\n\s*PYTHON/)?.[1];
  if (!python) throw new Error("Source sentinel report guard missing");
  const code = python
    .split("\n")
    .map((line) => line.replace(/^ {10}/, ""))
    .join("\n");
  const root = mkdtempSync(join(tmpdir(), "gpu-source-report-"));
  const report = join(root, "report.xml");
  const check = reportGuard(
    budget.child("source sentinel guard", 90_000),
    code,
    report,
    (xml) => `<testsuites><testsuite>${xml}</testsuite></testsuites>`,
  );
  try {
    const passing = `<testcase name="${sourceName}"/>`;
    expect(await check(passing)).toBe(0);
    expect(await check("")).not.toBe(0);
    expect(await check(passing + passing)).not.toBe(0);
    expect(await check('<testcase name="unrelated"/>')).not.toBe(0);
    for (const tag of ["skipped", "failure", "error"])
      expect(await check(`<testcase name="${sourceName}"><${tag}/></testcase>`)).not.toBe(0);
  } finally {
    await budget.removeScratch(root);
  }
}, 105_000);

test("a report guard that never completes fails instead of passing as a rejection", async () => {
  const root = mkdtempSync(join(tmpdir(), "gpu-ci-hung-guard-"));
  // Its own budget: the deadline it provokes would otherwise spend the file's.
  const probe = new SubprocessBudget("hung guard", OWNED_CLEANUP_MS + 2000);
  const check = reportGuard(
    probe,
    "import time\ntime.sleep(2999)",
    join(root, "report.xml"),
    (xml) => xml,
  );
  try {
    await expect(check("<testsuites/>")).rejects.toThrow("did not complete");
  } finally {
    await probe.removeScratch(root);
  }
}, 30_000);

/** Package-relative paths of the relative imports reachable from `entry`, `entry` included. */
function importClosure(entry: string): Set<string> {
  const root = resolve(import.meta.dir, "..");
  const seen = new Set<string>();
  const pending = [entry];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    if (seen.has(path)) continue;
    seen.add(path);
    if (!path.endsWith(".ts")) continue;
    const source = readFileSync(join(root, path), "utf8");
    for (const match of source.matchAll(/\bfrom\s+"(\.[^"]+)"/g)) {
      const target = join(dirname(path), match[1]!.replace(/\.js$/, ".ts"));
      if (existsSync(join(root, target))) pending.push(target);
    }
  }
  return seen;
}
test("the compiled fixture receipt covers every module the fixture build imports", () => {
  const closure = importClosure("tooling/build-gpu-fixture.ts");
  expect(closure.has("browser/gpu/wire-names.ts")).toBe(true);
  expect(Array.from(closure).filter((path) => !GPU_FIXTURE_INPUTS.includes(path))).toEqual([]);
});
