import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Threat model: Playwright settles a Promise, or any other truthy object, on the first call of a
// wait predicate instead of polling it. testing/page-wait.ts owns the only direct call, so its
// boolean-only predicate type applies everywhere. This guard catches accidental use: the method
// name written plainly in any other package test, testing, tooling or script file. This file is
// excluded by exact path because it names the method itself.
// Non-goals: escaped, computed, template-built or reflected spellings of the name. Those are
// deliberate evasion, which review catches.
const packageRoot = join(import.meta.dir, "..");
const owner = "testing/page-wait.ts";
const guard = "tests/wait-for-function-predicates.test.ts";
const name = "waitForFunction";

function offenders(files: ReadonlyMap<string, string>): string[] {
  return Array.from(files)
    .filter(([path, text]) => path !== owner && path !== guard && text.includes(name))
    .map(([path]) => path)
    .sort();
}

test("a plain occurrence fails, and only the helper may contain it", () => {
  const files = new Map([
    ["tests/plain.ts", `await page.${name}(() => true);`],
    ["tests/comment.ts", `// ${name}`],
    [owner, `await page.${name}(predicate, arg, options);`],
    ["tests/other.ts", "await waitForPageCondition(page, () => true);"],
  ]);
  expect(offenders(files)).toEqual(["tests/comment.ts", "tests/plain.ts"]);
});

test(
  "only testing/page-wait.ts contains the Playwright wait method name",
  () => {
    const files = new Map<string, string>();
    for (const pattern of [
      "tests/**/*.ts",
      "testing/**/*.ts",
      "tooling/**/*.ts",
      "scripts/**/*.ts",
    ])
      for (const path of new Bun.Glob(pattern).scanSync({ cwd: packageRoot }))
        files.set(path, readFileSync(join(packageRoot, path), "utf8"));
    expect(offenders(files)).toEqual([]);
    expect(files.get(owner)).toContain(name);
  },
  // Hang cap only. Reading every file is quick, but the host can be heavily loaded.
  60_000,
);
