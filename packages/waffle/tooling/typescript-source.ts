import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import ts from "typescript-api";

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

export function liveTransportConstructorLines(source: string, path: string): number[] {
  if (!runtimeSource.test(path) || dedicatedTransports.has(path)) return [];
  if (!/\b(?:MessageChannel|BroadcastChannel)\b/.test(source)) return [];
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  function visit(node: ts.Node): void {
    if (ts.isNewExpression(node) && isLiveTransportConstructor(node.expression))
      lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return lines;
}

function isLiveTransportConstructor(target: ts.Expression): boolean {
  while (ts.isParenthesizedExpression(target)) target = target.expression;
  if (ts.isIdentifier(target)) return transportConstructorNames.has(target.text);
  if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) return false;
  const receiver = target.expression;
  if (!ts.isIdentifier(receiver) || !["globalThis", "self", "window"].includes(receiver.text))
    return false;
  if (ts.isPropertyAccessExpression(target)) return transportConstructorNames.has(target.name.text);
  const name = target.argumentExpression;
  return ts.isStringLiteral(name) && transportConstructorNames.has(name.text);
}

// private-authority.ts checks Worker construction in the guest import graph.
const transportConstructorNames = new Set(["MessageChannel", "BroadcastChannel"]);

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
  const liveTransports: string[] = [];
  const urlPaths = paths
    .filter((path) => /\.tsx?$/.test(path))
    .flatMap((path) => {
      const source = readExisting(resolve(repository, path));
      if (source === undefined) return [];
      for (const line of liveTransportConstructorLines(source, path))
        liveTransports.push(`${path}:${line}`);
      return fileUrlPathnameLines(source, path).map((line) => `${path}:${line}`);
    });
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
