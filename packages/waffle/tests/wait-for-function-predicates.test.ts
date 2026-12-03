import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync, Visitor, type Argument, type Expression } from "oxc-parser";

// Playwright's waitForFunction never polls an async predicate: it settles the first returned
// Promise and stops, whatever it resolved to. Poll a synchronous value, or await async page
// state from the host with tests/host-poll.ts.
const packageRoot = join(import.meta.dir, "..");
const wrapperTypes = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);
type Wrapper = Extract<
  Expression,
  {
    type:
      | "ParenthesizedExpression"
      | "TSAsExpression"
      | "TSSatisfiesExpression"
      | "TSNonNullExpression"
      | "TSTypeAssertion";
  }
>;

function wrapper(node: Argument | Expression): node is Wrapper {
  return wrapperTypes.has(node.type);
}

function unwrap(node: Argument | Expression): Argument | Expression {
  let current = node;
  while (wrapper(current)) current = current.expression;
  return current;
}

function calleeName(callee: Expression): string | undefined {
  const target = unwrap(callee);
  if (target.type === "Identifier") return target.name;
  if (target.type !== "MemberExpression") return undefined;
  if (!target.computed) return target.property.name;
  const property = unwrap(target.property);
  return property.type === "Literal" && typeof property.value === "string"
    ? property.value
    : undefined;
}

function asyncPredicate(node: Argument | undefined): boolean {
  if (!node) return false;
  const predicate = unwrap(node);
  return (
    (predicate.type === "ArrowFunctionExpression" || predicate.type === "FunctionExpression") &&
    predicate.async
  );
}

/** Lines of waitForFunction calls whose first argument is an async function. */
function asyncWaitLines(file: string, text: string): number[] {
  const parsed = parseSync(file, text);
  if (parsed.errors.length) throw new Error(`${file}: ${JSON.stringify(parsed.errors)}`);
  const offsets: number[] = [];
  new Visitor({
    CallExpression(node) {
      if (calleeName(node.callee) === "waitForFunction" && asyncPredicate(node.arguments[0]))
        offsets.push(node.start);
    },
  }).visit(parsed.program);
  return offsets.map((offset) => text.slice(0, offset).split("\n").length);
}

test("the guard finds async predicates however the call is written", () => {
  const calls = [
    "page.waitForFunction(async () => true);",
    "page.waitForFunction((async () => true));",
    "page.waitForFunction /* wait */ (async function () { return true; });",
    "page.waitForFunction(\n  // wait\n  async (name) => name, 'x');",
    "page?.waitForFunction(async () => true);",
    'page["waitForFunction"](async () => true);',
    "page.waitForFunction((async () => true) as () => Promise<boolean>);",
  ];
  for (const call of calls) expect(asyncWaitLines("fixture.ts", call)).toEqual([1]);
});

test("the guard ignores comments, strings and synchronous predicates", () => {
  const source = [
    "// page.waitForFunction(async () => false);",
    "/* page.waitForFunction(async () => false); */",
    'const quoted = "page.waitForFunction(async () => false)";',
    "const template = `page.waitForFunction(async () => false)`;",
    "page.waitForFunction(() => true);",
    "page.evaluate(async () => true);",
    "untilObserved(async () => true, 'label');",
  ].join("\n");
  expect(asyncWaitLines("fixture.ts", source)).toEqual([]);
});

test("Playwright waitForFunction predicates are synchronous", () => {
  const found: Record<string, number[]> = {};
  for (const pattern of ["tests/**/*.ts", "testing/**/*.ts", "tooling/**/*.ts", "scripts/**/*.ts"])
    for (const path of new Bun.Glob(pattern).scanSync({ cwd: packageRoot })) {
      const lines = asyncWaitLines(path, readFileSync(join(packageRoot, path), "utf8"));
      if (lines.length) found[path] = lines;
    }
  expect(found).toEqual({});
});
