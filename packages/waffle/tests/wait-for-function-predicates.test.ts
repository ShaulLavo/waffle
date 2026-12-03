import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync, Visitor } from "oxc-parser";

// Playwright's waitForFunction settles a Promise, or any other truthy object, on the first call
// instead of polling. testing/page-wait.ts owns the only direct call: waitForPageCondition takes
// a boolean predicate, and untilObserved polls async page state from the host. Elsewhere the name
// itself is reserved, so no member access, binding or computed key may spell it.
const packageRoot = join(import.meta.dir, "..");
const owner = "testing/page-wait.ts";
const name = "waitForFunction";

type Keyed = { key: { type: string; start: number; value?: unknown } };

/** Lines that spell `waitForFunction` as code: identifiers, members and property keys. */
function reservedNameLines(file: string, text: string): number[] {
  // A `\u` escape can spell the name without its literal text; the parser decodes it.
  if (!text.includes(name) && !text.includes("\\u")) return [];
  const parsed = parseSync(file, text);
  if (parsed.errors.length) throw new Error(`${file}: ${JSON.stringify(parsed.errors)}`);
  const offsets: number[] = [];
  const stringKey = (node: Keyed) => {
    if (node.key.type === "Literal" && node.key.value === name) offsets.push(node.key.start);
  };
  new Visitor({
    Identifier(node) {
      if (node.name === name) offsets.push(node.start);
    },
    Property: stringKey,
    MethodDefinition: stringKey,
    PropertyDefinition: stringKey,
    TSPropertySignature: stringKey,
    TSMethodSignature: stringKey,
    MemberExpression(node) {
      if (!node.computed) return;
      const key = node.property;
      const literal = key.type === "Literal" && key.value === name;
      const template =
        key.type === "TemplateLiteral" &&
        key.expressions.length === 0 &&
        key.quasis[0]?.value.cooked === name;
      if (literal || template) offsets.push(key.start);
    },
  }).visit(parsed.program);
  const lines = offsets.map((offset) => text.slice(0, offset).split("\n").length);
  return Array.from(new Set(lines));
}

test("the guard finds every code spelling of the reserved name", () => {
  const spellings = [
    "page.waitForFunction(() => true);",
    "page!.waitForFunction(() => true);",
    "page.waitForFunction!(() => Promise.resolve(false));",
    "page?.waitForFunction(ready);",
    'page["waitForFunction"](ready);',
    "page[`waitForFunction`](ready);",
    "page.waitForFunction /* wait */ (ready);",
    "const { waitForFunction } = page;",
    "const { waitForFunction: wait } = page;",
    "const fixture = { async waitForFunction(body: () => Promise<boolean>) { await body(); } };",
    "interface Waiter { waitForFunction(): void }",
    "page.waitFor\\u0046unction(ready);",
    'const { "waitForFunction": wait } = page;',
    'const fixture = { "waitForFunction"() {} };',
  ];
  for (const spelling of spellings) expect(reservedNameLines("fixture.ts", spelling)).toEqual([1]);
});

test("the guard ignores comments, strings and other names", () => {
  const source = [
    "// page.waitForFunction(() => true);",
    "/* page.waitForFunction(() => true); */",
    'const quoted = "page.waitForFunction(() => true)";',
    "const template = `page.waitForFunction(() => true)`;",
    'type Target = Pick<Page, "waitForFunction">;',
    "waitForPageCondition(page, () => true);",
    "page.waitForCondition(async () => true);",
  ].join("\n");
  expect(reservedNameLines("fixture.ts", source)).toEqual([]);
});

test(
  "only testing/page-wait.ts spells waitForFunction in code",
  () => {
    const found: Record<string, number[]> = {};
    for (const pattern of [
      "tests/**/*.ts",
      "testing/**/*.ts",
      "tooling/**/*.ts",
      "scripts/**/*.ts",
    ])
      for (const path of new Bun.Glob(pattern).scanSync({ cwd: packageRoot })) {
        const lines = reservedNameLines(path, readFileSync(join(packageRoot, path), "utf8"));
        if (path !== owner && lines.length) found[path] = lines;
      }
    expect(found).toEqual({});
    expect(reservedNameLines(owner, readFileSync(join(packageRoot, owner), "utf8"))).toHaveLength(
      1,
    );
  },
  // Hang cap only. Under heavy host load the scan exceeded Bun's 5 s default.
  60_000,
);
