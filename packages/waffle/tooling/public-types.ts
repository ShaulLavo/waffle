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

  const refer = (name: ts.Node, label: string, required: boolean): void => {
    const at = checker.getSymbolAtLocation(rightmost(name));
    if (!at) throw new Error(`Cannot resolve ${name.getText()} named by ${label}`);
    const symbol = unaliased(checker, at);
    if (symbol.flags & ts.SymbolFlags.TypeParameter) return;
    const declaration = symbol.declarations?.[0];
    if (!declaration) throw new Error(`Cannot resolve ${name.getText()} named by ${label}`);
    if (!declarations.isPackageFile(declaration.getSourceFile())) return;
    queue(symbol, "");
    if (!required || nameable.has(symbol) || found.has(symbol)) return;
    found.set(symbol, {
      type: symbol.name,
      declaredIn: declarations.sourceName(declaration.getSourceFile()),
      namedBy: label,
    });
  };

  /** Visit only the members a projection keeps; its base stays unnamed. */
  const project = (node: ts.NodeWithTypeArguments, label: string): void => {
    for (const property of checker.getPropertiesOfType(checker.getTypeFromTypeNode(node))) {
      queue(property, `${label}.${property.name}`);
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
