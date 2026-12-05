import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { Glob } from "bun";
import { parseSync } from "oxc-parser";
import * as caps from "../tests/subprocess-caps.ts";
import { resolveBaseRef } from "./quality-duplicates.ts";

/**
 * A test that starts a subprocess or a Worker runs under a cap above Bun's 5 s default: under that
 * default, a cold child start on a loaded machine fails as if it hung. The cap is the one Bun
 * applies: a test's own `timeout` (a number, or an options object, spreads included) wins;
 * otherwise a top-level test gets the last `setDefaultTimeout` above it, and a test inside a
 * `describe` body, which Bun runs after the module's top level, gets the module's last one.
 * Starts outside a test (hooks, top-level code) need a file cap in effect.
 *
 * What starts children: `Bun.spawn`, `Bun.spawnSync`, `Bun.$` (also imported from `bun`),
 * `new Worker`, any value imported from `node:child_process`, `node:worker_threads` or Playwright,
 * and any binding a helper module under `tests/`, `testing/`, `scripts/` or `tooling/` exports
 * that reaches one of those, followed through imports, re-exports and `export *`. Not enforced:
 * Workers that runtime source (`browser/`, `proc/`, …) starts on a test's behalf, and helpers
 * reached through a dynamic `import()`.
 */
export const BUN_DEFAULT_TIMEOUT_MS = 5000;
const launcherPackages = new Set([
  "child_process",
  "node:child_process",
  "worker_threads",
  "node:worker_threads",
  "playwright",
  "playwright-core",
  "@playwright/test",
]);
/** What `bun` exports that starts a child. */
const bunLaunchers = new Set(["spawn", "spawnSync", "$"]);
const followedRoots = /^(tests|testing|scripts|tooling)\//;
const sourceFile = /\.[cm]?[jt]sx?$/;
const capsModule = "tests/subprocess-caps.ts";

type Node = { readonly type: string; readonly [key: string]: unknown };
interface Binding {
  readonly source: string;
  readonly imported: string;
}
interface Module {
  readonly path: string;
  readonly program: Node;
  /** Value imports by local name; `source` is a package name or a package-relative path. */
  readonly imports: Map<string, Binding>;
  /** Top-level declarations by name. */
  readonly declarations: Map<string, Node>;
  /** Exported name to local name, or to another module's binding for a re-export. */
  readonly exports: Map<string, string | Binding>;
  /** Modules re-exported whole by `export * from`. */
  readonly stars: string[];
}
/** Reads a package-relative module's source, or undefined when it does not exist. */
export type Reader = (path: string) => string | undefined;

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as Node).type === "string";
}

/** Child nodes, skipping type-only syntax: a type cannot start a child. */
function childNodes(node: Node): Node[] {
  if (node.type.startsWith("TS") && !("expression" in node)) return [];
  const out: Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "typeAnnotation" || key === "returnType" || key === "typeArguments") continue;
    if (Array.isArray(value)) out.push(...value.filter(isNode));
    else if (isNode(value)) out.push(value);
  }
  return out;
}

/** Depth-first; `visit` returns true to stop descending into that node. */
function walk(node: Node, visit: (node: Node, parent: Node | undefined) => boolean | void): void {
  const stack: [Node, Node | undefined][] = [[node, undefined]];
  while (stack.length) {
    const [current, parent] = stack.pop()!;
    if (visit(current, parent)) continue;
    for (const child of childNodes(current)) stack.push([child, current]);
  }
}

function name(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Identifier") return node.name as string;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

/** Whether `node` is a name read, not a property key, declaration or label. */
function isReference(node: Node, parent: Node | undefined): boolean {
  if (node.type !== "Identifier" || !parent) return node.type === "Identifier";
  if (parent.type === "MemberExpression") return parent.object === node || parent.computed === true;
  if (parent.type === "Property") return parent.value === node || parent.computed === true;
  if (parent.type === "VariableDeclarator") return parent.init === node;
  if (/Function|Method|Class/.test(parent.type)) return false;
  return !["LabeledStatement", "BreakStatement", "ContinueStatement"].includes(parent.type);
}

function resolveImport(from: string, source: string, read: Reader): string {
  if (!source.startsWith(".")) return source;
  const base = normalize(join(dirname(from), source));
  const candidates = [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, join(base, "index.ts")];
  return candidates.find((path) => read(path) !== undefined) ?? base;
}

function declare(declarations: Map<string, Node>, statement: Node): void {
  const target = statement.type.startsWith("Export") ? statement.declaration : statement;
  if (!isNode(target)) return;
  const id = name(target.id);
  if (id) declarations.set(id, target);
  if (target.type !== "VariableDeclaration") return;
  for (const declarator of (target.declarations as Node[]) ?? []) {
    const declared = name(declarator.id);
    if (declared && isNode(declarator.init)) declarations.set(declared, declarator.init);
  }
}

function exportsOf(module: Module, statement: Node, source?: string): void {
  const { exports } = module;
  if (statement.type === "ExportDefaultDeclaration") {
    const declared = statement.declaration as Node;
    const local = name(declared.id) ?? name(declared) ?? "*default*";
    if (local === "*default*") module.declarations.set(local, declared);
    exports.set("default", local);
    return;
  }
  if (statement.type === "ExportAllDeclaration" && source) {
    const as = name(statement.exported);
    if (as === undefined) module.stars.push(source);
    else exports.set(as, { source, imported: "*" });
    return;
  }
  if (statement.type !== "ExportNamedDeclaration") return;
  const declared = statement.declaration;
  if (isNode(declared)) {
    const names = new Map<string, Node>();
    declare(names, declared);
    for (const local of names.keys()) exports.set(local, local);
  }
  for (const specifier of (statement.specifiers as Node[]) ?? []) {
    const exported = name(specifier.exported)!;
    const local = name(specifier.local)!;
    exports.set(exported, source ? { source, imported: local } : local);
  }
}

function parseModule(path: string, text: string, read: Reader): Module {
  const { program, errors } = parseSync(path, text);
  if (errors.length) throw new Error(`${path}: ${errors[0]!.message}`);
  const module: Module = {
    path,
    program: program as unknown as Node,
    imports: new Map(),
    declarations: new Map(),
    exports: new Map(),
    stars: [],
  };
  for (const statement of (program as unknown as { body: Node[] }).body) {
    const source = name(statement.source);
    const resolved = source === undefined ? undefined : resolveImport(path, source, read);
    if (statement.type === "ImportDeclaration" && statement.importKind !== "type")
      addImports(module, statement, resolved!);
    declare(module.declarations, statement);
    exportsOf(module, statement, resolved);
  }
  return module;
}

/** The exported name an import specifier reads: a name, `default`, or `*` for a namespace. */
function importedName(specifier: Node): string {
  if (specifier.type === "ImportSpecifier") return name(specifier.imported)!;
  return specifier.type === "ImportDefaultSpecifier" ? "default" : "*";
}

function addImports(module: Module, statement: Node, source: string): void {
  for (const specifier of (statement.specifiers as Node[]) ?? []) {
    if (specifier.importKind === "type") continue;
    const local = name(specifier.local)!;
    module.imports.set(local, { source, imported: importedName(specifier) });
  }
}

/** Parsed modules and which of their bindings start children. */
export class Launchers {
  private readonly modules = new Map<string, Module | undefined>();
  private readonly launching = new Map<string, boolean>();
  private readonly following = new Set<string>();

  constructor(private readonly read: Reader) {}

  module(path: string): Module | undefined {
    if (!this.modules.has(path)) {
      const followed = followedRoots.test(path) && sourceFile.test(path);
      const text = followed ? this.read(path) : undefined;
      this.modules.set(path, text === undefined ? undefined : parseModule(path, text, this.read));
    }
    return this.modules.get(path);
  }

  /** Whether an imported binding starts children. */
  imported(binding: Binding): boolean {
    if (launcherPackages.has(binding.source)) return true;
    if (binding.source === "bun") return bunLaunchers.has(binding.imported);
    const key = `${binding.source}#${binding.imported}`;
    // In progress: an `export *` cycle adds nothing.
    if (this.following.has(key)) return false;
    this.following.add(key);
    try {
      return this.exported(binding);
    } finally {
      this.following.delete(key);
    }
  }

  private exported({ source, imported }: Binding): boolean {
    const target = this.module(source);
    if (!target) return false;
    const stars = () => target.stars.some((star) => this.imported({ source: star, imported }));
    if (imported === "*")
      return (
        Array.from(target.declarations.keys()).some((local) => this.local(target, local)) || stars()
      );
    const exported = target.exports.get(imported);
    if (exported === undefined) return stars();
    if (typeof exported !== "string") return this.imported(exported);
    return this.local(target, exported);
  }

  /** Whether a module's top-level binding starts children, through its declaration. */
  local(module: Module, binding: string): boolean {
    const key = `${module.path}#${binding}`;
    const known = this.launching.get(key);
    if (known !== undefined) return known;
    // In progress: a recursive reference adds nothing.
    this.launching.set(key, false);
    const imported = module.imports.get(binding);
    const declaration = module.declarations.get(binding);
    let starts = imported ? this.imported(imported) : false;
    if (!starts && declaration) starts = this.startsIn(module, declaration);
    this.launching.set(key, starts);
    return starts;
  }

  startsIn(module: Module, node: Node): boolean {
    let starts = false;
    walk(node, (current, parent) => {
      if (starts) return true;
      starts = this.starts(module, current, parent);
      return starts;
    });
    return starts;
  }

  private starts(module: Module, node: Node, parent: Node | undefined): boolean {
    if (node.type === "NewExpression" && name(node.callee) === "Worker")
      return !module.imports.has("Worker") && !module.declarations.has("Worker");
    if (node.type === "MemberExpression" && bunObject(module, node.object))
      return bunLaunchers.has(name(node.property) ?? "");
    if (!isReference(node, parent)) return false;
    const binding = name(node)!;
    if (module.imports.has(binding) || module.declarations.has(binding))
      return this.local(module, binding);
    return false;
  }
}

/** The global `Bun`, or a namespace or default import of `bun`. */
function bunObject(module: Module, node: unknown): boolean {
  const object = name(node);
  if (object === undefined) return false;
  const imported = module.imports.get(object);
  if (imported) return imported.source === "bun" && ["*", "default"].includes(imported.imported);
  return object === "Bun" && !module.declarations.has(object);
}

/** Parameter values while evaluating a local cap helper's body. */
type Scope = ReadonlyMap<string, number>;
const noScope: Scope = new Map();
const maxDepth = 64;

/**
 * A lower bound on a cap in milliseconds, or undefined when the cap is not a constant this check
 * can follow. Exact for literals and arithmetic on them; a lookup in an object literal by a key
 * the check cannot resolve takes the smallest value.
 */
function evaluate(
  launchers: Launchers,
  module: Module,
  node: unknown,
  depth = 0,
  scope = noScope,
): number | undefined {
  if (!isNode(node) || depth > maxDepth) return undefined;
  const next = (child: unknown) => evaluate(launchers, module, child, depth + 1, scope);
  if (node.type === "Literal" && typeof node.value === "number") return node.value;
  if ("expression" in node && /^(TS|Parenthesized)/.test(node.type)) return next(node.expression);
  if (node.type === "BinaryExpression") return arithmetic(node, next);
  if (node.type === "MemberExpression") return member(launchers, module, node, depth);
  if (node.type === "CallExpression") return capCall(launchers, module, node, depth, next);
  if (node.type !== "Identifier") return undefined;
  const binding = name(node)!;
  if (scope.has(binding)) return scope.get(binding);
  const imported = module.imports.get(binding);
  if (imported) return importedValue(launchers, imported, depth);
  return evaluate(launchers, module, module.declarations.get(binding), depth + 1);
}

type Next = (node: unknown) => number | undefined;

function importedValue(launchers: Launchers, binding: Binding, depth: number): number | undefined {
  if (binding.source === capsModule) {
    const value = (caps as Record<string, unknown>)[binding.imported];
    return typeof value === "number" ? value : undefined;
  }
  const target = launchers.module(binding.source);
  if (!target || depth > maxDepth) return undefined;
  const local = target.exports.get(binding.imported);
  if (typeof local === "string")
    return evaluate(launchers, target, target.declarations.get(local), depth + 1);
  if (local !== undefined) return undefined;
  for (const source of target.stars) {
    const value = importedValue(launchers, { source, imported: binding.imported }, depth + 1);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Sums and products: both keep a lower bound, since caps are never negative. */
function arithmetic(node: Node, next: Next): number | undefined {
  const left = next(node.left);
  const right = next(node.right);
  if (left === undefined || right === undefined) return undefined;
  if (node.operator === "+") return left + right;
  return node.operator === "*" ? left * right : undefined;
}

/** `list.length` of an array literal, or `table[key]` in an object literal of caps. */
function member(launchers: Launchers, module: Module, node: Node, depth: number) {
  const target = module.declarations.get(name(node.object) ?? "");
  const literal = isNode(target) && "expression" in target ? target.expression : target;
  if (!isNode(literal)) return undefined;
  if (literal.type === "ArrayExpression" && name(node.property) === "length" && !node.computed)
    return (literal.elements as unknown[]).length;
  if (literal.type !== "ObjectExpression" || !node.computed) return undefined;
  const values = (literal.properties as Node[]).map((property) =>
    evaluate(launchers, module, property.value, depth + 1),
  );
  const key = name(node.property);
  const known = (literal.properties as Node[]).findIndex((property) => name(property.key) === key);
  if (known >= 0 && node.property && (node.property as Node).type === "Literal")
    return values[known];
  if (values.some((value) => value === undefined)) return undefined;
  return Math.min(...(values as number[]));
}

/** `testCap(...)` from the shared caps, or a local arrow function that returns a cap. */
function capCall(launchers: Launchers, module: Module, node: Node, depth: number, next: Next) {
  const callee = name(node.callee) ?? "";
  const args = (node.arguments as Node[]).map(next);
  if (args.some((arg) => arg === undefined)) return undefined;
  const binding = module.imports.get(callee);
  if (binding?.source === capsModule && binding.imported === "testCap")
    return caps.testCap(...(args as number[]));
  const helper = module.declarations.get(callee);
  if (helper?.type !== "ArrowFunctionExpression" || !helper.expression) return undefined;
  const params = (helper.params as Node[]).map(name);
  if (params.some((param) => param === undefined)) return undefined;
  const scope = new Map(params.map((param, index) => [param!, args[index]!]));
  return evaluate(launchers, module, helper.body, depth + 1, scope);
}

const testNames = new Set(["test", "it"]);
const describeNames = new Set(["describe"]);

function isTestCallee(node: unknown, aliases: ReadonlySet<string>): boolean {
  if (!isNode(node)) return false;
  if (node.type === "Identifier") return aliases.has(name(node)!);
  if (node.type === "MemberExpression") return isTestCallee(node.object, aliases);
  if (node.type === "CallExpression") return isTestCallee(node.callee, aliases);
  if (node.type === "ConditionalExpression")
    return isTestCallee(node.consequent, aliases) && isTestCallee(node.alternate, aliases);
  return false;
}

/**
 * Local names for bun:test's `names`, and top-level constants that only choose between them
 * (`linux ? test : test.skip`).
 */
function aliasesOf(module: Module, names: ReadonlySet<string>): Set<string> {
  const aliases = new Set(
    Array.from(module.imports)
      .filter(([, binding]) => binding.source === "bun:test" && names.has(binding.imported))
      .map(([local]) => local),
  );
  for (const [declared, init] of module.declarations)
    if (init.type !== "FunctionDeclaration" && isTestCallee(init, aliases)) aliases.add(declared);
  return aliases;
}

/** Stands for a `timeout` this check cannot resolve, such as a spread of a computed object. */
const unfollowable: Node = { type: "Unfollowable" };

/** The object literal `node` is or names in this module, else undefined. */
function objectLiteral(module: Module, node: unknown, depth = 0): Node | undefined {
  if (!isNode(node) || depth > maxDepth) return undefined;
  if ("expression" in node && /^(TS|Parenthesized)/.test(node.type))
    return objectLiteral(module, node.expression, depth + 1);
  if (node.type === "ObjectExpression") return node;
  if (node.type !== "Identifier" || module.imports.has(name(node)!)) return undefined;
  return objectLiteral(module, module.declarations.get(name(node)!), depth + 1);
}

/**
 * A test's own timeout as Bun reads it: the number argument, or the options object's last
 * `timeout`, spreads included. Undefined when the test sets none and the file cap applies.
 */
function timeoutOf(module: Module, arg: unknown, depth = 0): unknown {
  if (!isNode(arg)) return undefined;
  if (depth > maxDepth) return unfollowable;
  const options = objectLiteral(module, arg);
  if (!options) return arg;
  let timeout: unknown;
  for (const property of options.properties as Node[]) {
    if (property.type !== "SpreadElement") {
      if (!property.computed && name(property.key) === "timeout") timeout = property.value;
      continue;
    }
    const spread = objectLiteral(module, property.argument);
    timeout = spread ? (timeoutOf(module, spread, depth + 1) ?? timeout) : unfollowable;
  }
  return timeout;
}

/** A test or hook registration and when Bun runs it. */
interface Registration {
  readonly node: Node;
  /** Index of the top-level statement it is in. */
  readonly index: number;
  /** Inside a `describe` body, which Bun runs after the module's top level. */
  readonly deferred: boolean;
}

function testCalls(module: Module, tests: ReadonlySet<string>, describes: ReadonlySet<string>) {
  const out: Registration[] = [];
  (module.program.body as Node[]).forEach((statement, index) => {
    const visit = (node: Node, deferred: boolean): void => {
      const call = node.type === "CallExpression";
      if (call && isTestCallee(node.callee, tests)) out.push({ node, index, deferred });
      const defers = call && isTestCallee(node.callee, describes);
      for (const child of childNodes(node))
        visit(child, deferred || (defers && functionLike.test(child.type)));
    };
    visit(statement, false);
  });
  return out;
}

/** Top-level `setDefaultTimeout` calls in order, each with its value when it is a cap. */
interface FileCaps {
  /**
   * The file cap a registration gets: null when none is in effect, undefined for one this check
   * cannot follow.
   */
  at(registration: Pick<Registration, "index" | "deferred">): number | null | undefined;
  /** Whether a cap above Bun's default comes later at the top level. */
  later(index: number): boolean;
}

function fileCaps(module: Module, cap: (node: unknown) => number | undefined): FileCaps {
  const calls: { readonly index: number; readonly value: number | undefined }[] = [];
  (module.program.body as Node[]).forEach((statement, index) => {
    const call = statement.type === "ExpressionStatement" ? statement.expression : undefined;
    if (!isNode(call) || call.type !== "CallExpression") return;
    const binding = module.imports.get(name(call.callee) ?? "");
    if (binding?.source !== "bun:test" || binding.imported !== "setDefaultTimeout") return;
    calls.push({ index, value: cap((call.arguments as Node[])[0] ?? { type: "Missing" }) });
  });
  const above = (value: number | undefined) =>
    value !== undefined && value > BUN_DEFAULT_TIMEOUT_MS;
  return {
    at({ index, deferred }) {
      const before = calls.filter((call) => deferred || call.index < index);
      return before.length ? before.at(-1)!.value : null;
    },
    later: (index) => calls.some((call) => call.index > index && above(call.value)),
  };
}

/** Why a test file's caps fall short; empty when they cover every child start. */
export function findings(launchers: Launchers, path: string): string[] {
  const module = launchers.module(path);
  if (!module) return [];
  const out: string[] = [];
  const cap = (what: string, node: unknown): number | undefined => {
    const value = evaluate(launchers, module, node);
    if (value === undefined) out.push(`${what} is not a constant this check can follow`);
    else if (value <= BUN_DEFAULT_TIMEOUT_MS)
      out.push(`${what} is ${value} ms, not above Bun's ${BUN_DEFAULT_TIMEOUT_MS} ms default`);
    return value;
  };
  const caps = fileCaps(module, (node) => cap("the file cap", node));
  const tests = new Set<Node>();
  for (const registration of testCalls(
    module,
    aliasesOf(module, testNames),
    aliasesOf(module, describeNames),
  )) {
    const args = registration.node.arguments as Node[];
    if (args.length < 2 || !launchers.startsIn(module, args[1]!)) continue;
    tests.add(args[1]!);
    const label = `test ${JSON.stringify(name(args[0]) ?? "…")}`;
    const timeout = timeoutOf(module, args[2]);
    if (timeout !== undefined) cap(`${label}'s cap`, timeout);
    else uncovered(label, registration);
  }
  // A file cap in effect that falls short is already reported; hooks and load-time code only
  // need one in effect.
  const outside = startsOutsideTests(launchers, module, tests);
  if (outside && caps.at(outside) === null)
    out.push(
      caps.later(outside.index)
        ? "code outside a test starts children before setDefaultTimeout; move the cap above it"
        : "code outside a test starts children; add setDefaultTimeout from subprocess-caps",
    );
  return out;

  function uncovered(label: string, registration: Registration): void {
    const value = caps.at(registration);
    if (typeof value === "number" && value > BUN_DEFAULT_TIMEOUT_MS) return;
    if (value === null && caps.later(registration.index))
      out.push(
        `${label} is registered before setDefaultTimeout, under Bun's default; move the cap above it`,
      );
    else out.push(`${label} starts children under Bun's default; add a cap`);
  }
}

/**
 * The first top-level statement whose code outside test bodies (hooks, load-time code) starts
 * children, or undefined.
 */
function startsOutsideTests(
  launchers: Launchers,
  module: Module,
  tests: ReadonlySet<Node>,
): Registration | undefined {
  const body = module.program.body as Node[];
  const index = body.findIndex((statement) => {
    const target = statement.type.startsWith("Export") ? statement.declaration : statement;
    if (!isNode(target) || /^(Import|TS|Function|Class)/.test(target.type)) return false;
    const scanned =
      target.type === "VariableDeclaration"
        ? (target.declarations as Node[])
            .map((declarator) => declarator.init)
            .filter((init): init is Node => isNode(init) && !functionLike.test(init.type))
        : [withoutTests(target, tests)];
    return scanned.some((node) => launchers.startsIn(module, node));
  });
  return index < 0 ? undefined : { node: body[index]!, index, deferred: false };
}

const functionLike = /Function|Class/;

/** The statement with every test body replaced, so only code outside tests is scanned. */
function withoutTests(statement: Node, tests: ReadonlySet<Node>): Node {
  const strip = (node: Node): Node => {
    if (tests.has(node)) return { type: "EmptyStatement" };
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (Array.isArray(value))
        copy[key] = value.map((each) => (isNode(each) ? strip(each) : each));
      else copy[key] = isNode(value) ? strip(value) : value;
    }
    return copy as Node;
  };
  return strip(statement);
}

const baselineFile = ".test-timeout-baseline.json";
const lineBreak = /[\r\n\u2028\u2029]/;

/** Allowlisted test files, each with the one-line reason it keeps Bun's default timeout. */
export type Allowances = Readonly<Record<string, string>>;

export function parseBaseline(value: unknown, label: string): Allowances {
  if (typeof value !== "object" || value === null) throw new Error(`${label} must be an object`);
  const { version, files } = value as { version?: unknown; files?: unknown };
  if (version !== 1) throw new Error(`${label} version must be 1`);
  if (typeof files !== "object" || files === null || Array.isArray(files))
    throw new Error(`${label}.files must be an object`);
  for (const [path, reason] of Object.entries(files)) {
    if (typeof reason !== "string" || !reason || reason !== reason.trim() || lineBreak.test(reason))
      throw new Error(`${label} reason for ${path} must be one trimmed, nonempty line`);
  }
  return files as Allowances;
}

/** The allowlist only shrinks: no entry may appear that its comparison base lacks. */
export function added(current: Allowances, base: Allowances): string[] {
  return Object.keys(current).filter((path) => !Object.hasOwn(base, path));
}

function baseAllowances(cwd: string, ref: string): Allowances {
  let source: string;
  try {
    source = execFileSync("git", ["show", `${ref}:./${baselineFile}`], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    // The commit that introduces the allowlist compares with an empty one.
    return {};
  }
  return parseBaseline(JSON.parse(source), `${baselineFile} at ${ref}`);
}

export function fileReader(cwd: string): Reader {
  return (path) => {
    const full = join(cwd, path);
    if (relative(cwd, full).startsWith("..")) return undefined;
    return statSync(full, { throwIfNoEntry: false })?.isFile()
      ? readFileSync(full, "utf8")
      : undefined;
  };
}

export function check(cwd: string, env: NodeJS.ProcessEnv): string[] {
  const allowed = parseBaseline(
    JSON.parse(readFileSync(join(cwd, baselineFile), "utf8")),
    baselineFile,
  );
  const launchers = new Launchers(fileReader(cwd));
  const paths = Array.from(new Glob("tests/**/*.test.ts").scanSync({ cwd, onlyFiles: true }));
  const out: string[] = [];
  for (const path of paths.sort()) {
    const found = findings(launchers, path);
    if (Object.hasOwn(allowed, path)) {
      if (!found.length) out.push(`${baselineFile} lists ${path}; remove it`);
      continue;
    }
    out.push(...found.map((finding) => `${path}: ${finding}`));
  }
  for (const path of Object.keys(allowed))
    if (!paths.includes(path)) out.push(`${baselineFile} lists missing ${path}; remove it`);
  for (const path of added(allowed, baseAllowances(cwd, resolveBaseRef(cwd, env))))
    out.push(`${baselineFile} adds ${path}; the allowlist only shrinks`);
  return out;
}

if (import.meta.main) {
  const found = check(join(import.meta.dir, ".."), process.env);
  for (const finding of found) console.error(finding);
  if (found.length) process.exitCode = 1;
}
