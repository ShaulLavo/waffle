import { dirname, relative, resolve } from "node:path";
import ts from "typescript-api";

/**
 * Finds bun:test lifecycle hooks that a module registers as it loads. Bun evaluates a helper module
 * once per process, so such a hook belongs to the first test file that imports the helper and every
 * later file skips it. A helper exports a function that each test file calls once instead.
 *
 * Calls resolve through the type checker, so a hook reached through a re-export, a namespace import
 * or another name counts, and a local that shadows an imported hook does not. From a module's
 * load-time code the search follows every call into a function declared in the repository, an
 * immediately invoked function, and a function passed to a call made at load. A function that is
 * only declared, exported or stored is not followed until something calls it.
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
    for (const hook of new LoadWalk(checker, file, repositoryModules).hooks()) {
      const at = hook.getSourceFile();
      const line = at.getLineAndCharacterOfPosition(hook.getStart(at)).line + 1;
      findings.add(`${relative(repository, at.fileName)}:${line} (as ${name} loads)`);
    }
  }
  return Array.from(findings);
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
  readonly #found: ts.CallExpression[] = [];
  #declaresTests = false;

  constructor(checker: ts.TypeChecker, file: ts.SourceFile, modules: ReadonlySet<string>) {
    this.#checker = checker;
    this.#file = file;
    this.#modules = modules;
  }

  hooks(): ts.CallExpression[] {
    this.#walk(this.#file);
    // A test entry run directly (not named *.test.ts) owns its load-time hooks.
    return this.#declaresTests ? [] : this.#found;
  }

  #walk(node: ts.Node): void {
    if (ts.isFunctionLike(node) && !invokedInPlace(node)) return;
    if (ts.isCallExpression(node)) this.#call(node);
    ts.forEachChild(node, (child) => this.#walk(child));
  }

  #call(call: ts.CallExpression): void {
    const symbol = this.#resolve(call.expression);
    if (!symbol) return;
    const exported = bunTestExport(symbol);
    if (exported && lifecycleHooks.has(exported)) this.#found.push(call);
    if (exported && testDeclarations.has(exported) && call.getSourceFile() === this.#file)
      this.#declaresTests = true;
    for (const body of functionBodies(symbol, this.#modules)) {
      if (this.#visited.has(body)) continue;
      this.#visited.add(body);
      this.#walk(body);
    }
  }

  /** The callee's symbol, with import and re-export aliases followed. */
  #resolve(expression: ts.Expression): ts.Symbol | undefined {
    const callee = skipParentheses(expression);
    const symbol = this.#checker.getSymbolAtLocation(
      ts.isPropertyAccessExpression(callee) ? callee.name : callee,
    );
    if (!symbol || !(symbol.flags & ts.SymbolFlags.Alias)) return symbol;
    return this.#checker.getAliasedSymbol(symbol);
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

/** Bodies of the functions `symbol` names in the repository's modules. */
function functionBodies(symbol: ts.Symbol, modules: ReadonlySet<string>): ts.Node[] {
  return (symbol.declarations ?? []).flatMap((declaration) => {
    if (!modules.has(declaration.getSourceFile().fileName)) return [];
    if (ts.isFunctionLike(declaration) && "body" in declaration && declaration.body)
      return [declaration.body as ts.Node];
    if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) return [];
    const value = skipParentheses(declaration.initializer);
    return ts.isArrowFunction(value) || ts.isFunctionExpression(value) ? [value.body] : [];
  });
}

/** An inline function that runs where it stands: invoked at once, or handed to a call. */
function invokedInPlace(node: ts.SignatureDeclaration): boolean {
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false;
  let child: ts.Node = node;
  while (ts.isParenthesizedExpression(child.parent)) child = child.parent;
  const parent = child.parent;
  if (ts.isCallExpression(parent)) return true;
  return ts.isNewExpression(parent) && parent.expression !== child;
}

function skipParentheses(expression: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(expression)
    ? skipParentheses(expression.expression)
    : expression;
}
