import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { drainGlobalWorkerRestores } from "./helpers/global-worker.js";
import {
  onAbandonedTest,
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);
useGlobalWorkerRestore(afterEach);

const testWorkerHelperUrl = new URL("./helpers/test-worker.ts", import.meta.url).href;
const globalWorkerHelperUrl = new URL("./helpers/global-worker.ts", import.meta.url).href;

class FakeWorkerA {}
class FakeWorkerB {}
class FakeWorkerC {}

/**
 * The child's environment with forced color removed. Under `FORCE_COLOR` Bun prints `✗`
 * instead of `(fail)` even into a pipe, and `NO_COLOR` alone does not override it.
 */
function plainOutputEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1" };
  delete env.FORCE_COLOR;
  return env;
}

/**
 * Runs one Bun test file in a child with plain output. Bun prints `(pass)` lines only outside
 * agent shells (`CLAUDECODE`, `AI_AGENT` and similar hide them), so callers identify the
 * passing test by the pass/fail counts and the absence of its `(fail)` line, never by a
 * `(pass)` line.
 */
async function runTempBunTest(source: string): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "waffle-worker-restore-"));
  const file = join(dir, "case.test.ts");
  await writeFile(file, source, "utf8");
  const child = Bun.spawn([process.execPath, "test", file], {
    env: plainOutputEnv(),
    stdout: "pipe",
    stderr: "pipe",
    timeout: CHILD_LIMIT_MS,
    killSignal: "SIGKILL",
  });
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    child.kill();
    await child.exited;
    await rm(dir, { recursive: true, force: true });
  }
}

async function runBunEval(script: string): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const child = Bun.spawn([process.execPath, "--eval", script], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: CHILD_LIMIT_MS,
    killSignal: "SIGKILL",
  });
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    child.kill();
    await child.exited;
  }
}

test("after an abandoned swap on timeout, the next test gets the real Worker and stale restore is a no-op", async () => {
  const result = await runTempBunTest(`
import { afterEach, expect, test } from "bun:test";
import {
  onAbandonedTest,
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from ${JSON.stringify(testWorkerHelperUrl)};

useGlobalWorkerRestore(afterEach);

class FakeA {}
class FakeB {}
let staleRestore: (() => void) | undefined;
let finallyRan = false;
const events: string[] = [];

test("times out without running finally", async () => {
  staleRestore = swapGlobalWorker(FakeA);
  onAbandonedTest(() => {
    events.push("abandoned-cleanup");
  });
  expect(globalThis.Worker).toBe(FakeA as unknown as typeof Worker);
  try {
    await new Promise(() => {});
  } finally {
    finallyRan = true;
  }
}, 50);

test("recovers real Worker and ignores stale restore", () => {
  expect(finallyRan).toBe(false);
  expect(globalThis.Worker).toBe(realGlobalWorker);
  expect(events).toEqual(["abandoned-cleanup"]);
  const restoreB = swapGlobalWorker(FakeB);
  try {
    expect(globalThis.Worker).toBe(FakeB as unknown as typeof Worker);
    staleRestore?.();
    expect(globalThis.Worker).toBe(FakeB as unknown as typeof Worker);
  } finally {
    restoreB();
  }
  expect(globalThis.Worker).toBe(realGlobalWorker);
});
`);
  const combined = `${result.stdout}\n${result.stderr}`;
  expect(result.exitCode).toBe(1);
  expect(combined).toContain("timed out after 50ms");
  expect(combined).toContain("(fail) times out without running finally");
  expect(combined).not.toContain("(fail) recovers real Worker and ignores stale restore");
  expect(combined).toContain("1 pass");
  expect(combined).toContain("1 fail");
});

test("after an abandoned defineProperty swap, the next test gets the real writable Worker", async () => {
  const result = await runTempBunTest(`
import { afterEach, expect, test } from "bun:test";
import {
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from ${JSON.stringify(testWorkerHelperUrl)};

useGlobalWorkerRestore(afterEach);

class FakeDefined {}

test("leaves defineProperty swap installed", () => {
  swapGlobalWorker(FakeDefined, { defineProperty: true });
  expect(globalThis.Worker).toBe(FakeDefined as unknown as typeof Worker);
  expect(Object.getOwnPropertyDescriptor(globalThis, "Worker")?.configurable).toBe(true);
});

test("starts from real writable Worker", () => {
  expect(globalThis.Worker).toBe(realGlobalWorker);
  expect(Object.getOwnPropertyDescriptor(globalThis, "Worker")?.writable).toBe(true);
});
`);
  expect(result.exitCode).toBe(0);
  expect(`${result.stdout}\n${result.stderr}`).toContain("2 pass");
});

test("nested, sequential, out-of-order and repeated restores keep the real Worker intact", () => {
  const restoreFirst = swapGlobalWorker(FakeWorkerA);
  expect(globalThis.Worker).toBe(FakeWorkerA as unknown as typeof Worker);
  restoreFirst();
  expect(globalThis.Worker).toBe(realGlobalWorker);

  const restoreOuter = swapGlobalWorker(FakeWorkerA, { defineProperty: true });
  const restoreMiddle = swapGlobalWorker(FakeWorkerB);
  const restoreInner = swapGlobalWorker(FakeWorkerC);
  expect(globalThis.Worker).toBe(FakeWorkerC as unknown as typeof Worker);

  // Out-of-order middle restore leaves the innermost replacement active.
  restoreMiddle();
  expect(globalThis.Worker).toBe(FakeWorkerC as unknown as typeof Worker);

  // Restoring innermost reveals outer, not the real Worker yet.
  restoreInner();
  expect(globalThis.Worker).toBe(FakeWorkerA as unknown as typeof Worker);

  // Repeated restores are idempotent and do not disturb outer.
  restoreInner();
  restoreMiddle();
  expect(globalThis.Worker).toBe(FakeWorkerA as unknown as typeof Worker);

  restoreOuter();
  expect(globalThis.Worker).toBe(realGlobalWorker);
  expect(Object.getOwnPropertyDescriptor(globalThis, "Worker")?.writable).toBe(true);
});

test("read-only outer descriptor under an inner swap restores exact descriptor and deletes absent Worker", async () => {
  const result = await runBunEval(`
import assert from "node:assert/strict";
delete globalThis.Worker;
assert.equal("Worker" in globalThis, false);

const { swapGlobalWorker } = await import(${JSON.stringify(globalWorkerHelperUrl)});
class OuterWorker {}
class InnerWorker {}

const restoreOuter = swapGlobalWorker(OuterWorker, { defineProperty: true });
const outerBefore = Object.getOwnPropertyDescriptor(globalThis, "Worker");
assert.equal(outerBefore?.value, OuterWorker);
assert.equal(outerBefore?.writable, false);
assert.equal(outerBefore?.enumerable, false);
assert.equal(outerBefore?.configurable, true);

const restoreInner = swapGlobalWorker(InnerWorker);
const innerDesc = Object.getOwnPropertyDescriptor(globalThis, "Worker");
assert.equal(innerDesc?.value, InnerWorker);
assert.equal(innerDesc?.writable, true);

restoreInner();
const outerAfter = Object.getOwnPropertyDescriptor(globalThis, "Worker");
assert.equal(outerAfter?.value, OuterWorker);
assert.equal(outerAfter?.writable, false);
assert.equal(outerAfter?.enumerable, false);
assert.equal(outerAfter?.configurable, true);

restoreOuter();
assert.equal("Worker" in globalThis, false);
assert.equal(Object.getOwnPropertyDescriptor(globalThis, "Worker"), undefined);
`);
  expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
    exitCode: 0,
    stderr: "",
  });
});

test("abandoned cleanups run in LIFO order, skip disarmed entries and isolate errors", async () => {
  const orderingEvents: string[] = [];
  onAbandonedTest(() => {
    orderingEvents.push("first");
  });
  const disarmSecond = onAbandonedTest(() => {
    orderingEvents.push("disarmed");
  });
  onAbandonedTest(() => {
    orderingEvents.push("throwing");
    throw new Error("expected test cleanup failure");
  });
  onAbandonedTest(async () => {
    await Bun.sleep(1);
    orderingEvents.push("async-last");
  });
  disarmSecond();

  await drainGlobalWorkerRestores();
  expect(orderingEvents).toEqual(["async-last", "throwing", "first"]);
});

test("hung cleanup hits step cap without skipping older callbacks or Worker restoration when setTimeout is spied", async () => {
  const events: string[] = [];
  const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(
    (() => 0) as unknown as typeof setTimeout,
  );
  try {
    swapGlobalWorker(FakeWorkerA);
    onAbandonedTest(() => {
      events.push("older-cleanup");
    });
    onAbandonedTest(async () => {
      events.push("hung-started");
      await new Promise(() => {});
    });

    let caught: unknown;
    try {
      await drainGlobalWorkerRestores(40);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("timed out after 40ms");
    expect(events).toEqual(["hung-started", "older-cleanup"]);
    expect(globalThis.Worker).toBe(realGlobalWorker);
  } finally {
    timerSpy.mockRestore();
  }
});

test("four hung cleanups still finish inside Bun's afterEach timeout and run the oldest cleanup", async () => {
  const result = await runTempBunTest(`
import { afterEach, expect, test } from "bun:test";
import {
  onAbandonedTest,
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from ${JSON.stringify(testWorkerHelperUrl)};

useGlobalWorkerRestore(afterEach);

class FakeFourHung {}
let oldestRan = false;

test("registers oldest cleanup beneath four hung callbacks", () => {
  swapGlobalWorker(FakeFourHung);
  onAbandonedTest(() => {
    oldestRan = true;
  });
  for (let index = 0; index < 4; index++) {
    onAbandonedTest(() => new Promise(() => {}));
  }
});

test("next test observes oldest cleanup and restored real Worker", () => {
  expect(oldestRan).toBe(true);
  expect(globalThis.Worker).toBe(realGlobalWorker);
});
`);
  const combined = `${result.stdout}\n${result.stderr}`;
  expect(result.exitCode).toBe(1);
  expect(combined).toContain("abandoned test cleanup timed out");
  expect(combined).toContain("(fail) registers oldest cleanup beneath four hung callbacks");
  expect(combined).not.toContain(
    "(fail) next test observes oldest cleanup and restored real Worker",
  );
  expect(combined).toContain("1 pass");
  expect(combined).toContain("1 fail");
  expect(combined).not.toContain("timed out after 5000ms");
}, 15_000);

// Audit guard: catches accidental direct mutations of `globalThis.Worker` inside Bun test files
// and in-process shared fixtures, and ensures every test file that swaps `globalThis.Worker`
// directly or via a shared fixture calls `useGlobalWorkerRestore()` as a top-level statement.
// Non-goals: computed strings or obfuscated reflection outside plain assignments, delete,
// Object.defineProperty/defineProperties/assign and Reflect.defineProperty/set/deleteProperty.

type AstNode = Record<string, unknown>;

const testsRoot = import.meta.dir;
const workerOwnerPath = "helpers/global-worker.ts";
const testHelperPath = "helpers/test-worker.ts";
// These browser/subprocess entry modules are imported by test files only for pure constants or
// script paths; their Worker swaps run exclusively in a browser page or standalone child process.
const nonInProcessConstantModules = new Set([
  "c-threads-runtime-browser.ts",
  "fixtures/runtime-stop-control.ts",
  "process-recycling-browser.ts",
]);

function isNode(value: unknown): value is AstNode {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unwrapExpression(node: unknown): unknown {
  let current = node;
  while (isNode(current)) {
    const kind = current.type;
    if (
      kind === "ParenthesizedExpression" ||
      kind === "TSAsExpression" ||
      kind === "TSSatisfiesExpression" ||
      kind === "TSNonNullExpression"
    ) {
      current = current.expression;
      continue;
    }
    break;
  }
  return current;
}

function identifierName(node: unknown): string | undefined {
  const inner = unwrapExpression(node);
  if (!isNode(inner) || inner.type !== "Identifier") return undefined;
  return typeof inner.name === "string" ? inner.name : undefined;
}

function isWorkerPropertyKey(node: unknown, computed: boolean): boolean {
  if (!isNode(node)) return false;
  if (!computed) {
    return (
      (node.type === "Identifier" && node.name === "Worker") ||
      (node.type === "Literal" && node.value === "Worker")
    );
  }
  return node.type === "Literal" && node.value === "Worker";
}

function isGlobalAlias(node: unknown, aliases: ReadonlySet<string>): boolean {
  const target = identifierName(node);
  return target !== undefined && aliases.has(target);
}

function isGlobalWorkerMember(node: unknown, aliases: ReadonlySet<string>): boolean {
  const inner = unwrapExpression(node);
  if (!isNode(inner) || inner.type !== "MemberExpression") return false;
  if (!isGlobalAlias(inner.object, aliases)) return false;
  return isWorkerPropertyKey(inner.property, inner.computed === true);
}

function objectLiteralHasWorkerKey(node: unknown, bags: ReadonlySet<string>): boolean {
  const inner = unwrapExpression(node);
  if (!isNode(inner) || inner.type !== "ObjectExpression" || !Array.isArray(inner.properties)) {
    return false;
  }
  for (const prop of inner.properties) {
    if (!isNode(prop)) continue;
    if (prop.type === "Property" && isWorkerPropertyKey(prop.key, prop.computed === true)) {
      return true;
    }
    if (prop.type === "SpreadElement") {
      const spreadName = identifierName(prop.argument);
      if (spreadName && bags.has(spreadName)) return true;
    }
  }
  return false;
}

function isWorkerObjectBagArg(node: unknown, bags: ReadonlySet<string>): boolean {
  if (objectLiteralHasWorkerKey(node, bags)) return true;
  const name = identifierName(node);
  return name !== undefined && bags.has(name);
}

function staticMemberMethod(callee: unknown): { object: string; method: string } | undefined {
  if (!isNode(callee) || callee.type !== "MemberExpression" || callee.computed) return undefined;
  const object = identifierName(callee.object);
  const method = identifierName(callee.property);
  if (!object || !method) return undefined;
  return { object, method };
}

function isSingleKeyGlobalWorkerCall(
  member: { object: string; method: string },
  args: readonly unknown[],
  aliases: ReadonlySet<string>,
): boolean {
  const isSingleKey =
    (member.object === "Object" && member.method === "defineProperty") ||
    (member.object === "Reflect" &&
      (member.method === "defineProperty" ||
        member.method === "set" ||
        member.method === "deleteProperty"));
  if (!isSingleKey || args.length < 2) return false;
  if (!isGlobalAlias(args[0], aliases)) return false;
  return isNode(args[1]) && args[1].type === "Literal" && args[1].value === "Worker";
}

function isObjectBagGlobalWorkerCall(
  member: { object: string; method: string },
  args: readonly unknown[],
  info: SourceInspection,
): boolean {
  if (member.object !== "Object") return false;
  if (member.method !== "assign" && member.method !== "defineProperties") return false;
  if (args.length < 2 || !isGlobalAlias(args[0], info.globalAliases)) return false;
  for (let index = 1; index < args.length; index++) {
    if (isWorkerObjectBagArg(args[index], info.workerObjectBags)) return true;
  }
  return false;
}

function isGlobalWorkerMutationCall(node: AstNode, info: SourceInspection): boolean {
  if (node.type !== "CallExpression" || !Array.isArray(node.arguments)) return false;
  const member = staticMemberMethod(node.callee);
  if (!member) return false;
  return (
    isSingleKeyGlobalWorkerCall(member, node.arguments, info.globalAliases) ||
    isObjectBagGlobalWorkerCall(member, node.arguments, info)
  );
}

function isTestWorkerSpecifier(specifier: string): boolean {
  return specifier.endsWith("/test-worker.js") || specifier.endsWith("/test-worker.ts");
}

function isHelperSpecifier(specifier: string): boolean {
  return (
    specifier.endsWith("/global-worker.js") ||
    specifier.endsWith("/global-worker.ts") ||
    isTestWorkerSpecifier(specifier)
  );
}

interface SourceInspection {
  directMutation: boolean;
  callsSwap: boolean;
  hasTopLevelUseRestore: boolean;
  readonly valueImports: string[];
  readonly globalAliases: Set<string>;
  readonly swapNames: Set<string>;
  readonly importedRestoreHookNames: Set<string>;
  readonly importedRestoreNamespaces: Set<string>;
  readonly helperNamespaces: Set<string>;
  readonly workerObjectBags: Set<string>;
}

function recordImportBindings(node: AstNode, info: SourceInspection): void {
  if (node.importKind === "type") return;
  if (!isNode(node.source) || typeof node.source.value !== "string") return;
  const specifier = node.source.value;
  info.valueImports.push(specifier);
  if (!isHelperSpecifier(specifier) || !Array.isArray(node.specifiers)) return;
  const isTestWorker = isTestWorkerSpecifier(specifier);
  for (const spec of node.specifiers) {
    if (!isNode(spec)) continue;
    const local = identifierName(spec.local);
    if (!local) continue;
    if (spec.type === "ImportNamespaceSpecifier") {
      info.helperNamespaces.add(local);
      if (isTestWorker) info.importedRestoreNamespaces.add(local);
      continue;
    }
    if (spec.type !== "ImportSpecifier") continue;
    const imported = identifierName(spec.imported);
    if (imported === "swapGlobalWorker") info.swapNames.add(local);
    if (isTestWorker && imported === "useGlobalWorkerRestore") {
      info.importedRestoreHookNames.add(local);
    }
  }
}

function addBinding(set: Set<string>, name: string): boolean {
  if (set.has(name)) return false;
  set.add(name);
  return true;
}

function recordIdentifierBinding(local: string, rhs: unknown, info: SourceInspection): boolean {
  let changed = false;
  if (objectLiteralHasWorkerKey(rhs, info.workerObjectBags)) {
    changed = addBinding(info.workerObjectBags, local) || changed;
  }
  const sourceName = identifierName(rhs);
  if (sourceName) {
    if (info.globalAliases.has(sourceName))
      changed = addBinding(info.globalAliases, local) || changed;
    if (info.swapNames.has(sourceName)) changed = addBinding(info.swapNames, local) || changed;
    if (info.helperNamespaces.has(sourceName)) {
      changed = addBinding(info.helperNamespaces, local) || changed;
    }
    if (info.workerObjectBags.has(sourceName)) {
      changed = addBinding(info.workerObjectBags, local) || changed;
    }
    return changed;
  }
  const member = staticMemberMethod(unwrapExpression(rhs));
  if (!member || !info.helperNamespaces.has(member.object)) return changed;
  if (member.method === "swapGlobalWorker") changed = addBinding(info.swapNames, local) || changed;
  return changed;
}

function recordDestructuredNamespace(
  pattern: AstNode,
  rhs: unknown,
  info: SourceInspection,
): boolean {
  const sourceName = identifierName(rhs);
  if (!sourceName || !info.helperNamespaces.has(sourceName) || !Array.isArray(pattern.properties)) {
    return false;
  }
  let changed = false;
  for (const prop of pattern.properties) {
    if (!isNode(prop) || prop.type !== "Property" || prop.computed) continue;
    const key = identifierName(prop.key);
    const local = identifierName(prop.value);
    if (!key || !local) continue;
    if (key === "swapGlobalWorker") changed = addBinding(info.swapNames, local) || changed;
  }
  return changed;
}

function recordLocalAliases(node: AstNode, info: SourceInspection): boolean {
  if (node.type === "VariableDeclarator") {
    const local = identifierName(node.id);
    if (local) return recordIdentifierBinding(local, node.init, info);
    if (isNode(node.id) && node.id.type === "ObjectPattern") {
      return recordDestructuredNamespace(node.id, node.init, info);
    }
    return false;
  }
  if (node.type !== "AssignmentExpression") return false;
  const target = identifierName(node.left);
  if (!target) return false;
  return recordIdentifierBinding(target, node.right, info);
}

function isHelperFunctionCall(
  node: unknown,
  directNames: ReadonlySet<string>,
  namespaces: ReadonlySet<string>,
  exportedName: string,
): boolean {
  if (!isNode(node) || node.type !== "CallExpression") return false;
  const direct = identifierName(node.callee);
  if (direct && directNames.has(direct)) return true;
  const member = staticMemberMethod(node.callee);
  if (!member) return false;
  return namespaces.has(member.object) && member.method === exportedName;
}

function collectBindingsPass(
  program: AstNode,
  info: SourceInspection,
  recordImports: boolean,
): boolean {
  let changed = false;
  const stack: unknown[] = [program];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index--) stack.push(current[index]);
      continue;
    }
    if (!isNode(current)) continue;
    if (current.type === "ImportDeclaration") {
      if (recordImports) recordImportBindings(current, info);
      continue;
    }
    if (recordLocalAliases(current, info)) changed = true;
    const values = Object.values(current);
    for (let index = values.length - 1; index >= 0; index--) {
      const value = values[index];
      if (isNode(value) || Array.isArray(value)) stack.push(value);
    }
  }
  return changed;
}

function collectBindings(program: AstNode, info: SourceInspection): void {
  let changed = collectBindingsPass(program, info, true);
  while (changed) {
    changed = collectBindingsPass(program, info, false);
  }
}

function hasTopLevelRestoreCall(program: AstNode, info: SourceInspection): boolean {
  if (!Array.isArray(program.body)) return false;
  for (const statement of program.body) {
    if (!isNode(statement) || statement.type !== "ExpressionStatement") continue;
    if (
      isHelperFunctionCall(
        statement.expression,
        info.importedRestoreHookNames,
        info.importedRestoreNamespaces,
        "useGlobalWorkerRestore",
      )
    ) {
      return true;
    }
  }
  return false;
}

function visitNode(node: AstNode, info: SourceInspection, stack: unknown[]): void {
  if (node.type === "ImportDeclaration") return;
  if (node.type === "AssignmentExpression" && isGlobalWorkerMember(node.left, info.globalAliases)) {
    info.directMutation = true;
  }
  if (
    node.type === "UnaryExpression" &&
    node.operator === "delete" &&
    isGlobalWorkerMember(node.argument, info.globalAliases)
  ) {
    info.directMutation = true;
  }
  if (isGlobalWorkerMutationCall(node, info)) {
    info.directMutation = true;
  }
  if (isHelperFunctionCall(node, info.swapNames, info.helperNamespaces, "swapGlobalWorker")) {
    info.callsSwap = true;
  }
  for (const value of Object.values(node)) {
    if (isNode(value) || Array.isArray(value)) stack.push(value);
  }
}

function inspectSource(filename: string, source: string): SourceInspection {
  const parsed = parseSync(filename, source);
  if (parsed.errors.length > 0) {
    throw new Error(`Parse failed for ${filename}: ${parsed.errors[0]?.message}`);
  }
  const info: SourceInspection = {
    directMutation: false,
    callsSwap: false,
    hasTopLevelUseRestore: false,
    valueImports: [],
    globalAliases: new Set(["globalThis"]),
    swapNames: new Set(["swapGlobalWorker"]),
    importedRestoreHookNames: new Set(),
    importedRestoreNamespaces: new Set(),
    helperNamespaces: new Set(),
    workerObjectBags: new Set(),
  };
  const program = parsed.program as unknown as AstNode;
  collectBindings(program, info);
  info.hasTopLevelUseRestore = hasTopLevelRestoreCall(program, info);
  const stack: unknown[] = [program];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    if (!isNode(current)) continue;
    visitNode(current, info, stack);
  }
  return info;
}

const codeExtension = /\.(?:[cm]?[jt]s|tsx)$/;

function resolveLocalTestImport(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.mjs$/, ".ts"),
    `${base}.ts`,
  ];
  for (const candidate of candidates) {
    if (!candidate.startsWith(`${testsRoot}/`)) continue;
    if (!codeExtension.test(candidate)) continue;
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function enqueueLocalImports(
  fromFile: string,
  specifiers: readonly string[],
  queue: string[],
): void {
  for (const specifier of specifiers) {
    const target = resolveLocalTestImport(fromFile, specifier);
    if (!target) continue;
    const targetRel = relative(testsRoot, target);
    if (targetRel === workerOwnerPath || targetRel === testHelperPath) continue;
    queue.push(target);
  }
}

function auditTestFile(
  testFile: string,
  inspectFile: (absPath: string) => SourceInspection,
  directMutationOffenders: Set<string>,
): boolean {
  const visited = new Set<string>();
  const queue = [testFile];
  let reachesSwap = false;

  while (queue.length > 0) {
    const current = queue.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);

    const rel = relative(testsRoot, current);
    if (nonInProcessConstantModules.has(rel)) continue;

    const info = inspectFile(current);
    if (rel !== workerOwnerPath && info.directMutation) directMutationOffenders.add(rel);
    if (info.callsSwap) reachesSwap = true;
    enqueueLocalImports(current, info.valueImports, queue);
  }

  return reachesSwap;
}

test("guard logic flags direct globalThis.Worker mutations, aliases and non-top-level restore hooks", () => {
  const directMutations = [
    "globalThis.Worker = class {} as unknown as typeof Worker;",
    'globalThis["Worker"] = class {} as unknown as typeof Worker;',
    'Object.defineProperty(globalThis, "Worker", { value: class {} });',
    "Object.defineProperties(globalThis, { Worker: { value: class {} } });",
    'Object.defineProperties(globalThis, { ["Worker"]: { value: class {} } });',
    "Object.assign(globalThis, { Worker: class {} });",
    'Object.assign(globalThis, { "Worker": class {} });',
    "delete (globalThis as { Worker?: unknown }).Worker;",
    "delete globalThis.Worker;",
    'delete globalThis["Worker"];',
    'Reflect.deleteProperty(globalThis, "Worker");',
    'Reflect.set(globalThis, "Worker", class {});',
    "const alias = globalThis; alias.Worker = class {} as unknown as typeof Worker;",
    "const alias = globalThis; Object.assign(alias, { Worker: class {} });",
    "const props = { Worker: class {} }; Object.assign(globalThis, props);",
    "const props = { Worker: { value: class {} } }; Object.defineProperties(globalThis, props);",
    "const base = { Worker: class {} }; const copy = { ...base }; Object.assign(globalThis, copy);",
    "const alias = globalThis; delete alias.Worker;",
    "const first = globalThis; const second = first; second.Worker = class {} as unknown as typeof Worker;",
  ];
  for (const snippet of directMutations) {
    expect(inspectSource("bad.test.ts", snippet).directMutation).toBe(true);
  }

  expect(
    inspectSource("eval-string.test.ts", "const s = `globalThis.Worker = class {};`;")
      .directMutation,
  ).toBe(false);

  const aliasedSwap = inspectSource(
    "aliased-swap.test.ts",
    'import { swapGlobalWorker as mySwap } from "./helpers/test-worker.js"; mySwap(class {});',
  );
  expect(aliasedSwap.callsSwap).toBe(true);
  expect(aliasedSwap.hasTopLevelUseRestore).toBe(false);

  const namespaceSwap = inspectSource(
    "ns-swap.test.ts",
    'import * as wh from "./helpers/test-worker.js"; wh.swapGlobalWorker(class {});',
  );
  expect(namespaceSwap.callsSwap).toBe(true);
  expect(namespaceSwap.hasTopLevelUseRestore).toBe(false);

  const namespaceMemberAlias = inspectSource(
    "ns-member-alias.test.ts",
    'import * as wh from "./helpers/test-worker.js"; const localSwap = wh.swapGlobalWorker; localSwap(class {});',
  );
  expect(namespaceMemberAlias.callsSwap).toBe(true);
  expect(namespaceMemberAlias.hasTopLevelUseRestore).toBe(false);

  const namespaceDestructured = inspectSource(
    "ns-destructured.test.ts",
    'import * as wh from "./helpers/test-worker.js"; const { swapGlobalWorker: localSwap } = wh; localSwap(class {});',
  );
  expect(namespaceDestructured.callsSwap).toBe(true);
  expect(namespaceDestructured.hasTopLevelUseRestore).toBe(false);

  const nestedHook = inspectSource(
    "nested-hook.test.ts",
    'import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"; function setup() { useGlobalWorkerRestore(); } swapGlobalWorker(class {});',
  );
  expect(nestedHook.callsSwap).toBe(true);
  expect(nestedHook.hasTopLevelUseRestore).toBe(false);

  const shadowedLocalAlias = inspectSource(
    "shadowed-alias.test.ts",
    [
      'import * as helper from "./helpers/test-worker.js";',
      "function configureFixture() {",
      "  const setup = helper.useGlobalWorkerRestore;",
      "  setup();",
      "}",
      "function setup() {}",
      "setup();",
      "helper.swapGlobalWorker(class {});",
    ].join("\n"),
  );
  expect(shadowedLocalAlias.callsSwap).toBe(true);
  expect(shadowedLocalAlias.hasTopLevelUseRestore).toBe(false);

  const unimportedHook = inspectSource(
    "unimported-hook.test.ts",
    'import { swapGlobalWorker } from "./helpers/global-worker.js"; function useGlobalWorkerRestore() {} useGlobalWorkerRestore(); swapGlobalWorker(class {});',
  );
  expect(unimportedHook.callsSwap).toBe(true);
  expect(unimportedHook.hasTopLevelUseRestore).toBe(false);

  const conditionalHook = inspectSource(
    "conditional-hook.test.ts",
    'import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"; if (true) { useGlobalWorkerRestore(); } swapGlobalWorker(class {});',
  );
  expect(conditionalHook.hasTopLevelUseRestore).toBe(false);

  const ok = inspectSource(
    "good.test.ts",
    'import { swapGlobalWorker, useGlobalWorkerRestore } from "./helpers/test-worker.js"; useGlobalWorkerRestore(); const r = swapGlobalWorker(class {}); r();',
  );
  expect(ok.directMutation).toBe(false);
  expect(ok.callsSwap).toBe(true);
  expect(ok.hasTopLevelUseRestore).toBe(true);

  const okAliased = inspectSource(
    "good-aliased.test.ts",
    'import { useGlobalWorkerRestore as init, swapGlobalWorker as swap } from "./helpers/test-worker.js"; init(); swap(class {});',
  );
  expect(okAliased.callsSwap).toBe(true);
  expect(okAliased.hasTopLevelUseRestore).toBe(true);

  const okNamespace = inspectSource(
    "good-ns.test.ts",
    'import * as wh from "./helpers/test-worker.js"; wh.useGlobalWorkerRestore(); wh.swapGlobalWorker(class {});',
  );
  expect(okNamespace.callsSwap).toBe(true);
  expect(okNamespace.hasTopLevelUseRestore).toBe(true);
});

test("every test file and in-process fixture under tests/ swaps globalThis.Worker through the shared helper", () => {
  const testFiles = Array.from(new Bun.Glob("**/*.test.ts").scanSync({ cwd: testsRoot }))
    .map((rel) => resolve(testsRoot, rel))
    .sort();

  const parsedCache = new Map<string, SourceInspection>();
  const inspectFile = (absPath: string) => {
    const cached = parsedCache.get(absPath);
    if (cached) return cached;
    const info = inspectSource(absPath, readFileSync(absPath, "utf8"));
    parsedCache.set(absPath, info);
    return info;
  };

  const directMutationOffenders = new Set<string>();
  const missingRestoreHook: string[] = [];

  for (const testFile of testFiles) {
    const reachesSwap = auditTestFile(testFile, inspectFile, directMutationOffenders);
    if (reachesSwap && !inspectFile(testFile).hasTopLevelUseRestore) {
      missingRestoreHook.push(relative(testsRoot, testFile));
    }
  }

  expect(Array.from(directMutationOffenders).sort()).toEqual([]);
  expect(missingRestoreHook.sort()).toEqual([]);
}, 60_000);
