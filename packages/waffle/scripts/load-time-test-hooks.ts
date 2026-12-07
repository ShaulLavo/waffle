import ts from "typescript-api";

/**
 * Enforces `bun:test` lifecycle hook ownership at the import boundary.
 *
 * Bun evaluates a helper module once per test process, so any lifecycle hook (`afterAll`,
 * `afterEach`, `beforeAll`, `beforeEach`) registered as a helper loads belongs only to the first
 * test file that imports it and every later file skips it. Allowing non-test helpers to import
 * lifecycle hooks forces static call-graph analysis to prove they never run at load time.
 *
 * Instead, only test files (`*.test.ts` / `*.spec.ts`), explicit test entries, and the test
 * preload may import or re-export lifecycle hooks from `bun:test` (or load `bun:test` as a
 * namespace, default import, `export *`, dynamic `import()`, or `require()`). Shared helpers take
 * the hook from their calling test file (typed via `import type { afterEach } from "bun:test"`).
 */
export interface LoadTimeHookSources {
  /** Repository-relative TypeScript paths and their sources. */
  readonly sources: ReadonlyMap<string, string>;
}

const disallowedBindings = new Set(["afterAll", "afterEach", "beforeAll", "beforeEach", "default"]);
const testFileName = /[._](?:test|spec)\.tsx?$/;
// Direct `bun test` entry files not named `*.test.ts` own their own lifecycle hooks.
const testEntries = new Set(["packages/gh/tests/program-runtime.ts"]);
// Bun loads a preload once per process, so its hooks rightly apply to every test file.
const testPreloads = new Set(["packages/waffle/tooling/test-stall/progress-preload.ts"]);

/** `path:line` of each disallowed runtime `bun:test` lifecycle hook import in a non-test module. */
export function loadTimeTestHooks({ sources }: LoadTimeHookSources): string[] {
  const findings: string[] = [];
  for (const [path, source] of sources) {
    if (testFileName.test(path) || testEntries.has(path) || testPreloads.has(path)) continue;
    // Any literal spelling of "bun:test" contains either the plain string or an escape backslash.
    if (!source.includes("bun:test") && !source.includes("\\")) continue;
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    for (const line of disallowedHookLines(file)) findings.push(`${path}:${line}`);
  }
  return findings;
}

function disallowedHookLines(file: ts.SourceFile): number[] {
  const lines: number[] = [];
  const record = (node: ts.Node) => {
    lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) checkImport(node, record);
    else if (ts.isExportDeclaration(node)) checkExport(node, record);
    else if (ts.isImportEqualsDeclaration(node)) checkImportEquals(node, record);
    else if (ts.isCallExpression(node)) checkDynamicLoad(node, record);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
}

function isBunTestLiteral(node: ts.Expression | undefined): boolean {
  return node !== undefined && ts.isStringLiteralLike(node) && node.text === "bun:test";
}

function checkImport(node: ts.ImportDeclaration, record: (node: ts.Node) => void): void {
  if (!isBunTestLiteral(node.moduleSpecifier)) return;
  const clause = node.importClause;
  if (!clause || clause.isTypeOnly) return;
  if (clause.name) record(clause.name);
  const bindings = clause.namedBindings;
  if (!bindings) return;
  if (ts.isNamespaceImport(bindings)) {
    record(bindings);
    return;
  }
  for (const element of bindings.elements) {
    if (element.isTypeOnly) continue;
    const imported = (element.propertyName ?? element.name).text;
    if (disallowedBindings.has(imported)) record(element);
  }
}

function checkExport(node: ts.ExportDeclaration, record: (node: ts.Node) => void): void {
  if (!isBunTestLiteral(node.moduleSpecifier) || node.isTypeOnly) return;
  const clause = node.exportClause;
  if (!clause || ts.isNamespaceExport(clause)) {
    record(node);
    return;
  }
  for (const element of clause.elements) {
    if (element.isTypeOnly) continue;
    const exported = (element.propertyName ?? element.name).text;
    if (disallowedBindings.has(exported)) record(element);
  }
}

function checkImportEquals(
  node: ts.ImportEqualsDeclaration,
  record: (node: ts.Node) => void,
): void {
  if (node.isTypeOnly || !ts.isExternalModuleReference(node.moduleReference)) return;
  if (isBunTestLiteral(node.moduleReference.expression)) record(node);
}

function checkDynamicLoad(node: ts.CallExpression, record: (node: ts.Node) => void): void {
  const first = node.arguments[0];
  if (!isBunTestLiteral(first)) return;
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    record(node);
    return;
  }
  if (ts.isIdentifier(node.expression) && node.expression.text === "require") record(node);
}
