// Checks docs/architecture/owners.md against the code:
// - every owner path exists, and every change, party and retired entry the map names is defined;
// - every production import of an owner module comes from an allowed caller;
// - every allowed importer of a retired entry still imports it, so exemptions only shrink.
// Known violations are listed in the map; a new violation fails, and so does a listed one that
// no longer occurs. Name patterns are advisory and never fail the check.
// Usage: bun tooling/owners/check.ts [--map <owners.md>] [--no-baseline]
import { parseSync } from "oxc-parser";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import {
  callerGlobs,
  globPattern,
  ownersPath,
  packageRoot,
  productionFiles,
  readOwners,
  type OwnerRow,
  type OwnersMap,
  type RetiredImport,
} from "./map.ts";

interface ImportEdge {
  readonly target: string;
  readonly line: number;
  readonly names: readonly string[];
}

interface Named {
  readonly name: string;
  readonly line: number;
}

interface SourceFile {
  readonly path: string;
  readonly edges: readonly ImportEdge[];
  readonly declarations: readonly Named[];
  readonly constructions: readonly Named[];
}

const argv = process.argv.slice(2);
const mapArgument = argv.indexOf("--map");
const map = readOwners(mapArgument >= 0 ? argv[mapArgument + 1] : ownersPath);
const useBaseline = !argv.includes("--no-baseline");

function resolveSpecifier(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const target = normalize(join(dirname(from), specifier));
  if (target.endsWith(".ts")) return target;
  if (target.endsWith(".js")) return target.slice(0, -3) + ".ts";
  if (existsSync(join(packageRoot, `${target}.ts`))) return `${target}.ts`;
  return join(target, "index.ts");
}

function lineAt(source: string, offset: number): number {
  return source.slice(0, offset).split("\n").length;
}

const declarationTypes = new Set([
  "ClassDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSEnumDeclaration",
]);

function readSource(path: string): SourceFile {
  const source = readFileSync(join(packageRoot, path), "utf8");
  const parsed = parseSync(path, source);
  const edges: ImportEdge[] = [];
  const add = (specifier: string, start: number, names: readonly string[]) => {
    const target = resolveSpecifier(path, specifier);
    if (target) edges.push({ target, line: lineAt(source, start), names });
  };
  for (const item of parsed.module.staticImports)
    add(
      item.moduleRequest.value,
      item.start,
      item.entries.map((entry) => entry.importName.name ?? "*"),
    );
  for (const item of parsed.module.staticExports)
    for (const entry of item.entries)
      if (entry.moduleRequest)
        add(entry.moduleRequest.value, item.start, [entry.importName.name ?? "*"]);
  for (const item of parsed.module.dynamicImports) {
    const text = source.slice(item.moduleRequest.start, item.moduleRequest.end);
    const literal = /^["'`]([^"'`$]+)["'`]$/.exec(text);
    if (literal) add(literal[1]!, item.start, ["*"]);
  }
  const declarations = parsed.program.body.flatMap((statement) =>
    declaredNames(statement).map(({ name, start }) => ({ name, line: lineAt(source, start) })),
  );
  const constructions = Array.from(source.matchAll(/\bnew\s+([A-Z]\w*)\s*[(<]/g), (match) => ({
    name: match[1]!,
    line: lineAt(source, match.index),
  }));
  return { path, edges, declarations, constructions };
}

type Statement = ReturnType<typeof parseSync>["program"]["body"][number];

/** Top-level classes, interfaces, type aliases, enums and exported constant tables. */
function declaredNames(statement: Statement): { name: string; start: number }[] {
  const exported = statement.type === "ExportNamedDeclaration";
  const declaration = exported ? statement.declaration : statement;
  if (!declaration) return [];
  if (exported && declaration.type === "VariableDeclaration")
    return declaration.declarations.flatMap((item) =>
      item.id.type === "Identifier" ? [{ name: item.id.name, start: item.start }] : [],
    );
  if (!declarationTypes.has(declaration.type) || !("id" in declaration)) return [];
  const id = declaration.id as { name?: string } | null;
  return id?.name ? [{ name: id.name, start: declaration.start }] : [];
}

function owns(owner: string, path: string): boolean {
  return owner.endsWith("/") ? path.startsWith(owner) : path === owner;
}

function structureFailures(): string[] {
  const failures: string[] = [];
  const changeOf = (where: string, change: string) => {
    if (change && !map.changes.has(change)) failures.push(`${where}: unknown change ${change}`);
  };
  for (const row of map.owners) {
    if (row.owners.length === 0) failures.push(`${row.concept}: no owner`);
    for (const owner of row.owners)
      if (!existsSync(join(packageRoot, owner)))
        failures.push(`${row.concept}: owner ${owner} does not exist`);
    changeOf(row.concept, row.change);
  }
  for (const retired of map.retired) {
    if (!existsSync(join(packageRoot, retired.entry)))
      failures.push(`retired import ${retired.entry} does not exist`);
    changeOf(`retired import ${retired.entry}`, retired.change);
  }
  for (const known of map.violations) changeOf(`known violation ${known.violation}`, known.change);
  return failures;
}

function callerViolations(files: readonly SourceFile[]): Map<string, string> {
  const allowed = new Map(
    map.owners.map((row) => [row, callerGlobs(map, row.callers).map(globPattern)] as const),
  );
  const permits = (row: OwnerRow, path: string) =>
    row.owners.some((owner) => owns(owner, path)) ||
    allowed.get(row)!.some((pattern) => pattern.test(path));
  const edgeViolations = (file: SourceFile, edge: ImportEdge) =>
    map.owners
      .filter((row) => row.owners.some((owner) => owns(owner, edge.target)))
      .filter((row) => !permits(row, file.path))
      .map(
        (row) =>
          [
            `${file.path} imports ${edge.target}`,
            `${file.path}:${edge.line} imports ${edge.target}; ${row.concept} allows ${row.callers.join(", ")}`,
          ] as const,
      );
  return new Map(files.flatMap((file) => file.edges.flatMap((edge) => edgeViolations(file, edge))));
}

function importsRetired(file: SourceFile | undefined, retired: RetiredImport): boolean {
  return (
    file?.edges.some(
      (edge) =>
        edge.target === retired.entry &&
        (retired.names.length === 0 || edge.names.some((name) => retired.names.includes(name))),
    ) ?? false
  );
}

function staleExemptions(byPath: ReadonlyMap<string, SourceFile>): string[] {
  return map.retired.flatMap((retired) =>
    retired.importers
      .filter((importer) => !importsRetired(byPath.get(importer), retired))
      .map(
        (importer) =>
          `retired import ${retired.entry}: ${importer} no longer imports it; remove the exemption`,
      ),
  );
}

function secondStores(row: OwnerRow, file: SourceFile): (readonly [string, string])[] {
  return file.declarations
    .filter(({ name }) => row.markers.some((marker) => marker.test(name)))
    .map(({ name, line }) => [
      `${file.path} declares ${name}`,
      `${file.path}:${line} declares ${name}, a second store for ${row.concept}; owner is ${row.owners.join(", ")}`,
    ]);
}

function foreignConstructions(row: OwnerRow, file: SourceFile): (readonly [string, string])[] {
  return file.constructions
    .filter(({ name }) => row.stores.includes(name))
    .map(({ name, line }) => [
      `${file.path} constructs ${name}`,
      `${file.path}:${line} constructs ${name}; only ${row.owners.join(", ")} and the root party may`,
    ]);
}

function stateViolations(files: readonly SourceFile[]): Map<string, string> {
  const roots = callerGlobs(map, ["root"]).map(globPattern);
  const isRoot = (file: SourceFile) => roots.some((pattern) => pattern.test(file.path));
  const entries = map.owners.flatMap((row) =>
    files
      .filter((file) => !row.owners.some((owner) => owns(owner, file.path)))
      .flatMap((file) =>
        secondStores(row, file).concat(isRoot(file) ? [] : foreignConstructions(row, file)),
      ),
  );
  return new Map(entries);
}

function baselineFailures(violations: ReadonlyMap<string, string>, map: OwnersMap): string[] {
  const known = new Set(map.violations.map((entry) => entry.violation));
  const fresh = Array.from(violations).filter(([key]) => !useBaseline || !known.has(key));
  const fixed = useBaseline
    ? Array.from(known).filter((key) => !violations.has(key))
    : ([] as string[]);
  return fresh
    .map(([, message]) => message)
    .concat(fixed.map((key) => `known violation no longer occurs; remove its row: ${key}`));
}

const files = productionFiles().map(readSource);
const byPath = new Map(files.map((file) => [file.path, file]));
const violations = new Map([...callerViolations(files), ...stateViolations(files)]);
const failures = structureFailures()
  .concat(baselineFailures(violations, map))
  .concat(staleExemptions(byPath));
for (const line of failures) console.error(`owners: ${line}`);
console.log(
  `owners check: ${map.owners.length} concepts, ${files.length} production files, ${failures.length} failures`,
);
process.exitCode = failures.length ? 1 : 0;
