import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import {
  onAbandonedTest,
  realGlobalWorker,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js";

useGlobalWorkerRestore();

class FakeWorkerA {}
class FakeWorkerB {}
class FakeWorkerC {}

let staleRestoreFromAbandoned: (() => void) | undefined;
const abandonedEvents: string[] = [];

test("abandoned swap and cleanup stay active until the test ends", () => {
  staleRestoreFromAbandoned = swapGlobalWorker(FakeWorkerA);
  onAbandonedTest(() => {
    abandonedEvents.push("abandoned-cleanup");
  });
  expect(globalThis.Worker).toBe(FakeWorkerA as unknown as typeof Worker);
});

test("after an abandoned swap, the next test gets the real Worker and stale restore is a no-op", () => {
  expect(globalThis.Worker).toBe(realGlobalWorker);
  expect(abandonedEvents).toEqual(["abandoned-cleanup"]);

  const restoreB = swapGlobalWorker(FakeWorkerB);
  try {
    expect(globalThis.Worker).toBe(FakeWorkerB as unknown as typeof Worker);
    // A zombie finally block from an abandoned test must not overwrite a later test's swap.
    staleRestoreFromAbandoned?.();
    expect(globalThis.Worker).toBe(FakeWorkerB as unknown as typeof Worker);
  } finally {
    restoreB();
  }
  expect(globalThis.Worker).toBe(realGlobalWorker);
});

test("abandoned defineProperty swap stays installed until the test ends", () => {
  swapGlobalWorker(FakeWorkerA, { defineProperty: true });
  expect(globalThis.Worker).toBe(FakeWorkerA as unknown as typeof Worker);
  expect(Object.getOwnPropertyDescriptor(globalThis, "Worker")?.configurable).toBe(true);
});

test("after an abandoned defineProperty swap, the next test gets the real writable Worker", () => {
  expect(globalThis.Worker).toBe(realGlobalWorker);
  expect(Object.getOwnPropertyDescriptor(globalThis, "Worker")?.writable).toBe(true);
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

const orderingEvents: string[] = [];

test("abandoned cleanups can be disarmed and fail independently", () => {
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
});

test("abandoned cleanups run in LIFO order, skip disarmed entries and isolate errors", () => {
  expect(orderingEvents).toEqual(["async-last", "throwing", "first"]);
});

// Audit guard: catches accidental direct mutations of `globalThis.Worker` inside Bun test files
// and in-process shared fixtures, and ensures every test file that swaps `globalThis.Worker`
// directly or via a shared fixture calls `useGlobalWorkerRestore()`.
// Non-goals: obfuscated or reflected spellings outside plain assignments and defineProperty calls.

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

function isGlobalWorkerMember(node: unknown): boolean {
  if (!isNode(node) || node.type !== "MemberExpression") return false;
  if (!isNode(node.object) || node.object.type !== "Identifier") return false;
  if (node.object.name !== "globalThis") return false;
  if (!node.computed) return isNode(node.property) && node.property.name === "Worker";
  return (
    isNode(node.property) && node.property.type === "Literal" && node.property.value === "Worker"
  );
}

function isGlobalWorkerDefineCall(node: AstNode): boolean {
  if (node.type !== "CallExpression" || !isNode(node.callee)) return false;
  if (node.callee.type !== "MemberExpression" || node.callee.computed) return false;
  if (!isNode(node.callee.object) || node.callee.object.type !== "Identifier") return false;
  if (!isNode(node.callee.property)) return false;
  const target = node.callee.object.name;
  const method = node.callee.property.name;
  const isDefine =
    (target === "Object" && method === "defineProperty") ||
    (target === "Reflect" && (method === "defineProperty" || method === "set"));
  if (!isDefine || !Array.isArray(node.arguments) || node.arguments.length < 2) return false;
  const first = node.arguments[0];
  const second = node.arguments[1];
  return (
    isNode(first) &&
    first.type === "Identifier" &&
    first.name === "globalThis" &&
    isNode(second) &&
    second.type === "Literal" &&
    second.value === "Worker"
  );
}

function isCallTo(node: AstNode, calleeName: string): boolean {
  if (node.type !== "CallExpression" || !isNode(node.callee)) return false;
  return node.callee.type === "Identifier" && node.callee.name === calleeName;
}

interface SourceInspection {
  directMutation: boolean;
  callsSwap: boolean;
  callsUseRestore: boolean;
  readonly valueImports: string[];
}

function recordImport(node: AstNode, valueImports: string[]): void {
  if (node.importKind === "type") return;
  if (!isNode(node.source) || typeof node.source.value !== "string") return;
  valueImports.push(node.source.value);
}

function visitNode(node: AstNode, info: SourceInspection, stack: unknown[]): void {
  if (node.type === "ImportDeclaration") {
    recordImport(node, info.valueImports);
    return;
  }
  if (node.type === "AssignmentExpression" && isGlobalWorkerMember(node.left)) {
    info.directMutation = true;
  }
  if (isGlobalWorkerDefineCall(node)) {
    info.directMutation = true;
  }
  if (isCallTo(node, "swapGlobalWorker")) {
    info.callsSwap = true;
  }
  if (isCallTo(node, "useGlobalWorkerRestore")) {
    info.callsUseRestore = true;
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
    callsUseRestore: false,
    valueImports: [],
  };
  const stack: unknown[] = [parsed.program];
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

test("guard logic flags direct globalThis.Worker writes and missing restore hooks", () => {
  expect(
    inspectSource("bad-assign.test.ts", "globalThis.Worker = class {} as any;").directMutation,
  ).toBe(true);
  expect(
    inspectSource(
      "bad-define.test.ts",
      'Object.defineProperty(globalThis, "Worker", { value: class {} });',
    ).directMutation,
  ).toBe(true);
  expect(
    inspectSource("eval-string.test.ts", "const s = `globalThis.Worker = class {};`;")
      .directMutation,
  ).toBe(false);
  const ok = inspectSource(
    "good.test.ts",
    "useGlobalWorkerRestore(); const r = swapGlobalWorker(class {}); r();",
  );
  expect(ok.directMutation).toBe(false);
  expect(ok.callsSwap).toBe(true);
  expect(ok.callsUseRestore).toBe(true);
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
    if (reachesSwap && !inspectFile(testFile).callsUseRestore) {
      missingRestoreHook.push(relative(testsRoot, testFile));
    }
  }

  expect(Array.from(directMutationOffenders).sort()).toEqual([]);
  expect(missingRestoreHook.sort()).toEqual([]);
}, 60_000);
