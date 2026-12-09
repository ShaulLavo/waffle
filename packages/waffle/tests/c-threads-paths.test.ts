import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cThreadSafariRunner } from "./c-threads-packet.js";
import { SubprocessBudget } from "./owned-subprocess.ts";

const packageRoot = resolve(import.meta.dir, "..");
const repositoryRoot = resolve(packageRoot, "../..");
const packagePath = relative(repositoryRoot, packageRoot);
const omitted = new Set(["node_modules", "dist", "target"]);
const locations = ["plain", "space root", "literal%20root", "café日本語"];
let scratch = "";

const packageCopy = (location: string) => join(scratch, location, packagePath);
// The four nested discoveries share one deadline, and the first one to hit its own 60 s limit
// spends it, so a hang costs one limit rather than four. Worst case for this file in the Core
// job: 60 s copy, 60 + 8 s for one hung discovery, 4 x 30 s bundling, 60 s removal: 5.1 min.
const budget = new SubprocessBudget("c-threads-paths.test.ts", 180_000);

// Four full package copies: under a second when idle, 5.7 s on a loaded PC (Bun hook default: 5 s).
// Both hooks get a hang cap, not a speed check: removing the copies is just as load-sensitive.
// Each copy keeps the repository layout with the root `tools/`, which holds the wasi-libc pin
// reader the fixture verifier uses.
afterAll(() => budget.removeScratch(scratch || undefined), { timeout: 60_000 });
beforeAll(
  () => {
    scratch = mkdtempSync(join(tmpdir(), "waffle-c-thread-paths-"));
    for (const location of locations) {
      const root = packageCopy(location);
      cpSync(packageRoot, root, {
        recursive: true,
        filter: (path) => !omitted.has(basename(path)),
      });
      cpSync(join(repositoryRoot, "tools"), join(scratch, location, "tools"), { recursive: true });
      symlinkSync(join(packageRoot, "node_modules"), join(root, "node_modules"), "dir");
    }
  },
  { timeout: 60_000 },
);

for (const location of locations) {
  test(`C-thread subprocess tests discover from ${location}`, async () => {
    const nested = await budget
      .child(location, 60_000)
      .run(
        [
          process.execPath,
          "test",
          "./tests/c-threads-runtime.test.ts",
          "./tests/c-threads-fixture.test.ts",
        ],
        {
          cwd: packageCopy(location),
          env: { ...process.env, C_THREAD_FIXTURE_DIR: "", C_THREADS_FIXTURE_PRODUCER_TESTS: "0" },
          limitMs: 60_000,
        },
      );
    expect(nested.exitCode, nested.stdout.concat(nested.stderr)).toBe(0);
    expect(nested.stderr).toContain("11 pass");
    expect(nested.stderr).toContain("3 skip");
    expect(nested.stderr).toContain("0 fail");
  }, 75_000);

  test(`C-thread browser and Safari packet inputs bundle from ${location}`, async () => {
    const packet: typeof import("./c-threads-packet.js") = await import(
      pathToFileURL(join(packageCopy(location), "tests/c-threads-packet.ts")).href
    );
    expect(Object.keys(packet.cThreadBrowserSources)).toEqual([
      "c-positive.js",
      "runtime-page.js",
      "fs-worker.js",
      "process-owner-worker.js",
      "preview1-worker.js",
      "thread-service.js",
      "thread-guest.js",
    ]);
    for (const source of Object.values(packet.cThreadBrowserSources)) {
      const result = await Bun.build({ entrypoints: [source], target: "browser" });
      expect(result.success, result.logs.map(String).join("\n")).toBe(true);
      expect(result.outputs).toHaveLength(1);
      expect(result.outputs[0]!.size).toBeGreaterThan(0);
    }
    expect(packet.cThreadSafariRunner).toBe(
      join(packageCopy(location), relative(packageRoot, cThreadSafariRunner)),
    );
    const safari = await Bun.build({ entrypoints: [packet.cThreadSafariRunner], target: "bun" });
    expect(safari.success, safari.logs.map(String).join("\n")).toBe(true);
    expect(safari.outputs).toHaveLength(1);
    expect(safari.outputs[0]!.size).toBeGreaterThan(0);
  }, 30_000);
}
