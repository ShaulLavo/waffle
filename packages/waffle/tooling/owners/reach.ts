// Advisory production reachability discovery report.
// Reuses graph.ts (resolved runtime package exports + Worker/SharedWorker entries) and map.ts
// (production file inventory) with typescript-api to report:
// - production files unreachable from resolved runtime exports + Worker entries;
// - production declarations referenced only from tests/ or unreferenced anywhere.
// Discovery report only; never a blocking CI gate or sole authorization to delete code.
// Usage: bun tooling/owners/reach.ts [--manifest <package.json>] [--json] [path-filter...]
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript-api";
import { packageRoots, reachableGraph, type ReachableGraph } from "./graph.ts";
import { isProduction, packageRoot, productionFiles } from "./map.ts";

type DeclarationKind =
  | "function"
  | "class"
  | "variable"
  | "type"
  | "interface"
  | "enum"
  | "method"
  | "accessor";

interface DeclarationFinding {
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly kind: DeclarationKind;
  readonly exported: boolean;
  readonly testFiles: readonly string[];
  readonly transitiveTestOnly?: boolean;
}

interface ReachOptions {
  readonly manifestPath?: string;
  readonly filters?: readonly string[];
}

export interface ReachReport {
  readonly manifest: string;
  readonly filters: readonly string[];
  readonly exportRoots: readonly string[];
  readonly workerEntries: readonly string[];
  readonly summary: {
    readonly productionFiles: number;
    readonly reachableFiles: number;
    readonly unreachableFiles: number;
    readonly declarationsChecked: number;
    readonly liveDeclarations: number;
    readonly testOnlyDeclarations: number;
    readonly unreferencedDeclarations: number;
  };
  readonly unreachableFiles: readonly string[];
  readonly testOnly: readonly DeclarationFinding[];
  readonly unreferenced: readonly DeclarationFinding[];
}

interface TrackedDecl {
  readonly id: string;
  readonly file: string;
  readonly absFile: string;
  readonly line: number;
  readonly name: string;
  readonly kind: DeclarationKind;
  readonly exported: boolean;
  readonly node: ts.Node;
  readonly nameNode: ts.Node;
  readonly ownerClassId?: string;
  readonly memberName?: string;
  readonly isPrivateMember?: boolean;
}

interface DeclIndex {
  readonly list: TrackedDecl[];
  readonly byNode: Map<ts.Node, TrackedDecl>;
}

const implicitMemberNames = new Set(["toString", "valueOf", "toJSON", "then", "handleEvent"]);
const skippedDirs = new Set(["node_modules", "dist", "target"]);

function toPosix(path: string): string {
  return path.replaceAll("\\", "/");
}

function normalizeFilter(raw: string): string {
  const cleaned = toPosix(raw).replace(/^\.\//, "").replace(/\/+$/, "");
  return raw.endsWith("/") && cleaned.length > 0 ? `${cleaned}/` : cleaned;
}

function matchesFilters(path: string, filters: readonly string[]): boolean {
  if (filters.length === 0) return true;
  return filters.some((filter) =>
    filter.endsWith("/")
      ? path.startsWith(filter)
      : path === filter || path.startsWith(`${filter}/`),
  );
}

function walkTestFiles(directory: string, root: string, found: string[]): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (skippedDirs.has(entry.name) || entry.name.startsWith(".")) continue;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      walkTestFiles(fullPath, root, found);
      continue;
    }
    const relPath = toPosix(relative(root, fullPath));
    if (!relPath.endsWith(".ts") || relPath.endsWith(".d.ts")) continue;
    if (relPath.startsWith("tests/") || relPath.endsWith(".test.ts")) found.push(relPath);
  }
  return found;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false;
}

function isTypeOnlyImport(statement: ts.ImportDeclaration): boolean {
  const clause = statement.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  if (!bindings || !ts.isNamedImports(bindings)) return false;
  return bindings.elements.length > 0 && bindings.elements.every((el) => el.isTypeOnly);
}

function isTypeOnlyExport(statement: ts.ExportDeclaration): boolean {
  if (statement.isTypeOnly) return true;
  const clause = statement.exportClause;
  if (!clause || !ts.isNamedExports(clause)) return false;
  return clause.elements.length > 0 && clause.elements.every((el) => el.isTypeOnly);
}

function isTypeOnlyStatement(statement: ts.Statement): boolean {
  if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) return true;
  if (ts.isImportDeclaration(statement)) return isTypeOnlyImport(statement);
  if (ts.isExportDeclaration(statement)) return isTypeOnlyExport(statement);
  return hasModifier(statement, ts.SyntaxKind.DeclareKeyword);
}

function isPureTypeFile(sourceFile: ts.SourceFile): boolean {
  return sourceFile.statements.length > 0 && sourceFile.statements.every(isTypeOnlyStatement);
}

function createService(root: string, fileNames: readonly string[]): ts.LanguageService {
  const snapshots = new Map<string, ts.IScriptSnapshot | undefined>();
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => Array.from(fileNames),
    getScriptVersion: () => "1",
    getScriptSnapshot: (fileName) => {
      if (snapshots.has(fileName)) return snapshots.get(fileName);
      let snapshot: ts.IScriptSnapshot | undefined;
      try {
        snapshot = ts.ScriptSnapshot.fromString(readFileSync(fileName, "utf8"));
      } catch {
        snapshot = undefined;
      }
      snapshots.set(fileName, snapshot);
      return snapshot;
    },
    getCurrentDirectory: () => root,
    getCompilationSettings: () => ({
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
      noEmit: true,
      skipLibCheck: true,
      strict: true,
      types: [],
      allowJs: false,
    }),
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  };
  return ts.createLanguageService(host, ts.createDocumentRegistry());
}

function addDecl(
  index: DeclIndex,
  file: string,
  sourceFile: ts.SourceFile,
  node: ts.Node,
  nameNode: ts.Node,
  name: string,
  kind: DeclarationKind,
  exported: boolean,
  extra?: Pick<TrackedDecl, "ownerClassId" | "memberName" | "isPrivateMember">,
): TrackedDecl {
  const line = sourceFile.getLineAndCharacterOfPosition(nameNode.getStart(sourceFile)).line + 1;
  const decl: TrackedDecl = {
    id: `${file}:${line}:${name}`,
    file,
    absFile: sourceFile.fileName,
    line,
    name,
    kind,
    exported,
    node,
    nameNode,
    ...extra,
  };
  index.list.push(decl);
  index.byNode.set(node, decl);
  return decl;
}

function memberKind(member: ts.ClassElement): "method" | "accessor" | undefined {
  if (ts.isMethodDeclaration(member)) return member.body ? "method" : undefined;
  if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
    return member.body ? "accessor" : undefined;
  }
  return undefined;
}

function collectClassMembers(
  index: DeclIndex,
  file: string,
  sourceFile: ts.SourceFile,
  classDecl: ts.ClassDeclaration,
  classRecord: TrackedDecl,
): void {
  const className = classDecl.name?.text;
  if (!className) return;
  for (const member of classDecl.members) {
    const kind = memberKind(member);
    if (!kind || !member.name || ts.isComputedPropertyName(member.name)) continue;
    const memberName =
      ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name)
        ? member.name.text
        : member.name.getText(sourceFile);
    const isPrivateMember =
      ts.isPrivateIdentifier(member.name) || hasModifier(member, ts.SyntaxKind.PrivateKeyword);
    addDecl(
      index,
      file,
      sourceFile,
      member,
      member.name,
      `${className}.${memberName}`,
      kind,
      false,
      { ownerClassId: classRecord.id, memberName, isPrivateMember },
    );
  }
}

function collectStatementDecls(
  index: DeclIndex,
  file: string,
  sourceFile: ts.SourceFile,
  statement: ts.Statement,
): void {
  const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
  if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
    addDecl(
      index,
      file,
      sourceFile,
      statement,
      statement.name,
      statement.name.text,
      "function",
      exported,
    );
    return;
  }
  if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) continue;
      addDecl(
        index,
        file,
        sourceFile,
        declaration,
        declaration.name,
        declaration.name.text,
        "variable",
        exported,
      );
    }
    return;
  }
  if (ts.isClassDeclaration(statement) && statement.name) {
    const record = addDecl(
      index,
      file,
      sourceFile,
      statement,
      statement.name,
      statement.name.text,
      "class",
      exported,
    );
    collectClassMembers(index, file, sourceFile, statement, record);
    return;
  }
  if (ts.isInterfaceDeclaration(statement)) {
    addDecl(
      index,
      file,
      sourceFile,
      statement,
      statement.name,
      statement.name.text,
      "interface",
      exported,
    );
    return;
  }
  if (ts.isTypeAliasDeclaration(statement)) {
    addDecl(
      index,
      file,
      sourceFile,
      statement,
      statement.name,
      statement.name.text,
      "type",
      exported,
    );
    return;
  }
  if (ts.isEnumDeclaration(statement)) {
    addDecl(
      index,
      file,
      sourceFile,
      statement,
      statement.name,
      statement.name.text,
      "enum",
      exported,
    );
  }
}

function collectDeclarations(
  program: ts.Program,
  root: string,
  targetFiles: readonly string[],
): DeclIndex {
  const index: DeclIndex = { list: [], byNode: new Map() };
  for (const relPath of targetFiles) {
    const sourceFile = program.getSourceFile(resolve(root, relPath));
    if (!sourceFile) continue;
    for (const statement of sourceFile.statements) {
      collectStatementDecls(index, relPath, sourceFile, statement);
    }
  }
  return index;
}

function collectPublicExportNodes(
  program: ts.Program,
  root: string,
  entryRoots: ReadonlySet<string>,
): Set<ts.Node> {
  const checker = program.getTypeChecker();
  const nodes = new Set<ts.Node>();
  for (const entryRel of entryRoots) {
    const sourceFile = program.getSourceFile(resolve(root, entryRel));
    if (!sourceFile) continue;
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    if (!moduleSymbol) continue;
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const resolved =
        exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      for (const declaration of resolved.getDeclarations() ?? []) nodes.add(declaration);
    }
  }
  return nodes;
}

function nodeAt(sourceFile: ts.SourceFile, pos: number): ts.Node {
  let found: ts.Node = sourceFile;
  const visit = (node: ts.Node) => {
    if (pos < node.getStart(sourceFile) || pos >= node.getEnd()) return;
    found = node;
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return found;
}

function findOwnerDecl(
  node: ts.Node,
  byNode: ReadonlyMap<ts.Node, TrackedDecl>,
): TrackedDecl | undefined {
  let current: ts.Node | undefined = node;
  while (current) {
    const hit = byNode.get(current);
    if (hit) return hit;
    current = current.parent;
  }
  return undefined;
}

function refContext(node: ts.Node): "import" | "export" | "use" {
  let current: ts.Node | undefined = node;
  while (current) {
    if (ts.isImportDeclaration(current) || ts.isImportEqualsDeclaration(current)) return "import";
    if (ts.isExportDeclaration(current) || ts.isExportAssignment(current)) return "export";
    current = current.parent;
  }
  return "use";
}

function isTypeDecl(decl: TrackedDecl): boolean {
  return decl.kind === "type" || decl.kind === "interface";
}

function addSetEntry(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

interface RefGraph {
  readonly liveRoots: Set<string>;
  readonly edges: Map<string, Set<string>>;
  readonly testRefs: Map<string, Set<string>>;
}

interface ClassifyEnv {
  readonly root: string;
  readonly program: ts.Program;
  readonly service: ts.LanguageService;
  readonly decls: DeclIndex;
  readonly graph: ReachableGraph;
  readonly entryRoots: ReadonlySet<string>;
  readonly prodSet: ReadonlySet<string>;
}

function seedPublicAndImplicitRoots(
  env: ClassifyEnv,
  publicNodes: ReadonlySet<ts.Node>,
  refs: RefGraph,
): void {
  const publicClassIds = new Set<string>();
  for (const decl of env.decls.list) {
    if (!publicNodes.has(decl.node)) continue;
    refs.liveRoots.add(decl.id);
    if (decl.kind === "class") publicClassIds.add(decl.id);
  }
  for (const decl of env.decls.list) {
    if (!decl.ownerClassId) continue;
    if (!decl.isPrivateMember && publicClassIds.has(decl.ownerClassId)) {
      refs.liveRoots.add(decl.id);
    }
    if (decl.memberName && implicitMemberNames.has(decl.memberName)) {
      addSetEntry(refs.edges, decl.ownerClassId, decl.id);
    }
  }
}

function recordReference(
  env: ClassifyEnv,
  decl: TrackedDecl,
  ref: ts.ReferencedSymbolEntry,
  refs: RefGraph,
): void {
  if (ref.isDefinition) return;
  const refRel = toPosix(relative(env.root, ref.fileName));
  if (refRel.startsWith("tests/") || refRel.endsWith(".test.ts")) {
    addSetEntry(refs.testRefs, decl.id, refRel);
    return;
  }
  if (!env.prodSet.has(refRel)) return;
  const refFile = env.program.getSourceFile(ref.fileName);
  if (!refFile) return;
  const node = nodeAt(refFile, ref.textSpan.start);
  const context = refContext(node);
  if (context === "import") return;
  if (context === "export") {
    if (env.entryRoots.has(refRel)) refs.liveRoots.add(decl.id);
    return;
  }
  const owner = findOwnerDecl(node, env.decls.byNode);
  if (owner) {
    if (owner.id !== decl.id) addSetEntry(refs.edges, owner.id, decl.id);
    return;
  }
  const reachableSet = isTypeDecl(decl) ? env.graph.allFiles : env.graph.files;
  if (reachableSet.has(refRel)) refs.liveRoots.add(decl.id);
}

function findDeclReferences(env: ClassifyEnv, decl: TrackedDecl): ts.ReferencedSymbol[] {
  const sourceFile = env.program.getSourceFile(decl.absFile);
  if (!sourceFile) return [];
  try {
    return env.service.findReferences(decl.absFile, decl.nameNode.getStart(sourceFile)) ?? [];
  } catch {
    return [];
  }
}

function buildReferenceGraph(env: ClassifyEnv): RefGraph {
  const refs: RefGraph = {
    liveRoots: new Set(),
    edges: new Map(),
    testRefs: new Map(),
  };
  const publicNodes = collectPublicExportNodes(env.program, env.root, env.entryRoots);
  seedPublicAndImplicitRoots(env, publicNodes, refs);
  for (const decl of env.decls.list) {
    for (const symbol of findDeclReferences(env, decl)) {
      for (const ref of symbol.references) recordReference(env, decl, ref, refs);
    }
  }
  return refs;
}

function propagate(
  seeds: Iterable<string>,
  edges: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const reached = new Set<string>();
  const stack = Array.from(seeds);
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (reached.has(id)) continue;
    reached.add(id);
    const next = edges.get(id);
    if (!next) continue;
    for (const target of next) stack.push(target);
  }
  return reached;
}

function findUnreachableFiles(
  program: ts.Program,
  root: string,
  targetFiles: readonly string[],
  graph: ReachableGraph,
): string[] {
  const unreachable: string[] = [];
  for (const relPath of targetFiles) {
    if (graph.files.has(relPath)) continue;
    if (graph.allFiles.has(relPath)) {
      const sourceFile = program.getSourceFile(resolve(root, relPath));
      if (sourceFile && isPureTypeFile(sourceFile)) continue;
    }
    unreachable.push(relPath);
  }
  return unreachable.sort();
}

function compareFindings(left: DeclarationFinding, right: DeclarationFinding): number {
  if (left.file !== right.file) return left.file.localeCompare(right.file);
  if (left.line !== right.line) return left.line - right.line;
  return left.name.localeCompare(right.name);
}

export function analyzeReachability(options: ReachOptions = {}): ReachReport {
  const manifestPath = resolve(options.manifestPath ?? join(packageRoot, "package.json"));
  const root = dirname(manifestPath);
  const filters = (options.filters ?? []).map(normalizeFilter).filter((value) => value.length > 0);

  const exportRoots = packageRoots(manifestPath).filter(isProduction).sort();
  const graph = reachableGraph(exportRoots, root);
  const entryRoots = new Set(exportRoots.concat(graph.workers));

  const allProd = productionFiles(root).map(toPosix).sort();
  const prodSet = new Set(allProd);
  const targetFiles = allProd.filter((path) => matchesFilters(path, filters));
  const testFiles = walkTestFiles(root, root, []);

  const programFiles = allProd.concat(testFiles).map((path) => resolve(root, path));
  const service = createService(root, programFiles);
  const program = service.getProgram();
  if (!program) throw new Error(`reach: failed to build TypeScript program for ${manifestPath}`);

  const unreachableFiles = findUnreachableFiles(program, root, targetFiles, graph);
  const decls = collectDeclarations(program, root, targetFiles);
  const env: ClassifyEnv = {
    root,
    program,
    service,
    decls,
    graph,
    entryRoots,
    prodSet,
  };
  const refs = buildReferenceGraph(env);
  const live = propagate(refs.liveRoots, refs.edges);

  const deadEdges = new Map<string, Set<string>>();
  for (const [from, targets] of refs.edges) {
    if (live.has(from)) continue;
    deadEdges.set(from, targets);
  }
  const directTestSeeds = Array.from(refs.testRefs.keys()).filter((id) => !live.has(id));
  const testReached = propagate(directTestSeeds, deadEdges);

  const testOnly: DeclarationFinding[] = [];
  const unreferenced: DeclarationFinding[] = [];
  for (const decl of decls.list) {
    if (live.has(decl.id)) continue;
    const directTests = Array.from(refs.testRefs.get(decl.id) ?? []).sort();
    if (testReached.has(decl.id)) {
      testOnly.push({
        file: decl.file,
        line: decl.line,
        name: decl.name,
        kind: decl.kind,
        exported: decl.exported,
        testFiles: directTests,
        ...(directTests.length === 0 ? { transitiveTestOnly: true } : {}),
      });
      continue;
    }
    unreferenced.push({
      file: decl.file,
      line: decl.line,
      name: decl.name,
      kind: decl.kind,
      exported: decl.exported,
      testFiles: [],
    });
  }
  testOnly.sort(compareFindings);
  unreferenced.sort(compareFindings);

  const liveCount = decls.list.length - testOnly.length - unreferenced.length;
  return {
    manifest: manifestPath,
    filters,
    exportRoots,
    workerEntries: graph.workers,
    summary: {
      productionFiles: targetFiles.length,
      reachableFiles: targetFiles.length - unreachableFiles.length,
      unreachableFiles: unreachableFiles.length,
      declarationsChecked: decls.list.length,
      liveDeclarations: liveCount,
      testOnlyDeclarations: testOnly.length,
      unreferencedDeclarations: unreferenced.length,
    },
    unreachableFiles,
    testOnly,
    unreferenced,
  };
}

function formatFindingLine(finding: DeclarationFinding): string {
  const location = `${finding.file}:${finding.line} ${finding.kind} ${finding.name}`;
  if (finding.testFiles.length > 0) return `  ${location} (${finding.testFiles.join(", ")})`;
  if (finding.transitiveTestOnly) return `  ${location} (via test-only caller)`;
  return `  ${location}`;
}

export function formatReachReport(report: ReachReport): string {
  const { summary } = report;
  const lines: string[] = [
    "Reachability discovery report (advisory; not a deletion gate)",
    `Roots: ${report.exportRoots.length} package exports, ${report.workerEntries.length} worker entries`,
  ];
  if (report.filters.length > 0) lines.push(`Filters: ${report.filters.join(", ")}`);
  lines.push(
    `Files: ${summary.productionFiles} production (${summary.unreachableFiles} unreachable)`,
    `Declarations: ${summary.declarationsChecked} checked (${summary.liveDeclarations} live, ${summary.testOnlyDeclarations} test-only, ${summary.unreferencedDeclarations} unreferenced)`,
  );
  if (report.unreachableFiles.length > 0) {
    lines.push("", `Unreachable production files (${report.unreachableFiles.length}):`);
    for (const file of report.unreachableFiles) lines.push(`  ${file}`);
  }
  if (report.testOnly.length > 0) {
    lines.push("", `Test-only declarations (${report.testOnly.length}):`);
    for (const finding of report.testOnly) lines.push(formatFindingLine(finding));
  }
  if (report.unreferenced.length > 0) {
    lines.push("", `Unreferenced declarations (${report.unreferenced.length}):`);
    for (const finding of report.unreferenced) lines.push(formatFindingLine(finding));
  }
  return lines.join("\n");
}

interface ParsedArgs {
  readonly manifestPath?: string;
  readonly json: boolean;
  readonly filters: string[];
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let manifestPath: string | undefined;
  let json = false;
  const filters: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--manifest") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("reach: --manifest requires a path to package.json");
      }
      manifestPath = next;
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      throw new Error(`reach: unknown option ${arg}`);
    }
    filters.push(arg);
  }
  return { manifestPath, json, filters };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const report = analyzeReachability({
    manifestPath: args.manifestPath,
    filters: args.filters,
  });
  console.log(args.json ? JSON.stringify(report, null, 2) : formatReachReport(report));
}

if (import.meta.main) {
  main();
}
