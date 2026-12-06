// Reads docs/architecture/owners.md, the one machine-readable map of concept owners.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

export const packageRoot = join(import.meta.dirname, "../..");
export const ownersPath = join(packageRoot, "../../docs/architecture/owners.md");
/** The map's path from the repository root, for reading it at another revision. */
export const ownersRepositoryPath = "docs/architecture/owners.md";

/** Production source; tests, tooling, scripts and the root build and config files are not. */
export const productionGlobs: readonly string[] = [
  "{index,runtime,support,vite,workspaces}.ts",
  "{adapter,browser,core,group,interrupt,link,memory,preview,proc,programs,testing,thread,vfs}/**/*.ts",
];

const productionPatterns = productionGlobs.map(globPattern);

const generatedRootDirs = new Set(["node_modules", "dist"]);

function isSkippedDir(relPath: string, name: string): boolean {
  if (name.startsWith(".")) return true;
  if (generatedRootDirs.has(name)) return true;
  return relPath === "network/target";
}

function walk(directory: string, root: string, files: string[]): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const relPath = relative(root, path).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      if (isSkippedDir(relPath, entry.name)) continue;
      walk(path, root, files);
      continue;
    }
    files.push(relPath);
  }
  return files;
}

export function isProduction(path: string): boolean {
  if (!path.endsWith(".ts") || path.endsWith(".d.ts") || path.endsWith(".test.ts")) return false;
  return productionPatterns.some((pattern) => pattern.test(path));
}

export function isProductionSourceOrDeclaration(path: string): boolean {
  if (!path.endsWith(".ts") || path.endsWith(".test.ts")) return false;
  return productionPatterns.some((pattern) => pattern.test(path));
}

function isTestFile(path: string): boolean {
  if (!path.endsWith(".ts") || path.endsWith(".d.ts")) return false;
  return path.startsWith("tests/") || path.endsWith(".test.ts");
}

/** Package-relative paths of all non-ignored files in the package directory. */
export function packageFiles(root = packageRoot): string[] {
  return walk(root, root, []);
}

/** Package-relative paths of every production TypeScript file. */
export function productionFiles(root = packageRoot): string[] {
  return packageFiles(root).filter(isProduction);
}

/** Package-relative paths of every test TypeScript file. */
export function testFiles(root = packageRoot): string[] {
  return packageFiles(root).filter(isTestFile);
}

export interface OwnerRow {
  readonly concept: string;
  readonly owners: readonly string[];
  readonly callers: readonly string[];
  /** Advisory: names that would declare this concept's state somewhere else. */
  readonly markers: readonly RegExp[];
  readonly change: string;
}

export interface RetiredImport {
  readonly entry: string;
  /** Empty means the whole module. */
  readonly names: readonly string[];
  readonly change: string;
}

/** One allowed edge: `importer` may import `names` (or, when empty, the whole module) from `entry`. */
export interface Exemption {
  readonly importer: string;
  readonly entry: string;
  readonly names: readonly string[];
}

interface KnownViolation {
  readonly violation: string;
  readonly change: string;
}

export interface OperationSet {
  readonly operations: string;
  /** The declaring file and the opcode object, message union or import module it declares. */
  readonly declared: string;
  readonly declaredSymbol: string;
  /** Sender files or globs, plus sender class+encoder (opcodes) or outbound send methods (messages). */
  readonly senders: readonly string[];
  readonly senderSymbols: readonly string[];
  readonly handlers: readonly string[];
  /** Dispatch functions (opcodes) or handler table symbols (guest imports). */
  readonly handlerSymbols: readonly string[];
}

export interface OwnersMap {
  readonly parties: ReadonlyMap<string, readonly string[]>;
  readonly owners: readonly OwnerRow[];
  readonly changes: ReadonlyMap<string, string>;
  readonly retired: readonly RetiredImport[];
  readonly exemptions: readonly Exemption[];
  readonly violations: readonly KnownViolation[];
  readonly operations: readonly OperationSet[];
  /** Undefined only in a map that predates the operation-set check, such as an older base. */
  readonly operationViolations: readonly KnownViolation[] | undefined;
}

/** Splits a Markdown table row on unescaped pipes. */
function cells(line: string): string[] {
  return line
    .slice(1, line.endsWith("|") ? -1 : undefined)
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replaceAll("\\|", "|"));
}

/** Backticked values in a cell, in order. */
function ticks(cell: string): string[] {
  return Array.from(cell.matchAll(/`([^`]+)`/g), (match) => match[1]!);
}

/** Data rows of every table under each `## ` heading. */
function sections(markdown: string): Map<string, string[][]> {
  const tables = new Map<string, string[][]>();
  let rows: string[][] | undefined;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("## ")) tables.set(line.slice(3).trim(), (rows = []));
    if (!rows || !line.startsWith("|") || /^\|[\s:|-]+\|$/.test(line)) continue;
    rows.push(cells(line));
  }
  // Drop each table's header row.
  for (const [heading, body] of tables) tables.set(heading, body.slice(1));
  return tables;
}

function optionalTable(
  tables: Map<string, string[][]>,
  heading: string,
  columns: number,
): string[][] | undefined {
  const rows = tables.get(heading);
  if (!rows) return undefined;
  const malformed = rows.find((row) => row.length !== columns);
  if (malformed)
    throw new Error(`owners map: "${heading}" row has ${malformed.length} cells: ${malformed}`);
  return rows;
}

function table(tables: Map<string, string[][]>, heading: string, columns: number): string[][] {
  const rows = optionalTable(tables, heading, columns);
  if (!rows) throw new Error(`owners map: missing section "## ${heading}"`);
  return rows;
}

const isPath = (token: string) => token.includes("/") || /\.(ts|md)$/.test(token);

/** Splits a cell into its path tokens and its one symbol token. */
function pathsAndSymbol(cell: string): [string[], string] {
  const tokens = ticks(cell);
  return [tokens.filter(isPath), tokens.find((token) => !isPath(token)) ?? ""];
}

function operationSet([name, declared, senders, handlers]: string[]): OperationSet {
  const [declaredPaths, declaredSymbol] = pathsAndSymbol(declared!);
  const senderTokens = ticks(senders!);
  return {
    operations: name!.replaceAll("`", ""),
    declared: declaredPaths[0] ?? "",
    declaredSymbol,
    senders: senderTokens.filter(isPath),
    senderSymbols: senderTokens.filter((token) => !isPath(token)),
    handlers: ticks(handlers!).filter(isPath),
    handlerSymbols: ticks(handlers!).filter((token) => !isPath(token)),
  };
}

const knownViolation = ([violation, change]: string[]): KnownViolation => ({
  violation: violation!.replaceAll("`", ""),
  change: ticks(change!)[0] ?? "",
});

const isPattern = (token: string) => token.startsWith("/") && token.endsWith("/");

export function parseOwners(markdown: string, allowMissingOperations = false): OwnersMap {
  const tables = sections(markdown);
  const parties = new Map(
    table(tables, "Parties", 2).map(([party, files]) => [ticks(party!)[0]!, ticks(files!)]),
  );
  const owners = table(tables, "Owners", 5).map(([concept, owner, callers, state, change]) => ({
    concept: concept!,
    owners: ticks(owner!),
    callers: ticks(callers!),
    markers: ticks(state!)
      .filter(isPattern)
      .map((token) => new RegExp(token.slice(1, -1))),
    change: ticks(change!)[0] ?? "",
  }));
  const changes = new Map(
    table(tables, "Changes", 2).map(([change, effect]) => [ticks(change!)[0]!, effect!]),
  );
  const retired = table(tables, "Retired imports", 3).map(([entry, names, change]) => ({
    entry: ticks(entry!)[0]!,
    names: ticks(names!),
    change: ticks(change!)[0] ?? "",
  }));
  const exemptions = table(tables, "Retired import exemptions", 3).map(
    ([importer, entry, names]) => ({
      importer: ticks(importer!)[0]!,
      entry: ticks(entry!)[0]!,
      names: ticks(names!),
    }),
  );
  const violations = table(tables, "Known violations", 2).map(knownViolation);
  const readOpTable = allowMissingOperations ? optionalTable : table;
  const operations = (readOpTable(tables, "Operation sets", 4) ?? []).map(operationSet);
  const operationViolations = readOpTable(tables, "Operation violations", 2)?.map(knownViolation);
  return {
    parties,
    owners,
    changes,
    retired,
    exemptions,
    violations,
    operations,
    operationViolations,
  };
}

export function readOwners(path = ownersPath, allowMissingOperations = false): OwnersMap {
  return parseOwners(readFileSync(path, "utf8"), allowMissingOperations);
}

/** Matches a repo-style glob (`**`, `*`, `{a,b}`) against a package-relative path. */
export function globPattern(glob: string): RegExp {
  const source = glob
    .replace(/[.+^$()[\]\\|]/g, "\\$&")
    .replace(/\{([^}]+)\}/g, (_, options: string) => `(${options.split(",").join("|")})`)
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replaceAll("\u0000", "(.*/)?")
    .replaceAll("\u0001", ".*");
  return new RegExp(`^${source}$`);
}

/** Expands party names to their file globs; other tokens are globs already. */
export function callerGlobs(map: OwnersMap, callers: readonly string[]): string[] {
  return callers.flatMap((caller) => map.parties.get(caller) ?? [caller]);
}
