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
  function visit(node: ts.Node): void {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "pathname" &&
      ts.isNewExpression(node.expression) &&
      node.expression.expression.getText(file) === "URL" &&
      node.expression.arguments?.some((arg) => arg.getText(file) === "import.meta.url")
    ) {
      lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return lines;
}

if (import.meta.main) {
  const repository = resolve(import.meta.dir, "../../..");
  const sources = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.ts", "*.tsx"],
    { cwd: repository, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  const urlPaths = sources.flatMap((path) =>
    fileUrlPathnameLines(readFileSync(resolve(repository, path), "utf8"), path).map(
      (line) => `${path}:${line}`,
    ),
  );
  if (urlPaths.length) {
    console.error(`Use fileURLToPath for filesystem paths:\n${urlPaths.join("\n")}`);
    process.exitCode = 1;
  }
  const output = execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "*.js",
      "*.mjs",
      "*.cjs",
    ],
    { cwd: repository, encoding: "utf8" },
  );
  const forbidden = findHandwrittenJavaScript(output.split("\0").filter((path) => path.length > 0));
  if (forbidden.length > 0) {
    console.error(
      `Handwritten JavaScript is not allowed. Convert these files to TypeScript:\n${forbidden
        .map((path) => `- ${path}`)
        .join("\n")}`,
    );
    process.exitCode = 1;
  } else {
    console.log("TypeScript-only source check passed");
  }
}
