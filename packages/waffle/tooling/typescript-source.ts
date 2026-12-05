import { execFileSync } from "node:child_process";
import { relative, resolve } from "node:path";
import { readFileSync } from "node:fs";
import ts from "typescript-api";
import { createReadOnlyProgram } from "./private-authority-program.ts";
import { createNativeReferences } from "./private-authority-references.ts";

export interface JavaScriptExceptions {
  readonly generatedOutput?: readonly string[];
  readonly testInputs?: readonly string[];
}

const javascriptPath = /\.(?:js|mjs|cjs)$/;
const runtimeSource =
  /^packages\/waffle\/(?!(?:scripts|testing|tests|tooling)\/)(?!.*\.(?:test|spec)\.tsx?$).*\.tsx?$/;
// These constructors run in dedicated service realms that never execute guest code.
const dedicatedTransports = new Set([
  "packages/waffle/browser/gpu/service.ts",
  "packages/waffle/browser/service-worker.ts",
  "packages/waffle/vfs/ownership/runtime-view.ts",
  "packages/waffle/vfs/worker/kernel-worker.ts",
]);

export function findHandwrittenJavaScript(
  paths: readonly string[],
  exceptions: JavaScriptExceptions = {},
): string[] {
  const allowed = new Set((exceptions.generatedOutput ?? []).concat(exceptions.testInputs ?? []));
  return paths.filter((path) => javascriptPath.test(path) && !allowed.has(path));
}

export function fileUrlPathnameLines(source: string, path: string): number[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  // Only direct URL expressions are checked; tracking URLs through variables is out of scope.
  function visit(node: ts.Node): void {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "pathname" &&
      ts.isNewExpression(node.expression) &&
      node.expression.expression.getText(file) === "URL" &&
      node.expression.arguments?.length === 2
    ) {
      const base = node.expression.arguments[1];
      if (
        base &&
        ts.isPropertyAccessExpression(base) &&
        base.name.text === "url" &&
        ts.isMetaProperty(base.expression) &&
        base.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
        base.expression.name.text === "meta"
      )
        lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return lines;
}

const lifecycleHooks = new Set(["afterAll", "afterEach", "beforeAll", "beforeEach"]);
const testDeclarations = new Set(["describe", "it", "test"]);
const testFileName = /[._](?:test|spec)\.tsx?$/;
// Bun loads a preload once per process, so its hooks rightly apply to every test file.
const testPreloads = new Set(["packages/waffle/tooling/test-stall/progress-preload.ts"]);

/**
 * Lines where a module that declares no tests registers a bun:test lifecycle hook as it loads.
 * Bun evaluates such a helper once per process, so its hook belongs to the first test file
 * that imports it and every later file skips it. A helper exports a function that each test file
 * calls once to register its hooks.
 */
export function moduleTestHookLines(source: string, path: string): number[] {
  if (testFileName.test(path) || testPreloads.has(path) || !source.includes("bun:test")) return [];
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const imported = bunTestImports(file);
  const hooks: number[] = [];
  let declaresTests = false;
  function visit(node: ts.Node): void {
    if (ts.isFunctionLike(node)) return;
    const name = ts.isCallExpression(node) ? calleeName(node, imported) : undefined;
    if (name && testDeclarations.has(name)) declaresTests = true;
    if (name && lifecycleHooks.has(name))
      hooks.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return declaresTests ? [] : hooks;
}

/** Local names bound to bun:test exports, keyed by local name, valued by export name. */
function bunTestImports(file: ts.SourceFile): Map<string, string> {
  const names = new Map<string, string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== "bun:test") continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements)
      names.set(element.name.text, (element.propertyName ?? element.name).text);
  }
  return names;
}

function calleeName(call: ts.CallExpression, imported: ReadonlyMap<string, string>) {
  const callee = ts.isPropertyAccessExpression(call.expression)
    ? call.expression.expression
    : call.expression;
  return ts.isIdentifier(callee) ? imported.get(callee.text) : undefined;
}

export function liveTransportConstructorLines(source: string, path: string): number[] {
  if (!checkTransportSource(source, path)) return [];
  const file = resolve(path);
  const program = transportProgram(new Map([[file, source]]));
  const references = createNativeReferences(program.getTypeChecker(), resolve("packages/waffle"));
  return scanConstructors(program.getSourceFile(file)!, references);
}

function checkTransportSource(source: string, path: string): boolean {
  return runtimeSource.test(path) && !dedicatedTransports.has(path) && /\bnew\b/.test(source);
}

function transportProgram(sources: ReadonlyMap<string, string>): ts.Program {
  return createReadOnlyProgram(
    Array.from(sources.keys()),
    {
      types: [],
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
      skipLibCheck: true,
    },
    (path) => sources.get(path),
  );
}

function scanConstructors(
  file: ts.SourceFile,
  references: ReturnType<typeof createNativeReferences>,
): number[] {
  const lines: number[] = [];
  function visit(node: ts.Node): void {
    if (ts.isNewExpression(node)) {
      const name = references.globalName(references.reference(node.expression));
      if (name === "MessageChannel" || name === "BroadcastChannel")
        lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return lines;
}

function transportFindings(repository: string, sources: ReadonlyMap<string, string>): string[] {
  if (!sources.size) return [];
  const program = transportProgram(sources);
  const references = createNativeReferences(
    program.getTypeChecker(),
    resolve(repository, "packages/waffle"),
  );
  return Array.from(sources.keys()).flatMap((path) => {
    const file = program.getSourceFile(path);
    if (!file) throw new Error(`transport check cannot inspect ${path}`);
    return scanConstructors(file, references).map(
      (line) => `${relative(repository, path)}:${line}`,
    );
  });
}

function readExisting(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

if (import.meta.main) {
  const repository = resolve(import.meta.dir, "../../..");
  const paths = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "*.ts",
      "*.tsx",
      "*.js",
      "*.mjs",
      "*.cjs",
    ],
    { cwd: repository, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  const transports = new Map<string, string>();
  const hookPaths: string[] = [];
  const urlPaths = paths
    .filter((path) => /\.tsx?$/.test(path))
    .flatMap((path) => {
      const source = readExisting(resolve(repository, path));
      if (source === undefined) return [];
      if (checkTransportSource(source, path)) transports.set(resolve(repository, path), source);
      for (const line of moduleTestHookLines(source, path)) hookPaths.push(`${path}:${line}`);
      return fileUrlPathnameLines(source, path).map((line) => `${path}:${line}`);
    });
  if (hookPaths.length) {
    console.error(
      `Register a test helper's hooks from a function each test file calls, not as the helper loads:\n${hookPaths.join("\n")}`,
    );
    process.exitCode = 1;
  }
  const liveTransports = transportFindings(repository, transports);
  if (liveTransports.length) {
    console.error(`Use captured host transport constructors:\n${liveTransports.join("\n")}`);
    process.exitCode = 1;
  }
  if (urlPaths.length) {
    console.error(`Use fileURLToPath for filesystem paths:\n${urlPaths.join("\n")}`);
    process.exitCode = 1;
  }
  const forbidden = findHandwrittenJavaScript(paths);
  if (forbidden.length > 0) {
    console.error(
      `Handwritten JavaScript is not allowed. Convert these files to TypeScript:\n${forbidden.map((path) => `- ${path}`).join("\n")}`,
    );
    process.exitCode = 1;
  } else {
    console.log("TypeScript-only source check passed");
  }
}
