import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import ts from "typescript-api";

export interface JavaScriptExceptions {
  readonly generatedOutput?: readonly string[];
  readonly testInputs?: readonly string[];
}

const javascriptPath = /\.(?:js|mjs|cjs)$/;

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
  const bindings = new Map<ts.Node, Map<string, "url" | "resolved" | "other">>();
  function isResolved(node: ts.Node): boolean {
    return (
      (ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "resolve" &&
        node.expression.expression.getText(file) === "import.meta") ||
      (ts.isIdentifier(node) && binding(node) === "resolved")
    );
  }
  function isFileUrl(node: ts.Node): boolean {
    if (!ts.isNewExpression(node) || node.expression.getText(file) !== "URL") return false;
    const args = node.arguments;
    if (!args) return false;
    if (args.length === 1)
      return !!args[0] && (args[0].getText(file) === "import.meta.url" || isResolved(args[0]));
    if (args.length !== 2) return false;
    const first = args[0];
    const base = args[1];
    if (!first || !base) return false;
    if (ts.isStringLiteral(first) && /^[a-z][a-z0-9+.-]*:/i.test(first.text)) return false;
    return base.getText(file) === "import.meta.url" || isResolved(base);
  }
  function scope(node: ts.Node): ts.Node | undefined {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isArrowFunction(parent))
        return parent;
    }
    return undefined;
  }
  function binding(node: ts.Identifier): "url" | "resolved" | "other" | undefined {
    for (let owner = scope(node); owner; owner = scope(owner)) {
      const value = bindings.get(owner)?.get(node.text);
      if (value !== undefined) return value;
    }
    return undefined;
  }
  function collect(node: ts.Node): void {
    if (
      ts.isParameter(node) &&
      ts.isIdentifier(node.name) &&
      ts.isFunctionLike(node.parent) &&
      "body" in node.parent &&
      node.parent.body
    ) {
      const owner = ts.isBlock(node.parent.body) ? node.parent.body : node.parent;
      const names = bindings.get(owner) ?? new Map<string, "url" | "resolved" | "other">();
      names.set(node.name.text, "other");
      bindings.set(owner, names);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const owner = scope(node);
      if (owner) {
        const names = bindings.get(owner) ?? new Map<string, "url" | "resolved" | "other">();
        let kind: "url" | "resolved" | "other" = "other";
        if (node.initializer && isFileUrl(node.initializer)) kind = "url";
        if (node.initializer && isResolved(node.initializer)) kind = "resolved";
        names.set(node.name.text, kind);
        bindings.set(owner, names);
      }
    }
    ts.forEachChild(node, collect);
  }
  collect(file);
  function visit(node: ts.Node): void {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "pathname" &&
      (isFileUrl(node.expression) ||
        (ts.isIdentifier(node.expression) && binding(node.expression) === "url"))
    ) {
      lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return lines;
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
  const urlPaths = paths
    .filter((path) => /\.tsx?$/.test(path))
    .flatMap((path) => {
      const source = readExisting(resolve(repository, path));
      return source === undefined
        ? []
        : fileUrlPathnameLines(source, path).map((line) => `${path}:${line}`);
    });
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
