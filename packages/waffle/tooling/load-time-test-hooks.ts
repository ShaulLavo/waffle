import { dirname, relative, resolve } from "node:path";
import ts from "typescript-api";

/**
 * Finds bun:test lifecycle hooks that a module registers as it loads. Bun evaluates a helper module
 * once per process, so such a hook belongs to the first test file that imports the helper and every
 * later file skips it. A helper exports a function that each test file calls once instead.
 *
 * Calls resolve through the type checker, so a hook reached through a re-export, a namespace import,
 * another name or a local alias (`const register = afterEach`) counts, and a local that shadows an
 * imported hook does not. From a module's load-time code the search follows every call into a
 * function declared in the repository and every immediately invoked function. A function passed to
 * a call, inline or by name, is followed when the callee is outside the repository, or when a
 * repository callee may run that parameter during the call: it calls the parameter or a local
 * alias of it, reads a property of it, or hands it to another call, in its own body or in a nested
 * function that also runs during the call. One the callee only returns or stores, or uses only in
 * a closure it returns, is not followed. A function that is only declared, exported or stored is
 * not followed until something calls it. A module's top-level code that hands such a call a
 * function value naming no declared function (an element, a call's result) is reported: what it
 * runs cannot be resolved statically.
 */
export interface LoadTimeHookSources {
  /** Repository root that reported paths are relative to. */
  readonly repository: string;
  /** Repository-relative TypeScript paths and their sources: every module the search may visit. */
  readonly sources: ReadonlyMap<string, string>;
}

const lifecycleHooks = new Set(["afterAll", "afterEach", "beforeAll", "beforeEach"]);
const testDeclarations = new Set(["describe", "it", "test"]);
const testFileName = /[._](?:test|spec)\.tsx?$/;
// Bun loads a preload once per process, so its hooks rightly apply to every test file.
const testPreloads = new Set(["packages/waffle/tooling/test-stall/progress-preload.ts"]);
const typeRoots = [resolve(import.meta.dir, "../node_modules/@types")];

const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2023,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  types: ["bun"],
  typeRoots,
  lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
  skipLibCheck: true,
  noEmit: true,
};

/** `path:line` of each hook a module registers as it loads, with the module that loads it. */
export function loadTimeTestHooks({ repository, sources }: LoadTimeHookSources): string[] {
  const files = new Map<string, string>();
  for (const [path, source] of sources) files.set(resolve(repository, path), source);
  const modules = modulesReachingBunTest(files);
  if (!modules.length) return [];
  const program = virtualProgram(modules, files);
  const checker = program.getTypeChecker();
  const repositoryModules = new Set(files.keys());
  const findings = new Set<string>();
  for (const path of modules) {
    const name = relative(repository, path);
    if (testFileName.test(name) || testPreloads.has(name)) continue;
    const file = program.getSourceFile(path);
    if (!file) throw new Error(`test hook check cannot inspect ${name}`);
    const { hooks, unresolved } = new LoadWalk(checker, file, repositoryModules).hooks();
    for (const hook of hooks) findings.add(`${where(repository, hook)} (as ${name} loads)`);
    for (const callback of unresolved)
      findings.add(
        `${where(repository, callback)} (as ${name} loads, a callback this check cannot resolve; pass a named or inline function)`,
      );
  }
  return Array.from(findings);
}

function where(repository: string, node: ts.Node): string {
  const at = node.getSourceFile();
  return `${relative(repository, at.fileName)}:${at.getLineAndCharacterOfPosition(node.getStart(at)).line + 1}`;
}

/** Modules that mention bun:test, and every module that imports one of them, transitively. */
function modulesReachingBunTest(files: ReadonlyMap<string, string>): string[] {
  const host = virtualHost(files);
  const cache = ts.createModuleResolutionCache(host.getCurrentDirectory(), (name) => name, options);
  const importers = new Map<string, string[]>();
  for (const [path, source] of files) {
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      const target = ts.resolveModuleName(fileName, path, options, host, cache).resolvedModule;
      if (!target || !files.has(target.resolvedFileName)) continue;
      const list = importers.get(target.resolvedFileName) ?? [];
      list.push(path);
      importers.set(target.resolvedFileName, list);
    }
  }
  const reached = new Set(
    Array.from(files.keys()).filter((path) => files.get(path)!.includes("bun:test")),
  );
  for (const path of reached)
    for (const importer of importers.get(path) ?? []) reached.add(importer);
  return Array.from(reached);
}

/** A compiler host that also sees `files`, which need not exist on disk. */
function virtualHost(files: ReadonlyMap<string, string>): ts.CompilerHost {
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  const exists = host.fileExists;
  const directoryExists = host.directoryExists?.bind(host) ?? ts.sys.directoryExists;
  const directories = new Set<string>();
  for (const file of files.keys())
    for (let dir = dirname(file); !directories.has(dir) && dir !== dirname(dir); dir = dirname(dir))
      directories.add(dir);
  host.readFile = (file) => files.get(file) ?? read(file);
  host.fileExists = (file) => files.has(file) || exists(file);
  host.directoryExists = (dir) => directories.has(dir) || directoryExists(dir);
  return host;
}

function virtualProgram(roots: readonly string[], files: ReadonlyMap<string, string>) {
  return ts.createProgram({ rootNames: roots, options, host: virtualHost(files) });
}

/** One module's load: its top-level code and everything that code calls. */
class LoadWalk {
  readonly #checker: ts.TypeChecker;
  readonly #file: ts.SourceFile;
  readonly #modules: ReadonlySet<string>;
  readonly #visited = new Set<ts.Node>();
  readonly #found: ts.Node[] = [];
  /** Callbacks that may run at load but name no function this check can see. */
  readonly #unresolved: ts.Node[] = [];
  /** Functions passed to a call made at load that the callee may run. */
  readonly #run = new Set<ts.Node>();
  #declaresTests = false;

  constructor(checker: ts.TypeChecker, file: ts.SourceFile, modules: ReadonlySet<string>) {
    this.#checker = checker;
    this.#file = file;
    this.#modules = modules;
  }

  /** Hooks registered at load, and callbacks run at load that cannot be resolved. */
  hooks(): { readonly hooks: ts.Node[]; readonly unresolved: ts.Node[] } {
    this.#walk(this.#file);
    // A test entry run directly (not named *.test.ts) owns its load-time hooks.
    if (this.#declaresTests) return { hooks: [], unresolved: [] };
    return { hooks: this.#found, unresolved: this.#unresolved };
  }

  #walk(node: ts.Node): void {
    if (ts.isFunctionLike(node) && !invokedInPlace(node) && !this.#run.has(node)) return;
    if (ts.isCallExpression(node)) this.#call(node);
    ts.forEachChild(node, (child) => this.#walk(child));
  }

  #call(call: ts.CallExpression): void {
    const symbol = this.#resolve(call.expression);
    const exported = symbol && bunTestExport(symbol);
    if (exported && lifecycleHooks.has(exported)) this.#found.push(call);
    if (exported && testDeclarations.has(exported) && call.getSourceFile() === this.#file)
      this.#declaresTests = true;
    const callees = symbol ? repositoryFunctions(symbol, this.#modules) : [];
    call.arguments.forEach((argument, index) => {
      if (callees.length && !callees.some((callee) => this.#mayRun(callee, index))) return;
      const value = skipParentheses(argument);
      if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) this.#run.add(value);
      else if (!exported && topLevel(call) && this.#opaque(value)) this.#unresolved.push(value);
      else this.#follow(this.#resolve(value));
    });
    this.#follow(symbol);
  }

  /**
   * A function value in a module that imports bun:test that names no declared function, such as an
   * element or a call's result. What it runs is unknown, so a module's own load-time code that runs
   * one is reported rather than trusted. A parameter is not opaque: the call that bound it already
   * decided whether its argument runs.
   */
  #opaque(value: ts.Expression): boolean {
    if (!value.getSourceFile().text.includes("bun:test")) return false;
    if (!this.#checker.getTypeAtLocation(value).getCallSignatures().length) return false;
    const symbol = this.#resolve(value);
    const declarations = symbol?.declarations ?? [];
    if (!declarations.length) return true;
    if (
      declarations.some((declaration) => !this.#modules.has(declaration.getSourceFile().fileName))
    )
      return false;
    if (declarations.some(ts.isParameter) || bunTestExport(symbol!)) return false;
    return !repositoryFunctions(symbol!, this.#modules).length;
  }

  /** Walks the bodies of the repository functions `symbol` names, once each. */
  #follow(symbol: ts.Symbol | undefined): void {
    if (!symbol) return;
    for (const { body } of repositoryFunctions(symbol, this.#modules)) {
      if (this.#visited.has(body)) continue;
      this.#visited.add(body);
      this.#walk(body);
    }
  }

  /** Whether `callee` may run its parameter `index` while the call runs. */
  #mayRun(callee: RepositoryFunction, index: number): boolean {
    const parameter = callee.declaration.parameters[index];
    if (!parameter || !ts.isIdentifier(parameter.name) || parameter.dotDotDotToken) return true;
    const aliases = new Set([this.#checker.getSymbolAtLocation(parameter.name)]);
    const visit = (node: ts.Node): boolean => {
      // A nested function runs during the call only when invoked at once or handed to a call.
      if (ts.isFunctionLike(node) && !invokedInPlace(node) && !handedToCall(node)) return false;
      if (ts.isIdentifier(node) && aliases.has(this.#checker.getSymbolAtLocation(node)))
        return this.#runs(node, aliases);
      return ts.forEachChild(node, visit) ?? false;
    };
    // A concise body that is itself a function is the closure the callee returns.
    return visit(callee.body);
  }

  /**
   * Whether this use of a callee's parameter may run it: called, handed to a call, or reached
   * through a property (`fn.call`). A `const` alias joins `aliases`; returning or storing it
   * does not run it.
   */
  #runs(use: ts.Identifier, aliases: Set<ts.Symbol | undefined>): boolean {
    let child: ts.Node = use;
    while (ts.isParenthesizedExpression(child.parent)) child = child.parent;
    const parent = child.parent;
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return true;
    if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent))
      return parent.expression === child;
    if (ts.isVariableDeclaration(parent) && parent.initializer === child)
      aliases.add(this.#checker.getSymbolAtLocation(parent.name));
    return false;
  }

  /** The callee's symbol, with import, re-export and local variable aliases followed. */
  #resolve(expression: ts.Expression, seen = new Set<ts.Symbol>()): ts.Symbol | undefined {
    const callee = skipParentheses(expression);
    const named = this.#checker.getSymbolAtLocation(
      ts.isPropertyAccessExpression(callee) ? callee.name : callee,
    );
    const symbol =
      named && named.flags & ts.SymbolFlags.Alias ? this.#checker.getAliasedSymbol(named) : named;
    if (!symbol || seen.has(symbol)) return symbol;
    seen.add(symbol);
    const aliased = aliasedValue(symbol);
    return aliased ? this.#resolve(aliased, seen) : symbol;
  }
}

/** The export name when `symbol` is declared by the bun:test module, else undefined. */
function bunTestExport(symbol: ts.Symbol): string | undefined {
  for (const declaration of symbol.declarations ?? []) {
    for (let node: ts.Node | undefined = declaration; node; node = node.parent) {
      if (ts.isModuleDeclaration(node) && node.name.text === "bun:test") return symbol.name;
    }
  }
  return undefined;
}

interface RepositoryFunction {
  readonly declaration: ts.SignatureDeclaration;
  readonly body: ts.Node;
}

/** The functions `symbol` names in the repository's modules. */
function repositoryFunctions(
  symbol: ts.Symbol,
  modules: ReadonlySet<string>,
): RepositoryFunction[] {
  return (symbol.declarations ?? []).flatMap((declaration) => {
    if (!modules.has(declaration.getSourceFile().fileName)) return [];
    if (ts.isFunctionLike(declaration) && "body" in declaration && declaration.body)
      return [{ declaration, body: declaration.body as ts.Node }];
    if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) return [];
    const value = skipParentheses(declaration.initializer);
    if (!ts.isArrowFunction(value) && !ts.isFunctionExpression(value)) return [];
    return [{ declaration: value, body: value.body }];
  });
}

/** The name a variable copies (`const register = afterEach`), else undefined. */
function aliasedValue(symbol: ts.Symbol): ts.Expression | undefined {
  const declaration = symbol.valueDeclaration;
  if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer)
    return undefined;
  const value = skipParentheses(declaration.initializer);
  return ts.isIdentifier(value) || ts.isPropertyAccessExpression(value) ? value : undefined;
}

/**
 * An inline function that runs where it stands: invoked at once, or handed to a constructor.
 * Functions handed to a call are decided with the callee, in `#call`.
 */
function invokedInPlace(node: ts.SignatureDeclaration): boolean {
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false;
  let child: ts.Node = node;
  while (ts.isParenthesizedExpression(child.parent)) child = child.parent;
  const parent = child.parent;
  if (ts.isCallExpression(parent)) return parent.expression === child;
  return ts.isNewExpression(parent) && parent.expression !== child;
}

/** A call in a module's top-level code, outside every function. */
function topLevel(node: ts.Node): boolean {
  for (let parent = node.parent; parent; parent = parent.parent)
    if (ts.isFunctionLike(parent)) return false;
  return true;
}

/** A function passed as an argument to a call or `new`. */
function handedToCall(node: ts.SignatureDeclaration): boolean {
  let child: ts.Node = node;
  while (ts.isParenthesizedExpression(child.parent)) child = child.parent;
  const parent = child.parent;
  if (!ts.isCallExpression(parent) && !ts.isNewExpression(parent)) return false;
  return parent.expression !== child;
}

function skipParentheses(expression: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(expression)
    ? skipParentheses(expression.expression)
    : expression;
}
