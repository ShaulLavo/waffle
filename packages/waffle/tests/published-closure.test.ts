import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  isPublished,
  published,
  referencedPaths,
  root,
  staleBundleEntries,
  trackedTypeScript,
} from "./published-closure-scan.js";
import { OWNED_CLEANUP_MS } from "../scripts/owned-command.ts";
import { SubprocessBudget } from "./owned-subprocess.ts";

// The two package scans read every published or tracked TypeScript file, about 13 MB. Reading
// them from a cold page cache alone took 6.5 s on the PC, and a stalled read never returns, so
// each scan runs in an owned child process that is stopped at its hang guard. Speed is not what
// they check; under stress-ng the slowest scan took 21 s.
const SCAN_LIMIT_MS = 60_000;
const SCAN_SHARE_MS = SCAN_LIMIT_MS + OWNED_CLEANUP_MS;
const budget = new SubprocessBudget("published-closure.test.ts", 2 * SCAN_SHARE_MS);
/** Spawn, output capture and parsing after the child's own deadline and cleanup. */
const CAP_SLACK_MS = 5_000;

async function scanInChild(scan: "published" | "tracked"): Promise<string[]> {
  const scanner = new URL("./published-closure-scan.ts", import.meta.url).pathname;
  const ran = await budget
    .child(scan, SCAN_SHARE_MS)
    .run([process.execPath, scanner, scan], { limitMs: SCAN_LIMIT_MS });
  expect(ran.timedOut, `${scan} scan hit its hang guard (at most ${SCAN_LIMIT_MS} ms)`).toBe(false);
  expect(ran.exitCode, ran.stderr).toBe(0);
  return JSON.parse(ran.stdout) as string[];
}

test("the scanner catches bare and dotted relative loads and accepts published ones", () => {
  const planted = [
    'new URL("missing.wasm", import.meta.url)',
    'new URL("./missing.wasm", import.meta.url)',
    'resolve(import.meta.dir, "missing.ts")',
    'join(import.meta.dirname, "..", "missing", "x.ts")',
    'import.meta.dir + "/missing.ts"',
    "`${import.meta.dir}/missing.ts`",
    'import("../tests/missing.ts")',
  ];
  for (const source of planted)
    expect(referencedPaths("browser/example.ts", source).filter(Boolean), source).not.toEqual([]);
  const allowed = [
    'new URL("worker.ts", import.meta.url)',
    'new URL("https://example.com/x", import.meta.url)',
    'resolve(import.meta.dir, "worker.ts")',
    'import("./worker.js")',
  ];
  for (const source of allowed)
    expect(referencedPaths("browser/example.ts", source).filter(Boolean), source).toEqual([]);
});

test("the package lists no tests directory", () => {
  expect(published.size).toBeGreaterThan(100);
  expect(Array.from(published).filter((path) => path.startsWith("tests/"))).toEqual([]);
  expect(published.has("testing/page-runner/consumer.ts")).toBe(true);
});

test(
  "published source imports and path-loads only published files",
  async () => expect(await scanInChild("published")).toEqual([]),
  SCAN_SHARE_MS + CAP_SLACK_MS,
);

test("the bundle entry check parses wrapped calls and fails closed", () => {
  const wrapped = `await browserBundle(
    join(
      import.meta.dir,
      "storage-cleanup.ts",
    ),
  );`;
  expect(staleBundleEntries("tests/page-runner/browser-controls-suite.ts", wrapped)).toEqual([
    "tests/page-runner/storage-cleanup.ts",
  ]);
  const stale = 'new Worker(new URL("./missing-worker.js", import.meta.url), { type: "module" })';
  expect(staleBundleEntries("tests/example.ts", stale)).toEqual(["tests/missing-worker.js"]);
  const present = 'browserBundle(resolve(import.meta.dir, "../testing/storage-browser.ts"))';
  expect(staleBundleEntries("tests/example.ts", present)).toEqual([]);
  const rooted = 'browserBundle("tests/missing-browser.ts")';
  expect(staleBundleEntries("tests/example.ts", rooted)).toEqual(["tests/missing-browser.ts"]);
  const wrappedRooted = 'browserBundle(\n    "tests/missing-browser.ts",\n  )';
  expect(staleBundleEntries("tests/example.ts", wrappedRooted)).toEqual([
    "tests/missing-browser.ts",
  ]);
  const real = 'browserBundle("tests/interrupt-browser.ts")';
  expect(staleBundleEntries("tests/example.ts", real)).toEqual([]);
  expect(() => trackedTypeScript(() => ({ exitCode: 128, stdout: "" }))).toThrow("failed");
  expect(() => trackedTypeScript(() => ({ exitCode: 0, stdout: "" }))).toThrow("no package files");
  const manifestOnly = () => ({ exitCode: 0, stdout: "package.json\0" });
  expect(() => trackedTypeScript(manifestOnly)).toThrow("no TypeScript files");
});

test(
  "literal bundle entries in package source point at files that exist",
  async () => expect(await scanInChild("tracked")).toEqual([]),
  SCAN_SHARE_MS + CAP_SLACK_MS,
);

test("asset reads need the exact published file, not its .ts source", () => {
  const read = (source: string) => referencedPaths("browser/example.ts", source).filter(Boolean);
  expect(read('new URL("worker.js", import.meta.url)')).toEqual(["browser/worker.js"]);
  expect(read('new URL("worker.ts", import.meta.url)')).toEqual([]);
  expect(read('import("./worker.js")')).toEqual([]);
});

test("every exported source target is published", () => {
  const manifest: { exports: Record<string, Record<string, string>> } = JSON.parse(
    readFileSync(resolve(root, "package.json"), "utf8"),
  );
  const missing: string[] = [];
  for (const [key, entry] of Object.entries(manifest.exports))
    for (const target of Object.values(entry)) {
      const path = target.replace(/^\.\//, "");
      if (!isPublished(path)) missing.push(`${key} -> ${path}`);
    }
  expect(missing).toEqual([]);
});
