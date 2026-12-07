import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { retireCommandGroup } from "../scripts/owned-command.ts";
import productionKnipConfig, {
  buildProductionKnipConfig,
  runProductionKnip,
} from "../tooling/owners/knip-production.ts";
import { packageRoot, productionFiles } from "../tooling/owners/map.ts";
import {
  analyzeReachability,
  formatReachReport,
  type ReachReport,
} from "../tooling/owners/reach.ts";
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts";

/** Full-package Knip and TypeScript reachability CLIs contend for CPU under parallel test runs. */
const CLI_ANALYSIS_LIMIT_MS = 110_000;
const SINGLE_ANALYSIS_CAP_MS = testCap(1, CLI_ANALYSIS_LIMIT_MS);
const DOUBLE_ANALYSIS_CAP_MS = testCap(2, CLI_ANALYSIS_LIMIT_MS);
const KNIP_FIXTURE_CAP_MS = testCap(1, 2 * CLI_ANALYSIS_LIMIT_MS + CHILD_LIMIT_MS);
const KNIP_SIGNAL_WAIT_MS = 45_000;
const KNIP_SIGNAL_CAP_MS = testCap(2, KNIP_SIGNAL_WAIT_MS + 15_000);

async function withTempFixture<T>(
  files: Record<string, string>,
  run: (root: string, manifestPath: string) => Promise<T> | T,
): Promise<T> {
  const root = mkdtempSync(
    join(process.env.WAFFLE_SCRATCH_ROOT ?? tmpdir(), "waffle-owners-reach-"),
  );
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(root, relPath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, "utf8");
    }
    return await run(root, join(root, "package.json"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function syntheticReachFiles(): Record<string, string> {
  return {
    "package.json": JSON.stringify(
      {
        name: "synthetic-reach-fixture",
        type: "module",
        exports: {
          ".": {
            types: "./core/types-only.ts",
            default: "./index.ts",
            bun: "./core/shadowed.ts",
          },
          "./anon": {
            types: "./core/anon.ts",
            bun: "./core/anon.ts",
          },
          "./tooling": { bun: "./tooling/cli.ts" },
          "./scripts": { bun: "./scripts/run.ts" },
          "./tests": { bun: "./tests/entry.ts" },
        },
      },
      null,
      2,
    ),
    "index.ts": [
      'import "./core/side-effect.ts";',
      'import "./core/default-alias.ts";',
      'import "./core/default-write.ts";',
      'import { Duo, dispatchGenericReceiver, dispatchReceiver, usedFn, type UsedType } from "./core/live.ts";',
      'import { liveGroupFn, onlyDead } from "./group/helpers.ts";',
      "export function boot(input: UsedType): number {",
      `  void new Worker(new ${"URL"}("./browser/bg-worker.ts", import.meta.url), { type: "module" });`,
      "  return usedFn(input) + Duo.used() + liveGroupFn() + dispatchReceiver() + dispatchGenericReceiver().length;",
      "}",
      "function deadFacade(): number {",
      "  return onlyDead();",
      "}",
      "void (false && deadFacade());",
    ].join("\n"),
    "browser/bg-worker.ts": ["function startBg(): void {}", "startBg();"].join("\n"),
    "core/side-effect.ts": [
      "function installsDefault(): number { return 1; }",
      "function installsNamed(): number { return 2; }",
      "export const namedEffect = installsNamed();",
      "export default installsDefault();",
    ].join("\n"),
    "core/default-alias.ts": [
      "function bareDefaultAlias(): number { return 3; }",
      "export default bareDefaultAlias;",
    ].join("\n"),
    "core/default-write.ts": [
      "let defaultCurrent = 1;",
      "const defaultIncrement = 2;",
      "export default (defaultCurrent += defaultIncrement);",
    ].join("\n"),
    "core/live-types.ts": "export type SharedLiveType = string;\n",
    "core/live.ts": [
      'import type { SharedLiveType } from "./live-types.ts";',
      "export interface UsedType { readonly value: number; readonly tag?: SharedLiveType }",
      "export type TestOnlyType = { readonly flag: boolean };",
      "export type UnusedType = { readonly neverUsed: string };",
      "export interface OverloadOnlyType { readonly tag: string }",
      "interface Receiver { read(): number; accept?(): number }",
      "class BaseReceiver implements Receiver { read(): number { return 1; } }",
      "class ChildReceiver extends BaseReceiver {",
      "  override read(): number { return 2; }",
      "  accept(): number { return 3; }",
      "  unusedChildMethod(): number { return 4; }",
      "}",
      "function callReceiver(receiver: Receiver): number {",
      "  return receiver.read() + (receiver.accept?.() ?? 0);",
      "}",
      "export function dispatchReceiver(): number { return callReceiver(new ChildReceiver()); }",
      "interface GenericReceiver<T> { read(): T; accept?(): T }",
      "class GenericBase<T> implements GenericReceiver<T> {",
      "  constructor(protected readonly val: T) {}",
      "  read(): T { return this.val; }",
      "}",
      "class MidReceiver<T> extends GenericBase<T> {}",
      "class GenericChild extends MidReceiver<string> {",
      "  override read(): string { return this.val; }",
      "  accept(): string { return this.val; }",
      "  unusedGenericChildMethod(): string { return this.val; }",
      "}",
      "function callGenericReceiver(receiver: GenericReceiver<string>): string {",
      "  return receiver.read() + (receiver.accept?.() ?? '');",
      "}",
      "export function dispatchGenericReceiver(): string { return callGenericReceiver(new GenericChild('ok')); }",
      "function installEffect(): number { return 7; }",
      "export const effect = installEffect();",
      "function aliasTarget(): number { return 8; }",
      "export const deadAlias = aliasTarget;",
      "function initStaticField(): number { return 9; }",
      "function runStaticBlock(): void {}",
      "class UnusedStatic {",
      "  static readonly tok = initStaticField();",
      "  static { runStaticBlock(); }",
      "}",
      "export class Duo { static used() { return 1; } used() { return 2; } }",
      "export function deadOverloaded(arg: OverloadOnlyType): void;",
      "export function deadOverloaded(arg: number): void;",
      "export function deadOverloaded(arg: OverloadOnlyType | number): void { void arg; }",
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
    "core/anon.ts": [
      "export default class {",
      "  livePublic(): number { return 1; }",
      "  private unusedPrivate(): number { return 2; }",
      "}",
    ].join("\n"),
    "core/test-facade.ts": [
      'import { onlyTest } from "../group/helpers.ts";',
      "export function testFacade(): number { return onlyTest(); }",
    ].join("\n"),
    "group/helpers.ts": [
      "export function liveGroupFn(): number { return 1; }",
      "export function onlyDead(): number { return 2; }",
      "export function onlyTest(): number { return 3; }",
    ].join("\n"),
    "core/orphan.ts": "export function orphanFn(): number { return 99; }\n",
    "core/shadowed.ts": "export function shadowedFn(): number { return 10; }\n",
    "core/types-only.ts": "export interface TypesOnlyExport { readonly a: number }\n",
    "core/tool-only.ts": "export function toolOnlyFn(): number { return 11; }\n",
    "core/script-only.ts": "export function scriptOnlyFn(): number { return 12; }\n",
    "core/test-only.ts": "export function testEntryOnlyFn(): number { return 13; }\n",
    "tooling/cli.ts": [
      'import { toolOnlyFn } from "../core/tool-only.ts";',
      'import { unreferencedFn } from "../core/live.ts";',
      "export function runTool(): number { return toolOnlyFn() + unreferencedFn(); }",
    ].join("\n"),
    "scripts/run.ts": [
      'import { scriptOnlyFn } from "../core/script-only.ts";',
      "export function runScript(): number { return scriptOnlyFn(); }",
    ].join("\n"),
    "tests/entry.ts": [
      'import { testEntryOnlyFn } from "../core/test-only.ts";',
      "void testEntryOnlyFn();",
    ].join("\n"),
    "tests/live.test.ts": [
      'import { LiveService, testOnlyFn, type TestOnlyType } from "../core/live.ts";',
      'import { testFacade } from "../core/test-facade.ts";',
      "const svc = new LiveService();",
      "const cfg: TestOnlyType = { flag: true };",
      "void testOnlyFn(svc, cfg);",
      "void testFacade();",
    ].join("\n"),
  };
}

interface KnipJsonReport {
  readonly issues: readonly {
    readonly file: string;
    readonly files: readonly { readonly name: string }[];
  }[];
}

function knipUnusedFiles(report: KnipJsonReport): string[] {
  const unused: string[] = [];
  for (const issue of report.issues) {
    for (const item of issue.files) unused.push(item.name);
  }
  return unused;
}

async function assertKnipFixture(root: string, manifestPath: string): Promise<void> {
  const synthetic = buildProductionKnipConfig(manifestPath);
  expect(synthetic.entry).toEqual(["browser/bg-worker.ts!", "core/anon.ts!", "index.ts!"]);

  const jsonOutput = await runProductionKnip({
    manifestPath,
    extraArgs: ["--reporter", "json"],
    signal: AbortSignal.timeout(CLI_ANALYSIS_LIMIT_MS),
  });
  const unusedFiles = knipUnusedFiles(JSON.parse(jsonOutput) as KnipJsonReport);
  expect(unusedFiles).toContain("core/orphan.ts");
  expect(unusedFiles).toContain("core/shadowed.ts");
  expect(unusedFiles).toContain("core/types-only.ts");
  expect(unusedFiles).toContain("core/tool-only.ts");
  expect(unusedFiles).toContain("core/script-only.ts");
  expect(unusedFiles).toContain("core/test-only.ts");
  expect(unusedFiles).not.toContain("index.ts");
  expect(unusedFiles).not.toContain("core/live.ts");
  expect(unusedFiles).not.toContain("browser/bg-worker.ts");

  const livePath = join(root, "core/live.ts");
  const beforeLive = readFileSync(livePath, "utf8");
  await expect(runProductionKnip({ manifestPath, extraArgs: ["--fix"] })).rejects.toThrow(
    /disallowed or mutating option/,
  );
  await expect(
    runProductionKnip({ manifestPath, extraArgs: ["--allow-remove-files"] }),
  ).rejects.toThrow(/disallowed or mutating option/);
  await expect(
    runProductionKnip({ manifestPath, extraArgs: ["--reporter", "./custom.ts"] }),
  ).rejects.toThrow(/disallowed reporter/);
  await expect(
    runProductionKnip({ manifestPath, extraArgs: ["--reporter=./custom.ts"] }),
  ).rejects.toThrow(/disallowed reporter/);

  const cliFix = Bun.spawnSync(
    [process.execPath, "run", "report:unused:production", "--manifest", manifestPath, "--fix"],
    { cwd: packageRoot, stdout: "pipe", stderr: "pipe", timeout: CHILD_LIMIT_MS },
  );
  expect(cliFix.exitCode).not.toBe(0);
  expect(cliFix.stderr.toString()).toContain("disallowed or mutating option");
  expect(readFileSync(livePath, "utf8")).toBe(beforeLive);
}

function assertReachFixture(manifestPath: string): void {
  const full = analyzeReachability({ manifestPath });
  expect(full.exportRoots).toEqual(["core/anon.ts", "index.ts"]);
  expect(full.workerEntries).toEqual(["browser/bg-worker.ts"]);
  expect(full.unreachableFiles).toContain("core/orphan.ts");
  expect(full.unreachableFiles).toContain("core/shadowed.ts");
  expect(full.unreachableFiles).toContain("core/types-only.ts");
  expect(full.unreachableFiles).not.toContain("core/live-types.ts");
  expect(full.unreachableFiles).not.toContain("browser/bg-worker.ts");

  const testOnlyNames = full.testOnly.map((item) => item.name);
  expect(testOnlyNames).toContain("testOnlyFn");
  expect(testOnlyNames).toContain("TestOnlyType");
  expect(testOnlyNames).toContain("LiveService.testOnlyMethod");
  expect(testOnlyNames).toContain("LiveService.testOnlyHelper");
  expect(testOnlyNames).toContain("testFacade");
  expect(testOnlyNames).toContain("onlyTest");
  expect(testOnlyNames).not.toContain("usedFn");
  expect(testOnlyNames).not.toContain("LiveService.liveMethod");
  expect(testOnlyNames).not.toContain("UsedType");

  const directTestOnly = full.testOnly.find((item) => item.name === "testOnlyFn");
  expect(directTestOnly?.testFiles).toEqual(["tests/live.test.ts"]);

  const transitiveTestOnly = full.testOnly.find((item) => item.name === "onlyTest");
  expect(transitiveTestOnly?.transitiveTestOnly).toBe(true);

  const unreferencedNames = full.unreferenced.map((item) => item.name);
  expect(unreferencedNames).toContain("unreferencedFn");
  expect(unreferencedNames).toContain("UnusedType");
  expect(unreferencedNames).toContain("LiveService.unusedMethod");
  expect(unreferencedNames).toContain("orphanFn");
  expect(unreferencedNames).toContain("onlyDead");
  // Eager module, static and default-export call initializers keep callees live
  expect(unreferencedNames).toContain("effect");
  expect(unreferencedNames).not.toContain("installEffect");
  expect(unreferencedNames).toContain("deadAlias");
  expect(unreferencedNames).toContain("aliasTarget");
  expect(unreferencedNames).toContain("UnusedStatic");
  expect(unreferencedNames).not.toContain("initStaticField");
  expect(unreferencedNames).not.toContain("runStaticBlock");
  expect(unreferencedNames).toContain("namedEffect");
  expect(unreferencedNames).not.toContain("installsNamed");
  expect(unreferencedNames).not.toContain("installsDefault");
  expect(unreferencedNames).toContain("bareDefaultAlias");
  expect(unreferencedNames).not.toContain("defaultCurrent");
  expect(unreferencedNames).not.toContain("defaultIncrement");
  // Inherited `implements` interface dispatch keeps overridden and optional interface methods live
  expect(unreferencedNames).not.toContain("ChildReceiver.read");
  expect(unreferencedNames).not.toContain("ChildReceiver.accept");
  expect(unreferencedNames).toContain("ChildReceiver.unusedChildMethod");
  expect(unreferencedNames).not.toContain("GenericChild.read");
  expect(unreferencedNames).not.toContain("GenericChild.accept");
  expect(unreferencedNames).toContain("GenericChild.unusedGenericChildMethod");
  // Same-line static + instance methods, anonymous default class, and overload-only types
  expect(unreferencedNames).toContain("Duo.used");
  expect(unreferencedNames).toContain("default.unusedPrivate");
  expect(unreferencedNames).not.toContain("default.livePublic");
  expect(unreferencedNames).toContain("deadOverloaded");
  expect(unreferencedNames).toContain("OverloadOnlyType");
  expect(unreferencedNames).not.toContain("boot");
  expect(unreferencedNames).not.toContain("startBg");
  expect(unreferencedNames).not.toContain("usedFn");
  expect(unreferencedNames).not.toContain("liveGroupFn");

  const summaryText = formatReachReport(full);
  expect(summaryText).toContain("Reachability discovery report");
  expect(summaryText).toContain("core/orphan.ts");
  expect(summaryText).toContain("testOnlyFn");
  expect(summaryText).toContain("unreferencedFn");

  const fullCli = JSON.parse(
    execFileSync(process.execPath, ["run", "report:reach", "--manifest", manifestPath, "--json"], {
      cwd: packageRoot,
      encoding: "utf8",
      timeout: CLI_ANALYSIS_LIMIT_MS,
    }),
  ) as ReachReport;
  const filteredCli = JSON.parse(
    execFileSync(
      process.execPath,
      ["run", "report:reach", "--manifest", manifestPath, "group/", "--json"],
      { cwd: packageRoot, encoding: "utf8", timeout: CLI_ANALYSIS_LIMIT_MS },
    ),
  ) as ReachReport;
  expect(filteredCli.unreachableFiles).toEqual(
    fullCli.unreachableFiles.filter((file) => file.startsWith("group/")),
  );
  expect(filteredCli.testOnly).toEqual(
    fullCli.testOnly.filter((item) => item.file.startsWith("group/")),
  );
  expect(filteredCli.unreferenced).toEqual(
    fullCli.unreferenced.filter((item) => item.file.startsWith("group/")),
  );
  expect(filteredCli.testOnly.map((item) => item.name)).toEqual(["onlyTest"]);
  expect(filteredCli.unreferenced.map((item) => item.name)).toEqual(["onlyDead"]);
}

function findStagedDir(scratchRoot: string): string | undefined {
  return readdirSync(scratchRoot).find((name) => name.startsWith("waffle-knip-prod-"));
}

function readProcessCmdline(pid: string): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "latin1").replaceAll("\0", " ");
  } catch {
    return "";
  }
}

function findLiveKnipPid(scratchRoot: string): number | undefined {
  if (process.platform === "linux") {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const cmdline = readProcessCmdline(entry);
      if (cmdline.includes(scratchRoot) && cmdline.includes("knip.production.json")) {
        return Number(entry);
      }
    }
    return undefined;
  }
  const output = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  for (const line of output.split("\n")) {
    if (!line.includes(scratchRoot) || !line.includes("knip.production.json")) continue;
    const pid = Number(line.trim().split(/\s+/, 1)[0]);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return undefined;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil<T>(
  probe: () => T | undefined,
  exited: Promise<number>,
  timeoutMs: number,
): Promise<T | undefined> {
  let done = false;
  void exited.then(() => {
    done = true;
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !done) {
    const hit = probe();
    if (hit !== undefined) return hit;
    await Bun.sleep(5);
  }
  return undefined;
}

function spawnUnownedKnipCli(scratchRoot: string): Bun.Subprocess {
  const env: NodeJS.ProcessEnv = { ...process.env, WAFFLE_SCRATCH_ROOT: scratchRoot };
  delete env.WAFFLE_OWNED_COMMAND;
  return Bun.spawn([process.execPath, "run", "report:unused:production"], {
    cwd: packageRoot,
    detached: true,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function assertInterruptedKnipCleansStage(signal: "SIGINT" | "SIGTERM"): Promise<void> {
  const scratchRoot = mkdtempSync(
    join(process.env.WAFFLE_SCRATCH_ROOT ?? tmpdir(), "waffle-knip-sig-"),
  );
  const child = spawnUnownedKnipCli(scratchRoot);
  let knipPid: number | undefined;
  try {
    if (signal === "SIGTERM") {
      knipPid = await waitUntil(
        () => findLiveKnipPid(scratchRoot),
        child.exited,
        KNIP_SIGNAL_WAIT_MS,
      );
      expect(knipPid).toBeDefined();
      expect(pidAlive(knipPid!)).toBe(true);
    } else {
      const staged = await waitUntil(
        () => findStagedDir(scratchRoot),
        child.exited,
        KNIP_SIGNAL_WAIT_MS,
      );
      expect(staged).toBeDefined();
    }
    child.kill(signal);
    const settled = await Promise.race([
      child.exited.then(() => "exited" as const),
      Bun.sleep(15_000).then(() => "timeout" as const),
    ]);
    expect(settled).toBe("exited");
    expect(child.signalCode).toBe(signal);
    if (knipPid !== undefined) expect(pidAlive(knipPid)).toBe(false);
    const remaining = readdirSync(scratchRoot).filter((name) =>
      name.startsWith("waffle-knip-prod-"),
    );
    expect(remaining).toEqual([]);
  } finally {
    await retireCommandGroup(child.pid);
    const liveKnip = knipPid ?? findLiveKnipPid(scratchRoot);
    if (liveKnip !== undefined) await retireCommandGroup(liveKnip);
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

describe("production reachability discovery reports", () => {
  test(
    "knip-production constrains Knip to resolved roots, rejects mutating flags and runs cleanly",
    async () => {
      const entries = productionKnipConfig.entry;
      expect(entries).toContain("index.ts!");
      expect(entries).toContain("browser/opfs-io-worker.ts!");
      expect(entries).toContain("browser/worker/support.ts!");
      expect(entries).toContain("browser/fs-worker.ts!");
      expect(entries.some((entry) => entry.startsWith("tests/"))).toBe(false);
      expect(entries.some((entry) => entry.startsWith("tooling/"))).toBe(false);

      await withTempFixture(syntheticReachFiles(), (root, manifestPath) =>
        assertKnipFixture(root, manifestPath),
      );

      const realOutput = execFileSync(process.execPath, ["run", "report:unused:production"], {
        cwd: packageRoot,
        encoding: "utf8",
        timeout: CLI_ANALYSIS_LIMIT_MS,
      });
      expect(realOutput).toMatch(/Unused (files|exports|exported types)/);
      expect(realOutput).not.toContain("tests/");
      expect(realOutput).not.toContain("tooling/");
    },
    { timeout: KNIP_FIXTURE_CAP_MS },
  );

  test(
    "knip-production removes its staged directory on SIGTERM and SIGINT",
    async () => {
      await assertInterruptedKnipCleansStage("SIGTERM");
      await assertInterruptedKnipCleansStage("SIGINT");
    },
    { timeout: KNIP_SIGNAL_CAP_MS },
  );

  test(
    "reach.ts classifies files, initializers, heritage implements, overloads, defaults and preserves liveness under filters",
    async () => {
      const files = syntheticReachFiles();
      files["index.ts"] = files["index.ts"]!.replace("\nvoid (false && deadFacade());", "");

      await withTempFixture(files, (_root, manifestPath) => assertReachFixture(manifestPath));
    },
    { timeout: DOUBLE_ANALYSIS_CAP_MS },
  );

  test("productionFiles keeps production target subdirectories and prunes only generated roots", async () => {
    await withTempFixture(
      {
        "group/target/transport.ts": "export const transport = 1;\n",
        "network/target/debug/generated.ts": "export const generated = 1;\n",
        "dist/index.ts": "export const built = 1;\n",
      },
      (root) => {
        const files = productionFiles(root);
        expect(files).toContain("group/target/transport.ts");
        expect(files).not.toContain("network/target/debug/generated.ts");
        expect(files).not.toContain("dist/index.ts");
      },
    );
  });

  test(
    "report:reach runs cleanly on the real package and tracks inherited interface dispatch",
    () => {
      const stdout = execFileSync(
        process.execPath,
        ["run", "report:reach", "group/", "browser/preview1-socket.ts", "--json"],
        { cwd: packageRoot, encoding: "utf8", timeout: CLI_ANALYSIS_LIMIT_MS },
      );
      const report = JSON.parse(stdout) as ReachReport;
      expect(report.filters).toEqual(["group/", "browser/preview1-socket.ts"]);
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
      expect(report.unreferenced.map((item) => item.name)).not.toContain("ListenerStream.accept");
    },
    { timeout: SINGLE_ANALYSIS_CAP_MS },
  );
});
