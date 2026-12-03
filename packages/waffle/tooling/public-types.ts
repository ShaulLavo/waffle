// Finds package types that a public signature names but no package entry exports, so a consumer
// cannot write them down. It walks emitted declarations, where inferred types are spelled out and
// private members and function bodies are gone.
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript-api";

export interface PublicTypeEntry {
  /** Entry source whose exported signatures are checked. */
  readonly source: string;
  /** Entry sources a consumer of `source` imports the named types from, `source` included. */
  readonly namedFrom: readonly string[];
  /** Check only exports declared under this directory. Omission checks every export. */
  readonly declaredUnder?: string;
}

/** One unexported type and the first declaration found naming it. */
export interface UnnamedType {
  readonly type: string;
  readonly declaredIn: string;
  readonly namedBy: string;
}

interface Declarations {
  readonly checker: ts.TypeChecker;
  /** The emitted declaration of one source file. */
  entry(source: string): ts.SourceFile;
  isPackageFile(file: ts.SourceFile): boolean;
  sourceName(file: ts.SourceFile): string;
}

/** `Omit` and `Pick` project members out of a base the consumer never has to name. */
const PROJECTIONS = new Set(["Omit", "Pick"]);

const COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2023,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  lib: ["lib.es2024.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
  types: ["bun"],
  strict: true,
  skipLibCheck: true,
  allowImportingTsExtensions: true,
};

function emitDeclarations(root: string, sources: readonly string[]): Declarations {
  const outDir = join(root, ".public-types");
  const program = ts.createProgram(
    sources.map((source) => resolve(root, source)),
    { ...COMPILER_OPTIONS, declaration: true, emitDeclarationOnly: true, outDir, rootDir: root },
  );
  const emitted = new Map<string, string>();
  const { diagnostics } = program.emit(
    undefined,
    (path, text) => emitted.set(resolve(path), text),
    undefined,
    true,
  );
  // A file without declarations would hide every type it names.
  if (diagnostics.length) {
    const messages = diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    throw new Error(`Cannot emit declarations:\n${messages.join("\n")}`);
  }

  const options = { ...COMPILER_OPTIONS, noEmit: true };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, directoryExists } = host;
  host.fileExists = (path) => emitted.has(resolve(path)) || fileExists.call(host, path);
  host.readFile = (path) => emitted.get(resolve(path)) ?? readFile.call(host, path);
  // Emitted files exist only in memory, so their directories have to be reported too.
  const directories = new Set<string>();
  for (const path of emitted.keys()) {
    for (let at = dirname(path); at.startsWith(outDir); at = dirname(at)) directories.add(at);
  }
  host.directoryExists = (path) =>
    directories.has(resolve(path)) || Boolean(directoryExists?.call(host, path));

  const entryPath = (source: string): string =>
    join(outDir, source.replace(/\.ts$/u, ".d.ts").replace(/^\.\//u, ""));
  const declarations = ts.createProgram(sources.map(entryPath), options, host);
  return {
    checker: declarations.getTypeChecker(),
    entry(source) {
      const file = declarations.getSourceFile(entryPath(source));
      if (!file) throw new Error(`No declarations were emitted for ${source}`);
      return file;
    },
    isPackageFile: (file) => resolve(file.fileName).startsWith(`${outDir}/`),
    sourceName: (file) => relative(outDir, file.fileName).replace(/\.d\.ts$/u, ".ts"),
  };
}

function unaliased(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

function entryExports(declarations: Declarations, source: string): ts.Symbol[] {
  const { checker } = declarations;
  const module = checker.getSymbolAtLocation(declarations.entry(source));
  if (!module) throw new Error(`${source} is not a module`);
  return checker.getExportsOfModule(module).map((symbol) => unaliased(checker, symbol));
}

/** The name a node uses to refer to another declaration, if it refers to one. */
function referenceName(node: ts.Node): ts.Node | undefined {
  if (ts.isTypeReferenceNode(node)) return node.typeName;
  if (ts.isTypeQueryNode(node)) return node.exprName;
  if (ts.isImportTypeNode(node)) return node.qualifier;
  return undefined;
}

function rightmost(name: ts.Node): ts.Node {
  return ts.isQualifiedName(name) ? name.right : name;
}

/** `Omit<…>` or `Pick<…>`, written as a type or as a base in an `extends` clause. */
function isProjection(
  node: ts.Node,
): node is ts.TypeReferenceNode | ts.ExpressionWithTypeArguments {
  let name: ts.Node | undefined;
  if (ts.isTypeReferenceNode(node)) name = node.typeName;
  if (ts.isExpressionWithTypeArguments(node)) name = node.expression;
  return name !== undefined && ts.isIdentifier(name) && PROJECTIONS.has(name.text);
}

function declarationLabel(node: ts.Node, enclosing: string): string {
  if (!("name" in node)) return enclosing;
  const name = node.name as ts.Node | undefined;
  if (!name || !ts.isIdentifier(name)) return enclosing;
  return enclosing ? `${enclosing}.${name.text}` : name.text;
}

function declaredUnder(
  declarations: Declarations,
  symbol: ts.Symbol,
  directory: string | undefined,
): boolean {
  if (!directory) return true;
  const file = symbol.declarations?.[0]?.getSourceFile();
  if (!file || !declarations.isPackageFile(file)) return false;
  return declarations.sourceName(file).startsWith(`${directory}/`);
}

/** Symbols that name a type a consumer writes down, as opposed to an inline shape. */
const NAMED = ts.SymbolFlags.Class | ts.SymbolFlags.Interface | ts.SymbolFlags.Enum;

/** The types an inline shape is made of: its members, signatures and index values. */
function shapeParts(checker: ts.TypeChecker, type: ts.Type): ts.Type[] {
  const members = checker.getPropertiesOfType(type).map((p) => checker.getTypeOfSymbol(p));
  const signatures = type.getCallSignatures().concat(type.getConstructSignatures());
  const signed = signatures.flatMap((signature) =>
    signature
      .getParameters()
      .map((parameter) => checker.getTypeOfSymbol(parameter))
      .concat(signature.getReturnType()),
  );
  const indexed = checker.getIndexInfosOfType(type).map((info) => info.type);
  return members.concat(signed, indexed);
}

/** Only a reference has type arguments to ask the checker for. */
function typeArguments(checker: ts.TypeChecker, type: ts.Type): readonly ts.Type[] {
  if (!((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)) return [];
  return checker.getTypeArguments(type as ts.TypeReference);
}

/**
 * Names every type an instantiated type is built from. A generic base's declaration only says `T`,
 * so a projected member's substituted types are visible to the checker alone.
 */
function walkType(
  declarations: Declarations,
  root: ts.Type,
  refer: (symbol: ts.Symbol) => void,
): void {
  const { checker } = declarations;
  const inPackage = (symbol: ts.Symbol): boolean => {
    const file = symbol.declarations?.[0]?.getSourceFile();
    return file !== undefined && declarations.isPackageFile(file);
  };
  const seen = new Set<ts.Type>();
  const pending: ts.Type[] = [root];

  const parts = (type: ts.Type): readonly ts.Type[] => {
    const alias = type.aliasSymbol;
    if (alias && inPackage(alias)) {
      refer(alias);
      return type.aliasTypeArguments ?? [];
    }
    if (type.isUnionOrIntersection()) return type.types;
    if (!(type.flags & ts.TypeFlags.Object)) return [];
    if (checker.isTupleType(type)) return typeArguments(checker, type);
    const symbol = type.getSymbol();
    if (!symbol || !(symbol.flags & NAMED)) return shapeParts(checker, type);
    if (inPackage(symbol)) refer(symbol);
    // A named type's members belong to its declaration; only its arguments are substituted here.
    return typeArguments(checker, type);
  };

  while (pending.length) {
    const type = pending.pop()!;
    if (seen.has(type)) continue;
    seen.add(type);
    pending.push(...parts(type));
  }
}

/**
 * The argument nodes written in a `Box<…>` reference, keyed by the type parameter each one fills.
 * The checker erases a plain alias such as `type Id = string`, so only the node still names it.
 */
function writtenArguments(
  checker: ts.TypeChecker,
  node: ts.TypeNode | undefined,
): ReadonlyMap<ts.Symbol, ts.TypeNode> {
  const written = new Map<ts.Symbol, ts.TypeNode>();
  if (!node || !ts.isTypeReferenceNode(node)) return written;
  const at = checker.getSymbolAtLocation(rightmost(node.typeName));
  if (!at) return written;
  const generics = (unaliased(checker, at).declarations ?? []).filter(
    (d) => ts.isInterfaceDeclaration(d) || ts.isClassDeclaration(d) || ts.isTypeAliasDeclaration(d),
  );
  const parameters = generics.flatMap((generic) =>
    Array.from(generic.typeParameters ?? [], (parameter, position) => ({ parameter, position })),
  );
  for (const { parameter, position } of parameters) {
    const symbol = checker.getSymbolAtLocation(parameter.name);
    const argument = node.typeArguments?.[position];
    if (symbol && argument) written.set(symbol, argument);
  }
  return written;
}

/** Walks every declaration reachable from one entry's exports. */
function walkEntry(declarations: Declarations, entry: PublicTypeEntry): UnnamedType[] {
  const { checker } = declarations;
  const nameable = new Set(entry.namedFrom.flatMap((source) => entryExports(declarations, source)));
  const found = new Map<ts.Symbol, UnnamedType>();
  const visited = new Set<ts.Node>();
  const pending: { readonly node: ts.Node; readonly label: string }[] = [];

  const queue = (symbol: ts.Symbol, label: string): void => {
    for (const node of symbol.declarations ?? []) {
      if (declarations.isPackageFile(node.getSourceFile())) pending.push({ node, label });
    }
  };

  const referSymbol = (symbol: ts.Symbol, label: string, required: boolean): void => {
    if (symbol.flags & ts.SymbolFlags.TypeParameter) return;
    const declaration = symbol.declarations?.[0];
    if (!declaration) throw new Error(`Cannot resolve ${symbol.name} named by ${label}`);
    if (!declarations.isPackageFile(declaration.getSourceFile())) return;
    queue(symbol, "");
    if (!required || nameable.has(symbol) || found.has(symbol)) return;
    found.set(symbol, {
      type: symbol.name,
      declaredIn: declarations.sourceName(declaration.getSourceFile()),
      namedBy: label,
    });
  };

  const refer = (name: ts.Node, label: string, required: boolean): void => {
    const at = checker.getSymbolAtLocation(rightmost(name));
    if (!at) throw new Error(`Cannot resolve ${name.getText()} named by ${label}`);
    referSymbol(unaliased(checker, at), label, required);
  };

  /** Follow each type parameter a kept declaration mentions to the argument written for it. */
  const visitWritten = (
    declared: ts.Node,
    written: ReadonlyMap<ts.Symbol, ts.TypeNode>,
    label: string,
  ): void => {
    const name = ts.isTypeReferenceNode(declared) ? declared.typeName : undefined;
    const parameter = name && checker.getSymbolAtLocation(name);
    const argument = parameter && written.get(parameter);
    if (argument) visit(argument, label);
    ts.forEachChild(declared, (child) => visitWritten(child, written, label));
  };

  /** Visit only the members a projection keeps; its base stays unnamed. */
  const project = (node: ts.TypeNode & ts.NodeWithTypeArguments, label: string): void => {
    const projected = checker.getTypeFromTypeNode(node);
    const base = node.typeArguments?.[0];
    const written = writtenArguments(checker, base);
    const keep = (declared: ts.Node, member: string): void => {
      if (!declarations.isPackageFile(declared.getSourceFile())) return;
      pending.push({ node: declared, label: member });
      visitWritten(declared, written, member);
    };
    const instantiated = (type: ts.Type, member: string): void =>
      walkType(declarations, type, (symbol) => referSymbol(symbol, member, true));

    for (const property of checker.getPropertiesOfType(projected)) {
      const member = `${label}.${property.name}`;
      for (const declared of property.declarations ?? []) keep(declared, member);
      instantiated(checker.getTypeOfSymbol(property), member);
    }
    const indexes = checker.getIndexInfosOfType(projected);
    for (const index of indexes) instantiated(index.type, `${label}[]`);
    // A mapped index signature forgets its declaration, so read the written one off the base.
    if (indexes.length && base) {
      for (const index of checker.getIndexInfosOfType(checker.getTypeFromTypeNode(base))) {
        if (index.declaration) keep(index.declaration, `${label}[]`);
      }
    }
    for (const key of node.typeArguments?.slice(1) ?? []) visit(key, label);
  };

  const visit = (node: ts.Node, label: string): void => {
    if (isProjection(node)) return project(node, label);
    // A base type's members are inherited, so a consumer never has to name the base itself.
    if (ts.isExpressionWithTypeArguments(node)) {
      refer(node.expression, label, false);
    }
    const name = referenceName(node);
    if (name) refer(name, label, true);
    const inner = declarationLabel(node, label);
    ts.forEachChild(node, (child) => visit(child, inner));
  };

  for (const symbol of entryExports(declarations, entry.source)) {
    if (declaredUnder(declarations, symbol, entry.declaredUnder)) queue(symbol, "");
  }
  while (pending.length) {
    const { node, label } = pending.pop()!;
    if (visited.has(node)) continue;
    visited.add(node);
    visit(node, label);
  }
  return Array.from(found.values());
}

export function findUnnamedPublicTypes(
  root: string,
  entries: readonly PublicTypeEntry[],
): UnnamedType[] {
  const sources = new Set(entries.flatMap((entry) => entry.namedFrom.concat(entry.source)));
  const declarations = emitDeclarations(root, Array.from(sources));
  return entries.flatMap((entry) => walkEntry(declarations, entry));
}
