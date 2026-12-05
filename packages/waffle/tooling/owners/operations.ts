// Operation-set contracts from the "Operation sets" table of docs/architecture/owners.md.
// For each transport the declared set, the senders and the handlers must match both ways:
// no declared operation without a handler, no handler without a production sender, and no
// sender without a handler.
//
// Three transport shapes:
// - an opcode object (`export const X = { NAME: 1 }`): handlers are `case X.NAME:` clauses; a
//   sender passes `X.NAME` to a method of the sender class, from a live method of that class or
//   from a production file through a value typed as that class;
// - a message union (`type M = { type: "name" } | ...`): handlers are `case "name":` clauses on a
//   `.type` discriminant; a sender is an object literal `{ type: "name" }` in a sender file;
// - a guest import module documented in a Markdown file: the documented names and the handler
//   table's keys must match, and every name a guest source in the repository imports must have a
//   handler. Guests outside the repository may call any documented import.
import { parseSync } from "oxc-parser";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { globPattern, packageRoot, productionFiles, type OperationSet } from "./map.ts";

// oxc-parser returns an ESTree-shaped tree; the walker only needs type, span and children.
export interface Node {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}

interface Site {
  readonly name: string;
  readonly at: string;
}

export const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as Node).type === "string";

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

/** Dispatch clauses: `case` tests, and `if` tests that compare with `===`. */
function dispatchTests(file: Parsed): Node[] {
  const tests: Node[] = [];
  walk(file.program, (node) => {
    if (node.type === "SwitchCase" && isNode(node.test)) tests.push(node.test);
    if (node.type === "IfStatement" && isNode(node.test))
      tests.push(...ifComparisons(node.test).map(([value]) => value));
  });
  return tests;
}

function opcodeHandlers(files: readonly Parsed[], set: string): Site[] {
  return files.flatMap((file) =>
    dispatchTests(file).flatMap((test) => {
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

function messageSenders(files: readonly Parsed[], declared: ReadonlySet<string>): Site[] {
  const sites: Site[] = [];
  for (const file of files)
    walk(file.program, (node, ancestors) => {
      if (node.type !== "Property" || identifierName(node.key) !== "type" || !isNode(node.value))
        return;
      if (ancestors.some((ancestor) => ancestor.type.startsWith("TS"))) return;
      const value = node.value.type === "Literal" ? String(node.value.value) : "";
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

/** The object literal bound to `symbol`: a variable, a `this.symbol =` assignment or a property. */
function boundObject(node: Node, symbol: string): Node | undefined {
  const pairs: [unknown, unknown][] = [
    [node.type === "VariableDeclarator" ? identifierName(node.id) : undefined, node.init],
    [
      node.type === "AssignmentExpression" && isNode(node.left)
        ? propertyName(node.left)
        : undefined,
      node.right,
    ],
    [node.type === "Property" ? identifierName(node.key) : undefined, node.value],
  ];
  const match = pairs.find(
    ([name, value]) => name === symbol && isNode(value) && value.type === "ObjectExpression",
  );
  return match ? (match[1] as Node) : undefined;
}

function importHandlers(row: OperationSet): Site[] {
  return row.handlers.flatMap((path) => {
    const file = parse(path);
    const sites: Site[] = [];
    walk(file.program, (node) => {
      const table = row.handlerSymbols
        .map((symbol) => boundObject(node, symbol))
        .find((candidate) => candidate !== undefined);
      for (const property of (table?.properties as Node[] | undefined) ?? [])
        if (property.type === "Property" && identifierName(property.key))
          sites.push({ name: identifierName(property.key)!, at: at(file, property) });
    });
    return sites;
  });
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
    else if (earlier.at.split(":")[0] !== site.at.split(":")[0])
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

function checkSet(row: OperationSet, files: readonly Parsed[]): Map<string, string> {
  if (row.declared.endsWith(".md"))
    return compare(row, documentedImports(row), guestImports(row), importHandlers(row), true);
  const declaration = parse(row.declared);
  const handlerFiles = matching(row.handlers, files);
  if (row.senderSymbol) {
    const declared = declaredOpcodes(declaration, row.declaredSymbol);
    return compare(
      row,
      declared,
      opcodeSenders(row, files),
      opcodeHandlers(handlerFiles, row.declaredSymbol),
      false,
    );
  }
  const declared = unionMembers(declaration, row.declaredSymbol);
  const names = new Set(declared);
  return compare(
    row,
    declared,
    messageSenders(matching(row.senders, files), names),
    messageHandlers(handlerFiles, names),
    false,
  );
}

/** Violations of every operation set, keyed by the stable text the known-violations table uses. */
export function operationViolations(sets: readonly OperationSet[]): Map<string, string> {
  const files = productionFiles().map(parse);
  return new Map(sets.flatMap((row) => Array.from(checkSet(row, files))));
}
