import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isBuiltin } from "node:module";
import ts from "typescript-api";
import manifest from "../package.json" with { type: "json" };

const publicExports = [
  ".",
  "./workspaces",
  "./programs",
  "./preview",
  "./preview/sw",
  "./search",
  "./network",
  "./vite",
  "./adapter/host",
  "./adapter/worker",
  "./adapter/net",
  "./adapter/node",
  "./workers/fs",
  "./workers/preview1",
  "./workers/notification",
  "./workers/gpu",
  "./workers/search",
  "./workers/search-shard",
  "./tooling",
];
const testingExports = [
  "./testing/page-runner",
  "./testing/page-runner/page",
  "./testing/page-runner/playwright",
  "./testing/page-runner/framework",
  "./testing/page-runner/framework-page",
  "./testing/interrupt",
  "./testing/interrupt-browser-runner-control",
  "./testing/storage-browser",
  "./testing/opfs-storage-browser",
  "./testing/storage-runner",
  "./testing/vfs-selector",
];

const root = resolve(import.meta.dir, "..");
const path = resolve(root, "package.json");
const parsed = ts.parseJsonText(path, readFileSync(path, "utf8"));
const statement = parsed.statements[0];
if (
  !statement ||
  !ts.isExpressionStatement(statement) ||
  !ts.isObjectLiteralExpression(statement.expression)
)
  throw new Error("Invalid runtime package.json");
const exports = statement.expression.properties.find(
  (node) =>
    ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && node.name.text === "exports",
);
if (
  !exports ||
  !ts.isPropertyAssignment(exports) ||
  !ts.isObjectLiteralExpression(exports.initializer)
)
  throw new Error("Missing runtime exports in package.json");
const subpaths = new Set<string>();
for (const node of exports.initializer.properties) {
  if (!ts.isPropertyAssignment(node) || !ts.isStringLiteral(node.name))
    throw new Error("Invalid runtime export in package.json");
  const name = node.name.text;
  if (subpaths.has(name)) throw new Error(`Duplicate runtime export ${name}`);
  subpaths.add(name);
}
const expected = publicExports.concat(testingExports);
const missing = expected.filter((path) => !subpaths.delete(path));
if (missing.length || subpaths.size)
  throw new Error(
    `Runtime exports differ from the allowlist. Missing: ${missing.join(", ")}. Extra: ${Array.from(subpaths).join(", ")}`,
  );

const sourceTargets = new Set<string>();
for (const [name, conditions] of Object.entries(manifest.exports)) {
  const order = Object.keys(conditions);
  const bun = order.indexOf("bun");
  const node = order.indexOf("node");
  if (bun !== -1 && node !== -1 && bun > node)
    throw new Error(`Runtime export ${name} must select source in Bun before Node output`);
  if (sourceTargets.has(conditions.types))
    throw new Error(`Runtime export ${name} duplicates source ${conditions.types}`);
  sourceTargets.add(conditions.types);
  if (!existsSync(resolve(root, conditions.types)))
    throw new Error(`Missing type source for runtime export ${name}: ${conditions.types}`);
}
console.log(
  `Runtime export allowlist: ${publicExports.length} public and ${testingExports.length} testing subpaths`,
);

const declared = new Set(
  Object.keys(manifest.dependencies).concat(Object.keys(manifest.peerDependencies)),
);
const visited = new Set<string>();
const pending = testingExports.map((name) =>
  resolve(root, manifest.exports[name as keyof typeof manifest.exports].types),
);
function checkImports(file: string): void {
  const source = readFileSync(file, "utf8");
  for (const entry of ts.preProcessFile(source, true, true).importedFiles) {
    const specifier = entry.fileName;
    if (isBuiltin(specifier)) continue;
    if (
      specifier.startsWith(".") ||
      specifier === manifest.name ||
      specifier.startsWith(`${manifest.name}/`)
    ) {
      const target = ts.resolveModuleName(
        specifier,
        file,
        { moduleResolution: ts.ModuleResolutionKind.Bundler },
        ts.sys,
      ).resolvedModule;
      if (!target) throw new Error(`Cannot resolve ${specifier} from ${file}`);
      pending.push(target.resolvedFileName);
      continue;
    }
    const parts = specifier.split("/");
    const dependency = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
    if (!declared.has(dependency))
      throw new Error(`${file} imports undeclared dependency ${dependency}`);
  }
}

while (pending.length) {
  const file = pending.pop()!;
  if (visited.has(file)) continue;
  visited.add(file);
  checkImports(file);
}
