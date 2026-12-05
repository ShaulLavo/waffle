import { expect, test } from "bun:test";
import { added, parseBaseline, stale, startsChildren, uncapped } from "./quality-test-timeouts.ts";

const spawns = 'const child = Bun.spawn(["true"]);';
const capped = `setDefaultTimeout(SUBPROCESS_TEST_MS);\n${spawns}`;

test("direct starts are subprocesses, Workers and owned commands, not regex exec", () => {
  for (const source of [
    spawns,
    "spawnSync(process.execPath, [])",
    'execFileSync("git", [])',
    "new Worker(url)",
    "await startOwned(command, options).result",
    "await runOwned(command, {})",
  ])
    expect(startsChildren(source)).toBe(true);
  expect(startsChildren("/x/.exec(text); new WorkerPipeHost({})")).toBe(false);
});

test("a starter without a file-level timeout fails unless allowlisted", () => {
  const sources = new Map([
    ["tests/bare.test.ts", spawns],
    ["tests/capped.test.ts", capped],
    ["tests/pure.test.ts", "expect(1).toBe(1);"],
  ]);
  expect(uncapped(sources, {})).toEqual(["tests/bare.test.ts"]);
  expect(uncapped(sources, { "tests/bare.test.ts": "reason" })).toEqual([]);
});

test("entries for capped, pure or missing files are stale", () => {
  const sources = new Map([
    ["tests/capped.test.ts", capped],
    ["tests/pure.test.ts", "expect(1).toBe(1);"],
    ["tests/bare.test.ts", spawns],
  ]);
  const allowed = {
    "tests/capped.test.ts": "r",
    "tests/pure.test.ts": "r",
    "tests/gone.test.ts": "r",
    "tests/bare.test.ts": "r",
  };
  expect(stale(sources, allowed)).toEqual([
    "tests/capped.test.ts",
    "tests/pure.test.ts",
    "tests/gone.test.ts",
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
