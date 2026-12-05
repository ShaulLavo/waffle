import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, firefox, webkit } from "playwright";
import {
  launchTracked,
  LaunchedBrowserProcesses,
  type BrowserProcessTree,
} from "../testing/browser-processes.ts";
import {
  closeBrowserResources,
  stopBrowserResource,
  type BrowserResourceOwner,
} from "../testing/process-recycling-browser-runner-control.ts";
import { navigateTestPage } from "../testing/browser-navigation.ts";
import { BrowserRunnerLifecycle } from "../testing/browser-runner-lifecycle.ts";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

const linuxTest = process.platform === "linux" ? test : test.skip;

function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
  } catch {
    return false;
  }
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

async function waitForFile(path: string): Promise<string> {
  for (let attempt = 0; attempt < 2000; attempt++) {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      if (text) return text;
    }
    await Bun.sleep(10);
  }
  throw new Error(`${path} was never written`);
}

/** A stand-in browser: a process group leader with a helper child, like MiniBrowser's tree. */
async function fakeBrowser(root: string, tree: LaunchedBrowserProcesses) {
  const script = `
const helper = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
await Bun.write(${JSON.stringify(join(root, "helper"))}, String(helper.pid));
setInterval(() => {}, 1000);
`;
  const leader = Bun.spawn([process.execPath, "-e", script], {
    env: tree.options("webkit", {}).env,
    detached: true,
    stdout: "ignore",
    stderr: "inherit",
  });
  const helper = Number(await waitForFile(join(root, "helper")));
  tree.record();
  return { leader, helper };
}

const never = (): Promise<void> => new Promise<void>(() => {});

describe("browser close escalation", () => {
  let errors: ReturnType<typeof spyOn<Console, "error">>;
  let root = "";
  beforeEach(() => {
    errors = spyOn(console, "error").mockImplementation(() => {});
    root = mkdtempSync(join(tmpdir(), "wclose-"));
  });
  afterEach(() => {
    errors.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });
  const printed = (): string => errors.mock.calls.map((call) => call.join(" ")).join("\n");

  linuxTest(
    "a browser whose close never settles is killed and teardown goes on",
    async () => {
      const tree = new LaunchedBrowserProcesses();
      const { leader, helper } = await fakeBrowser(root, tree);
      try {
        expect(tree.recorded).toBe(true);
        expect(tree.members().toSorted()).toEqual([leader.pid, helper].toSorted());
        let laterClosed = false;
        const hung: BrowserResourceOwner = {
          creation: Promise.resolve({ close: never }),
          processes: tree,
          stopped: false,
        };
        const later: BrowserResourceOwner = {
          creation: Promise.resolve({
            close: async () => {
              laterClosed = true;
            },
          }),
          stopped: false,
        };
        const browsers = new Set([hung, later]);
        expect(await closeBrowserResources(new Set<BrowserResourceOwner>(), browsers, 200)).toEqual(
          [],
        );
        expect(hung.stopped).toBe(true);
        expect(laterClosed).toBe(true);
        expect(browsers.size).toBe(0);
        await leader.exited;
        expect(alive(helper)).toBe(false);
        expect(tree.members()).toEqual([]);
        const output = printed();
        expect(output).toContain(
          "Process browser resource closure did not settle during teardown; its processes:",
        );
        expect(output).toMatch(/PID +PPID +PGID +STAT +WCHAN/);
        expect(output).toContain(`SIGKILL stopped `);
      } finally {
        leader.kill("SIGKILL");
        killQuietly(helper);
      }
    },
    SUBPROCESS_TEST_MS,
  );

  test("a hung close with no recorded processes still fails teardown", async () => {
    const owner: BrowserResourceOwner = {
      creation: Promise.resolve({ close: never }),
      stopped: false,
    };
    const failures = await closeBrowserResources(
      new Set<BrowserResourceOwner>(),
      new Set([owner]),
      50,
    );
    expect(failures).toHaveLength(1);
    expect(String(failures[0])).toContain(
      "Process browser resource closure did not settle during teardown",
    );
    expect(owner.stopped).toBe(false);
  });

  test("a process that outlives SIGKILL fails teardown with the hang as its cause", async () => {
    const survivor: BrowserProcessTree = {
      recorded: true,
      members: () => [process.pid],
      kill() {},
    };
    const owner: BrowserResourceOwner = {
      creation: Promise.resolve({ close: never }),
      processes: survivor,
      stopped: false,
    };
    const failure = await stopBrowserResource(new Set([owner]), owner, 50).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain(`Process browser processes outlived SIGKILL: ${process.pid}`);
    expect(String((failure as Error).cause)).toContain("did not settle during teardown");
    expect(owner.stopped).toBe(false);
  }, 15_000);
});

for (const [name, engine] of [
  ["chromium", chromium],
  ["firefox", firefox],
  ["webkit", webkit],
] as const)
  linuxTest.skipIf(!existsSync(engine.executablePath()))(
    `a ${name} launch records the browser's whole process group`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "wclose-"));
      const { creation, processes } = launchTracked(
        name,
        { headless: true, env: { ...process.env, TMPDIR: root } },
        (options) => engine.launchPersistentContext(join(root, "profile"), options),
      );
      const context = await creation;
      try {
        await navigateTestPage(await context.newPage(), "about:blank");
        expect(processes.recorded).toBe(true);
        expect(processes.members().length).toBeGreaterThan(1);
        processes.kill();
        await context.close();
        // The leader's exit settles close(); its helpers may take a moment to die after SIGKILL.
        for (let attempt = 0; attempt < 500 && processes.members().length; attempt++)
          await Bun.sleep(10);
        expect(processes.members()).toEqual([]);
      } finally {
        await context.close().catch(() => {});
        rmSync(root, { recursive: true, force: true });
      }
    },
    SUBPROCESS_TEST_MS,
  );

/** Direct children of this process: Playwright starts each browser as one. */
function children(): number[] {
  const text = readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, "utf8");
  return text.split(" ").filter(Boolean).map(Number);
}

linuxTest.skipIf(!existsSync(webkit.executablePath()))(
  "a WebKit whose close hangs is killed and the runner's teardown completes",
  async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const root = mkdtempSync(join(tmpdir(), "wclose-"));
    const lifecycle = new BrowserRunnerLifecycle(60_000, 1000, undefined, "caller");
    let leader: number | undefined;
    try {
      await lifecycle.init(root);
      const before = new Set(children());
      const context = await lifecycle.persistent(
        "webkit",
        await lifecycle.directory(lifecycle.scratch, "profile-"),
      );
      await navigateTestPage(await context.newPage(), "about:blank");
      const leaders = children().filter((pid) => !before.has(pid));
      expect(leaders).toHaveLength(1);
      leader = leaders[0]!;
      // A stopped MiniBrowser tree never answers Playwright's graceful close.
      process.kill(-leader, "SIGSTOP");
      await lifecycle.close();
      const output = errors.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(output).toContain("did not settle during teardown; its processes:");
      expect(output).toContain("MiniBrowser");
      expect(output).toContain("SIGKILL stopped ");
      expect(alive(leader)).toBe(false);
    } finally {
      if (leader !== undefined) killQuietly(-leader);
      errors.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  },
  SUBPROCESS_TEST_MS,
);
