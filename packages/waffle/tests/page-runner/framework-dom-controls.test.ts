import { expect, test, setDefaultTimeout } from "bun:test";
import { mkdir, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SubprocessBudget } from "../owned-subprocess.js";
import { SUBPROCESS_TEST_MS } from "../subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);

test("a failed framework browser launch reports the error and removes scratch", async () => {
  const root = await mkdtemp(join(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir(), "w-fd-"));
  const scratch = join(root, "scratch");
  const emptyBrowsers = join(root, "empty-browsers");
  const browserTmp = join(root, "browser-tmp");
  const budget = new SubprocessBudget("framework browser launch failure", 60_000);
  try {
    await Promise.all([mkdir(scratch), mkdir(emptyBrowsers), mkdir(browserTmp)]);
    const fixture = join(import.meta.dir, "framework-dom-controls.ts");
    const script = `import { frameworkDOMControl } from ${JSON.stringify(fixture)};
      await frameworkDOMControl("webkit", "extra", ${JSON.stringify(root)});`;
    const result = await budget.run([process.execPath, "--eval", script], {
      limitMs: 40_000,
      env: {
        ...process.env,
        PLAYWRIGHT_BROWSERS_PATH: emptyBrowsers,
        STORAGE_SCRATCH_ROOT: scratch,
        TMPDIR: browserTmp,
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Executable doesn't exist");
    expect(await readdir(scratch)).toEqual([]);
  } finally {
    await budget.removeScratch(root);
  }
}, 65_000);
