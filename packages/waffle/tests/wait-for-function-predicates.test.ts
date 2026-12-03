import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Playwright's waitForFunction calls the predicate synchronously and stops on any truthy
// result. An async predicate returns a Promise, which is always truthy, so the wait returns
// at once without checking anything. Poll a synchronous value instead.
const packageRoot = join(import.meta.dir, "..");
const asyncPredicate = /\.waitForFunction\(\s*async\b/g;

// Baseline only shrinks. Each entry is a known no-op wait owned by plans/ci-flakes.md.
const baseline = new Map([
  // Waits on navigator.locks.query(), which is async only.
  ["tests/network-listener-browser-runner.ts", 1],
  // Also runs under the cross-tab host, whose waitForFunction does await the predicate.
  ["tests/publication-cross-tab-command.ts", 1],
]);

function asyncWaits(): Map<string, number> {
  const found = new Map<string, number>();
  for (const pattern of ["tests/**/*.ts", "testing/**/*.ts", "tooling/**/*.ts", "scripts/**/*.ts"])
    for (const path of new Bun.Glob(pattern).scanSync({ cwd: packageRoot })) {
      const count = readFileSync(join(packageRoot, path), "utf8").match(asyncPredicate)?.length;
      if (count) found.set(path, count);
    }
  return found;
}

test("Playwright waitForFunction predicates are synchronous", () => {
  expect(Object.fromEntries(asyncWaits())).toEqual(Object.fromEntries(baseline));
});
