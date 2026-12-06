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
//   [--manifest <package.json>] [--no-baseline]
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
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
  type OperationSet,
  type OwnerRow,
  type OwnersMap,
  type RetiredImport,
} from "./map.ts";
import { importEdges, lineAt, parseCached, type ImportEdge, type Parsed } from "./graph.ts";
import { operationViolations, type OperationSession } from "./operations.ts";

interface Named {
  readonly name: string;
  readonly line: number;
}

interface SourceFile {
  readonly path: string;
  readonly edges: readonly ImportEdge[];
  readonly declarations: readonly Named[];
}

/** Creates a content-verified parse cache scoped to one probe session. */
export function createOwnersSession(): OperationSession {
  return {
    parsed: new Map(),
    sourceFiles: new Map(),
  };
}

export interface CheckOwnersOptions {
  readonly mapPath?: string;
  readonly baseMapPath?: string;
  readonly baseRef?: string;
  readonly manifestPath?: string;
  readonly useBaseline?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly session?: OperationSession;
}

export interface CheckOwnersResult {
  readonly exit: number;
  readonly output: string;
  readonly advisories: readonly string[];
  readonly failures: readonly string[];
  readonly summary: string;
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

function readSource(path: string, session?: OperationSession): SourceFile {
  const loaded = parseCached(path, packageRoot, session);
  if (!loaded) throw new Error(`owners: source file disappeared: ${path}`);
  const { text, parsed } = loaded;
  const declarations = parsed.program.body.flatMap((statement) =>
    declaredNames(statement).map(({ name, start }) => ({ name, line: lineAt(text, start) })),
  );
  return { path, edges: importEdges(path, text, parsed), declarations };
}

function owns(owner: string, path: string): boolean {
  return owner.endsWith("/") ? path.startsWith(owner) : path === owner;
}

const isGlob = (path: string) => /[*?{]/.test(path);

function operationSetFailures(rows: readonly OperationSet[]): string[] {
  if (rows.length === 0) return ["operation sets table is empty"];
  const failures: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row.operations) failures.push("operation set has no name");
    else if (seen.has(row.operations)) failures.push(`duplicate operation set "${row.operations}"`);
    seen.add(row.operations);
    if (!row.declared || !existsSync(join(packageRoot, row.declared)))
      failures.push(`operation set "${row.operations}": declared ${row.declared} does not exist`);
    if (!row.declaredSymbol)
      failures.push(`operation set "${row.operations}": missing declared symbol`);
    if (row.senders.length === 0)
      failures.push(`operation set "${row.operations}": missing senders`);
    for (const sender of row.senders.filter((path) => !isGlob(path)))
      if (!existsSync(join(packageRoot, sender)))
        failures.push(`operation set "${row.operations}": sender ${sender} does not exist`);
    if (row.handlers.length === 0)
      failures.push(`operation set "${row.operations}": missing handlers`);
    for (const handler of row.handlers.filter((path) => !isGlob(path)))
      if (!existsSync(join(packageRoot, handler)))
        failures.push(`operation set "${row.operations}": handler ${handler} does not exist`);
    if (row.handlerSymbols.length === 0)
      failures.push(`operation set "${row.operations}": missing handler symbols`);
    if (!row.declared.endsWith(".md") && row.senderSymbols.length === 0)
      failures.push(`operation set "${row.operations}": missing sender symbols`);
  }
  return failures;
}

function structureFailures(map: OwnersMap): string[] {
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
  return failures.concat(operationSetFailures(map.operations));
}

function callerViolations(map: OwnersMap, files: readonly SourceFile[]): Map<string, string> {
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
function edgeLoads(map: OwnersMap, file: SourceFile, edge: ImportEdge): [string, string][] {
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
function retiredLoads(map: OwnersMap, files: readonly SourceFile[]): Map<string, string> {
  return new Map(files.flatMap((file) => file.edges.flatMap((edge) => edgeLoads(map, file, edge))));
}

function retiredFailures(map: OwnersMap, files: readonly SourceFile[]): string[] {
  const loads = retiredLoads(map, files);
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

function advisoryNames(map: OwnersMap, files: readonly SourceFile[]): string[] {
  return map.owners.flatMap((row) => files.flatMap((file) => strayNames(row, file)));
}

function baselineFailures(
  violations: ReadonlyMap<string, string>,
  baseline: readonly { readonly violation: string }[],
  useBaseline: boolean,
): string[] {
  const known = new Set(baseline.map((entry) => entry.violation));
  const fresh = Array.from(violations).filter(([key]) => !useBaseline || !known.has(key));
  const fixed = useBaseline ? Array.from(known).filter((key) => !violations.has(key)) : [];
  return fresh
    .map(([, message]) => message)
    .concat(fixed.map((key) => `known violation no longer occurs; remove its row: ${key}`));
}

function git(repository: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd: repository,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * The comparison base's map. Undefined only when the base commit exists and has no map yet; a
 * missing ref, an unreadable map or one that does not parse throws.
 */
function baseMap(options: CheckOwnersOptions, env: NodeJS.ProcessEnv): OwnersMap | undefined {
  if (options.baseMapPath) return readOwners(options.baseMapPath, true);
  const repository = join(packageRoot, "../..");
  const ref = options.baseRef ?? resolveBaseRef(repository, env);
  let commit: string;
  try {
    commit = git(repository, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], env).trim();
  } catch {
    throw new Error(`comparison base ${ref} is not a commit`);
  }
  if (!git(repository, ["ls-tree", commit, "--", ownersRepositoryPath], env).trim())
    return undefined;
  const source = git(repository, ["show", `${commit}:${ownersRepositoryPath}`], env);
  try {
    return parseOwners(source, true);
  } catch (error) {
    throw new Error(`owners map at comparison base ${ref} does not parse: ${String(error)}`);
  }
}

/** Allowances may only shrink: nothing may be added to a table the base already has. */
function growthFailures(
  map: OwnersMap,
  options: CheckOwnersOptions,
  env: NodeJS.ProcessEnv,
): string[] {
  let base: OwnersMap | undefined;
  try {
    base = baseMap(options, env);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  if (!base) return removedSets(map, undefined);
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
  return addedViolations.concat(addedEdges).concat(removedSets(map, base));
}

const declarationId = (row: Pick<OperationSet, "declared" | "declaredSymbol">) =>
  `${row.declared}#${row.declaredSymbol}`;

/** Canonical transport contracts required whenever their declaring file exists. */
const requiredContracts: readonly {
  readonly operations: string;
  readonly declared: string;
  readonly declaredSymbol: string;
}[] = [
  {
    operations: "VFS requests",
    declared: "vfs/transport/lane-layout.ts",
    declaredSymbol: "VfsOpcode",
  },
  {
    operations: "Owner control messages",
    declared: "proc/owner/service.ts",
    declaredSymbol: "OwnerControlMessage",
  },
  {
    operations: "Owner page messages",
    declared: "proc/owner/service.ts",
    declaredSymbol: "OwnerPageMessage",
  },
  {
    operations: "runtime_proc imports",
    declared: "../../docs/host-abi.md",
    declaredSymbol: "runtime_proc",
  },
  {
    operations: "runtime_fs imports",
    declared: "../../docs/host-abi.md",
    declaredSymbol: "runtime_fs",
  },
  {
    operations: "runtime_shm imports",
    declared: "../../docs/host-abi.md",
    declaredSymbol: "runtime_shm",
  },
];

/** An operation set stays in the map (by declaration identity) while its declaring file exists. */
function removedSets(map: OwnersMap, base: OwnersMap | undefined): string[] {
  const current = new Set(map.operations.map(declarationId));
  const expected = base?.operations.length ? base.operations : requiredContracts;
  return expected
    .filter((row) => !current.has(declarationId(row)))
    .filter((row) => existsSync(join(packageRoot, row.declared)))
    .map(
      (row) =>
        `operation set "${row.operations}" (${row.declaredSymbol}) was removed while ${row.declared} still declares it`,
    );
}

/** Runs the full owners and operation-set check once against the current checkout. */
export async function checkOwners(options: CheckOwnersOptions = {}): Promise<CheckOwnersResult> {
  let map: OwnersMap;
  try {
    map = readOwners(options.mapPath ?? ownersPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exit: 1, output: message, advisories: [], failures: [message], summary: "" };
  }
  const useBaseline = options.useBaseline ?? true;
  const env = options.env ?? process.env;
  const files = productionFiles().map((path) => readSource(path, options.session));
  const opStructure = operationSetFailures(map.operations);
  const opChecks = opStructure.length
    ? []
    : baselineFailures(
        await operationViolations(map.operations, options.manifestPath, options.session),
        map.operationViolations ?? [],
        useBaseline,
      );
  const failures = structureFailures(map)
    .concat(baselineFailures(callerViolations(map, files), map.violations, useBaseline))
    .concat(opChecks)
    .concat(retiredFailures(map, files))
    .concat(growthFailures(map, options, env));
  const advisories = advisoryNames(map, files);
  const summary = `owners check: ${map.owners.length} concepts, ${files.length} production files, ${failures.length} failures`;
  const lines = advisories.concat(
    failures.map((line) => `owners: ${line}`),
    [summary],
  );
  return {
    exit: failures.length ? 1 : 0,
    output: `${lines.join("\n")}\n`,
    advisories,
    failures,
    summary,
  };
}

function cliOptions(argv: readonly string[]): CheckOwnersOptions {
  const option = (name: string) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  return {
    mapPath: option("--map"),
    baseMapPath: option("--base-map"),
    baseRef: option("--base-ref"),
    manifestPath: option("--manifest"),
    useBaseline: !argv.includes("--no-baseline"),
  };
}

if (import.meta.main) {
  const result = await checkOwners(cliOptions(process.argv.slice(2)));
  for (const line of result.advisories) console.log(line);
  for (const line of result.failures) console.error(`owners: ${line}`);
  if (result.summary) console.log(result.summary);
  process.exitCode = result.exit;
}
