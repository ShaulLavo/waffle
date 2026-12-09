// Operation-set contracts from the "Operation sets" table of docs/architecture/owners.md.
// For each transport the declared set, the senders and the handlers must match both ways:
// no declared operation without a handler, no handler without a production sender, and no
// sender without a handler.
//
// Senders count only in files reachable from resolved runtime package.json exports (graph.ts).
//
// Three transport shapes:
// - an opcode object (`export const X = { NAME: 1 }`): handlers are `case X.NAME:` clauses of
//   switches inside the named dispatch functions; senders are type-checked calls on values of the
//   sender class from reachable files, inspecting only the opcode parameter slot derived backwards
//   from the named leaf encoder method;
// - a message union (`type M = { type: "name" } | ...`): handlers are non-empty `case "name":`
//   clauses (literal or a named constant of that literal type) of `switch (<param>.type)` inside
//   the resolved entry dispatch method; senders are
//   arguments whose resolved type flows into one of the resolved outbound method declarations
//   typed as `M` in a reachable sender file;
// - a guest import module documented in a Markdown index: handlers are the actual keys linked at
//   runtime through the real Worker bootstrap / Wasi registration paths (runtime-imports.ts), plus
//   a static check for duplicate conditional tables in one file.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript-api";
import { packageRoots, reachableFiles, type ParsedContentCache } from "./graph.ts";
import { globPattern, packageRoot, productionFiles, type OperationSet } from "./map.ts";
import { runtimeImportHandlers } from "./runtime-imports.ts";

interface Site {
  readonly name: string;
  readonly at: string;
}

type MemberDecl =
  | ts.MethodDeclaration
  | ts.MethodSignature
  | ts.PropertyDeclaration
  | ts.PropertySignature
  | ts.FunctionDeclaration;

const compilerOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  noEmit: true,
  skipLibCheck: true,
  lib: ["lib.es5.d.ts"],
  types: [],
};

function locationOf(file: ts.SourceFile, node: ts.Node): string {
  const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
  return `${relative(packageRoot, file.fileName)}:${line + 1}`;
}

function walkTs(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walkTs(child, visit));
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  )
    current = current.expression;
  return current;
}

function matchingPaths(globs: readonly string[], paths: readonly string[]): string[] {
  const patterns = globs.map(globPattern);
  return paths.filter((path) => patterns.some((pattern) => pattern.test(path)));
}

function sourceFile(program: ts.Program, relPath: string): ts.SourceFile | undefined {
  return program.getSourceFile(resolve(packageRoot, relPath));
}

function findVariableDecl(file: ts.SourceFile, name: string): ts.VariableDeclaration | undefined {
  let found: ts.VariableDeclaration | undefined;
  walkTs(file, (node) => {
    if (
      !found &&
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    )
      found = node;
  });
  return found;
}

function findClassDecl(file: ts.SourceFile, name: string): ts.ClassDeclaration | undefined {
  let found: ts.ClassDeclaration | undefined;
  walkTs(file, (node) => {
    if (!found && ts.isClassDeclaration(node) && node.name?.text === name) found = node;
  });
  return found;
}

function findTypeAliasDecl(file: ts.SourceFile, name: string): ts.TypeAliasDeclaration | undefined {
  let found: ts.TypeAliasDeclaration | undefined;
  walkTs(file, (node) => {
    if (!found && ts.isTypeAliasDeclaration(node) && node.name.text === name) found = node;
  });
  return found;
}

function findMemberInContainer(
  container: ts.ClassDeclaration | ts.InterfaceDeclaration,
  memberName: string,
): MemberDecl | undefined {
  for (const member of container.members) {
    if (
      !ts.isMethodDeclaration(member) &&
      !ts.isMethodSignature(member) &&
      !ts.isPropertyDeclaration(member) &&
      !ts.isPropertySignature(member)
    )
      continue;
    if (member.name && ts.isIdentifier(member.name) && member.name.text === memberName)
      return member;
  }
  return undefined;
}

function findQualifiedDecl(file: ts.SourceFile, spec: string): MemberDecl | undefined {
  const dot = spec.indexOf(".");
  let found: MemberDecl | undefined;
  if (dot === -1) {
    walkTs(file, (node) => {
      if (!found && ts.isFunctionDeclaration(node) && node.name?.text === spec) found = node;
    });
    return found;
  }
  const ownerName = spec.slice(0, dot);
  const memberName = spec.slice(dot + 1);
  walkTs(file, (node) => {
    if (found) return;
    if (!ts.isClassDeclaration(node) && !ts.isInterfaceDeclaration(node)) return;
    if (node.name?.text !== ownerName) return;
    found = findMemberInContainer(node, memberName);
  });
  return found;
}

function resolveMemberDecls(
  files: readonly ts.SourceFile[],
  specs: readonly string[],
): { decls: Map<ts.Declaration, ts.SourceFile>; missing: string[] } {
  const decls = new Map<ts.Declaration, ts.SourceFile>();
  const missing: string[] = [];
  for (const spec of specs) {
    let matched = false;
    for (const file of files) {
      const decl = findQualifiedDecl(file, spec);
      if (!decl) continue;
      decls.set(decl, file);
      matched = true;
      break;
    }
    if (!matched) missing.push(spec);
  }
  return { decls, missing };
}

function declaredOpcodes(decl: ts.VariableDeclaration): string[] {
  if (!decl.initializer) return [];
  const init = unwrapExpr(decl.initializer);
  if (!ts.isObjectLiteralExpression(init)) return [];
  const names: string[] = [];
  for (const prop of init.properties)
    if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) names.push(prop.name.text);
  return names;
}

function isOpcodeAccess(
  node: ts.Node,
  setName: string,
  opcodeSymbol: ts.Symbol | undefined,
  checker: ts.TypeChecker,
): string | undefined {
  if (!ts.isPropertyAccessExpression(node)) return undefined;
  if (ts.isIdentifier(node.expression) && node.expression.text === setName) return node.name.text;
  if (opcodeSymbol && checker.getSymbolAtLocation(node.expression) === opcodeSymbol)
    return node.name.text;
  return undefined;
}

function collectDispatcherCases(
  file: ts.SourceFile,
  body: ts.Block,
  setName: string,
  opcodeSymbol: ts.Symbol | undefined,
  checker: ts.TypeChecker,
  sites: Site[],
): void {
  walkTs(body, (inner) => {
    if (!ts.isCaseClause(inner)) return;
    const name = isOpcodeAccess(unwrapExpr(inner.expression), setName, opcodeSymbol, checker);
    if (name) sites.push({ name, at: locationOf(file, inner) });
  });
}

/** Collects `case Set.NAME:` clauses only inside the named dispatch functions/methods. */
function opcodeHandlers(
  row: OperationSet,
  handlerFiles: readonly ts.SourceFile[],
  opcodeSymbol: ts.Symbol | undefined,
  checker: ts.TypeChecker,
): { sites: Site[]; missingDispatchers: string[] } {
  const sites: Site[] = [];
  const expected = new Set(row.handlerSymbols);
  const foundDispatchers = new Set<string>();
  for (const file of handlerFiles) {
    walkTs(file, (node) => {
      if (!ts.isFunctionDeclaration(node) && !ts.isMethodDeclaration(node)) return;
      const fnName = node.name && ts.isIdentifier(node.name) ? node.name.text : undefined;
      if (!fnName || !expected.has(fnName) || !node.body) return;
      foundDispatchers.add(fnName);
      collectDispatcherCases(file, node.body, row.declaredSymbol, opcodeSymbol, checker, sites);
    });
  }
  const missingDispatchers = Array.from(expected).filter((name) => !foundDispatchers.has(name));
  return { sites, missingDispatchers };
}

function hasSymbol(type: ts.Type, target: ts.Symbol): boolean {
  if (type.getSymbol() === target) return true;
  if (type.isUnion()) return type.types.some((part) => hasSymbol(part, target));
  return false;
}

function opcodeArgsFromExpr(
  expr: ts.Expression,
  setName: string,
  opcodeSymbol: ts.Symbol | undefined,
  checker: ts.TypeChecker,
  seen: Set<ts.Symbol>,
): string[] {
  const node = unwrapExpr(expr);
  const direct = isOpcodeAccess(node, setName, opcodeSymbol, checker);
  if (direct) return [direct];
  if (ts.isConditionalExpression(node))
    return opcodeArgsFromExpr(node.whenTrue, setName, opcodeSymbol, checker, seen).concat(
      opcodeArgsFromExpr(node.whenFalse, setName, opcodeSymbol, checker, seen),
    );
  if (ts.isBinaryExpression(node))
    return opcodeArgsFromExpr(node.left, setName, opcodeSymbol, checker, seen).concat(
      opcodeArgsFromExpr(node.right, setName, opcodeSymbol, checker, seen),
    );
  if (!ts.isIdentifier(node)) return [];
  const sym = checker.getSymbolAtLocation(node);
  if (!sym || seen.has(sym)) return [];
  seen.add(sym);
  const decl = sym.valueDeclaration;
  if (decl && ts.isVariableDeclaration(decl) && decl.initializer)
    return opcodeArgsFromExpr(decl.initializer, setName, opcodeSymbol, checker, seen);
  return [];
}

function parameterNames(method: ts.MethodDeclaration): Map<string, number> {
  const indices = new Map<string, number>();
  for (let i = 0; i < method.parameters.length; i++) {
    const param = method.parameters[i]!;
    if (ts.isIdentifier(param.name)) indices.set(param.name.text, i);
  }
  return indices;
}

/**
 * Derives `(methodName -> opcodeParamIndex)` backwards from `leafEncoder` on `clientDecl`.
 * Only the opcode argument slot on these encoder methods counts as sending an opcode.
 */
function deriveEncoderParams(
  methods: readonly ts.MethodDeclaration[],
  leafEncoder: string,
): Map<string, number> {
  const leaf = methods.find((m) => (m.name as ts.Identifier).text === leafEncoder);
  if (!leaf) return new Map();
  const leafParams = parameterNames(leaf);
  const leafSlot =
    leafParams.get("opcode") ??
    leafParams.get("op") ??
    (leaf.parameters.length === 1 ? 0 : undefined);
  if (leafSlot === undefined) return new Map();

  const encoderParams = new Map<string, number>([[leafEncoder, leafSlot]]);
  for (let grew = true; grew;) {
    grew = false;
    for (const method of methods) {
      const name = (method.name as ts.Identifier).text;
      if (encoderParams.has(name) || !method.body) continue;
      const params = parameterNames(method);
      const found = forwardedOpcodeParam(method.body, params, encoderParams);
      if (found === undefined) continue;
      encoderParams.set(name, found);
      grew = true;
    }
  }
  return encoderParams;
}

function forwardedOpcodeParam(
  body: ts.Block,
  params: ReadonlyMap<string, number>,
  encoderParams: ReadonlyMap<string, number>,
): number | undefined {
  let matched: number | undefined;
  walkTs(body, (node) => {
    if (matched !== undefined || !ts.isCallExpression(node)) return;
    if (!ts.isPropertyAccessExpression(node.expression)) return;
    if (node.expression.expression.kind !== ts.SyntaxKind.ThisKeyword) return;
    const slot = encoderParams.get(node.expression.name.text);
    if (slot === undefined) return;
    const arg = node.arguments[slot];
    if (!arg) return;
    const inner = unwrapExpr(arg);
    if (ts.isIdentifier(inner)) matched = params.get(inner.text);
  });
  return matched;
}

function encoderCallOpcodes(
  file: ts.SourceFile,
  call: ts.CallExpression,
  methodName: string,
  encoderParams: ReadonlyMap<string, number>,
  setName: string,
  opcodeSymbol: ts.Symbol | undefined,
  checker: ts.TypeChecker,
): Site[] {
  const slot = encoderParams.get(methodName);
  if (slot === undefined) return [];
  const arg = call.arguments[slot];
  if (!arg) return [];
  return opcodeArgsFromExpr(arg, setName, opcodeSymbol, checker, new Set()).map((name) => ({
    name,
    at: locationOf(file, call),
  }));
}

interface IndexedPropertyCall {
  readonly call: ts.CallExpression;
  readonly ordinal: number;
}

/**
 * Syntactic index of `expr.method(...)` calls keyed by `method` name on each parsed `ts.SourceFile`.
 * Derived from the exact `ts.SourceFile` AST (matching `visitClientCalls` identically, including
 * UTF-16LE sources, ambient receivers, and chained-call traversal order) so repeated `opcodeSenders`
 * scans avoid re-walking every AST node across unchanged files.
 */
const propertyCallIndex = new WeakMap<
  ts.SourceFile,
  ReadonlyMap<string, readonly IndexedPropertyCall[]>
>();

function propertyCallsByName(
  file: ts.SourceFile,
): ReadonlyMap<string, readonly IndexedPropertyCall[]> {
  const cached = propertyCallIndex.get(file);
  if (cached) return cached;
  const byName = new Map<string, IndexedPropertyCall[]>();
  let ordinal = 0;
  walkTs(file, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    const entry: IndexedPropertyCall = { call: node, ordinal: ordinal++ };
    const name = node.expression.name.text;
    const bucket = byName.get(name);
    if (bucket) bucket.push(entry);
    else byName.set(name, [entry]);
  });
  propertyCallIndex.set(file, byName);
  return byName;
}

function visitClientCalls(
  root: ts.Node,
  clientSymbol: ts.Symbol,
  methodNames: ReadonlySet<string>,
  checker: ts.TypeChecker,
  onCall: (call: ts.CallExpression, methodName: string) => void,
): void {
  walkTs(root, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    const methodName = node.expression.name.text;
    if (!methodNames.has(methodName)) return;
    const recvType = checker.getTypeAtLocation(node.expression.expression);
    if (!hasSymbol(recvType, clientSymbol)) return;
    onCall(node, methodName);
  });
}

function visitFileClientCalls(
  file: ts.SourceFile,
  clientSymbol: ts.Symbol,
  methodNames: ReadonlySet<string>,
  checker: ts.TypeChecker,
  onCall: (call: ts.CallExpression, methodName: string) => void,
): void {
  const byName = propertyCallsByName(file);
  const matched: IndexedPropertyCall[] = [];
  for (const methodName of methodNames) {
    const calls = byName.get(methodName);
    if (calls) matched.push(...calls);
  }
  if (matched.length > 1) matched.sort((left, right) => left.ordinal - right.ordinal);
  for (const { call } of matched) {
    const expr = call.expression as ts.PropertyAccessExpression;
    const recvType = checker.getTypeAtLocation(expr.expression);
    if (!hasSymbol(recvType, clientSymbol)) continue;
    onCall(call, expr.name.text);
  }
}

function expandLiveClientMethods(
  methods: readonly ts.MethodDeclaration[],
  live: Set<string>,
  clientSymbol: ts.Symbol,
  methodNames: ReadonlySet<string>,
  checker: ts.TypeChecker,
): void {
  const byName = new Map(methods.map((method) => [(method.name as ts.Identifier).text, method]));
  const queue = Array.from(live);
  for (let i = 0; i < queue.length; i++) {
    const method = byName.get(queue[i]!);
    if (!method?.body) continue;
    visitClientCalls(method.body, clientSymbol, methodNames, checker, (_call, name) => {
      if (live.has(name)) return;
      live.add(name);
      queue.push(name);
    });
  }
}

function opcodeSenders(
  row: OperationSet,
  program: ts.Program,
  checker: ts.TypeChecker,
  reachable: ReadonlySet<string>,
  opcodeSymbol: ts.Symbol | undefined,
): { sites: Site[]; encoderMissing: boolean } {
  const [className, leafEncoder] = row.senderSymbols;
  const clientFile = sourceFile(program, row.senders[0]!);
  if (!clientFile || !className || !leafEncoder) return { sites: [], encoderMissing: true };
  const clientDecl = findClassDecl(clientFile, className);
  const clientSymbol = clientDecl?.name ? checker.getSymbolAtLocation(clientDecl.name) : undefined;
  if (!clientDecl || !clientSymbol) return { sites: [], encoderMissing: true };

  const methods = clientDecl.members.filter(
    (member): member is ts.MethodDeclaration =>
      ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.body !== undefined,
  );
  const methodNames = new Set(methods.map((method) => (method.name as ts.Identifier).text));
  const encoderParams = deriveEncoderParams(methods, leafEncoder);
  if (encoderParams.size === 0) return { sites: [], encoderMissing: true };

  const live = new Set<string>();
  const external: Site[] = [];
  for (const relPath of reachable) {
    if (relPath === row.senders[0]) continue;
    const file = sourceFile(program, relPath);
    if (!file) continue;
    visitFileClientCalls(file, clientSymbol, methodNames, checker, (call, methodName) => {
      live.add(methodName);
      external.push(
        ...encoderCallOpcodes(
          file,
          call,
          methodName,
          encoderParams,
          row.declaredSymbol,
          opcodeSymbol,
          checker,
        ),
      );
    });
  }

  expandLiveClientMethods(methods, live, clientSymbol, methodNames, checker);

  const own: Site[] = [];
  for (const method of methods) {
    if (!live.has((method.name as ts.Identifier).text)) continue;
    visitClientCalls(method.body!, clientSymbol, methodNames, checker, (call, methodName) => {
      own.push(
        ...encoderCallOpcodes(
          clientFile,
          call,
          methodName,
          encoderParams,
          row.declaredSymbol,
          opcodeSymbol,
          checker,
        ),
      );
    });
  }
  return { sites: own.concat(external), encoderMissing: false };
}

function stringLiteralValues(type: ts.Type): string[] {
  if (type.isStringLiteral()) return [type.value];
  if (type.isUnion()) return type.types.flatMap(stringLiteralValues);
  return [];
}

function messageVariantTypes(type: ts.Type, checker: ts.TypeChecker, atNode: ts.Node): string[] {
  const parts = type.isUnion() ? type.types : [type];
  const values: string[] = [];
  for (const part of parts) {
    const prop = part.getProperty("type");
    if (!prop) continue;
    values.push(...stringLiteralValues(checker.getTypeOfSymbolAtLocation(prop, atNode)));
  }
  return Array.from(new Set(values));
}

function declaredMessageMembers(
  decl: ts.TypeAliasDeclaration,
  checker: ts.TypeChecker,
): { members: string[]; symbol?: ts.Symbol } {
  const symbol = checker.getSymbolAtLocation(decl.name);
  const type = checker.getTypeAtLocation(decl);
  return { members: messageVariantTypes(type, checker, decl), symbol };
}

const freezeCallees: ReadonlySet<string> = new Set(["freeze", "objectFreeze"]);

function isConstAssertion(node: ts.AsExpression): boolean {
  return ts.isTypeReferenceNode(node.type) && node.type.typeName.getText() === "const";
}

/** A spread or computed key can overwrite or hide a named member, so such a table resolves nothing. */
function hasOnlyNamedMembers(table: ts.ObjectLiteralExpression): boolean {
  return table.properties.every(
    (member) => ts.isPropertyAssignment(member) && propertyKey(member.name) !== undefined,
  );
}

/** The object literal of a frozen or `as const` table initializer, or undefined for any other shape. */
function fixedTableLiteral(init: ts.Expression): ts.ObjectLiteralExpression | undefined {
  let fixed = false;
  let current = init;
  for (;;) {
    if (ts.isParenthesizedExpression(current) || ts.isSatisfiesExpression(current)) {
      current = current.expression;
    } else if (ts.isAsExpression(current)) {
      fixed ||= isConstAssertion(current);
      current = current.expression;
    } else if (
      ts.isCallExpression(current) &&
      current.arguments.length === 1 &&
      freezeCallees.has(calleeName(current.expression) ?? "")
    ) {
      fixed = true;
      current = current.arguments[0]!;
    } else {
      return fixed && ts.isObjectLiteralExpression(current) && hasOnlyNamedMembers(current)
        ? current
        : undefined;
    }
  }
}

/** The initializer of a top-level `const` that a plain identifier names, following one import. */
function topLevelConstInitializer(
  id: ts.Identifier,
  checker: ts.TypeChecker,
): ts.Expression | undefined {
  let symbol = checker.getSymbolAtLocation(id);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const decl = symbol?.valueDeclaration;
  if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) return undefined;
  const statement = decl.parent.parent;
  const topLevel = ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent);
  return topLevel && (decl.parent.flags & ts.NodeFlags.Const) !== 0 ? decl.initializer : undefined;
}

function propertyKey(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
}

/** The table identifier and member name of `Table.NAME` or `Table["NAME"]`, with nothing computed. */
function tableMember(node: ts.Expression): { table: ts.Identifier; key: string } | undefined {
  if (ts.isPropertyAccessExpression(node) && !node.questionDotToken)
    return ts.isIdentifier(node.expression)
      ? { table: node.expression, key: node.name.text }
      : undefined;
  if (!ts.isElementAccessExpression(node) || node.questionDotToken) return undefined;
  const key = node.argumentExpression;
  if (!ts.isIdentifier(node.expression) || !ts.isStringLiteralLike(key)) return undefined;
  return { table: node.expression, key: key.text };
}

/**
 * The text of a string literal, or of a string member of a frozen or `as const` top-level
 * `const` table named directly as `Table.NAME` or `Table["NAME"]`. Every other shape, including
 * any computed access, optional chain, call or `this` access, is not a fixed label and
 * resolves to nothing.
 */
function stringLiteralText(expr: ts.Expression, checker: ts.TypeChecker): string | undefined {
  const node = unwrapExpr(expr);
  if (ts.isStringLiteralLike(node)) return node.text;
  const member = tableMember(node);
  const init = member && topLevelConstInitializer(member.table, checker);
  const table = init && fixedTableLiteral(init);
  const property = table?.properties.find(
    (candidate) =>
      ts.isPropertyAssignment(candidate) && propertyKey(candidate.name) === member?.key,
  );
  if (!property || !ts.isPropertyAssignment(property)) return undefined;
  const value = unwrapExpr(property.initializer);
  return ts.isStringLiteralLike(value) ? value.text : undefined;
}

function isVoidReturnExpr(expr: ts.Expression | undefined): boolean {
  if (!expr) return true;
  const node = unwrapExpr(expr);
  if (ts.isIdentifier(node) && node.text === "undefined") return true;
  return ts.isVoidExpression(node) && !ts.isCallExpression(unwrapExpr(node.expression));
}

function isExitOnlyStatement(stmt: ts.Statement): boolean {
  if (ts.isBreakStatement(stmt) || ts.isEmptyStatement(stmt)) return true;
  if (ts.isReturnStatement(stmt)) return isVoidReturnExpr(stmt.expression);
  if (ts.isBlock(stmt)) return stmt.statements.every(isExitOnlyStatement);
  if (ts.isIfStatement(stmt))
    return (
      isExitOnlyStatement(stmt.thenStatement) &&
      (!stmt.elseStatement || isExitOnlyStatement(stmt.elseStatement))
    );
  return false;
}

function caseHasAction(clauses: readonly ts.CaseOrDefaultClause[], index: number): boolean {
  for (let i = index; i < clauses.length; i++) {
    const statements = clauses[i]!.statements;
    if (statements.length === 0) continue;
    return statements.some((stmt) => !isExitOnlyStatement(stmt));
  }
  return false;
}

function matchesUnionParam(paramType: ts.Type, unionSymbol: ts.Symbol): boolean {
  if (paramType.aliasSymbol === unionSymbol) return true;
  if (paramType.isUnion()) return paramType.types.some((part) => part.aliasSymbol === unionSymbol);
  return false;
}

function messageParamSymbol(
  decl: ts.FunctionLikeDeclarationBase,
  unionSymbol: ts.Symbol,
  checker: ts.TypeChecker,
): ts.Symbol | undefined {
  for (const param of decl.parameters) {
    if (!ts.isIdentifier(param.name)) continue;
    const paramType = checker.getTypeAtLocation(param);
    if (matchesUnionParam(paramType, unionSymbol)) return checker.getSymbolAtLocation(param.name);
  }
  return undefined;
}

function isParamTypeAccess(
  expr: ts.Expression,
  paramSymbol: ts.Symbol,
  checker: ts.TypeChecker,
): boolean {
  const node = unwrapExpr(expr);
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== "type") return false;
  const target = unwrapExpr(node.expression);
  return ts.isIdentifier(target) && checker.getSymbolAtLocation(target) === paramSymbol;
}

function collectSwitchMessageCases(
  file: ts.SourceFile,
  sw: ts.SwitchStatement,
  declared: ReadonlySet<string>,
  checker: ts.TypeChecker,
  sites: Site[],
): void {
  const clauses = sw.caseBlock.clauses;
  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i]!;
    if (!ts.isCaseClause(clause)) continue;
    const text = stringLiteralText(clause.expression, checker);
    if (text && declared.has(text) && caseHasAction(clauses, i))
      sites.push({ name: text, at: locationOf(file, clause.expression) });
  }
}

/** Collects non-empty `case "name":` clauses on `switch (<param>.type)` inside resolved entry dispatchers. */
function messageHandlers(
  row: OperationSet,
  handlerFiles: readonly ts.SourceFile[],
  declared: ReadonlySet<string>,
  unionSymbol: ts.Symbol,
  checker: ts.TypeChecker,
): { sites: Site[]; missingHandlers: string[] } {
  if (row.handlerSymbols.length === 0) return { sites: [], missingHandlers: ["(none)"] };
  const { decls, missing } = resolveMemberDecls(handlerFiles, row.handlerSymbols);
  const sites: Site[] = [];
  for (const [decl, file] of decls) {
    if ((!ts.isMethodDeclaration(decl) && !ts.isFunctionDeclaration(decl)) || !decl.body) continue;
    const paramSymbol = messageParamSymbol(decl, unionSymbol, checker);
    if (!paramSymbol) continue;
    walkTs(decl.body, (node) => {
      if (ts.isSwitchStatement(node) && isParamTypeAccess(node.expression, paramSymbol, checker))
        collectSwitchMessageCases(file, node, declared, checker, sites);
    });
  }
  return { sites, missingHandlers: missing };
}

function calleeName(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return undefined;
}

function collectCallMessageSenders(
  file: ts.SourceFile,
  call: ts.CallExpression,
  allowedDecls: ReadonlySet<ts.Declaration>,
  declared: ReadonlySet<string>,
  unionSymbol: ts.Symbol,
  checker: ts.TypeChecker,
  sites: Site[],
): void {
  const sig = checker.getResolvedSignature(call);
  if (!sig?.declaration || !allowedDecls.has(sig.declaration)) return;
  const params = sig.getParameters();
  for (let i = 0; i < call.arguments.length && i < params.length; i++) {
    const paramType = checker.getTypeOfSymbolAtLocation(params[i]!, call);
    if (!matchesUnionParam(paramType, unionSymbol)) continue;
    const arg = call.arguments[i]!;
    const argType = checker.getTypeAtLocation(arg);
    if (
      (ts.isIdentifier(arg) || ts.isPropertyAccessExpression(arg)) &&
      argType.aliasSymbol === unionSymbol
    )
      continue;
    for (const name of messageVariantTypes(argType, checker, arg))
      if (declared.has(name)) sites.push({ name, at: locationOf(file, arg) });
  }
}

/** Counts only arguments passed to the resolved outbound send method declarations typed as the message union. */
function messageSenders(
  row: OperationSet,
  senderFiles: readonly ts.SourceFile[],
  declFiles: readonly ts.SourceFile[],
  declared: ReadonlySet<string>,
  unionSymbol: ts.Symbol,
  checker: ts.TypeChecker,
): { sites: Site[]; missingSenders: string[] } {
  if (row.senderSymbols.length === 0) return { sites: [], missingSenders: ["(none)"] };
  const { decls, missing } = resolveMemberDecls(declFiles, row.senderSymbols);
  const allowedDecls = new Set(decls.keys());
  const sites: Site[] = [];
  for (const file of senderFiles) {
    walkTs(file, (node) => {
      if (ts.isCallExpression(node) && node.arguments.length > 0)
        collectCallMessageSenders(file, node, allowedDecls, declared, unionSymbol, checker, sites);
    });
  }
  return { sites, missingSenders: missing };
}

/** Names listed for the module on its `- \`module\`: ...` line in the declaring document. */
function documentedImports(row: OperationSet): string[] {
  const text = readFileSync(join(packageRoot, row.declared), "utf8");
  const line = text
    .split("\n")
    .find((candidate) => candidate.startsWith(`- \`${row.declaredSymbol}\`:`));
  if (!line) return [];
  return Array.from(line.matchAll(/`([a-z_0-9]+)`/g), (match) => match[1]!).slice(1);
}

function guestSources(directory: string): string[] {
  const root = join(packageRoot, directory);
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(c|h|rs|patch)$/.test(entry.name))
    .map((entry) => relative(packageRoot, join(entry.parentPath, entry.name)));
}

/** Imports guest C and Rust sources in the repository declare for module `module`. */
function guestImports(row: OperationSet): Site[] {
  const module = row.declaredSymbol;
  const c = new RegExp(`import_module\\("${module}"\\)[^;]*?import_name\\("([a-z_0-9]+)"\\)`, "g");
  const rust = new RegExp(
    `wasm_import_module\\s*=\\s*"${module}"[^\\]]*\\]\\s*(?:unsafe\\s+)?extern\\s+"C"\\s*\\{([^}]*)\\}`,
    "g",
  );
  return row.senders.flatMap(guestSources).flatMap((path) => {
    const text = readFileSync(join(packageRoot, path), "utf8");
    const fromC = Array.from(text.matchAll(c), (match) => ({ name: match[1]!, at: path }));
    const item =
      /(?:#\[link_name\s*=\s*"([a-z_0-9]+)"\]\s*)?(?:pub\s+)?(?:(?:safe|unsafe)\s+)?fn\s+([a-z_0-9]+)/g;
    const fromRust = Array.from(text.matchAll(rust)).flatMap((block) =>
      Array.from(block[1]!.matchAll(item), (match) => ({ name: match[1] ?? match[2]!, at: path })),
    );
    return fromC.concat(fromRust);
  });
}

function unwrapFreeze(expr: ts.Expression): ts.Expression {
  const node = unwrapExpr(expr);
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "Object" &&
    node.expression.name.text === "freeze" &&
    node.arguments[0]
  )
    return unwrapExpr(node.arguments[0]);
  return node;
}

function objectBranches(expr: ts.Expression): ts.ObjectLiteralExpression[] {
  const node = unwrapFreeze(expr);
  if (ts.isObjectLiteralExpression(node)) return [node];
  if (ts.isConditionalExpression(node))
    return objectBranches(node.whenTrue).concat(objectBranches(node.whenFalse));
  if (ts.isBinaryExpression(node))
    return objectBranches(node.left).concat(objectBranches(node.right));
  return [];
}

function boundTableExpr(node: ts.Node, symbols: ReadonlySet<string>): ts.Expression | undefined {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && symbols.has(node.name.text))
    return node.initializer;
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken)
    return undefined;
  const target = calleeName(node.left);
  return target && symbols.has(target) ? node.right : undefined;
}

function recordBranchDuplicates(
  row: OperationSet,
  file: ts.SourceFile,
  tables: readonly ts.ObjectLiteralExpression[],
  violations: Map<string, string>,
): void {
  const first = new Map<string, string>();
  const properties = tables.flatMap((table) => Array.from(table.properties));
  for (const prop of properties) {
    if (!ts.isPropertyAssignment(prop) && !ts.isMethodDeclaration(prop)) continue;
    const name = ts.isIdentifier(prop.name) ? prop.name.text : undefined;
    if (!name) continue;
    const loc = locationOf(file, prop);
    const earlier = first.get(name);
    if (!earlier) first.set(name, loc);
    else
      violations.set(
        `${row.declaredSymbol}.${name} has two handlers`,
        `${row.operations}: ${row.declaredSymbol}.${name} is handled at ${earlier} and ${loc}`,
      );
  }
}

/** Static check for a second conditional import table bound to the same symbol in one file. */
function conditionalTableDuplicates(row: OperationSet): Map<string, string> {
  const violations = new Map<string, string>();
  const symbols = new Set(row.handlerSymbols);
  for (const path of row.handlers) {
    const source = readFileSync(join(packageRoot, path), "utf8");
    const file = ts.createSourceFile(
      resolve(packageRoot, path),
      source,
      ts.ScriptTarget.ESNext,
      true,
    );
    walkTs(file, (node) => {
      const expr = boundTableExpr(node, symbols);
      const tables = expr ? objectBranches(expr) : [];
      if (tables.length >= 2) recordBranchDuplicates(row, file, tables, violations);
    });
  }
  return violations;
}

function compare(
  row: OperationSet,
  declared: readonly string[],
  senders: readonly Site[],
  handlers: readonly Site[],
  external: boolean,
): Map<string, string> {
  const violations = new Map<string, string>();
  const handled = new Set(handlers.map((site) => site.name));
  const sent = new Set(senders.map((site) => site.name));
  const known = new Set(declared);
  const label = `${row.declaredSymbol}.`;
  for (const name of declared.filter((name) => !handled.has(name)))
    violations.set(
      `${label}${name} has no handler`,
      `${row.operations}: ${label}${name} is declared in ${row.declared} without a handler`,
    );
  for (const site of handlers.filter((site) => !known.has(site.name)))
    violations.set(
      `${label}${site.name} is not declared`,
      `${row.operations}: ${site.at} handles ${label}${site.name}, which ${row.declared} does not declare`,
    );
  for (const site of senders.filter((site) => !handled.has(site.name)))
    violations.set(
      `${label}${site.name} is sent without a handler`,
      `${row.operations}: ${site.at} sends ${label}${site.name} with no handler`,
    );
  const first = new Map<string, Site>();
  for (const site of handlers) {
    const earlier = first.get(site.name);
    if (!earlier) first.set(site.name, site);
    else
      violations.set(
        `${label}${site.name} has two handlers`,
        `${row.operations}: ${label}${site.name} is handled at ${earlier.at} and ${site.at}`,
      );
  }
  if (external) return violations;
  for (const site of handlers.filter((site) => !sent.has(site.name)))
    violations.set(
      `${label}${site.name} has no production sender`,
      `${row.operations}: ${site.at} handles ${label}${site.name} with no production sender`,
    );
  return violations;
}

async function importViolations(row: OperationSet): Promise<Map<string, string>> {
  const documented = documentedImports(row);
  if (documented.length === 0) {
    return new Map([
      [
        `${row.declaredSymbol} declaration is missing`,
        `${row.operations}: ${row.declared} does not index import module ${row.declaredSymbol}`,
      ],
    ]);
  }
  const handlers = await runtimeImportHandlers(
    row.declaredSymbol,
    row.handlers,
    row.handlerSymbols,
    documented,
  );
  const violations = compare(row, documented, guestImports(row), handlers, true);
  for (const [key, message] of conditionalTableDuplicates(row)) violations.set(key, message);
  return violations;
}

const isOpcodeShape = (row: OperationSet) =>
  row.senders.length === 1 &&
  !row.senders[0]!.includes("*") &&
  row.senderSymbols.length === 2 &&
  !row.senderSymbols[0]!.includes(".") &&
  !row.senderSymbols[1]!.includes(".");

function collectProgramRoots(
  sets: readonly OperationSet[],
  allPaths: readonly string[],
  reachable: ReadonlySet<string>,
): string[] {
  const roots = new Set<string>();
  const reachableList = Array.from(reachable);
  for (const row of sets) {
    if (row.declared.endsWith(".md")) continue;
    roots.add(row.declared);
    for (const handler of matchingPaths(row.handlers, allPaths)) roots.add(handler);
    if (isOpcodeShape(row)) {
      roots.add(row.senders[0]!);
      for (const path of reachableList) roots.add(path);
      continue;
    }
    for (const sender of matchingPaths(row.senders, reachableList)) roots.add(sender);
  }
  return Array.from(roots, (path) => resolve(packageRoot, path));
}

function checkOpcodeSet(
  row: OperationSet,
  opcodeDecl: ts.VariableDeclaration,
  handlerFiles: readonly ts.SourceFile[],
  program: ts.Program,
  checker: ts.TypeChecker,
  reachable: ReadonlySet<string>,
): Map<string, string> {
  const declared = declaredOpcodes(opcodeDecl);
  if (declared.length === 0) {
    return new Map([
      [
        `${row.declaredSymbol} declaration is missing`,
        `${row.operations}: ${row.declared} does not declare opcode object ${row.declaredSymbol}`,
      ],
    ]);
  }
  const opcodeSymbol = checker.getSymbolAtLocation(opcodeDecl.name);
  const { sites: handlers, missingDispatchers } = opcodeHandlers(
    row,
    handlerFiles,
    opcodeSymbol,
    checker,
  );
  const { sites: senders, encoderMissing } = opcodeSenders(
    row,
    program,
    checker,
    reachable,
    opcodeSymbol,
  );
  const violations = compare(row, declared, senders, handlers, false);
  if (encoderMissing)
    violations.set(
      `${row.declaredSymbol} encoder is missing`,
      `${row.operations}: sender encoder ${row.senderSymbols.join(".")} not found in ${row.senders[0]}`,
    );
  for (const missing of missingDispatchers)
    violations.set(
      `${row.declaredSymbol} dispatcher ${missing} is missing`,
      `${row.operations}: dispatch function ${missing} not found in ${row.handlers.join(", ")}`,
    );
  return violations;
}

function checkMessageSet(
  row: OperationSet,
  declFile: ts.SourceFile,
  typeDecl: ts.TypeAliasDeclaration,
  handlerFiles: readonly ts.SourceFile[],
  program: ts.Program,
  checker: ts.TypeChecker,
  reachable: ReadonlySet<string>,
): Map<string, string> {
  const { members, symbol } = declaredMessageMembers(typeDecl, checker);
  if (members.length === 0 || !symbol) {
    return new Map([
      [
        `${row.declaredSymbol} declaration is missing`,
        `${row.operations}: ${row.declared} does not declare message union ${row.declaredSymbol}`,
      ],
    ]);
  }
  const names = new Set(members);
  const senderFiles = matchingPaths(row.senders, Array.from(reachable))
    .map((path) => sourceFile(program, path))
    .filter((file): file is ts.SourceFile => file !== undefined);
  const declFiles = Array.from(new Set(senderFiles.concat([declFile])));
  const { sites: senders, missingSenders } = messageSenders(
    row,
    senderFiles,
    declFiles,
    names,
    symbol,
    checker,
  );
  const { sites: handlers, missingHandlers } = messageHandlers(
    row,
    handlerFiles,
    names,
    symbol,
    checker,
  );
  const violations = compare(row, members, senders, handlers, false);
  for (const missing of missingSenders)
    violations.set(
      `${row.declaredSymbol} sender ${missing} is missing`,
      `${row.operations}: outbound sender ${missing} not found in ${row.senders.join(", ")}`,
    );
  for (const missing of missingHandlers)
    violations.set(
      `${row.declaredSymbol} handler ${missing} is missing`,
      `${row.operations}: entry dispatcher ${missing} not found in ${row.handlers.join(", ")}`,
    );
  return violations;
}

function checkCodeSet(
  row: OperationSet,
  program: ts.Program,
  checker: ts.TypeChecker,
  allPaths: readonly string[],
  reachable: ReadonlySet<string>,
): Map<string, string> {
  const declFile = sourceFile(program, row.declared);
  const handlerFiles = matchingPaths(row.handlers, allPaths)
    .map((path) => sourceFile(program, path))
    .filter((file): file is ts.SourceFile => file !== undefined);
  const opcodeDecl = declFile ? findVariableDecl(declFile, row.declaredSymbol) : undefined;
  if (opcodeDecl) return checkOpcodeSet(row, opcodeDecl, handlerFiles, program, checker, reachable);
  const typeDecl = declFile ? findTypeAliasDecl(declFile, row.declaredSymbol) : undefined;
  if (typeDecl && declFile)
    return checkMessageSet(row, declFile, typeDecl, handlerFiles, program, checker, reachable);
  return new Map([
    [
      `${row.declaredSymbol} declaration is missing`,
      `${row.operations}: ${row.declared} does not declare ${row.declaredSymbol}`,
    ],
  ]);
}

interface CachedSourceFile {
  readonly text: string;
  readonly languageVersion: ts.ScriptTarget;
  readonly impliedNodeFormat: ts.ResolutionMode;
  readonly jsDocParsingMode: ts.JSDocParsingMode | undefined;
  readonly file: ts.SourceFile;
}

export interface OperationSession extends ParsedContentCache {
  readonly sourceFiles: Map<string, CachedSourceFile>;
}

function parseContext(languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions): {
  readonly languageVersion: ts.ScriptTarget;
  readonly impliedNodeFormat: ts.ResolutionMode;
  readonly jsDocParsingMode: ts.JSDocParsingMode | undefined;
} {
  if (typeof languageVersionOrOptions !== "object") {
    return {
      languageVersion: languageVersionOrOptions,
      impliedNodeFormat: undefined,
      jsDocParsingMode: undefined,
    };
  }
  return {
    languageVersion: languageVersionOrOptions.languageVersion,
    impliedNodeFormat: languageVersionOrOptions.impliedNodeFormat,
    jsDocParsingMode: languageVersionOrOptions.jsDocParsingMode,
  };
}

/**
 * Compiler host reusing parsed `ts.SourceFile` ASTs only when disk bytes and parse options
 * (target, implied module format, JSDoc parsing mode) all match and no fresh parse is requested.
 * Never passes `oldProgram` to `ts.createProgram`, so module resolution always runs fresh.
 */
function cachedSourceHost(session: OperationSession): ts.CompilerHost {
  const host = ts.createCompilerHost(compilerOptions);
  host.getSourceFile = (
    fileName,
    languageVersionOrOptions,
    _onError,
    shouldCreateNewSourceFile,
  ) => {
    const text = host.readFile(fileName);
    if (text === undefined) {
      session.sourceFiles.delete(fileName);
      return undefined;
    }
    const context = parseContext(languageVersionOrOptions);
    const cached = session.sourceFiles.get(fileName);
    if (
      !shouldCreateNewSourceFile &&
      cached &&
      cached.text === text &&
      cached.languageVersion === context.languageVersion &&
      cached.impliedNodeFormat === context.impliedNodeFormat &&
      cached.jsDocParsingMode === context.jsDocParsingMode
    )
      return cached.file;
    const file = ts.createSourceFile(fileName, text, languageVersionOrOptions, true);
    session.sourceFiles.set(fileName, { text, ...context, file });
    return file;
  };
  return host;
}

/**
 * Violations of every operation set, keyed by the stable text the violations table uses. Senders
 * count only in files reachable from resolved runtime exports of `manifestPath`.
 */
export async function operationViolations(
  sets: readonly OperationSet[],
  manifestPath?: string,
  session?: OperationSession,
): Promise<Map<string, string>> {
  const reachable = reachableFiles(packageRoots(manifestPath), packageRoot, session);
  const allPaths = productionFiles()
    .filter((path) => !reachable.has(path))
    .concat(Array.from(reachable));
  const codeSets = sets.filter((row) => !row.declared.endsWith(".md"));
  const roots = collectProgramRoots(codeSets, allPaths, reachable);
  const host = session ? cachedSourceHost(session) : undefined;
  const program = roots.length ? ts.createProgram(roots, compilerOptions, host) : undefined;
  const checker = program?.getTypeChecker();

  const entries: [string, string][] = [];
  for (const row of sets) {
    const found = row.declared.endsWith(".md")
      ? await importViolations(row)
      : checkCodeSet(row, program!, checker!, allPaths, reachable);
    entries.push(...found);
  }
  return new Map(entries);
}
