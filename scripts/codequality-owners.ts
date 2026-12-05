import ts from "typescript-api";

/**
 * A class, object literal, namespace or assignment target between a function and its nearest
 * enclosing function. `X.prototype.run = function () {}` is owned by `X.prototype.run`.
 */
export interface OwnerSegment {
  kind: "class" | "object" | "namespace" | "assignment";
  /** Absent for an anonymous class expression or an object literal not bound to a name. */
  name?: string;
  /** Line of the owner's name, or of its opening token when it has none. */
  line: number;
}

export type OwnerPath = readonly OwnerSegment[];

export type OwnerVerdict = "same" | "different" | "unproven";

const scriptKinds: Record<string, ts.ScriptKind> = {
  ".ts": ts.ScriptKind.TS,
  ".mts": ts.ScriptKind.TS,
  ".cts": ts.ScriptKind.TS,
  ".tsx": ts.ScriptKind.TSX,
  ".js": ts.ScriptKind.JS,
  ".mjs": ts.ScriptKind.JS,
  ".cjs": ts.ScriptKind.JS,
  ".jsx": ts.ScriptKind.JSX,
};

/** Paths whose owners can be parsed; Rust and Go owners are not derived. */
export function ownerScriptKind(path: string): ts.ScriptKind | undefined {
  const extension = /\.[^./]+$/.exec(path)?.[0].toLowerCase();
  return extension === undefined ? undefined : scriptKinds[extension];
}

type FunctionNode =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration;

function isFunctionNode(node: ts.Node): node is FunctionNode {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function propertyName(name: ts.Node | undefined): string | undefined {
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

/** Parentheses, `satisfies`, `as`, `<T>` assertions and `!`, which wrap a value without changing it. */
function isValueWrapper(
  node: ts.Node,
): node is
  | ts.ParenthesizedExpression
  | ts.SatisfiesExpression
  | ts.AsExpression
  | ts.TypeAssertion
  | ts.NonNullExpression {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node)
  );
}

/** The outermost expression that only wraps this value, so `{} satisfies T` is named like `{}`. */
function outermostValue(node: ts.Node): ts.Node {
  let value = node;
  while (isValueWrapper(value.parent) && value.parent.expression === value) value = value.parent;
  return value;
}

/** The target a function, class or object literal is assigned to, past any value wrappers. */
function assignmentTarget(node: ts.Node): ts.Expression | undefined {
  const value = outermostValue(node);
  const parent = value.parent;
  if (!ts.isBinaryExpression(parent) || parent.right !== value) return undefined;
  const operator = parent.operatorToken.kind;
  const assigns =
    operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment;
  return assigns ? parent.left : undefined;
}

/** The declaration that names an anonymous function or object literal, as cccc names it. */
function bindingName(node: ts.Node): ts.Node | undefined {
  const parent = node.parent;
  if (
    ts.isVariableDeclaration(parent) ||
    ts.isPropertyAssignment(parent) ||
    ts.isPropertyDeclaration(parent)
  ) {
    return parent.initializer === node ? parent.name : undefined;
  }
  return undefined;
}

/** The name node cccc reports for a function, or undefined for an anonymous one. */
function functionName(node: FunctionNode): ts.Node | undefined {
  if (ts.isConstructorDeclaration(node)) return undefined;
  if (node.name !== undefined) return node.name;
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) ? bindingName(node) : undefined;
}

function reportedName(node: FunctionNode): string | undefined {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  const name = functionName(node);
  return name === undefined ? "<anonymous>" : propertyName(name);
}

function ownerSegment(node: ts.Node, line: (node: ts.Node) => number): OwnerSegment | undefined {
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
    return { kind: "class", name: node.name?.text, line: line(node.name ?? node) };
  }
  if (ts.isModuleDeclaration(node)) {
    return { kind: "namespace", name: propertyName(node.name), line: line(node.name) };
  }
  if (!ts.isObjectLiteralExpression(node)) return undefined;
  // cccc names only a bare initializer function; an object's name also looks past `satisfies` and `as`.
  const binding = bindingName(outermostValue(node));
  return { kind: "object", name: propertyName(binding), line: line(node) };
}

function sameSegments(left: OwnerPath, right: OwnerPath): boolean {
  return (
    left.length === right.length &&
    left.every((segment, index) => {
      const other = right[index]!;
      return (
        segment.kind === other.kind && segment.name === other.name && segment.line === other.line
      );
    })
  );
}

/** Git and cccc count only `\n` as a line break; the parser also counts `\r`, U+2028 and U+2029. */
function newlineLines(source: string): (position: number) => number {
  const breaks: number[] = [];
  for (let at = source.indexOf("\n"); at !== -1; at = source.indexOf("\n", at + 1)) breaks.push(at);
  return (position) => {
    let low = 0;
    let high = breaks.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (breaks[middle]! < position) low = middle + 1;
      else high = middle;
    }
    return low + 1;
  };
}

interface Candidate {
  name: string | undefined;
  owners: OwnerPath;
}

/** Owners of every function in one revision of a TypeScript or JavaScript file. */
export class SourceOwners {
  private readonly candidates = new Map<number, Candidate[]>();
  /** How many owners of each kind carry each name; a repeated name does not identify an owner. */
  private readonly ownerNames = new Map<string, number>();

  constructor(path: string, source: string, kind: ts.ScriptKind) {
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind);
    const lineAt = newlineLines(source);
    const line = (node: ts.Node) => lineAt(node.getStart(file));
    const assignment = (node: ts.Node): OwnerSegment | undefined => {
      const target = assignmentTarget(node);
      if (target === undefined) return undefined;
      return { kind: "assignment", name: target.getText(file), line: line(target) };
    };
    const visit = (node: ts.Node, outer: OwnerPath): void => {
      const segment = ownerSegment(node, line);
      const owned = segment !== undefined || isFunctionNode(node);
      const owners = owned ? this.within(outer, assignment(node)) : outer;
      let inner = this.within(owners, segment);
      if (isFunctionNode(node)) {
        this.add(node, owners, line);
        inner = [];
      }
      ts.forEachChild(node, (child) => visit(child, inner));
    };
    visit(file, []);
  }

  /** Extend a path by an owner, counting its name. */
  private within(owners: OwnerPath, segment: OwnerSegment | undefined): OwnerPath {
    if (segment === undefined) return owners;
    if (segment.name !== undefined) {
      const key = JSON.stringify([segment.kind, segment.name]);
      this.ownerNames.set(key, (this.ownerNames.get(key) ?? 0) + 1);
    }
    return owners.concat(segment);
  }

  /** cccc reports a function on its name line; index the start line too for unnamed ones. */
  private add(node: FunctionNode, owners: OwnerPath, line: (node: ts.Node) => number): void {
    const candidate = { name: reportedName(node), owners };
    const name = functionName(node);
    const lines = new Set([line(node)].concat(name === undefined ? [] : [line(name)]));
    for (const at of lines) {
      const existing = this.candidates.get(at);
      if (existing) existing.push(candidate);
      else this.candidates.set(at, [candidate]);
    }
  }

  /**
   * The owners of a function cccc reports on this line, given how many functions of this name it
   * reports there. Each report needs its own parsed function, and all of them the same owners.
   */
  at(line: number, name: string, reports: number): OwnerPath | undefined {
    const found = (this.candidates.get(line) ?? []).filter((item) => item.name === name);
    const first = found[0];
    if (first === undefined || found.length !== reports) return undefined;
    return found.every((item) => sameSegments(item.owners, first.owners))
      ? first.owners
      : undefined;
  }

  uniqueName(segment: OwnerSegment): boolean {
    return this.ownerNames.get(JSON.stringify([segment.kind, segment.name])) === 1;
  }
}

function compareSegment(
  before: OwnerSegment,
  after: OwnerSegment,
  baseOwners: SourceOwners,
  currentOwners: SourceOwners,
  unchanged: (line: number) => number | undefined,
): OwnerVerdict {
  if (before.kind !== after.kind) return "different";
  // An object's line is its opening brace, which can stay unchanged while its name changes.
  if (before.name !== after.name) {
    return before.name === undefined || after.name === undefined ? "unproven" : "different";
  }
  // The owner's own declaration line is unchanged text at the mapped position.
  if (unchanged(before.line) === after.line) return "same";
  if (before.name === undefined) return "unproven";
  const unique = baseOwners.uniqueName(before) && currentOwners.uniqueName(after);
  return unique ? "same" : "unproven";
}

/**
 * Whether two functions sit in the same classes, object literals, namespaces and assignment
 * targets below their matched parents. An owner is the same when it keeps its kind and name and
 * either its declaration line is unchanged or no other owner of its kind has that name.
 */
export function compareOwners(
  before: OwnerPath,
  after: OwnerPath,
  baseOwners: SourceOwners,
  currentOwners: SourceOwners,
  unchanged: (line: number) => number | undefined,
): OwnerVerdict {
  if (before.length !== after.length) return "different";
  let verdict: OwnerVerdict = "same";
  for (const [index, segment] of before.entries()) {
    const result = compareSegment(segment, after[index]!, baseOwners, currentOwners, unchanged);
    if (result === "different") return "different";
    if (result === "unproven") verdict = "unproven";
  }
  return verdict;
}
