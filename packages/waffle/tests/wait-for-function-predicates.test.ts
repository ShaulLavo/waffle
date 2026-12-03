import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Threat model: Playwright settles a Promise, or any other truthy object, on the first call of a
// wait predicate instead of polling it. testing/page-wait.ts owns the only direct call, so its
// boolean-only predicate type applies everywhere. This guard catches accidental use: the method
// name written plainly in any other source or fixture file under tests, testing, tooling or scripts. This file is
// excluded by exact path because it names the method itself.
// Non-goals: escaped, computed, template-built or reflected spellings of the name. Those are
// deliberate evasion, which review catches.
const packageRoot = join(import.meta.dir, "..");
const owner = "testing/page-wait.ts";
const guard = "tests/wait-for-function-predicates.test.ts";
const name = "waitForFunction";
const directories = ["tests", "testing", "tooling", "scripts"];
const extensions = "{ts,tsx,js,mjs,cjs,html}";
const patterns = directories.map((directory) => `${directory}/**/*.${extensions}`);

function discovered(root: string): string[] {
  return patterns.flatMap((pattern) => Array.from(new Bun.Glob(pattern).scanSync({ cwd: root })));
}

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

test("discovery finds source and fixture files of every scanned type", async () => {
  const root = await mkdtemp(join(tmpdir(), "wait-guard-"));
  try {
    const files = ["tests/fixtures/page.js", "testing/a.mjs", "tooling/b.cjs", "scripts/c.html"];
    for (const file of files.concat("tests/d.tsx", "tests/notes.md")) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), "");
    }
    expect(discovered(root).sort()).toEqual(files.concat("tests/d.tsx").sort());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "only testing/page-wait.ts contains the Playwright wait method name",
  () => {
    const files = new Map(
      discovered(packageRoot).map((path) => [path, readFileSync(join(packageRoot, path), "utf8")]),
    );
    expect(offenders(files)).toEqual([]);
    expect(files.get(owner)).toContain(name);
  },
  // Hang cap only. Reading every file is quick, but the host can be heavily loaded.
  60_000,
);
