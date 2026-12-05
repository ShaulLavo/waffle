// Checks docs/architecture/owners.md against the code. Every import below is resolved to a file
// first, so any spelling of a path, a re-export, a namespace import, a side-effect import, a
// literal dynamic import or an inline `import("…").Type` counts.
// - Every owner path exists, and every change the map names is defined.
// - Every production import of an owner module comes from an allowed caller.
// - No production file loads a retired import unless an exemption names that importer, entry and
//   name; every exemption still matches a load, and every listed name is retired.
// - Allowances only shrink: no known violation or exemption may be added relative to the
//   comparison base (see scripts/quality-duplicates.ts), except in a table the base lacks. A base
//   commit with no map is the bootstrap; a missing ref or a base map that fails to read or parse
//   fails the check.
// - Each transport in "Operation sets" matches its declared operations, senders and handlers both
//   ways (see operations.ts), apart from the rows in "Operation violations".
// State-name patterns are advisory: a match outside the owner is reported and never fails.
// Usage: bun tooling/owners/check.ts [--map <owners.md>] [--base-map <owners.md> | --base-ref <ref>]
//   [--no-baseline]
import { parseSync } from "oxc-parser";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { resolveBaseRef } from "../../scripts/quality-duplicates.ts";
import {
  callerGlobs,
  globPattern,
  ownersPath,
  ownersRepositoryPath,
  packageRoot,
  parseOwners,
  productionFiles,
  readOwners,
  type Exemption,
  type OwnerRow,
  type OwnersMap,
  type RetiredImport,
} from "./map.ts";
import { isNode as isAstNode, operationViolations, type Node as AstNode } from "./operations.ts";

/** One import edge. `*` in `names` means the importer loads every export of `target`. */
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
}

const argv = process.argv.slice(2);
const option = (name: string) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const mapPath = option("--map") ?? ownersPath;
const map = readOwners(mapPath);
const useBaseline = !argv.includes("--no-baseline");

/** Resolves a relative specifier to a package-relative `.ts` path. */
function resolveSpecifier(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const target = normalize(join(dirname(from), specifier)).replace(/\/$/, "");
  if (target.endsWith(".ts")) return target;
  if (target.endsWith(".js")) return target.slice(0, -3) + ".ts";
  if (existsSync(join(packageRoot, `${target}.ts`))) return `${target}.ts`;
  return join(target, "index.ts");
}

function lineAt(source: string, offset: number): number {
  return source.slice(0, offset).split("\n").length;
}

type Parsed = ReturnType<typeof parseSync>;
type ImportName = { readonly kind: string; readonly name?: string | null };

/** A named import or re-export loads that name; anything else loads the whole module. */
const loaded = (importName: ImportName) =>
  importName.kind === "Name" && importName.name ? importName.name : "*";

/** Every `import()` expression and inline `import("…").Type` in the program. */
function importNodes(program: unknown): AstNode[] {
  const found: AstNode[] = [];
  const stack: unknown[] = [program];
  while (stack.length) {
    const value = stack.pop();
    if (Array.isArray(value)) stack.push(...value);
    if (!isAstNode(value)) continue;
    if (value.type === "ImportExpression" || value.type === "TSImportType") found.push(value);
    stack.push(...Object.values(value));
  }
  return found;
}

/** The decoded specifier of a string literal or a template literal without substitutions. */
function literalValue(node: unknown): string | undefined {
  if (!isAstNode(node)) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type !== "TemplateLiteral" || (node.expressions as unknown[]).length) return undefined;
  const [quasi] = node.quasis as { value: { cooked: string | null } }[];
  return quasi?.value.cooked ?? undefined;
}

/** The name `import("…").Name.Inner` takes from its module: the qualifier's leftmost part. */
function qualifierName(node: unknown): string {
  let current = node;
  while (isAstNode(current) && current.type === "TSQualifiedName") current = current.left;
  return isAstNode(current) && current.type === "Identifier" ? String(current.name) : "*";
}

function importEdges(path: string, source: string, parsed: Parsed): ImportEdge[] {
  const edges: ImportEdge[] = [];
  const add = (specifier: string, start: number, names: readonly string[]) => {
    const target = resolveSpecifier(path, specifier);
    if (target) edges.push({ target, line: lineAt(source, start), names });
  };
  for (const item of parsed.module.staticImports) {
    const names = item.entries.map((entry) => loaded(entry.importName));
    add(item.moduleRequest.value, item.start, names.length ? names : ["*"]);
  }
  for (const item of parsed.module.staticExports)
    for (const entry of item.entries)
      if (entry.moduleRequest)
        add(entry.moduleRequest.value, item.start, [loaded(entry.importName)]);
  // Computed specifiers are not analyzed.
  for (const node of importNodes(parsed.program)) {
    const specifier = literalValue(node.source);
    const names = node.type === "TSImportType" ? [qualifierName(node.qualifier)] : ["*"];
    if (specifier) add(specifier, node.start, names);
  }
  return edges;
}

const declarationTypes = new Set([
  "ClassDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSEnumDeclaration",
]);

type Statement = Parsed["program"]["body"][number];

/** Top-level classes, interfaces, type aliases, enums and exported constants. */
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

function readSource(path: string): SourceFile {
  const source = readFileSync(join(packageRoot, path), "utf8");
  const parsed = parseSync(path, source);
  const declarations = parsed.program.body.flatMap((statement) =>
    declaredNames(statement).map(({ name, start }) => ({ name, line: lineAt(source, start) })),
  );
  return { path, edges: importEdges(path, source, parsed), declarations };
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
  for (const known of map.violations.concat(map.operationViolations ?? []))
    changeOf(`known violation ${known.violation}`, known.change);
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

/** The retired names an edge loads: every name of a whole-module row, or the named ones. */
function retiredNames(row: RetiredImport, edge: ImportEdge): string[] {
  if (row.names.length === 0) return ["*"];
  if (edge.names.includes("*")) return Array.from(row.names);
  return row.names.filter((name) => edge.names.includes(name));
}

const exemptionKey = (importer: string, entry: string, name: string) =>
  name === "*" ? `${importer} imports ${entry}` : `${importer} imports ${name} from ${entry}`;

function allowedEdges(exemptions: readonly Exemption[]): Set<string> {
  return new Set(
    exemptions.flatMap((exemption) =>
      (exemption.names.length ? exemption.names : ["*"]).map((name) =>
        exemptionKey(exemption.importer, exemption.entry, name),
      ),
    ),
  );
}

/** The retired loads of one edge, keyed per importer, entry and name. */
function edgeLoads(file: SourceFile, edge: ImportEdge): [string, string][] {
  return map.retired
    .filter((retired) => retired.entry === edge.target)
    .flatMap((row) =>
      retiredNames(row, edge).map((name): [string, string] => [
        exemptionKey(file.path, row.entry, name),
        `${file.path}:${edge.line} loads ${name === "*" ? row.entry : `${name} from ${row.entry}`}, retired by ${row.change}`,
      ]),
    );
}

/** Every retired load in production, keyed per importer, entry and name. */
function retiredLoads(files: readonly SourceFile[]): Map<string, string> {
  return new Map(files.flatMap((file) => file.edges.flatMap((edge) => edgeLoads(file, edge))));
}

function retiredFailures(files: readonly SourceFile[]): string[] {
  const loads = retiredLoads(files);
  const allowed = allowedEdges(map.exemptions);
  const unexempted = Array.from(loads)
    .filter(([key]) => !allowed.has(key))
    .map(([, message]) => message);
  const stale = Array.from(allowed)
    .filter((key) => !loads.has(key))
    .map((key) => `exemption matches no retired load; remove it: ${key}`);
  return unexempted.concat(stale);
}

/** Declarations in `file` that match `row`'s state patterns, unless `file` is its owner. */
function strayNames(row: OwnerRow, file: SourceFile): string[] {
  if (row.owners.some((owner) => owns(owner, file.path))) return [];
  return file.declarations
    .filter(({ name }) => row.markers.some((marker) => marker.test(name)))
    .map(({ name, line }) => `advisory: ${file.path}:${line} declares ${name} (${row.concept})`);
}

function advisoryNames(files: readonly SourceFile[]): string[] {
  return map.owners.flatMap((row) => files.flatMap((file) => strayNames(row, file)));
}

function baselineFailures(
  violations: ReadonlyMap<string, string>,
  baseline: readonly { readonly violation: string }[],
): string[] {
  const known = new Set(baseline.map((entry) => entry.violation));
  const fresh = Array.from(violations).filter(([key]) => !useBaseline || !known.has(key));
  const fixed = useBaseline ? Array.from(known).filter((key) => !violations.has(key)) : [];
  return fresh
    .map(([, message]) => message)
    .concat(fixed.map((key) => `known violation no longer occurs; remove its row: ${key}`));
}

function git(repository: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: repository,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * The comparison base's map. Undefined only when the base commit exists and has no map yet; a
 * missing ref, an unreadable map or one that does not parse throws.
 */
function baseMap(): OwnersMap | undefined {
  const explicit = option("--base-map");
  if (explicit) return readOwners(explicit);
  const repository = join(packageRoot, "../..");
  const ref = option("--base-ref") ?? resolveBaseRef(repository, process.env);
  let commit: string;
  try {
    commit = git(repository, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim();
  } catch {
    throw new Error(`comparison base ${ref} is not a commit`);
  }
  if (!git(repository, ["ls-tree", commit, "--", ownersRepositoryPath]).trim()) return undefined;
  const source = git(repository, ["show", `${commit}:${ownersRepositoryPath}`]);
  try {
    return parseOwners(source);
  } catch (error) {
    throw new Error(`owners map at comparison base ${ref} does not parse: ${String(error)}`);
  }
}

/** Allowances may only shrink: nothing may be added to a table the base already has. */
function growthFailures(): string[] {
  let base: OwnersMap | undefined;
  try {
    base = baseMap();
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  if (!base) return [];
  const added = (
    table: string,
    current: readonly { readonly violation: string }[],
    earlier: readonly { readonly violation: string }[] | undefined,
  ) => {
    if (!earlier) return [];
    const known = new Set(earlier.map((entry) => entry.violation));
    return current
      .filter((entry) => !known.has(entry.violation))
      .map((entry) => `${table} may only shrink; added: ${entry.violation}`);
  };
  const addedViolations = added("known violations", map.violations, base.violations).concat(
    added("operation violations", map.operationViolations ?? [], base.operationViolations),
  );
  const baseEdges = allowedEdges(base.exemptions);
  const addedEdges = Array.from(allowedEdges(map.exemptions))
    .filter((key) => !baseEdges.has(key))
    .map((key) => `retired import exemptions may only shrink; added: ${key}`);
  return addedViolations.concat(addedEdges);
}

const files = productionFiles().map(readSource);
const failures = structureFailures()
  .concat(baselineFailures(callerViolations(files), map.violations))
  .concat(baselineFailures(operationViolations(map.operations), map.operationViolations ?? []))
  .concat(retiredFailures(files))
  .concat(growthFailures());
for (const line of advisoryNames(files)) console.log(line);
for (const line of failures) console.error(`owners: ${line}`);
console.log(
  `owners check: ${map.owners.length} concepts, ${files.length} production files, ${failures.length} failures`,
);
process.exitCode = failures.length ? 1 : 0;
