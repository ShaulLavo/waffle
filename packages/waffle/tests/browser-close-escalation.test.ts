import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, firefox, webkit } from "playwright";
import {
  describeProcesses,
  launchTracked,
  LaunchedBrowserProcesses,
  ownedMembers,
  signalOwned,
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
/** How long a fixture waits for its processes to start or stop. */
const FIXTURE_MS = 10_000;

function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
  } catch {
    return false;
  }
}

async function eventually(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + FIXTURE_MS;
  while (!condition()) {
    if (performance.now() >= deadline) throw new Error(`${what} within ${FIXTURE_MS} ms`);
    await Bun.sleep(10);
  }
}

async function waitForFile(path: string): Promise<string> {
  let text = "";
  await eventually(() => {
    text = existsSync(path) ? readFileSync(path, "utf8") : "";
    return text !== "";
  }, `${path} was not written`);
  return text;
}

const idle = "setInterval(() => {}, 1000)";

/**
 * A stand-in browser: a process group leader with a helper child, like MiniBrowser's tree. It is
 * spawned in the constructor, so a caller that constructs it before `try` stops it in `finally`
 * even when the helper never starts.
 */
class FakeBrowser {
  readonly leader: ReturnType<typeof Bun.spawn>;
  readonly #helperFile: string;
  constructor(
    root: string,
    readonly tree: LaunchedBrowserProcesses,
  ) {
    this.#helperFile = join(root, "helper");
    const script = `const helper = Bun.spawn([process.execPath, "-e", ${JSON.stringify(idle)}], { stdout: "ignore", stderr: "ignore" });
await Bun.write(${JSON.stringify(this.#helperFile)}, String(helper.pid));
${idle};`;
    this.leader = Bun.spawn([process.execPath, "-e", script], {
      env: tree.options("webkit", {}).env,
      detached: true,
      stdout: "ignore",
      stderr: "inherit",
    });
  }
  /** Waits for the helper, records the tree as a launch does, and returns the helper's PID. */
  async ready(): Promise<number> {
    const helper = Number(await waitForFile(this.#helperFile));
    this.tree.record();
    return helper;
  }
  /** SIGKILLs whatever is still proven ours, then reaps the leader, within a bound. */
  async stop(): Promise<void> {
    signalOwned(this.tree.tag, this.leader.pid, "SIGKILL");
    this.leader.kill("SIGKILL");
    await eventually(
      () => this.leader.exitCode !== null || this.leader.signalCode !== null,
      "leader did not exit",
    );
  }
}

const never = (): Promise<void> => new Promise<void>(() => {});
function hungOwner(processes?: BrowserProcessTree): BrowserResourceOwner {
  return { creation: Promise.resolve({ close: never }), processes, stopped: false };
}
function closingOwner(closed: { value: boolean }): BrowserResourceOwner {
  const close = async (): Promise<void> => {
    closed.value = true;
  };
  return { creation: Promise.resolve({ close }), stopped: false };
}
const noContexts = (): Set<BrowserResourceOwner> => new Set<BrowserResourceOwner>();

/** A tracker whose listing runs a test hook instead of `ps`. */
class ListingHook extends LaunchedBrowserProcesses {
  constructor(private readonly listing: () => Promise<string>) {
    super();
  }
  override describe(): Promise<string> {
    return this.listing();
  }
}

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
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses());
      try {
        const helper = await fake.ready();
        expect(fake.tree.members().toSorted()).toEqual([fake.leader.pid, helper].toSorted());
        const laterClosed = { value: false };
        const hung = hungOwner(fake.tree);
        const browsers = new Set([hung, closingOwner(laterClosed)]);
        expect(await closeBrowserResources(noContexts(), browsers, 200)).toEqual([]);
        expect([hung.stopped, laterClosed.value, browsers.size]).toEqual([true, true, 0]);
        await fake.leader.exited;
        expect(alive(helper)).toBe(false);
        expect(fake.tree.members()).toEqual([]);
        const output = printed();
        expect(output).toContain("did not settle during teardown; its processes:");
        expect(output).toMatch(/PID +PPID +PGID +STAT +WCHAN/);
        expect(output).toContain("SIGKILL stopped ");
      } finally {
        await fake.stop();
      }
    },
    SUBPROCESS_TEST_MS,
  );

  linuxTest(
    "a context and its browser that both hang are killed once, and the browser is not signalled",
    async () => {
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses());
      try {
        await fake.ready();
        const context = hungOwner(fake.tree);
        const browser = hungOwner(fake.tree);
        expect(await closeBrowserResources(new Set([context]), new Set([browser]), 200)).toEqual(
          [],
        );
        expect([context.stopped, browser.stopped]).toEqual([true, true]);
        expect(printed()).toContain("its processes had already exited, so none was signalled");
      } finally {
        await fake.stop();
      }
    },
    SUBPROCESS_TEST_MS,
  );

  linuxTest(
    "a browser that exits during the listing is not signalled",
    async () => {
      // The listing needs the fake that the tree below starts.
      const started: { fake?: FakeBrowser } = {};
      const tree = new ListingHook(async () => {
        await started.fake?.stop();
        return "listing taken after the browser exited";
      });
      const fake = new FakeBrowser(root, tree);
      started.fake = fake;
      try {
        await fake.ready();
        const owner = hungOwner(tree);
        expect(await closeBrowserResources(noContexts(), new Set([owner]), 200)).toEqual([]);
        expect(owner.stopped).toBe(true);
        expect(printed()).toContain("SIGKILL stopped nothing; they exited during the listing");
      } finally {
        await fake.stop();
      }
    },
    SUBPROCESS_TEST_MS,
  );

  linuxTest(
    "a listing that never finishes does not hold back the kill",
    async () => {
      const fake = new FakeBrowser(root, new ListingHook(never as () => Promise<string>));
      try {
        const helper = await fake.ready();
        const owner = hungOwner(fake.tree);
        expect(await closeBrowserResources(noContexts(), new Set([owner]), 200)).toEqual([]);
        await fake.leader.exited;
        expect(alive(helper)).toBe(false);
        expect(printed()).toContain("process listing did not finish within");
      } finally {
        await fake.stop();
      }
    },
    SUBPROCESS_TEST_MS,
  );

  linuxTest("a ps that ignores SIGTERM is killed and abandoned at its deadline", async () => {
    const pidFile = join(root, "ps");
    const standIn = `process.on("SIGTERM", () => {});
await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));
${idle};`;
    // A script file, so the ps arguments that follow reach the script, not Bun.
    const script = join(root, "ps.ts");
    await Bun.write(script, standIn);
    const listing = await describeProcesses([process.pid], {
      deadlineMs: 500,
      command: [process.execPath, script],
    });
    expect(listing).toContain("ps did not finish within 500 ms");
    const pid = Number(await waitForFile(pidFile));
    await eventually(() => !alive(pid), "the abandoned ps was not killed");
  });

  linuxTest("a group that holds none of our tagged processes is never signalled", async () => {
    const stranger = Bun.spawn([process.execPath, "-e", idle], {
      detached: true,
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const tag = crypto.randomUUID();
      expect(ownedMembers(tag, stranger.pid)).toEqual([]);
      expect(signalOwned(tag, stranger.pid, "SIGKILL")).toEqual([]);
      expect(alive(stranger.pid)).toBe(true);
    } finally {
      stranger.kill("SIGKILL");
    }
  });

  linuxTest("a tagged process that does not lead its own group is not recorded", async () => {
    const tree = new LaunchedBrowserProcesses();
    const child = Bun.spawn([process.execPath, "-e", idle], {
      env: tree.options("webkit", {}).env,
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      await eventually(() => alive(child.pid), "the child did not start");
      tree.record();
      expect(tree.recorded).toBe(false);
    } finally {
      child.kill("SIGKILL");
    }
  });

  test("a hung close with no recorded processes still fails teardown", async () => {
    const owner = hungOwner();
    const failures = await closeBrowserResources(noContexts(), new Set([owner]), 50);
    expect(failures).toHaveLength(1);
    expect(String(failures[0])).toContain(
      "Process browser resource closure did not settle during teardown",
    );
    expect(owner.stopped).toBe(false);
  });

  test("a process that outlives SIGKILL fails teardown with the hang as its cause", async () => {
    const owner = hungOwner({
      recorded: true,
      members: () => [process.pid],
      kill: () => [process.pid],
      describe: async () => "survivor",
    });
    const failure = await stopBrowserResource(new Set([owner]), owner, 50).catch(
      (error: unknown) => error,
    );
    expect(String(failure)).toContain(`Process browser processes outlived SIGKILL: ${process.pid}`);
    expect(String((failure as Error).cause)).toContain("did not settle during teardown");
    expect(owner.stopped).toBe(false);
  }, 15_000);

  test("a failed signal fails teardown with the hang as its cause", async () => {
    const owner = hungOwner({
      recorded: true,
      members: () => [process.pid],
      kill: () => {
        throw new Error("Cannot send SIGKILL to 1: errno 1");
      },
      describe: async () => "unsignalable",
    });
    const failure = await stopBrowserResource(new Set([owner]), owner, 50).catch(
      (error: unknown) => error,
    );
    expect(String(failure)).toContain("Process browser SIGKILL failed: Cannot send SIGKILL");
    expect(String((failure as Error).cause)).toContain("did not settle during teardown");
    expect(owner.stopped).toBe(false);
  });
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
      try {
        const context = await creation;
        await navigateTestPage(await context.newPage(), "about:blank");
        expect(processes.recorded).toBe(true);
        expect(processes.members().length).toBeGreaterThan(1);
        processes.kill();
        await context.close();
        // The leader's exit settles close(); its helpers may take a moment to die after SIGKILL.
        await eventually(() => processes.members().length === 0, "helpers outlived SIGKILL");
      } finally {
        processes.kill();
        await creation.then((context) => context.close()).catch(() => {});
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

function launchTag(pid: number): string {
  const entry = readFileSync(`/proc/${pid}/environ`, "latin1")
    .split("\0")
    .find((variable) => variable.startsWith("WAFFLE_BROWSER_PROCESS="));
  if (!entry) throw new Error(`${pid} carries no launch tag`);
  return entry.slice("WAFFLE_BROWSER_PROCESS=".length);
}

linuxTest.skipIf(!existsSync(webkit.executablePath()))(
  "a WebKit whose close hangs is killed and the runner's teardown completes",
  async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const root = mkdtempSync(join(tmpdir(), "wclose-"));
    const lifecycle = new BrowserRunnerLifecycle(60_000, 1000, undefined, "caller");
    let browser: { leader: number; tag: string } | undefined;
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
      browser = { leader: leaders[0]!, tag: launchTag(leaders[0]!) };
      // A stopped MiniBrowser tree never answers Playwright's graceful close.
      expect(signalOwned(browser.tag, browser.leader, "SIGSTOP").length).toBeGreaterThan(1);
      await lifecycle.close();
      const output = errors.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(output).toContain("did not settle during teardown; its processes:");
      expect(output).toContain("MiniBrowser");
      expect(output).toContain("SIGKILL stopped ");
      expect(ownedMembers(browser.tag, browser.leader)).toEqual([]);
    } finally {
      // Only processes still proven to be this browser's are signalled; none remain on success.
      if (browser) signalOwned(browser.tag, browser.leader, "SIGKILL");
      await lifecycle.close().catch(() => {});
      errors.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  },
  SUBPROCESS_TEST_MS,
);
