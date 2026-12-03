import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync, Visitor, type Expression } from "oxc-parser";

// Playwright's waitForFunction settles a Promise-returning predicate once and never polls it.
// testing/page-wait.ts owns the only direct call: waitForPageCondition's type rejects such
// predicates, and untilObserved polls async page state from the host.
const packageRoot = join(import.meta.dir, "..");
const owner = "testing/page-wait.ts";

function memberName(node: Expression): string | undefined {
  if (node.type !== "MemberExpression") return undefined;
  if (!node.computed) return node.property.name;
  const key = node.property;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  if (key.type === "TemplateLiteral" && key.expressions.length === 0)
    return key.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

/** Lines of `<receiver>.waitForFunction(...)` calls, however the member is spelled. */
function directWaitLines(file: string, text: string): number[] {
  const parsed = parseSync(file, text);
  if (parsed.errors.length) throw new Error(`${file}: ${JSON.stringify(parsed.errors)}`);
  const offsets: number[] = [];
  new Visitor({
    CallExpression(node) {
      let callee = node.callee;
      while (callee.type === "ParenthesizedExpression") callee = callee.expression;
      if (memberName(callee) === "waitForFunction") offsets.push(node.start);
    },
  }).visit(parsed.program);
  return offsets.map((offset) => text.slice(0, offset).split("\n").length);
}

test("the guard finds direct waitForFunction calls however they are spelled", () => {
  const calls = [
    "page.waitForFunction(() => true);",
    "page.waitForFunction /* wait */ (ready);",
    "page?.waitForFunction(ready);",
    'page["waitForFunction"](ready);',
    "page[`waitForFunction`](ready);",
    "(page.waitForFunction)(ready);",
    "frames[0].waitForFunction(ready, 1, { timeout: 1 });",
  ];
  for (const call of calls) expect(directWaitLines("fixture.ts", call)).toEqual([1]);
});

test("the guard ignores comments, strings and the helper", () => {
  const source = [
    "// page.waitForFunction(() => true);",
    "/* page.waitForFunction(() => true); */",
    'const quoted = "page.waitForFunction(() => true)";',
    "const template = `page.waitForFunction(() => true)`;",
    "waitForPageCondition(page, () => true);",
    "page.waitForCondition(async () => true);",
  ].join("\n");
  expect(directWaitLines("fixture.ts", source)).toEqual([]);
});

test("only testing/page-wait.ts calls Playwright's waitForFunction directly", () => {
  const found: Record<string, number[]> = {};
  for (const pattern of ["tests/**/*.ts", "testing/**/*.ts", "tooling/**/*.ts", "scripts/**/*.ts"])
    for (const path of new Bun.Glob(pattern).scanSync({ cwd: packageRoot })) {
      const lines = directWaitLines(path, readFileSync(join(packageRoot, path), "utf8"));
      if (path !== owner && lines.length) found[path] = lines;
    }
  expect(found).toEqual({});
  expect(directWaitLines(owner, readFileSync(join(packageRoot, owner), "utf8"))).toHaveLength(1);
});
