import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript-api";
import { packageRoot, productionFiles } from "../tooling/owners/map.ts";

type SignalCallerCategory =
  | "primitive"
  | "owner-worker"
  | "direct-SIGKILL"
  | "self-delivery-or-fallback";

interface ExpectedCaller {
  readonly file: string;
  readonly callee: "requestSignal" | "publishSignal" | "requestSignalIfPresent";
  readonly enclosure: string;
  readonly category: SignalCallerCategory;
}

/**
 * Exhaustive classification of every production call site of `requestSignal`, `publishSignal`,
 * and `requestSignalIfPresent` in `packages/waffle/`. Any new direct signal publisher outside
 * the process owner fails this test until audited and classified.
 */
const EXPECTED_CALLERS: readonly ExpectedCaller[] = [
  {
    file: "proc/signals.ts",
    callee: "publishSignal",
    enclosure: "requestSignal",
    category: "primitive",
  },
  {
    file: "proc/signals.ts",
    callee: "publishSignal",
    enclosure: "requestStandaloneJobControl",
    category: "primitive",
  },
  {
    file: "proc/signals.ts",
    callee: "publishSignal",
    enclosure: "requestStandaloneJobControl",
    category: "primitive",
  },
  {
    file: "proc/owner/sigchld.ts",
    callee: "requestSignal",
    enclosure: "publishSigchld",
    category: "owner-worker",
  },
  {
    file: "proc/owner/signals.ts",
    callee: "requestSignal",
    enclosure: "deliverOne",
    category: "owner-worker",
  },
  {
    file: "proc/owner/stop.ts",
    callee: "publishSignal",
    enclosure: "safePublishSignal",
    category: "owner-worker",
  },
  {
    file: "proc/owner/timers.ts",
    callee: "publishSignal",
    enclosure: "deliverStandardAlrm",
    category: "owner-worker",
  },
  {
    file: "proc/owner/timers.ts",
    callee: "publishSignal",
    enclosure: "rebindRealTimerOnExec",
    category: "owner-worker",
  },
  {
    file: "proc/directory.ts",
    callee: "requestSignal",
    enclosure: "signalDirectoryMember",
    category: "direct-SIGKILL",
  },
  {
    file: "proc/directory.ts",
    callee: "requestSignal",
    enclosure: "signalPublishedIfClosing",
    category: "direct-SIGKILL",
  },
  {
    file: "proc/supervisor/retirement.ts",
    callee: "requestSignal",
    enclosure: "publishKill",
    category: "direct-SIGKILL",
  },
  {
    file: "proc/worker-broker.ts",
    callee: "requestSignal",
    enclosure: "dispose",
    category: "direct-SIGKILL",
  },
  {
    file: "browser/process-broker.ts",
    callee: "requestSignalIfPresent",
    enclosure: "suspend",
    category: "direct-SIGKILL",
  },
  {
    file: "browser/process-broker.ts",
    callee: "requestSignalIfPresent",
    enclosure: "suspend",
    category: "direct-SIGKILL",
  },
  {
    file: "browser/process-broker.ts",
    callee: "requestSignalIfPresent",
    enclosure: "suspend",
    category: "direct-SIGKILL",
  },
  {
    file: "browser/process-broker/command-scopes.ts",
    callee: "requestSignalIfPresent",
    enclosure: "stopCommandMembers",
    category: "direct-SIGKILL",
  },
  {
    file: "browser/process-broker/signal-dispatch.ts",
    callee: "requestSignalIfPresent",
    enclosure: "publishDirectKill",
    category: "direct-SIGKILL",
  },
  {
    file: "browser/process-broker/signal-dispatch.ts",
    callee: "requestSignal",
    enclosure: "requestSignalIfPresent",
    category: "direct-SIGKILL",
  },
  {
    file: "browser/process-broker/signal-dispatch.ts",
    callee: "requestSignal",
    enclosure: "publishFallbackSignal",
    category: "self-delivery-or-fallback",
  },
  {
    file: "proc/abi/signal-handlers.ts",
    callee: "requestSignal",
    enclosure: "createManagedSignalBackend",
    category: "self-delivery-or-fallback",
  },
  {
    file: "proc/abi/signal-handlers.ts",
    callee: "requestSignal",
    enclosure: "createManagedSignalBackend",
    category: "self-delivery-or-fallback",
  },
  {
    file: "proc/tty/client.ts",
    callee: "publishSignal",
    enclosure: "runOwnerTtyLaneBlocking",
    category: "self-delivery-or-fallback",
  },
  {
    file: "proc/abi/signal-handlers.ts",
    callee: "requestSignal",
    enclosure: "createManagedSignalBackend",
    category: "self-delivery-or-fallback",
  },
  {
    file: "proc/abi/signal-handlers.ts",
    callee: "requestSignal",
    enclosure: "applyManagedMaskSet",
    category: "self-delivery-or-fallback",
  },
  {
    file: "proc/worker-client.ts",
    callee: "requestSignal",
    enclosure: "deliverDirect",
    category: "self-delivery-or-fallback",
  },
  {
    file: "proc/supervisor/helpers.ts",
    callee: "requestSignal",
    enclosure: "recordSupervisorSignal",
    category: "self-delivery-or-fallback",
  },
  {
    file: "browser/worker/process-bindings.ts",
    callee: "requestSignal",
    enclosure: "createRaiseSigpipe",
    category: "self-delivery-or-fallback",
  },
];

const MONITORED = new Set(["requestSignal", "publishSignal", "requestSignalIfPresent"]);

interface ObservedCall {
  readonly file: string;
  readonly callee: string;
  readonly enclosure: string;
  readonly signalArgText: string;
}

function enclosingName(node: ts.Node): string {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (
      (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) &&
      current.name &&
      ts.isIdentifier(current.name)
    )
      return current.name.text;
    current = current.parent;
  }
  return "<top-level>";
}

function callTargetName(expression: ts.LeftHandSideExpression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function recordObservedCall(
  file: string,
  source: ts.SourceFile,
  node: ts.Node,
  found: ObservedCall[],
): void {
  if (!ts.isCallExpression(node)) return;
  const callee = callTargetName(node.expression);
  if (!callee || !MONITORED.has(callee)) return;
  const arg = node.arguments[1];
  found.push({
    file,
    callee,
    enclosure: enclosingName(node),
    signalArgText: arg ? arg.getText(source) : "",
  });
}

function walkCalls(file: string, source: ts.SourceFile, found: ObservedCall[]): void {
  const visit = (node: ts.Node) => {
    recordObservedCall(file, source, node, found);
    ts.forEachChild(node, visit);
  };
  visit(source);
}

function exportedNames(relPath: string): string[] {
  const text = readFileSync(resolve(packageRoot, relPath), "utf8");
  const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.ESNext, true);
  const names: string[] = [];
  for (const stmt of source.statements) {
    if (!ts.isExportDeclaration(stmt) || !stmt.exportClause) continue;
    if (!ts.isNamedExports(stmt.exportClause)) continue;
    for (const element of stmt.exportClause.elements) names.push(element.name.text);
  }
  return names;
}

test("every production signal publisher in packages/waffle is audited and classified", () => {
  const observed: ObservedCall[] = [];
  for (const relPath of productionFiles()) {
    const text = readFileSync(resolve(packageRoot, relPath), "utf8");
    if (!text.includes("requestSignal") && !text.includes("publishSignal") && !text.includes("\\u"))
      continue;
    const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.ESNext, true);
    walkCalls(relPath, source, observed);
  }

  const key = (entry: { file: string; callee: string; enclosure: string }) =>
    `${entry.file}::${entry.enclosure}::${entry.callee}`;

  const actualKeys = observed.map(key).toSorted();
  const expectedKeys = EXPECTED_CALLERS.map(key).toSorted();
  expect(actualKeys).toEqual(expectedKeys);

  // Terminal state never publishes signals directly; SIGWINCH routes through the owner.
  expect(observed.some((call) => call.file.startsWith("browser/terminal/"))).toBe(false);

  // Every direct-SIGKILL site passes literal 9, Signal.SIGKILL, or the SIGKILL-typed helper parameter.
  const directKillFiles = new Set(
    EXPECTED_CALLERS.filter((entry) => entry.category === "direct-SIGKILL").map(key),
  );
  for (const call of observed) {
    if (!directKillFiles.has(key(call))) continue;
    const allowedArg =
      call.signalArgText === "9" ||
      call.signalArgText === "Signal.SIGKILL" ||
      (call.file === "browser/process-broker/signal-dispatch.ts" &&
        call.enclosure === "requestSignalIfPresent" &&
        call.signalArgText === "signal");
    expect(allowedArg, `${key(call)} passed ${call.signalArgText}`).toBe(true);
  }
}, 60_000);

test("proc/index.ts and adapter/host.ts do not export raw publishSignal or requestSignal", () => {
  for (const entry of ["proc/index.ts", "adapter/host.ts"]) {
    const exports = exportedNames(entry);
    expect(exports).not.toContain("publishSignal");
    expect(exports).not.toContain("requestSignal");
  }
});
