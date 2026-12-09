// Advisory production reachability discovery report.
// Reuses graph.ts (resolved runtime package exports + Worker/SharedWorker entries) and map.ts
// (production and test file inventory) with typescript-api to report:
// - production files unreachable from resolved runtime exports + Worker entries;
// - production declarations referenced only from tests/ or unreferenced anywhere.
// Always computes liveness on the full package graph first, then applies path filters only to the
// reported findings and summary counts.
// Discovery report only; never a blocking CI gate or sole authorization to delete code.
// Usage: bun tooling/owners/reach.ts [--manifest <package.json>] [--json] [path-filter...]
import { dirname, join, resolve } from "node:path";
import ts from "typescript-api";
import { packageRoots, reachableGraph, type ReachableGraph } from "./graph.ts";
import { isProduction, isTestFile, packageFiles, packageRoot } from "./map.ts";

const DeclarationKind = {
  function: "function",
  class: "class",
  variable: "variable",
  type: "type",
  interface: "interface",
  enum: "enum",
  method: "method",
  accessor: "accessor",
} as const;
type DeclarationKind = (typeof DeclarationKind)[keyof typeof DeclarationKind];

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
  readonly line: number;
  readonly start: number;
  readonly name: string;
  readonly kind: DeclarationKind;
  readonly exported: boolean;
  readonly node: ts.Node;
  readonly ownerClassId?: string;
  readonly memberName?: string;
  readonly isStaticMember?: boolean;
  readonly isPrivateMember?: boolean;
}

interface DeclIndex {
  readonly list: TrackedDecl[];
  readonly byNode: Map<ts.Node, TrackedDecl>;
  readonly declNameNodes: Set<ts.Node>;
  readonly classDecls: {
    readonly classNode: ts.ClassDeclaration;
    readonly members: TrackedDecl[];
  }[];
}

const implicitMemberNames = new Set(["toString", "valueOf", "toJSON", "then", "handleEvent"]);

const compilerOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2023,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  noEmit: true,
  skipLibCheck: true,
  strict: true,
  types: [],
  allowJs: false,
};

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

function addDecl(
  index: DeclIndex,
  file: string,
  sourceFile: ts.SourceFile,
  node: ts.Node,
  nameNode: ts.Node | undefined,
  name: string,
  kind: DeclarationKind,
  exported: boolean,
  extra?: Pick<TrackedDecl, "ownerClassId" | "memberName" | "isStaticMember" | "isPrivateMember">,
): TrackedDecl {
  const start = (nameNode ?? node).getStart(sourceFile);
  const line = sourceFile.getLineAndCharacterOfPosition(start).line + 1;
  const decl: TrackedDecl = {
    id: `${file}:${node.getStart(sourceFile)}:${node.getEnd()}`,
    file,
    line,
    start,
    name,
    kind,
    exported,
    node,
    ...extra,
  };
  index.list.push(decl);
  index.byNode.set(node, decl);
  if (nameNode) index.declNameNodes.add(nameNode);
  return decl;
}

function memberKind(
  member: ts.ClassElement,
): typeof DeclarationKind.method | typeof DeclarationKind.accessor | undefined {
  if (ts.isMethodDeclaration(member)) return member.body ? DeclarationKind.method : undefined;
  if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
    return member.body ? DeclarationKind.accessor : undefined;
  }
  return undefined;
}

function memberKeyName(member: ts.ClassElement, sourceFile: ts.SourceFile): string | undefined {
  if (!member.name || ts.isComputedPropertyName(member.name)) return undefined;
  if (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name)) return member.name.text;
  return member.name.getText(sourceFile);
}

function collectClassMembers(
  index: DeclIndex,
  file: string,
  sourceFile: ts.SourceFile,
  classDecl: ts.ClassDeclaration,
  classRecord: TrackedDecl,
): void {
  const members: TrackedDecl[] = [];
  const methodImpls = new Map<string, TrackedDecl>();
  const overloadMethods: { readonly member: ts.MethodDeclaration; readonly key: string }[] = [];

  for (const member of classDecl.members) {
    const memberName = memberKeyName(member, sourceFile);
    if (!memberName || !member.name) continue;
    const isStaticMember = hasModifier(member, ts.SyntaxKind.StaticKeyword);
    const key = `${isStaticMember ? "static:" : "inst:"}${memberName}`;
    if (ts.isMethodDeclaration(member) && !member.body) {
      overloadMethods.push({ member, key });
      continue;
    }
    const kind = memberKind(member);
    if (!kind) continue;
    const isPrivateMember =
      ts.isPrivateIdentifier(member.name) || hasModifier(member, ts.SyntaxKind.PrivateKeyword);
    const record = addDecl(
      index,
      file,
      sourceFile,
      member,
      member.name,
      `${classRecord.name}.${memberName}`,
      kind,
      false,
      { ownerClassId: classRecord.id, memberName, isStaticMember, isPrivateMember },
    );
    members.push(record);
    if (kind === DeclarationKind.method) methodImpls.set(key, record);
  }

  for (const { member, key } of overloadMethods) {
    const impl = methodImpls.get(key);
    if (!impl) continue;
    index.byNode.set(member, impl);
    if (member.name) index.declNameNodes.add(member.name);
  }
  index.classDecls.push({ classNode: classDecl, members });
}

function collectFunctionOrClass(
  index: DeclIndex,
  file: string,
  sourceFile: ts.SourceFile,
  statement: ts.FunctionDeclaration | ts.ClassDeclaration,
  exported: boolean,
  fnImpls: Map<string, TrackedDecl>,
  fnOverloads: ts.FunctionDeclaration[],
): void {
  const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
  if (ts.isFunctionDeclaration(statement)) {
    if (!statement.body) {
      if (statement.name) fnOverloads.push(statement);
      return;
    }
    const name = statement.name?.text ?? (isDefault ? "default" : undefined);
    if (!name) return;
    const record = addDecl(
      index,
      file,
      sourceFile,
      statement,
      statement.name,
      name,
      DeclarationKind.function,
      exported,
    );
    if (statement.name) fnImpls.set(statement.name.text, record);
    return;
  }
  const className = statement.name?.text ?? (isDefault ? "default" : undefined);
  if (!className) return;
  const record = addDecl(
    index,
    file,
    sourceFile,
    statement,
    statement.name,
    className,
    DeclarationKind.class,
    exported,
  );
  collectClassMembers(index, file, sourceFile, statement, record);
}

function collectStatementDecls(
  index: DeclIndex,
  file: string,
  sourceFile: ts.SourceFile,
  statement: ts.Statement,
  fnImpls: Map<string, TrackedDecl>,
  fnOverloads: ts.FunctionDeclaration[],
): void {
  const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
  if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
    collectFunctionOrClass(index, file, sourceFile, statement, exported, fnImpls, fnOverloads);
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
        DeclarationKind.variable,
        exported,
      );
    }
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
      DeclarationKind.interface,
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
      DeclarationKind.type,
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
      DeclarationKind.enum,
      exported,
    );
  }
}

function collectDeclarations(
  program: ts.Program,
  root: string,
  prodFiles: readonly string[],
): DeclIndex {
  const index: DeclIndex = {
    list: [],
    byNode: new Map(),
    declNameNodes: new Set(),
    classDecls: [],
  };
  for (const relPath of prodFiles) {
    const sourceFile = program.getSourceFile(resolve(root, relPath));
    if (!sourceFile) continue;
    const fnImpls = new Map<string, TrackedDecl>();
    const fnOverloads: ts.FunctionDeclaration[] = [];
    for (const statement of sourceFile.statements) {
      collectStatementDecls(index, relPath, sourceFile, statement, fnImpls, fnOverloads);
    }
    for (const overload of fnOverloads) {
      const impl = overload.name ? fnImpls.get(overload.name.text) : undefined;
      if (!impl) continue;
      index.byNode.set(overload, impl);
      if (overload.name) index.declNameNodes.add(overload.name);
    }
  }
  return index;
}

function collectInheritedMembers(
  checker: ts.TypeChecker,
  decls: DeclIndex,
): Map<ts.Node, TrackedDecl[]> {
  const targets = new Map<ts.Node, TrackedDecl[]>();
  for (const { classNode, members } of decls.classDecls) {
    if (!classNode.heritageClauses || members.length === 0) continue;
    const baseTypes = collectBaseTypes(checker, classNode.heritageClauses);
    if (baseTypes.length === 0) continue;
    for (const member of members) {
      if (member.isStaticMember || member.isPrivateMember || !member.memberName) continue;
      linkInheritedMember(baseTypes, member, targets);
    }
  }
  return targets;
}

function enqueueHeritageTypes(
  checker: ts.TypeChecker,
  clauses: ts.NodeArray<ts.HeritageClause>,
  seen: Set<ts.Type>,
  queue: ts.Type[],
): void {
  for (const clause of clauses) {
    for (const expr of clause.types) {
      const type = checker.getTypeAtLocation(expr);
      if (seen.has(type)) continue;
      seen.add(type);
      queue.push(type);
    }
  }
}

function enqueueDeclaredHeritage(
  checker: ts.TypeChecker,
  baseType: ts.Type,
  seen: Set<ts.Type>,
  queue: ts.Type[],
): void {
  const declarations = baseType.getSymbol()?.getDeclarations();
  if (!declarations) return;
  for (const declaration of declarations) {
    if (
      !ts.isClassDeclaration(declaration) &&
      !ts.isClassExpression(declaration) &&
      !ts.isInterfaceDeclaration(declaration)
    ) {
      continue;
    }
    if (declaration.heritageClauses) {
      enqueueHeritageTypes(checker, declaration.heritageClauses, seen, queue);
    }
  }
}

function collectBaseTypes(
  checker: ts.TypeChecker,
  clauses: ts.NodeArray<ts.HeritageClause>,
): ts.Type[] {
  const seen = new Set<ts.Type>();
  const queue: ts.Type[] = [];
  enqueueHeritageTypes(checker, clauses, seen, queue);
  for (let index = 0; index < queue.length; index += 1) {
    const baseType = queue[index]!;
    enqueueDeclaredHeritage(checker, baseType, seen, queue);
    if (!baseType.isClassOrInterface()) continue;
    for (const parent of checker.getBaseTypes(baseType)) {
      if (seen.has(parent)) continue;
      seen.add(parent);
      queue.push(parent);
    }
  }
  return queue;
}

function addInheritedDeclarations(
  prop: ts.Symbol,
  member: TrackedDecl,
  targets: Map<ts.Node, TrackedDecl[]>,
): void {
  for (const declaration of prop.getDeclarations() ?? []) {
    let list = targets.get(declaration);
    if (!list) {
      list = [];
      targets.set(declaration, list);
    }
    if (!list.includes(member)) list.push(member);
  }
}

function linkInheritedMember(
  baseTypes: readonly ts.Type[],
  member: TrackedDecl,
  targets: Map<ts.Node, TrackedDecl[]>,
): void {
  if (!member.memberName) return;
  for (const baseType of baseTypes) {
    const prop = baseType.getProperty(member.memberName);
    if (!prop) continue;
    addInheritedDeclarations(prop, member, targets);
  }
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

function isEagerExportAssignment(node: ts.Node, assignment: ts.ExportAssignment): boolean {
  let current: ts.Node | undefined = node;
  let sawEagerEffect = false;
  while (current && current !== assignment) {
    if (isDeferredBoundary(current)) return false;
    if (isEagerEffectExpr(current)) sawEagerEffect = true;
    current = current.parent;
  }
  return sawEagerEffect;
}

function refContext(node: ts.Node): "import" | "export" | "use" {
  let current: ts.Node | undefined = node;
  while (current) {
    if (ts.isImportDeclaration(current) || ts.isImportEqualsDeclaration(current)) return "import";
    if (ts.isExportDeclaration(current)) return "export";
    if (ts.isExportAssignment(current)) {
      return isEagerExportAssignment(node, current) ? "use" : "export";
    }
    current = current.parent;
  }
  return "use";
}

function isIife(fn: ts.FunctionExpression | ts.ArrowFunction): boolean {
  let current: ts.Node = fn;
  while (current.parent && ts.isParenthesizedExpression(current.parent)) {
    current = current.parent;
  }
  return Boolean(
    current.parent && ts.isCallExpression(current.parent) && current.parent.expression === current,
  );
}

function isDeferredBoundary(node: ts.Node): boolean {
  if (ts.isTypeNode(node)) return true;
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    return true;
  }
  if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return !isIife(node);
  if (ts.isPropertyDeclaration(node)) return !hasModifier(node, ts.SyntaxKind.StaticKeyword);
  return false;
}

function isAssignmentOperator(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function isEagerEffectExpr(node: ts.Node): boolean {
  if (
    ts.isCallExpression(node) ||
    ts.isNewExpression(node) ||
    ts.isTaggedTemplateExpression(node) ||
    ts.isAwaitExpression(node) ||
    ts.isDeleteExpression(node) ||
    ts.isPostfixUnaryExpression(node)
  ) {
    return true;
  }
  if (ts.isPrefixUnaryExpression(node)) {
    return (
      node.operator === ts.SyntaxKind.PlusPlusToken ||
      node.operator === ts.SyntaxKind.MinusMinusToken
    );
  }
  return ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind);
}

function isEagerInitializerRef(node: ts.Node, owner: TrackedDecl | undefined): boolean {
  let current: ts.Node | undefined = node;
  let sawEagerEffect = false;
  let inStaticBlock = false;
  while (current && !ts.isSourceFile(current)) {
    if (isDeferredBoundary(current)) return false;
    if (isEagerEffectExpr(current)) sawEagerEffect = true;
    if (ts.isClassStaticBlockDeclaration(current)) inStaticBlock = true;
    current = current.parent;
  }
  if (!owner) return true;
  return inStaticBlock || sawEagerEffect;
}

function isSkippedReferenceNode(node: ts.Identifier | ts.PrivateIdentifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isLabeledStatement(parent) && parent.label === node) return true;
  if (ts.isBreakOrContinueStatement(parent) && parent.label === node) return true;
  if (ts.isBindingElement(parent)) {
    // Only the property key of an object binding element references a property on the RHS type.
    if (!ts.isObjectBindingPattern(parent.parent)) return true;
    const keyNode = parent.propertyName ?? parent.name;
    return keyNode !== node;
  }
  if (
    (ts.isParameter(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isTypeParameterDeclaration(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  return false;
}

function isTypeDecl(decl: TrackedDecl): boolean {
  return decl.kind === DeclarationKind.type || decl.kind === DeclarationKind.interface;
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

interface WalkEnv {
  readonly checker: ts.TypeChecker;
  readonly decls: DeclIndex;
  readonly inheritedTargets: ReadonlyMap<ts.Node, readonly TrackedDecl[]>;
  readonly graph: ReachableGraph;
  readonly entryRoots: ReadonlySet<string>;
  readonly refs: RefGraph;
}

function seedPublicAndImplicitRoots(
  decls: DeclIndex,
  publicNodes: ReadonlySet<ts.Node>,
  refs: RefGraph,
): void {
  const publicClassIds = new Set<string>();
  for (const decl of decls.list) {
    if (!publicNodes.has(decl.node)) continue;
    refs.liveRoots.add(decl.id);
    if (decl.kind === DeclarationKind.class) publicClassIds.add(decl.id);
  }
  for (const decl of decls.list) {
    if (!decl.ownerClassId) continue;
    if (!decl.isPrivateMember && publicClassIds.has(decl.ownerClassId)) {
      refs.liveRoots.add(decl.id);
    }
    if (decl.memberName && implicitMemberNames.has(decl.memberName)) {
      addSetEntry(refs.edges, decl.ownerClassId, decl.id);
    }
  }
}

function resolveNodeSymbol(
  checker: ts.TypeChecker,
  node: ts.Identifier | ts.PrivateIdentifier,
): ts.Symbol | undefined {
  const parent = node.parent;
  if (parent && ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
    return checker.getShorthandAssignmentValueSymbol(parent);
  }
  if (parent && ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent)) {
    const patternType = checker.getTypeAtLocation(parent.parent);
    return patternType.getProperty(node.text);
  }
  return checker.getSymbolAtLocation(node);
}

function resolveTargetDecls(
  env: WalkEnv,
  node: ts.Identifier | ts.PrivateIdentifier,
): TrackedDecl[] {
  let sym = resolveNodeSymbol(env.checker, node);
  if (!sym) return [];
  if (sym.flags & ts.SymbolFlags.Alias) {
    sym = env.checker.getAliasedSymbol(sym);
  }
  const found: TrackedDecl[] = [];
  for (const declaration of sym.getDeclarations() ?? []) {
    const hit = env.decls.byNode.get(declaration);
    if (hit) found.push(hit);
    const inherited = env.inheritedTargets.get(declaration);
    if (inherited) found.push(...inherited);
  }
  return found;
}

function recordProductionUse(
  env: WalkEnv,
  relPath: string,
  node: ts.Node,
  context: "export" | "use",
  target: TrackedDecl,
): void {
  if (context === "export") {
    if (env.entryRoots.has(relPath)) env.refs.liveRoots.add(target.id);
    return;
  }
  const owner = findOwnerDecl(node, env.decls.byNode);
  if (owner?.id === target.id) return;
  if (env.graph.files.has(relPath) && !isTypeDecl(target) && isEagerInitializerRef(node, owner)) {
    env.refs.liveRoots.add(target.id);
    return;
  }
  if (owner) {
    addSetEntry(env.refs.edges, owner.id, target.id);
    return;
  }
  const reachableSet = isTypeDecl(target) ? env.graph.allFiles : env.graph.files;
  if (reachableSet.has(relPath)) env.refs.liveRoots.add(target.id);
}

function scanReferenceNode(env: WalkEnv, node: ts.Node, relPath: string, fromTest: boolean): void {
  if (!ts.isIdentifier(node) && !ts.isPrivateIdentifier(node)) return;
  if (env.decls.declNameNodes.has(node) || isSkippedReferenceNode(node)) return;
  const context = refContext(node);
  if (context === "import") return;
  for (const target of resolveTargetDecls(env, node)) {
    if (fromTest) addSetEntry(env.refs.testRefs, target.id, relPath);
    else recordProductionUse(env, relPath, node, context, target);
  }
}

function scanSourceFile(
  env: WalkEnv,
  sourceFile: ts.SourceFile,
  relPath: string,
  fromTest: boolean,
): void {
  const visit = (node: ts.Node): void => {
    scanReferenceNode(env, node, relPath, fromTest);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
}

function buildReferenceGraph(
  program: ts.Program,
  root: string,
  allProd: readonly string[],
  allTests: readonly string[],
  decls: DeclIndex,
  graph: ReachableGraph,
  entryRoots: ReadonlySet<string>,
): RefGraph {
  const checker = program.getTypeChecker();
  const refs: RefGraph = {
    liveRoots: new Set(),
    edges: new Map(),
    testRefs: new Map(),
  };
  const publicNodes = collectPublicExportNodes(program, root, entryRoots);
  seedPublicAndImplicitRoots(decls, publicNodes, refs);
  const env: WalkEnv = {
    checker,
    decls,
    inheritedTargets: collectInheritedMembers(checker, decls),
    graph,
    entryRoots,
    refs,
  };
  for (const relPath of allProd) {
    const sourceFile = program.getSourceFile(resolve(root, relPath));
    if (sourceFile) scanSourceFile(env, sourceFile, relPath, false);
  }
  for (const relPath of allTests) {
    const sourceFile = program.getSourceFile(resolve(root, relPath));
    if (sourceFile) scanSourceFile(env, sourceFile, relPath, true);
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

function partitionFindings(
  decls: readonly TrackedDecl[],
  live: ReadonlySet<string>,
  testReached: ReadonlySet<string>,
  testRefs: ReadonlyMap<string, ReadonlySet<string>>,
  filters: readonly string[],
): {
  readonly checked: number;
  readonly testOnly: DeclarationFinding[];
  readonly unreferenced: DeclarationFinding[];
} {
  let checked = 0;
  const testOnly: DeclarationFinding[] = [];
  const unreferenced: DeclarationFinding[] = [];
  for (const decl of decls) {
    if (!matchesFilters(decl.file, filters)) continue;
    checked += 1;
    if (live.has(decl.id)) continue;
    const directTests = Array.from(testRefs.get(decl.id) ?? []).sort();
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
  return { checked, testOnly, unreferenced };
}

export function analyzeReachability(options: ReachOptions = {}): ReachReport {
  const manifestPath = resolve(options.manifestPath ?? join(packageRoot, "package.json"));
  const root = dirname(manifestPath);
  const filters = (options.filters ?? []).map(normalizeFilter).filter((value) => value.length > 0);

  const exportRoots = packageRoots(manifestPath).filter(isProduction).sort();
  const graph = reachableGraph(exportRoots, root);
  const entryRoots = new Set(exportRoots.concat(graph.workers));

  const files = packageFiles(root);
  const allProd = files.filter(isProduction).sort();
  const allTests = files.filter(isTestFile).sort();
  const programFiles = allProd.concat(allTests).map((path) => resolve(root, path));
  const program = ts.createProgram(programFiles, compilerOptions);

  const decls = collectDeclarations(program, root, allProd);
  const refs = buildReferenceGraph(program, root, allProd, allTests, decls, graph, entryRoots);
  const live = propagate(refs.liveRoots, refs.edges);
  const directTestSeeds = Array.from(refs.testRefs.keys()).filter((id) => !live.has(id));
  const testReached = propagate(directTestSeeds, refs.edges);

  const targetFiles = allProd.filter((path) => matchesFilters(path, filters));
  const unreachableFiles = findUnreachableFiles(program, root, targetFiles, graph);
  const { checked, testOnly, unreferenced } = partitionFindings(
    decls.list,
    live,
    testReached,
    refs.testRefs,
    filters,
  );
  const liveCount = checked - testOnly.length - unreferenced.length;
  return {
    manifest: manifestPath,
    filters,
    exportRoots,
    workerEntries: graph.workers,
    summary: {
      productionFiles: targetFiles.length,
      reachableFiles: targetFiles.length - unreachableFiles.length,
      unreachableFiles: unreachableFiles.length,
      declarationsChecked: checked,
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

function readManifestArg(argv: readonly string[], index: number): string {
  const next = argv[index + 1];
  if (!next || next.startsWith("--")) {
    throw new Error("reach: --manifest requires a path to package.json");
  }
  return next;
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
      manifestPath = readManifestArg(argv, index);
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
