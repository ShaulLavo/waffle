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
import { testCap } from "./subprocess-caps.ts";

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
/**
 * The supervisor's cleanup grace for the killed-owner case, injected into its copy of the launcher.
 * A killed suite has nothing to wait for, so this grace must never expire; it is shorter than the
 * launcher limit, so a supervisor that waited it out is seen in its log, not only as a hang.
 */
const killedOwnerGraceMs = 10_000;
/** The launcher's own limit: Chromium start, the suite's closure bound and the supervisor's reap. */
const launcherLimitMs = 45_000;
const graceExpired = "cleanup grace; killing it";

/** SIGKILLs every process group the launcher's tree may still hold. */
function killTree(groups: readonly (number | undefined)[]): void {
  for (const group of groups) if (group !== undefined) signal(-group, "SIGKILL");
}

for (const forced of [false, true])
  realTest(
    `stopped real Chromium cleanup ${forced ? "survives killed owner" : "waits for bounded context closure"}`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "wr-"));
      mkdirSync(join(root, "scripts"));
      mkdirSync(join(root, "tests"));
      mkdirSync(join(root, "testing"));
      mkdirSync(join(root, "supervisor"));
      await installStorageBudget(root);
      for (const file of ["test-browser.ts", "browser-supervisor.ts", "owned-command.ts"])
        copyFileSync(resolve(import.meta.dir, "../scripts", file), join(root, "scripts", file));
      const command = readFileSync(
        resolve(import.meta.dir, "../scripts/browser-command.ts"),
        "utf8",
      );
      const grace = forced ? String(killedOwnerGraceMs) : "65000";
      if (!command.includes('"65000"'))
        throw Error("browser-command.ts no longer passes a 65000 ms grace");
      writeFileSync(
        join(root, "scripts/browser-command.ts"),
        command.replace('"65000"', `"${grace}"`),
      );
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
writeFileSync(process.env.PROBE + "/shm", process.env.WAFFLE_BROWSER_SHM_ROOT ?? "");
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
      // The supervisor's scratch lands under this test's root, so teardown owns it.
      const launcher = Bun.spawn([process.execPath, "scripts/test-browser.ts"], {
        cwd: root,
        env: {
          ...process.env,
          PROBE: root,
          STORAGE_SCRATCH_ROOT: join(root, "supervisor"),
          PROCESS_SCRATCH_ROOT: undefined,
        },
        detached: true,
        stdout: "ignore",
        stderr: "pipe",
      });
      const stderr = new Response(launcher.stderr).text();
      const groups: (number | undefined)[] = [launcher.pid];
      let group: number | undefined;
      // Owned teardown before Bun's cap: a launcher past its limit loses its whole tree here.
      let overran = false;
      const limit = setTimeout(() => {
        overran = true;
        killTree(groups);
      }, launcherLimitMs);
      try {
        const suitePid = await waitForPidFile(join(root, "ready"), 15_000);
        groups.push(suitePid, parentAndGroup(suitePid)?.parent);
        const browser = readdirSync("/proc")
          .map(Number)
          .filter(Number.isFinite)
          .find((pid) => parentAndGroup(pid)?.parent === suitePid);
        if (!browser) throw Error("missing owned Chromium child");
        group = parentAndGroup(browser)!.group;
        groups.push(group);
        signal(-group, "SIGSTOP");
        if (forced) signal(suitePid, "SIGKILL");
        launcher.kill("SIGTERM");
        const code = await launcher.exited;
        if (overran) throw Error(`launcher outlived its ${launcherLimitMs} ms limit`);
        expect(code).not.toBe(0);
        // Order, not elapsed time. A live suite writes `cleaned` from its own SIGTERM cleanup, after
        // its bounded context closure, and the launcher returns only after that. A killed suite runs
        // no cleanup, and its supervisor reaps it without waiting out its cleanup grace.
        expect(existsSync(join(root, "cleaned"))).toBe(!forced);
        expect(await stderr).not.toContain(graceExpired);
        const survivors = readdirSync("/proc")
          .map(Number)
          .filter(Number.isFinite)
          .filter((pid) => {
            const info = parentAndGroup(pid);
            return info !== undefined && info.group === group && info.state !== "Z";
          });
        expect(survivors).toEqual([]);
      } finally {
        // Only a launcher still running owns its groups' ids; after its exit they may be reused.
        if (launcher.exitCode === null && launcher.signalCode === null) killTree(groups);
        if (group !== undefined) signal(-group, "SIGKILL");
        await launcher.exited;
        clearTimeout(limit);
        const shm = existsSync(join(root, "shm")) ? readFileSync(join(root, "shm"), "utf8") : "";
        if (shm.startsWith("/dev/shm/wb-")) rmSync(shm, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
      }
    },
    testCap(1, launcherLimitMs),
  );
