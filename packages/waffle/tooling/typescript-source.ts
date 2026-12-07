import { execFileSync } from "node:child_process";
import { relative, resolve } from "node:path";
import { readFileSync } from "node:fs";
import ts from "typescript-api";
import { createReadOnlyProgram } from "./private-authority-program.ts";
import { loadTimeTestHooks } from "../scripts/load-time-test-hooks.ts";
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

/**
 * The process owner's spawn transport is shared memory end to end. These
 * identifiers named the per-spawn message path it replaced and must not come back.
 */
export const DELETED_OWNER_TRANSPORT = [
  "processOwner.port",
  "bindSpawnPort",
  "fenceSpawnPort",
  "spawnPortLosses",
  "SPAWN_PORT_REQUESTS",
  "bindKernel",
  "fenceKernel",
  "OwnerImageMessage",
  "spawn-reply",
  "image-spawn-complete",
] as const;
/** Files that may still name a deleted identifier, each with its reason. Starts empty. */
const deletedOwnerTransportAllowlist: Readonly<Record<string, string>> = {
  "packages/waffle/tooling/typescript-source.ts": "Declares the deleted identifiers.",
  "packages/waffle/tooling/typescript-source.test.ts": "Tests the deleted-identifier check.",
};

/** `path:line identifier` for every deleted owner-transport identifier outside the allowlist. */
export function deletedOwnerTransportLines(
  source: string,
  path: string,
  allowlist: Readonly<Record<string, string>> = deletedOwnerTransportAllowlist,
): string[] {
  if (allowlist[path] !== undefined) return [];
  const lines = source.split("\n");
  return lines.flatMap((line, index) =>
    DELETED_OWNER_TRANSPORT.filter((name) => wordIncludes(line, name)).map(
      (name) => `${path}:${index + 1} ${name}`,
    ),
  );
}

function wordIncludes(line: string, name: string): boolean {
  let at = line.indexOf(name);
  while (at >= 0) {
    const before = line[at - 1];
    const after = line[at + name.length];
    if (!isIdentifierPart(before) && !isIdentifierPart(after)) return true;
    at = line.indexOf(name, at + 1);
  }
  return false;
}

function isIdentifierPart(char: string | undefined): boolean {
  return char !== undefined && /[\w$]/.test(char);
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
  const modules = new Map<string, string>();
  const deletedTransport: string[] = [];
  const urlPaths = paths
    .filter((path) => /\.tsx?$/.test(path))
    .flatMap((path) => {
      const source = readExisting(resolve(repository, path));
      if (source === undefined) return [];
      if (checkTransportSource(source, path)) transports.set(resolve(repository, path), source);
      if (!/\.d\.ts$|[._](?:test|spec)\.tsx?$/.test(path)) modules.set(path, source);
      deletedTransport.push(...deletedOwnerTransportLines(source, path));
      return fileUrlPathnameLines(source, path).map((line) => `${path}:${line}`);
    });
  const hookPaths = loadTimeTestHooks({ repository, sources: modules });
  if (hookPaths.length) {
    console.error(
      `Import bun:test lifecycle hooks only in test files or the test preload; pass the hook into shared helpers instead:\n${hookPaths.join("\n")}`,
    );
    process.exitCode = 1;
  }
  const liveTransports = transportFindings(repository, transports);
  if (liveTransports.length) {
    console.error(`Use captured host transport constructors:\n${liveTransports.join("\n")}`);
    process.exitCode = 1;
  }
  if (deletedTransport.length) {
    console.error(
      `The process owner's spawn transport is shared memory; these name its deleted message path:\n${deletedTransport.join("\n")}`,
    );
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
