// Operation-set contracts from the "Operation sets" table of docs/architecture/owners.md.
// For each transport the declared set, the senders and the handlers must match both ways:
// no declared operation without a handler, no handler without a production sender, and no
// sender without a handler.
//
// Senders count only in files production can load: files reachable from the package.json exports
// (graph.ts), wherever they sit in the tree.
//
// Three transport shapes:
// - an opcode object (`export const X = { NAME: 1 }`): handlers are `case X.NAME:` clauses of the
//   dispatch switches; a sender passes `X.NAME` to a method of the sender class, from a live method
//   of that class or from a reachable file through a value typed as that class;
// - a message union (`type M = { type: "name" } | ...`): handlers are `case "name":` clauses or
//   `=== "name"` tests on a `.type` discriminant; a sender is an object literal `{ type: "name" }`
//   in a reachable sender file;
// - a guest import module documented in a Markdown file: every key of every table bound to a
//   handler symbol, including keys assigned after the literal, must be documented, each name has
//   exactly one table, and every name a guest source in the repository imports must have a
//   handler. A table entry the check cannot read (a spread, a computed key or a computed
//   assignment) fails. Guests outside the repository may call any documented import.
import { parseSync } from "oxc-parser";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import {
  isAstNode as isNode,
  packageRoots,
  reachableFiles,
  type AstNode as Node,
} from "./graph.ts";
import { globPattern, packageRoot, productionFiles, type OperationSet } from "./map.ts";

interface Site {
  readonly name: string;
  readonly at: string;
}

function children(node: Node): Node[] {
  return Object.values(node).flatMap((value) => {
    if (Array.isArray(value)) return value.filter(isNode);
    return isNode(value) ? [value] : [];
  });
}

/** Depth-first walk; `visit` sees each node with its ancestors, nearest last. */
function walk(node: Node, visit: (node: Node, ancestors: readonly Node[]) => void): void {
  const stack: [Node, Node[]][] = [[node, []]];
  while (stack.length) {
    const [current, ancestors] = stack.pop()!;
    visit(current, ancestors);
    const path = ancestors.concat(current);
    for (const child of children(current)) stack.push([child, path]);
  }
}

interface Parsed {
  readonly path: string;
  readonly source: string;
  readonly program: Node;
}

const parsedFiles = new Map<string, Parsed>();

function parse(path: string): Parsed {
  const cached = parsedFiles.get(path);
  if (cached) return cached;
  const source = readFileSync(join(packageRoot, path), "utf8");
  const program = parseSync(path, source).program as unknown as Node;
  const parsed = { path, source, program };
  parsedFiles.set(path, parsed);
  return parsed;
}

function at(file: Parsed, node: Node): string {
  return `${file.path}:${file.source.slice(0, node.start).split("\n").length}`;
}

const identifierName = (node: unknown): string | undefined =>
  isNode(node) && node.type === "Identifier" ? (node.name as string) : undefined;

const propertyName = (node: Node): string | undefined =>
  node.type === "MemberExpression" && !node.computed ? identifierName(node.property) : undefined;

/** `Set.NAME` when `node` is a member expression on the opcode object. */
function opcodeOf(node: Node, set: string): string | undefined {
  return node.type === "MemberExpression" && identifierName(node.object) === set
    ? propertyName(node)
    : undefined;
}

function declaredOpcodes(file: Parsed, set: string): string[] {
  const names: string[] = [];
  walk(file.program, (node) => {
    if (node.type !== "VariableDeclarator" || identifierName(node.id) !== set) return;
    walk(node.init as Node, (inner) => {
      if (inner.type === "Property" && isNode(inner.key))
        names.push(String(identifierName(inner.key)));
    });
  });
  return names;
}

/** Values compared with `===` in an `if` test, paired with the other side. */
function ifComparisons(test: Node): [Node, Node][] {
  const pairs: [Node, Node][] = [];
  walk(test, (node) => {
    if (node.type !== "BinaryExpression" || node.operator !== "===") return;
    if (isNode(node.left) && isNode(node.right))
      pairs.push([node.left, node.right], [node.right, node.left]);
  });
  return pairs;
}

/** Dispatch clauses: the `case` tests of every switch. */
function caseTests(file: Parsed): Node[] {
  const tests: Node[] = [];
  walk(file.program, (node) => {
    if (node.type === "SwitchCase" && isNode(node.test)) tests.push(node.test);
  });
  return tests;
}

function opcodeHandlers(files: readonly Parsed[], set: string): Site[] {
  return files.flatMap((file) =>
    caseTests(file).flatMap((test) => {
      const name = opcodeOf(test, set);
      return name ? [{ name, at: at(file, test) }] : [];
    }),
  );
}

function referencesType(annotation: unknown, type: string): boolean {
  let found = false;
  if (!isNode(annotation)) return false;
  walk(annotation, (node) => {
    if (node.type === "TSTypeReference" && identifierName(node.typeName) === type) found = true;
  });
  return found;
}

/** Fields, parameters and variables of one file that hold a value of class `type`. */
function typedReceivers(file: Parsed, type: string): Set<string> {
  const names = new Set<string>();
  walk(file.program, (node) => {
    const name =
      identifierName(node.key) ??
      identifierName(node.id) ??
      (node.type === "Identifier" ? (node.name as string) : undefined);
    if (!name) return;
    const constructed =
      node.type === "VariableDeclarator" &&
      isNode(node.init) &&
      node.init.type === "NewExpression" &&
      identifierName(node.init.callee) === type;
    if (constructed || referencesType(node.typeAnnotation, type)) names.add(name);
  });
  return names;
}

/** The receiver name of `this.name.method(...)` or `name.method(...)`. */
function receiverOf(callee: Node): string | undefined {
  const object = callee.object;
  if (!isNode(object)) return undefined;
  if (object.type === "Identifier") return object.name as string;
  return object.type === "MemberExpression" &&
    isNode(object.object) &&
    object.object.type === "ThisExpression"
    ? propertyName(object)
    : undefined;
}

const isThisCall = (callee: Node) =>
  isNode(callee.object) && callee.object.type === "ThisExpression";

interface ClassMethod {
  readonly name: string;
  readonly body: Node;
}

function classMethods(file: Parsed, className: string): ClassMethod[] {
  const methods: ClassMethod[] = [];
  walk(file.program, (node) => {
    if (node.type !== "ClassDeclaration" || identifierName(node.id) !== className) return;
    for (const member of children(node.body as Node))
      if (member.type === "MethodDefinition" && identifierName(member.key))
        methods.push({ name: identifierName(member.key)!, body: member.value as Node });
  });
  return methods;
}

/** Calls in `scope` whose callee is a member call accepted by `accept`. */
function memberCalls(scope: Node, accept: (callee: Node) => boolean): Node[] {
  const calls: Node[] = [];
  walk(scope, (node) => {
    const callee = node.type === "CallExpression" && isNode(node.callee) ? node.callee : undefined;
    if (callee?.type === "MemberExpression" && accept(callee)) calls.push(node);
  });
  return calls;
}

/** Client methods called from production through a typed receiver, closed over `this` calls. */
function liveMethods(client: Parsed, className: string, others: readonly Parsed[]): Set<string> {
  const live = new Set<string>();
  for (const file of others) {
    const receivers = typedReceivers(file, className);
    if (receivers.size === 0) continue;
    for (const call of memberCalls(file.program, (callee) =>
      receivers.has(receiverOf(callee) ?? ""),
    ))
      live.add(propertyName(call.callee as Node) ?? "");
  }
  const methods = classMethods(client, className);
  for (let grew = true; grew;) {
    grew = false;
    for (const method of methods.filter((candidate) => live.has(candidate.name)))
      for (const call of memberCalls(method.body, isThisCall)) {
        const name = propertyName(call.callee as Node) ?? "";
        grew ||= !live.has(name);
        live.add(name);
      }
  }
  return live;
}

/** Opcodes passed to `call`, directly, through a conditional, or through a local constant. */
function sentOpcodes(call: Node, set: string, locals: ReadonlyMap<string, Node>): string[] {
  const names: string[] = [];
  const collect = (argument: Node) =>
    walk(argument, (node) => {
      const name = opcodeOf(node, set);
      if (name) names.push(name);
    });
  for (const argument of (call.arguments as Node[]).filter(isNode)) {
    const local = locals.get(identifierName(argument) ?? "");
    if (local) collect(local);
    else if (
      ["MemberExpression", "ConditionalExpression", "LogicalExpression"].includes(argument.type)
    )
      collect(argument);
  }
  return names;
}

function localConstants(scope: Node): Map<string, Node> {
  const locals = new Map<string, Node>();
  walk(scope, (node) => {
    if (node.type === "VariableDeclarator" && identifierName(node.id) && isNode(node.init))
      locals.set(identifierName(node.id)!, node.init);
  });
  return locals;
}

function sendersIn(
  file: Parsed,
  scope: Node,
  set: string,
  accept: (callee: Node) => boolean,
): Site[] {
  const locals = localConstants(scope);
  return memberCalls(scope, accept).flatMap((call) =>
    sentOpcodes(call, set, locals).map((name) => ({ name, at: at(file, call) })),
  );
}

function opcodeSenders(row: OperationSet, files: readonly Parsed[]): Site[] {
  const client = parse(row.senders[0]!);
  const className = row.senderSymbol;
  const others = files.filter((file) => file.path !== client.path);
  const live = liveMethods(client, className, others);
  const own = classMethods(client, className)
    .filter((method) => live.has(method.name))
    .flatMap((method) => sendersIn(client, method.body, row.declaredSymbol, isThisCall));
  const external = others.flatMap((file) => {
    const receivers = typedReceivers(file, className);
    return receivers.size === 0
      ? []
      : sendersIn(file, file.program, row.declaredSymbol, (callee) =>
          receivers.has(receiverOf(callee) ?? ""),
        );
  });
  return own.concat(external);
}

function unionMembers(file: Parsed, alias: string): string[] {
  const names: string[] = [];
  walk(file.program, (node) => {
    if (node.type !== "TSTypeAliasDeclaration" || identifierName(node.id) !== alias) return;
    walk(node.typeAnnotation as Node, (inner) => {
      if (inner.type !== "TSPropertySignature" || identifierName(inner.key) !== "type") return;
      walk(inner.typeAnnotation as Node, (literal) => {
        if (literal.type === "Literal" && typeof literal.value === "string")
          names.push(literal.value);
      });
    });
  });
  return names;
}

/** `case "name":` on a `.type` switch, or `if (x.type === "name")`. */
function messageHandlers(files: readonly Parsed[], declared: ReadonlySet<string>): Site[] {
  const sites: Site[] = [];
  const add = (file: Parsed, literal: unknown) => {
    if (isNode(literal) && literal.type === "Literal" && declared.has(String(literal.value)))
      sites.push({ name: String(literal.value), at: at(file, literal) });
  };
  for (const file of files)
    walk(file.program, (node) => {
      if (
        node.type === "SwitchStatement" &&
        isNode(node.discriminant) &&
        propertyName(node.discriminant) === "type"
      )
        for (const clause of node.cases as Node[]) add(file, clause.test);
      if (node.type === "IfStatement" && isNode(node.test))
        for (const [value, other] of ifComparisons(node.test))
          if (propertyName(other) === "type") add(file, value);
    });
  return sites;
}

/** Expression-level TypeScript wrappers such as `as const` keep a value; other TS nodes are types. */
const valueWrappers = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "ParenthesizedExpression",
]);
const isTypePosition = (node: Node) => node.type.startsWith("TS") && !valueWrappers.has(node.type);

function unwrap(node: Node): Node {
  let current = node;
  while (valueWrappers.has(current.type) && isNode(current.expression))
    current = current.expression;
  return current;
}

function messageSenders(files: readonly Parsed[], declared: ReadonlySet<string>): Site[] {
  const sites: Site[] = [];
  for (const file of files)
    walk(file.program, (node, ancestors) => {
      if (node.type !== "Property" || identifierName(node.key) !== "type" || !isNode(node.value))
        return;
      if (ancestors.some(isTypePosition)) return;
      const literal = unwrap(node.value);
      const value = literal.type === "Literal" ? String(literal.value) : "";
      if (declared.has(value)) sites.push({ name: value, at: at(file, node) });
    });
  return sites;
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

/** The value bound to `symbol`: a variable, a `this.symbol =` or `symbol =` assignment or a property. */
function boundValue(node: Node, symbol: string): Node | undefined {
  const pairs: [unknown, unknown][] = [
    [node.type === "VariableDeclarator" ? identifierName(node.id) : undefined, node.init],
    [node.type === "AssignmentExpression" ? targetName(node.left) : undefined, node.right],
    [node.type === "Property" ? identifierName(node.key) : undefined, node.value],
  ];
  const match = pairs.find(([name, value]) => name === symbol && isNode(value));
  return match ? (match[1] as Node) : undefined;
}

/** `symbol` or `this.symbol` as an assignment target. */
const targetName = (node: unknown): string | undefined =>
  isNode(node) ? (identifierName(node) ?? propertyName(node)) : undefined;

interface TableReading {
  readonly sites: Site[];
  readonly unreadable: Site[];
}

/** The keys of one table literal; a spread or a computed key makes it unreadable. */
function readTable(file: Parsed, table: Node, reading: TableReading): void {
  for (const property of table.properties as Node[]) {
    const name = property.type === "Property" && !property.computed && identifierName(property.key);
    if (name) reading.sites.push({ name, at: at(file, property) });
    else reading.unreadable.push({ name: "", at: at(file, property) });
  }
}

/** `symbol.name = …` or `this.symbol.name = …` after the literal adds a key. */
function assignedKey(file: Parsed, node: Node, symbols: readonly string[], reading: TableReading) {
  if (node.type !== "AssignmentExpression" || !isNode(node.left)) return;
  const left = node.left;
  if (left.type !== "MemberExpression" || !symbols.includes(targetName(left.object) ?? "")) return;
  const name = propertyName(left);
  if (name) reading.sites.push({ name, at: at(file, node) });
  else reading.unreadable.push({ name: "", at: at(file, node) });
}

const tableMutators = new Set([
  "Object.assign",
  "Object.defineProperty",
  "Object.defineProperties",
  "Reflect.set",
]);

/** `Object.assign(symbol, …)` / `Object.defineProperty(symbol, …)` / `Reflect.set(symbol, …)`. */
function mutatedTable(file: Parsed, node: Node, symbols: readonly string[], reading: TableReading) {
  if (node.type !== "CallExpression" || !isNode(node.callee)) return;
  const callee = node.callee;
  if (callee.type !== "MemberExpression") return;
  const owner = identifierName(callee.object);
  const method = propertyName(callee);
  if (!owner || !method || !tableMutators.has(`${owner}.${method}`)) return;
  const first = (node.arguments as unknown[])[0];
  if (symbols.includes(targetName(first) ?? ""))
    reading.unreadable.push({ name: "", at: at(file, node) });
}

/** The object literals a bound value can evaluate to: itself, or each branch of `?:`, `??`, `||`. */
function objectBranches(value: Node): Node[] {
  const inner = unwrap(value);
  if (inner.type === "ObjectExpression") return [inner];
  if (inner.type === "ConditionalExpression")
    return [inner.consequent, inner.alternate].filter(isNode).flatMap(objectBranches);
  if (inner.type === "LogicalExpression")
    return [inner.left, inner.right].filter(isNode).flatMap(objectBranches);
  return [];
}

function readImportTables(row: OperationSet): TableReading {
  const reading: TableReading = { sites: [], unreadable: [] };
  for (const path of row.handlers) {
    const file = parse(path);
    walk(file.program, (node) => {
      assignedKey(file, node, row.handlerSymbols, reading);
      mutatedTable(file, node, row.handlerSymbols, reading);
      const value = row.handlerSymbols
        .map((symbol) => boundValue(node, symbol))
        .find((candidate) => candidate !== undefined);
      for (const table of value ? objectBranches(value) : []) readTable(file, table, reading);
    });
  }
  return reading;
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

function matching(globs: readonly string[], files: readonly Parsed[]): Parsed[] {
  const patterns = globs.map(globPattern);
  return files.filter((file) => patterns.some((pattern) => pattern.test(file.path)));
}

function importViolations(row: OperationSet): Map<string, string> {
  const tables = readImportTables(row);
  const violations = compare(row, documentedImports(row), guestImports(row), tables.sites, true);
  for (const site of tables.unreadable)
    violations.set(
      `${row.declaredSymbol} table at ${site.at} cannot be read`,
      `${row.operations}: ${site.at} builds a ${row.declaredSymbol} table the check cannot read; bind an object literal with plain keys`,
    );
  return violations;
}

function checkSet(
  row: OperationSet,
  files: readonly Parsed[],
  reachable: (file: Parsed) => boolean,
): Map<string, string> {
  if (row.declared.endsWith(".md")) return importViolations(row);
  const declaration = parse(row.declared);
  const handlerFiles = matching(row.handlers, files);
  if (row.senderSymbol) {
    const declared = declaredOpcodes(declaration, row.declaredSymbol);
    return compare(
      row,
      declared,
      opcodeSenders(row, files.filter(reachable)),
      opcodeHandlers(handlerFiles, row.declaredSymbol),
      false,
    );
  }
  const declared = unionMembers(declaration, row.declaredSymbol);
  const names = new Set(declared);
  return compare(
    row,
    declared,
    messageSenders(matching(row.senders, files).filter(reachable), names),
    messageHandlers(handlerFiles, names),
    false,
  );
}

/**
 * Violations of every operation set, keyed by the stable text the violations table uses. Senders
 * count only in files reachable from the package exports and `extraRoots`.
 */
export function operationViolations(
  sets: readonly OperationSet[],
  extraRoots: readonly string[] = [],
): Map<string, string> {
  const reachable = reachableFiles(packageRoots().concat(extraRoots));
  const files = productionFiles()
    .filter((path) => !reachable.has(path))
    .concat(Array.from(reachable))
    .map(parse);
  return new Map(
    sets.flatMap((row) => Array.from(checkSet(row, files, (file) => reachable.has(file.path)))),
  );
}
