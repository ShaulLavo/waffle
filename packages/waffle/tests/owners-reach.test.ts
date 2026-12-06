import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import productionKnipConfig, {
  buildProductionKnipConfig,
} from "../tooling/owners/knip-production.ts";
import { packageRoot } from "../tooling/owners/map.ts";
import {
  analyzeReachability,
  formatReachReport,
  type ReachReport,
} from "../tooling/owners/reach.ts";

function writeFixtureFiles(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(root, relPath);
    mkdirSync(join(fullPath, ".."), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }
}

function createSyntheticPackage(): { root: string; manifestPath: string } {
  const root = mkdtempSync(
    join(process.env.WAFFLE_SCRATCH_ROOT ?? tmpdir(), "waffle-owners-reach-"),
  );
  writeFixtureFiles(root, {
    "package.json": JSON.stringify(
      {
        name: "synthetic-reach-fixture",
        type: "module",
        exports: {
          ".": {
            types: "./index.ts",
            bun: "./index.ts",
            node: "./dist/index.js",
            default: "./index.ts",
          },
          "./tooling": {
            types: "./tooling/cli.ts",
            bun: "./tooling/cli.ts",
          },
        },
      },
      null,
      2,
    ),
    "index.ts": [
      'import { usedFn, type UsedType } from "./core/live.ts";',
      "export function boot(input: UsedType): number {",
      '  void new Worker(new URL("./browser/bg-worker.ts", import.meta.url), { type: "module" });',
      "  return usedFn(input);",
      "}",
    ].join("\n"),
    "browser/bg-worker.ts": ["function startBg(): void {}", "startBg();"].join("\n"),
    "core/live.ts": [
      'import type { SharedLiveType } from "./live-types.ts";',
      "export interface UsedType { readonly value: number; readonly tag?: SharedLiveType }",
      "export type TestOnlyType = { readonly flag: boolean };",
      "export type UnusedType = { readonly neverUsed: string };",
      "export class LiveService {",
      "  liveMethod(): number { return 1; }",
      "  testOnlyMethod(): number { return this.testOnlyHelper(); }",
      "  private testOnlyHelper(): number { return 2; }",
      "  unusedMethod(): number { return 3; }",
      "}",
      "export function usedFn(input: UsedType): number {",
      "  const service = new LiveService();",
      "  return input.value + service.liveMethod();",
      "}",
      "export function testOnlyFn(service: LiveService, flag: TestOnlyType): number {",
      "  return flag.flag ? service.testOnlyMethod() : 0;",
      "}",
      "export function unreferencedFn(): number { return 42; }",
    ].join("\n"),
    "core/orphan.ts": ["export function orphanFn(): number { return 99; }"].join("\n"),
    "core/live-types.ts": ["export type SharedLiveType = string;"].join("\n"),
    "core/pure-types.ts": ["export interface PureType { readonly id: string }"].join("\n"),
    "tooling/cli.ts": [
      'import { unreferencedFn } from "../core/live.ts";',
      "export function runTool(): number { return unreferencedFn(); }",
    ].join("\n"),
    "tests/live.test.ts": [
      'import { LiveService, testOnlyFn, type TestOnlyType } from "../core/live.ts";',
      "const svc = new LiveService();",
      "const cfg: TestOnlyType = { flag: true };",
      "void testOnlyFn(svc, cfg);",
    ].join("\n"),
  });
  return { root, manifestPath: join(root, "package.json") };
}

describe("production reachability discovery reports", () => {
  test(
    "knip-production config derives runtime exports and Worker entries dynamically and runs cleanly",
    () => {
      const entries = productionKnipConfig.entry;
      expect(entries).toContain("index.ts!");
      expect(entries).toContain("browser/opfs-io-worker.ts!");
      expect(entries).toContain("browser/worker/support.ts!");
      expect(entries).toContain("browser/fs-worker.ts!");
      expect(entries.some((entry) => entry.startsWith("tests/"))).toBe(false);
      expect(entries.some((entry) => entry.startsWith("tooling/"))).toBe(false);

      const ignore = productionKnipConfig.ignore;
      expect(ignore).toContain("tests/**");
      expect(ignore).toContain("tooling/**");
      expect(ignore).toContain("scripts/**");

      const { root, manifestPath } = createSyntheticPackage();
      try {
        const synthetic = buildProductionKnipConfig(manifestPath);
        expect(synthetic.entry).toEqual(["browser/bg-worker.ts!", "index.ts!"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }

      const output = execFileSync(process.execPath, ["run", "report:unused:production"], {
        cwd: packageRoot,
        encoding: "utf8",
      });
      expect(output).toMatch(/Unused (files|exports|exported types)/);
      expect(output).not.toContain("tests/");
      expect(output).not.toContain("tooling/");
    },
    { timeout: 30_000 },
  );

  test(
    "reach.ts classifies reachable/unreachable files and live/test-only/unreferenced declarations",
    () => {
      const { root, manifestPath } = createSyntheticPackage();
      try {
        const report = analyzeReachability({ manifestPath });
        expect(report.exportRoots).toEqual(["index.ts"]);
        expect(report.workerEntries).toEqual(["browser/bg-worker.ts"]);
        expect(report.unreachableFiles).toEqual(["core/orphan.ts", "core/pure-types.ts"]);

        const testOnlyNames = report.testOnly.map((item) => item.name);
        expect(testOnlyNames).toContain("testOnlyFn");
        expect(testOnlyNames).toContain("TestOnlyType");
        expect(testOnlyNames).toContain("LiveService.testOnlyMethod");
        expect(testOnlyNames).toContain("LiveService.testOnlyHelper");
        expect(testOnlyNames).not.toContain("usedFn");
        expect(testOnlyNames).not.toContain("LiveService.liveMethod");
        expect(testOnlyNames).not.toContain("UsedType");

        const directTestOnly = report.testOnly.find((item) => item.name === "testOnlyFn");
        expect(directTestOnly?.testFiles).toEqual(["tests/live.test.ts"]);

        const transitiveTestOnly = report.testOnly.find(
          (item) => item.name === "LiveService.testOnlyHelper",
        );
        expect(transitiveTestOnly?.transitiveTestOnly).toBe(true);

        const unreferencedNames = report.unreferenced.map((item) => item.name);
        expect(unreferencedNames).toContain("unreferencedFn");
        expect(unreferencedNames).toContain("UnusedType");
        expect(unreferencedNames).toContain("LiveService.unusedMethod");
        expect(unreferencedNames).toContain("orphanFn");
        expect(unreferencedNames).not.toContain("boot");
        expect(unreferencedNames).not.toContain("startBg");
        expect(unreferencedNames).not.toContain("usedFn");

        const summaryText = formatReachReport(report);
        expect(summaryText).toContain("Reachability discovery report");
        expect(summaryText).toContain("core/orphan.ts");
        expect(summaryText).toContain("testOnlyFn");
        expect(summaryText).toContain("unreferencedFn");

        const cliJson = execFileSync(
          process.execPath,
          ["run", "report:reach", "--manifest", manifestPath, "--json"],
          { cwd: packageRoot, encoding: "utf8" },
        );
        const parsed = JSON.parse(cliJson) as ReachReport;
        expect(parsed.unreachableFiles).toEqual(report.unreachableFiles);
        expect(parsed.testOnly.map((item) => item.name)).toEqual(testOnlyNames);
        expect(parsed.unreferenced.map((item) => item.name)).toEqual(unreferencedNames);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    { timeout: 30_000 },
  );

  test(
    "report:reach runs cleanly on the real package with a narrow directory filter",
    () => {
      const stdout = execFileSync(process.execPath, ["run", "report:reach", "group/", "--json"], {
        cwd: packageRoot,
        encoding: "utf8",
      });
      const report = JSON.parse(stdout) as ReachReport;
      expect(report.filters).toEqual(["group/"]);
      expect(report.exportRoots).toContain("index.ts");
      expect(report.workerEntries).toContain("browser/opfs-io-worker.ts");
      expect(report.summary.productionFiles).toBeGreaterThan(0);
      expect(report.summary.declarationsChecked).toBeGreaterThan(0);
      expect(report.summary.liveDeclarations).toBeGreaterThan(0);
      expect(
        report.summary.liveDeclarations +
          report.summary.testOnlyDeclarations +
          report.summary.unreferencedDeclarations,
      ).toBe(report.summary.declarationsChecked);
    },
    { timeout: 30_000 },
  );
});
