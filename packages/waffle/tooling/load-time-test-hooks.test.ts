import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { loadTimeTestHooks } from "./load-time-test-hooks.ts";

const repository = resolve(import.meta.dir, "../../..");
const dir = "packages/waffle/tests/virtual-hooks";

/** Findings for virtual modules under `dir`, keyed by file name. */
function findings(files: Record<string, string>): string[] {
  const sources = new Map(
    Object.entries(files).map(([name, source]) => [`${dir}/${name}`, source]),
  );
  return loadTimeTestHooks({ repository, sources })
    .map((finding) => finding.replace(`${dir}/`, "").replaceAll(`${dir}/`, ""))
    .toSorted();
}

test("rejects a hook a helper registers as it loads, imported directly or by namespace", () => {
  expect(
    findings({
      "direct.ts": `import { afterEach as after } from "bun:test";
after(() => {});
if (process.env.X) after(() => {});`,
      "namespace.ts": `import * as bunTest from "bun:test";
bunTest.beforeEach(() => {});`,
    }),
  ).toEqual([
    "direct.ts:2 (as direct.ts loads)",
    "direct.ts:3 (as direct.ts loads)",
    "namespace.ts:2 (as namespace.ts loads)",
  ]);
});

test("follows a hook re-exported under another name", () => {
  expect(
    findings({
      "hooks.ts": `export { afterEach as hook } from "bun:test";`,
      "helper.ts": `import { hook } from "./hooks.ts";
hook(() => {});`,
    }),
  ).toEqual(["helper.ts:2 (as helper.ts loads)"]);
});

test("follows functions the module calls as it loads, in this module and others", () => {
  expect(
    findings({
      "register.ts": `import { afterEach } from "bun:test";
function register() {
  afterEach(() => {});
}
register();`,
      "iife.ts": `import { afterAll } from "bun:test";
(() => {
  afterAll(() => {});
})();`,
      "callback.ts": `import { beforeAll } from "bun:test";
[0].forEach(() => beforeAll(() => {}));`,
      "harness.ts": `import { afterEach } from "bun:test";
export const harness = () => afterEach(() => {});`,
      "caller.ts": `import { harness } from "./harness.ts";
harness();`,
    }),
  ).toEqual([
    "callback.ts:2 (as callback.ts loads)",
    "harness.ts:2 (as caller.ts loads)",
    "iife.ts:3 (as iife.ts loads)",
    "register.ts:3 (as register.ts loads)",
  ]);
});

test("allows hooks registered by a function test files call, shadowing locals and test entries", () => {
  expect(
    findings({
      "harness.ts": `import { afterEach } from "bun:test";
export function harness() {
  afterEach(() => {});
}
export const peer = () => afterEach(() => {});
const stored = { register: () => afterEach(() => {}) };
export { stored };`,
      "shadow.ts": `import { afterEach as runHook } from "bun:test";
{
  const runHook = (run: () => void) => run();
  runHook(() => {});
}`,
      "entry.ts": `import { afterEach, test } from "bun:test";
afterEach(() => {});
test("runs", () => {});`,
    }),
  ).toEqual([]);
});

test("allows the test-stall preload, which Bun loads once per process", () => {
  const sources = new Map([
    [
      "packages/waffle/tooling/test-stall/progress-preload.ts",
      `import { afterEach } from "bun:test";
afterEach(() => {});`,
    ],
  ]);
  expect(loadTimeTestHooks({ repository, sources })).toEqual([]);
});
