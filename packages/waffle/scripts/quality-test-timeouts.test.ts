import { expect, test } from "bun:test";
import { Launchers, added, findings, parseBaseline } from "./quality-test-timeouts.ts";

const header = 'import { expect, setDefaultTimeout, test } from "bun:test";\n';
const capsImport = 'import { SUBPROCESS_TEST_MS, testCap } from "./subprocess-caps.ts";\n';
const spawning = 'test("spawns", async () => { await Bun.spawn(["true"]).exited; });\n';

/** Findings for `tests/case.test.ts`, with any helper modules the case imports. */
function check(source: string, helpers: Record<string, string> = {}): string[] {
  const files = new Map(Object.entries({ ...helpers, "tests/case.test.ts": source }));
  return findings(new Launchers((path) => files.get(path)), "tests/case.test.ts");
}

test("a file cap from the shared caps covers every start", () => {
  expect(
    check(header + capsImport + "setDefaultTimeout(SUBPROCESS_TEST_MS);\n" + spawning),
  ).toEqual([]);
  expect(check(header + capsImport + "setDefaultTimeout(testCap(2));\n" + spawning)).toEqual([]);
});

test("a commented-out cap is no cap", () => {
  const source = header + capsImport + "// setDefaultTimeout(SUBPROCESS_TEST_MS);\n" + spawning;
  expect(check(source)).toEqual([`test "spawns" starts children under Bun's default; add a cap`]);
});

test("a cap at or below Bun's 5 s default is rejected", () => {
  expect(check(header + "setDefaultTimeout(5000);\n" + spawning)).toEqual([
    "the file cap is 5000 ms, not above Bun's 5000 ms default",
    `test "spawns" starts children under Bun's default; add a cap`,
  ]);
  const perTest = header + 'test("spawns", () => Bun.spawnSync(["true"]), 5_000);\n';
  expect(check(perTest)).toEqual([
    `test "spawns"'s cap is 5000 ms, not above Bun's 5000 ms default`,
  ]);
});

test("a cap the check cannot follow is reported, not trusted", () => {
  const source =
    header + 'test("spawns", () => Bun.spawnSync(["true"]), Number(process.env.CAP));\n';
  expect(check(source)).toEqual([`test "spawns"'s cap is not a constant this check can follow`]);
});

test("per-test caps cover a file whose only starting test carries one", () => {
  // As page-runner/reporter.test.ts does: a 60 s test cap around its child, no file cap.
  const source =
    header +
    "const childCapMs = 30_000;\n" +
    'test("pure", () => expect(1).toBe(1));\n' +
    'test("spawns", async () => { await Bun.spawn(["true"]).exited; }, 2 * childCapMs);\n';
  expect(check(source)).toEqual([]);
});

test("aliased child_process, spaced new Worker and Bun.$ start children", () => {
  const aliased =
    header +
    'import { spawn as run } from "node:child_process";\n' +
    'test("runs", () => { run("true"); });\n';
  expect(check(aliased)).toHaveLength(1);
  expect(check(header + 'test("worker", () => { new Worker (url); });\n')).toHaveLength(1);
  expect(check(header + 'test("shell", async () => { await Bun.$`true`; });\n')).toHaveLength(1);
});

test("a local function named spawn starts nothing", () => {
  // As worker-client-finish's guest rows do.
  const source =
    header + "function spawn(row: number) { return row; }\n" + 'test("rows", () => spawn(1));\n';
  expect(check(source)).toEqual([]);
});

test("launchers are followed through helper modules and re-exports", () => {
  const helpers = {
    "testing/page-runner/playwright-driver.ts":
      'import { chromium } from "playwright";\n' +
      "export class PlaywrightDriver { launch() { return chromium.launch(); } }\n",
    "testing/page-runner/suite-host.ts":
      "export function runPageSuite(driver: unknown) { return driver; }\n",
    "testing/page-runner/consumer.ts": 'export { runPageSuite } from "./suite-host.js";\n',
  };
  const suite =
    header +
    'import { runPageSuite } from "../testing/page-runner/consumer.js";\n' +
    'import { PlaywrightDriver } from "../testing/page-runner/playwright-driver.js";\n' +
    'test("suite", () => runPageSuite(new PlaywrightDriver()));\n';
  expect(check(suite, helpers)).toEqual([
    `test "suite" starts children under Bun's default; add a cap`,
  ]);
  const pure =
    header +
    'import { runPageSuite } from "../testing/page-runner/consumer.js";\n' +
    'test("suite", () => runPageSuite(undefined));\n';
  expect(check(pure, helpers)).toEqual([]);
});

test("a start outside any test needs the file cap", () => {
  const source =
    'import { beforeAll, expect, test } from "bun:test";\n' +
    'beforeAll(async () => { await Bun.spawn(["true"]).exited; });\n' +
    'test("pure", () => expect(1).toBe(1));\n';
  expect(check(source)).toEqual([
    "code outside a test starts children; add setDefaultTimeout from subprocess-caps",
  ]);
});

test("the allowlist only shrinks and every entry carries one reason line", () => {
  expect(added({ a: "r", b: "r" }, { a: "r" })).toEqual(["b"]);
  expect(added({ a: "r" }, { a: "r", b: "r" })).toEqual([]);
  expect(() => parseBaseline({ version: 1, files: { a: "" } }, "baseline")).toThrow();
  expect(() => parseBaseline({ version: 1, files: { a: "two\nlines" } }, "baseline")).toThrow();
  expect(() => parseBaseline({ version: 2, files: {} }, "baseline")).toThrow();
  expect(parseBaseline({ version: 1, files: { a: "why" } }, "baseline")).toEqual({ a: "why" });
});
