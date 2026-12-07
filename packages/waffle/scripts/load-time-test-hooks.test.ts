import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTimeTestHooks } from "./load-time-test-hooks.ts";

const dir = "packages/waffle/tests/virtual-hooks";

/** Findings for virtual modules under `dir`, keyed by file name. */
function findings(files: Record<string, string>): string[] {
  const sources = new Map(
    Object.entries(files).map(([name, source]) => [`${dir}/${name}`, source]),
  );
  return loadTimeTestHooks({ sources })
    .map((finding) => finding.replace(`${dir}/`, ""))
    .toSorted();
}

test("rejects runtime lifecycle hook imports, aliases, namespaces, re-exports and dynamic loads in helpers", () => {
  expect(
    findings({
      "direct.ts": `import { afterEach, expect } from "bun:test";
export const ok = [afterEach, expect];`,
      "aliased.ts": `import { beforeEach as setup, afterAll as teardown } from "bun:test";
export const hooks = [setup, teardown];`,
      "namespace.ts": `import * as bunTest from "bun:test";
export const all = bunTest;`,
      "default.ts": `import bunTest from "bun:test";
export const def = bunTest;`,
      "named-default.ts": `import { default as bunTest } from "bun:test";
export const namedDef = bunTest;`,
      "reexport-named.ts": `export { beforeAll as before } from "bun:test";`,
      "reexport-default.ts": `export { default as bunTest } from "bun:test";`,
      "reexport-star.ts": `export * from "bun:test";`,
      "reexport-ns.ts": `export * as bt from "bun:test";`,
      "escaped-hex.ts": `import { afterEach } from "bun\\x3atest";
export const hex = afterEach;`,
      "escaped-unicode.ts": `import { beforeEach } from "\\u0062un:test";
export const uni = beforeEach;`,
      "dynamic.ts": `export const load = () => import("bun:test");`,
      "req.ts": `export const load = () => require("bun:test");`,
      "import-equals.ts": `import bt = require("bun:test");
export const ref = bt;`,
    }),
  ).toEqual([
    "aliased.ts:1",
    "aliased.ts:1",
    "default.ts:1",
    "direct.ts:1",
    "dynamic.ts:1",
    "escaped-hex.ts:1",
    "escaped-unicode.ts:1",
    "import-equals.ts:1",
    "named-default.ts:1",
    "namespace.ts:1",
    "reexport-default.ts:1",
    "reexport-named.ts:1",
    "reexport-ns.ts:1",
    "reexport-star.ts:1",
    "req.ts:1",
  ]);
});

test("allows non-lifecycle bun:test imports and type-only hook imports in helpers", () => {
  expect(
    findings({
      "helper.ts": `import { expect, mock, spyOn, type afterEach } from "bun:test";
import type { beforeAll, beforeEach, afterAll } from "bun:test";
export type Hooks = [typeof beforeAll, typeof beforeEach, typeof afterAll];
export function fixture(register: typeof afterEach) {
  register(() => {});
  return { expect, mock, spyOn };
}`,
      "reexport-types.ts": `export type { afterEach } from "bun:test";
export { expect, type beforeEach } from "bun:test";`,
      "stored-callback.ts": `import type { afterEach } from "bun:test";
const saved: (() => void)[] = [];
export function keep(fn: () => void) {
  saved.push(fn);
}
export function install(register: typeof afterEach) {
  saved.forEach((fn) => register(fn));
}`,
    }),
  ).toEqual([]);
});

test("allows test files, direct test entries and the test-stall preload", () => {
  const hookSource = `import { afterEach, beforeEach } from "bun:test";
afterEach(() => {});
beforeEach(() => {});`;
  const sources = new Map([
    ["packages/waffle/tests/example.test.ts", hookSource],
    ["packages/waffle/tests/example.spec.ts", hookSource],
    ["packages/gh/tests/program-runtime.ts", hookSource],
    ["packages/waffle/tooling/test-stall/progress-preload.ts", hookSource],
  ]);
  expect(loadTimeTestHooks({ sources })).toEqual([]);
});

test("passing afterEach from each test file runs shared fixture cleanup in every test file", () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-hook-boundary-"));
  try {
    const helper = join(scratch, "fixture.ts");
    const first = join(scratch, "first.test.ts");
    const second = join(scratch, "second.test.ts");
    writeFileSync(
      helper,
      `import type { afterEach } from "bun:test";
let cleanups = 0;
export function countCleanups() {
  return cleanups;
}
export function useFixture(register: typeof afterEach) {
  register(() => {
    cleanups++;
  });
}
`,
    );
    const body = `import { afterAll, afterEach, expect, test } from "bun:test";
import { countCleanups, useFixture } from "./fixture.ts";
const before = countCleanups();
useFixture(afterEach);
test("runs once", () => {
  expect(true).toBe(true);
});
afterAll(() => {
  expect(countCleanups()).toBe(before + 1);
});
`;
    writeFileSync(first, body);
    writeFileSync(second, body);
    const result = Bun.spawnSync([process.execPath, "test", first, second], {
      cwd: scratch,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
