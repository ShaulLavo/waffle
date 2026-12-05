import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { waitForPidFile } from "./pid-file.ts";
import { installStorageBudget } from "./browser-matrix-fixture.ts";

const realTest =
  process.platform === "linux" && process.env.WAFFLE_REAL_BROWSER_CLEANUP === "1"
    ? test
    : test.skip;
function signal(pid: number, kind: NodeJS.Signals): void {
  // pid 0, -1 and 1 would reach this test's own group, every process, or init.
  if (!Number.isSafeInteger(pid) || Math.abs(pid) <= 1) throw Error(`refusing to signal ${pid}`);
  try {
    process.kill(pid, kind);
  } catch {}
}
function parentAndGroup(pid: number): { parent: number; group: number; state: string } | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    return { parent: Number(fields[1]), group: Number(fields[2]), state: fields[0]! };
  } catch {
    return undefined;
  }
}
/** The suite's bound on closing its stopped Chromium's contexts and browser. */
const contextClosureMs = 10_000;
for (const forced of [false, true])
  realTest(
    `stopped real Chromium cleanup ${forced ? "survives killed owner" : "waits for bounded context closure"}`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "wr-"));
      mkdirSync(join(root, "scripts"));
      mkdirSync(join(root, "tests"));
      mkdirSync(join(root, "testing"));
      await installStorageBudget(root);
      for (const file of [
        "test-browser.ts",
        "browser-command.ts",
        "browser-supervisor.ts",
        "owned-command.ts",
      ])
        copyFileSync(resolve(import.meta.dir, "../scripts", file), join(root, "scripts", file));
      for (const runner of ["storage-lock", "process-recycling"])
        writeFileSync(
          join(root, "tests", `${runner}-browser-runner.ts`),
          'process.once("SIGTERM", () => process.exit(1)); setInterval(() => {}, 1000);',
        );
      const suite = join(root, "testing/storage-browser-runner.ts");
      const dependencies = resolve(import.meta.dir, "../node_modules/playwright/index.mjs");
      const control = resolve(
        import.meta.dir,
        "../testing/process-recycling-browser-runner-control.ts",
      );
      writeFileSync(
        suite,
        `
import {writeFileSync} from "node:fs";
import {chromium} from ${JSON.stringify(dependencies)};
import {closeBrowserResources} from ${JSON.stringify(control)};
// The launcher runs this suite once per engine; only the Chromium copy owns the probe files.
if (!process.argv.includes("chromium")) process.exit(0);
const contexts = new Set(), browsers = new Set();
const owner = {creation: chromium.launch({headless:true}), stopped:false}; browsers.add(owner);
let cleaning;
const cleanup = () => cleaning ??= closeBrowserResources(contexts, browsers, ${contextClosureMs});
process.once("SIGTERM", () => { void cleanup().catch(console.error).finally(() => {writeFileSync(process.env.PROBE + "/cleaned", ""); process.exit(1);}); });
const browser = await owner.creation;
const context = {creation: browser.newContext(), stopped:false}; contexts.add(context);
await (await context.creation).newPage();
writeFileSync(process.env.PROBE + "/ready", String(process.pid));
setInterval(() => {}, 1000);
`,
      );
      let group: number | undefined;
      const launcher = Bun.spawn([process.execPath, "scripts/test-browser.ts"], {
        cwd: root,
        env: { ...process.env, PROBE: root },
        detached: true,
        stdout: "ignore",
        stderr: "inherit",
      });
      const result = launcher.exited;
      try {
        const suitePid = await waitForPidFile(join(root, "ready"), 15_000);
        const browser = readdirSync("/proc")
          .map(Number)
          .filter(Number.isFinite)
          .find((pid) => parentAndGroup(pid)?.parent === suitePid);
        if (!browser) throw Error("missing owned Chromium child");
        group = parentAndGroup(browser)!.group;
        signal(-group, "SIGSTOP");
        const start = Date.now();
        if (forced) signal(suitePid, "SIGKILL");
        launcher.kill("SIGTERM");
        expect(await result).not.toBe(0);
        const elapsed = Date.now() - start;
        console.log(`real Chromium interruption: ${elapsed}ms, group ${group}`);
        // A live suite waits out its bounded context closure; a killed one has nothing to wait
        // for, so the launcher returns before that bound instead of sitting it out.
        if (forced) expect(elapsed).toBeLessThan(contextClosureMs);
        else expect(elapsed).toBeGreaterThan(contextClosureMs - 1_000);
        expect(existsSync(join(root, "cleaned"))).toBe(!forced);
        const survivors = readdirSync("/proc")
          .map(Number)
          .filter(Number.isFinite)
          .filter((pid) => {
            const info = parentAndGroup(pid);
            return info !== undefined && info.group === group && info.state !== "Z";
          });
        expect(survivors).toEqual([]);
      } finally {
        launcher.kill("SIGTERM");
        if (group !== undefined) signal(-group, "SIGKILL");
        await result;
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
