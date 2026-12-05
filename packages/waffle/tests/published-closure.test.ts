import { fileURLToPath } from "node:url";
import { expect, test, setDefaultTimeout } from "bun:test";
import { OWNED_CLEANUP_MS } from "../scripts/owned-command.ts";
import { SubprocessBudget } from "./owned-subprocess.ts";
import {
  publishedIndex,
  referencedPaths,
  staleBundleEntries,
  trackedTypeScript,
  type PackageListing,
} from "./published-closure-scan.js";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

// The package listing (`bun pm pack --dry-run` and the manifest) and the two package scans read
// package files: the scans read every published or tracked TypeScript file, about 13 MB, which
// from a cold page cache alone took 6.5 s on the PC. A stalled read never returns, so all three
// run in owned child processes stopped at a hang guard, and this file reads no package file
// itself. Speed is not what they check; under stress-ng the slowest scan took 21 s.
const SCAN_LIMIT_MS = 60_000;
const SCAN_SHARE_MS = SCAN_LIMIT_MS + OWNED_CLEANUP_MS;
const budget = new SubprocessBudget("published-closure.test.ts", 3 * SCAN_SHARE_MS);
/** Spawn, output capture and parsing after the child's own deadline and cleanup. */
const CAP_SLACK_MS = 5_000;
/** A test that may be the first to need the package listing. */
const LISTING_CAP_MS = SCAN_SHARE_MS + CAP_SLACK_MS;
const scanner = fileURLToPath(new URL("./published-closure-scan.ts", import.meta.url));

async function inChild<T>(mode: string, stdin?: string): Promise<T> {
  const ran = await budget
    .child(mode, SCAN_SHARE_MS)
    .run([process.execPath, scanner, mode], { limitMs: SCAN_LIMIT_MS, stdin });
  if (ran.exitCode !== 0) throw new Error(`${mode} exited ${ran.exitCode}: ${ran.stderr}`);
  return JSON.parse(ran.stdout) as T;
}

// Listed once, by the first test that needs it; a failed listing fails every one of them.
let listed: Promise<PackageListing> | undefined;
const listing = () => (listed ??= inChild<PackageListing>("listing"));
const isPublished = async () => publishedIndex((await listing()).published);

test(
  "the scanner catches bare and dotted relative loads and accepts published ones",
  async () => {
    const published = await isPublished();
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
      expect(
        referencedPaths("browser/example.ts", source, published).filter(Boolean),
        source,
      ).not.toEqual([]);
    const allowed = [
      'new URL("worker.ts", import.meta.url)',
      'new URL("https://example.com/x", import.meta.url)',
      'resolve(import.meta.dir, "worker.ts")',
      'import("./worker.js")',
    ];
    for (const source of allowed)
      expect(
        referencedPaths("browser/example.ts", source, published).filter(Boolean),
        source,
      ).toEqual([]);
  },
  LISTING_CAP_MS,
);

test(
  "the package lists no tests directory",
  async () => {
    const { published } = await listing();
    expect(published.length).toBeGreaterThan(100);
    expect(published.filter((path) => path.startsWith("tests/"))).toEqual([]);
    expect(published).toContain("testing/page-runner/consumer.ts");
  },
  LISTING_CAP_MS,
);

test(
  "published source imports and path-loads only published files",
  async () => {
    const { published } = await listing();
    expect(await inChild<string[]>("published", JSON.stringify(published))).toEqual([]);
  },
  2 * SCAN_SHARE_MS + CAP_SLACK_MS,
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
  async () => expect(await inChild<string[]>("tracked")).toEqual([]),
  SCAN_SHARE_MS + CAP_SLACK_MS,
);

test(
  "asset reads need the exact published file, not its .ts source",
  async () => {
    const published = await isPublished();
    const read = (source: string) =>
      referencedPaths("browser/example.ts", source, published).filter(Boolean);
    expect(read('new URL("worker.js", import.meta.url)')).toEqual(["browser/worker.js"]);
    expect(read('new URL("worker.ts", import.meta.url)')).toEqual([]);
    expect(read('import("./worker.js")')).toEqual([]);
  },
  LISTING_CAP_MS,
);

test(
  "every exported source target is published",
  async () => {
    const { exports } = await listing();
    const published = await isPublished();
    const missing: string[] = [];
    for (const [key, entry] of Object.entries(exports))
      for (const target of Object.values(entry)) {
        const path = target.replace(/^\.\//, "");
        if (!published(path)) missing.push(`${key} -> ${path}`);
      }
    expect(missing).toEqual([]);
  },
  LISTING_CAP_MS,
);
