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

test("follows a hook through local aliases", () => {
  expect(
    findings({
      "alias.ts": `import { afterEach } from "bun:test";
const register = afterEach;
const again = (register);
register(() => {});
again(() => {});`,
      "exported.ts": `import { beforeEach } from "bun:test";
export const hook = beforeEach;`,
      "importer.ts": `import { hook } from "./exported.ts";
hook(() => {});`,
    }),
  ).toEqual([
    "alias.ts:4 (as alias.ts loads)",
    "alias.ts:5 (as alias.ts loads)",
    "importer.ts:2 (as importer.ts loads)",
  ]);
});

test("a callback a local function only returns or stores does not run as the module loads", () => {
  expect(
    findings({
      "defer.ts": `import { afterEach } from "bun:test";
const defer = (fn: () => void) => fn;
const saved: (() => void)[] = [];
function keep(fn: () => void) {
  saved.push;
  const later = fn;
  return later;
}
export const install = defer(() => afterEach(() => {}));
export const kept = keep(() => afterEach(() => {}));`,
      "calls.ts": `import { afterEach } from "bun:test";
const now = (fn: () => void) => fn();
function relay(fn: () => void) {
  now(fn);
}
now(() => afterEach(() => {}));
relay(() => afterEach(() => {}));`,
    }),
  ).toEqual(["calls.ts:6 (as calls.ts loads)", "calls.ts:7 (as calls.ts loads)"]);
});

test("a callback handed to a callee the checker cannot name still runs", () => {
  expect(
    findings({
      "computed.ts": `import { afterEach } from "bun:test";
const pick = () => (fn: () => void) => fn();
pick()(() => afterEach(() => {}));`,
    }),
  ).toEqual(["computed.ts:3 (as computed.ts loads)"]);
});

test("follows a named callback and a callee's local alias of its parameter", () => {
  expect(
    findings({
      "named.ts": `import { afterEach } from "bun:test";
const now = (fn: () => void) => fn();
const register = () => afterEach(() => {});
now(register);`,
      "foreign.ts": `import { beforeEach } from "bun:test";
function register() {
  beforeEach(() => {});
}
[0].forEach(register);`,
      "relayed.ts": `import { afterAll } from "bun:test";
const now = (fn: () => void) => {
  const run = fn;
  run();
};
now(() => afterAll(() => {}));`,
    }),
  ).toEqual([
    "foreign.ts:3 (as foreign.ts loads)",
    "named.ts:3 (as named.ts loads)",
    "relayed.ts:6 (as relayed.ts loads)",
  ]);
});

test("a closure the callee returns runs later; one it invokes runs now", () => {
  expect(
    findings({
      "returned.ts": `import { afterEach } from "bun:test";
const defer = (fn: () => void) => () => fn();
export const install = defer(() => afterEach(() => {}));`,
      "invoked.ts": `import { afterEach } from "bun:test";
const soon = (fn: () => void) => (() => fn())();
soon(() => afterEach(() => {}));`,
    }),
  ).toEqual(["invoked.ts:3 (as invoked.ts loads)"]);
});

test("a callback run at load that names no function is reported, not trusted", () => {
  expect(
    findings({
      "opaque.ts": `import { afterEach } from "bun:test";
const now = (fn: () => void) => fn();
const handlers = [() => afterEach(() => {})];
now(handlers[0]!);
export const later = (fn: () => void) => now(fn);`,
    }),
  ).toEqual([
    "opaque.ts:4 (as opaque.ts loads, a callback this check cannot resolve; pass a named or inline function)",
  ]);
});
