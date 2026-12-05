import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, firefox, webkit } from "playwright";
import {
  describeProcesses,
  launchTracked,
  LaunchedBrowserProcesses,
  leaderAt,
  liveInGroup,
  signalGroup,
  type BrowserProcessTree,
  type Signalled,
} from "../testing/browser-processes.ts";
import {
  closeBrowserResources,
  stopBrowserResource,
  type BrowserResourceOwner,
} from "../testing/process-recycling-browser-runner-control.ts";
import { navigateTestPage } from "../testing/browser-navigation.ts";
import { BrowserRunnerLifecycle } from "../testing/browser-runner-lifecycle.ts";
import { ProcessHandle } from "../testing/pidfd.ts";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

const linuxTest = process.platform === "linux" ? test : test.skip;
/** How long a fixture waits for its processes to start or stop. */
const FIXTURE_MS = 10_000;

function stat(pid: number): { state: string; parent: number } | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    return { state: fields[0] ?? "", parent: Number(fields[1]) };
  } catch {
    return undefined;
  }
}
const alive = (pid: number): boolean => (stat(pid)?.state ?? "Z") !== "Z";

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

/** Settles `operation` within the fixture bound; a rejection is expected after a kill. */
async function settledWithin(operation: Promise<unknown>, what: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle`)), FIXTURE_MS);
  });
  try {
    await Promise.race([operation.catch(() => {}), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs `body`, then every cleanup even when one throws. The body's error wins. */
async function guarded(
  body: () => Promise<void>,
  cleanups: readonly (() => unknown)[],
): Promise<void> {
  const errors: unknown[] = [];
  try {
    await body();
  } catch (error) {
    errors.push(error);
  }
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
}

/** Waits for the signalled processes to exit, then releases their handles. */
async function confirmGone(signalled: Signalled, what: string): Promise<void> {
  try {
    await eventually(() => signalled.remaining().length === 0, what);
  } finally {
    signalled.release();
  }
}

const idle = "setInterval(() => {}, 1000)";

/**
 * A stand-in browser: a process group leader with a helper child, like MiniBrowser's tree. The
 * leader is spawned in the constructor, and `stop()` needs nothing from `ready()`, so a test
 * that constructs it before its body can always stop it.
 */
class FakeBrowser {
  readonly leader: ReturnType<typeof Bun.spawn>;
  readonly #helperFile: string;
  #helper: ProcessHandle | undefined;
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
  /** Holds the helper, records the tree as a launch does, and returns the helper's PID. */
  async ready(): Promise<number> {
    const pid = Number(await waitForFile(this.#helperFile));
    const helper = ProcessHandle.open(pid);
    if (!helper || stat(pid)?.parent !== this.leader.pid || !helper.alive()) {
      helper?.close();
      throw new Error(`helper ${pid} is not the fake browser's child`);
    }
    this.#helper = helper;
    this.tree.record();
    return pid;
  }
  get exited(): boolean {
    return this.leader.exitCode !== null || this.leader.signalCode !== null;
  }
  helperRunning(): boolean {
    const helper = this.#helper;
    return helper !== undefined && alive(helper.pid) && helper.alive();
  }
  /** SIGKILLs the leader and the held helper, and waits for both, within a bound. */
  async stop(): Promise<void> {
    this.#helper?.signal(9);
    this.leader.kill("SIGKILL");
    try {
      await eventually(() => this.exited && !this.helperRunning(), "fake browser did not stop");
    } finally {
      this.#helper?.close();
      this.#helper = undefined;
    }
  }
}

const never = <T = void>(): Promise<T> => new Promise<T>(() => {});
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
const released = (pids: number[], remaining: () => number[] = () => []): Signalled => ({
  pids,
  remaining,
  release: () => {},
});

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
      await guarded(async () => {
        const helper = await fake.ready();
        expect(fake.tree.members().toSorted()).toEqual([fake.leader.pid, helper].toSorted());
        const laterClosed = { value: false };
        const hung = hungOwner(fake.tree);
        const browsers = new Set([hung, closingOwner(laterClosed)]);
        expect(await closeBrowserResources(noContexts(), browsers, 200)).toEqual([]);
        expect([hung.stopped, laterClosed.value, browsers.size]).toEqual([true, true, 0]);
        expect(fake.helperRunning()).toBe(false);
        expect(fake.tree.members()).toEqual([]);
        const output = printed();
        expect(output).toContain("did not settle during teardown; its processes:");
        expect(output).toMatch(/PID +PPID +PGID +STAT +WCHAN/);
        expect(output).toContain("SIGKILL stopped ");
      }, [() => fake.stop()]);
    },
    SUBPROCESS_TEST_MS,
  );

  linuxTest(
    "a context and its browser that both hang are killed once, and the browser is not signalled",
    async () => {
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses());
      await guarded(async () => {
        await fake.ready();
        const context = hungOwner(fake.tree);
        const browser = hungOwner(fake.tree);
        const failures = await closeBrowserResources(new Set([context]), new Set([browser]), 200);
        expect(failures).toEqual([]);
        expect([context.stopped, browser.stopped]).toEqual([true, true]);
        expect(printed()).toContain("its processes had already exited, so none was signalled");
      }, [() => fake.stop()]);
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
      await guarded(async () => {
        await fake.ready();
        const owner = hungOwner(tree);
        expect(await closeBrowserResources(noContexts(), new Set([owner]), 200)).toEqual([]);
        expect(owner.stopped).toBe(true);
        expect(printed()).toContain("SIGKILL stopped nothing; they exited during the listing");
      }, [() => fake.stop()]);
    },
    SUBPROCESS_TEST_MS,
  );

  linuxTest(
    "a browser whose leader exited is not signalled, and teardown fails while its helper lives",
    async () => {
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses());
      await guarded(async () => {
        const helper = await fake.ready();
        fake.leader.kill("SIGKILL");
        await fake.leader.exited;
        const owner = hungOwner(fake.tree);
        const failures = await closeBrowserResources(noContexts(), new Set([owner]), 200);
        expect(failures).toHaveLength(1);
        const failure = failures[0] as Error;
        expect(failure.message).toContain(`cannot be proven to be the browser's`);
        expect(String(failure.cause)).toContain("did not settle during teardown");
        expect(owner.stopped).toBe(false);
        expect(alive(helper)).toBe(true);
      }, [() => fake.stop()]);
    },
    SUBPROCESS_TEST_MS,
  );

  linuxTest(
    "a listing that never finishes does not hold back the kill",
    async () => {
      const fake = new FakeBrowser(root, new ListingHook(never<string>));
      await guarded(async () => {
        await fake.ready();
        const owner = hungOwner(fake.tree);
        expect(await closeBrowserResources(noContexts(), new Set([owner]), 200)).toEqual([]);
        expect(fake.helperRunning()).toBe(false);
        expect(printed()).toContain("process listing did not finish within");
      }, [() => fake.stop()]);
    },
    SUBPROCESS_TEST_MS,
  );

  linuxTest("a ps that never exits is killed and abandoned at its deadline", async () => {
    let pid = 0;
    const listing = await describeProcesses([process.pid], {
      deadlineMs: 200,
      command: ["bash", "-c", 'trap "" TERM; exec sleep 60', "ps"],
      spawned: (spawned) => {
        pid = spawned;
      },
    });
    expect(listing).toContain("ps did not finish within 200 ms");
    expect(pid).toBeGreaterThan(0);
    await eventually(() => !alive(pid), "the abandoned ps was not killed");
  });

  linuxTest("only our tagged child that leads its own group is recorded", async () => {
    const tree = new LaunchedBrowserProcesses();
    const env = tree.options("webkit", {}).env;
    const quiet = { stdout: "ignore", stderr: "ignore" } as const;
    const untagged = Bun.spawn([process.execPath, "-e", idle], { detached: true, ...quiet });
    const ungrouped = Bun.spawn([process.execPath, "-e", idle], { env, ...quiet });
    const started = (): boolean => alive(untagged.pid) && alive(ungrouped.pid);
    await guarded(async () => {
      await eventually(started, "children started");
      tree.record();
      expect([tree.recorded, tree.recordError]).toEqual([false, undefined]);
    }, [() => untagged.kill("SIGKILL"), () => ungrouped.kill("SIGKILL")]);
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

  test("a failed recording is reported with the hang", async () => {
    const owner = hungOwner({
      recorded: false,
      recordError: new Error("pidfd_open unavailable"),
      members: () => [],
      kill: () => released([]),
      describe: async () => "",
    });
    const failure = await stopBrowserResource(new Set([owner]), owner, 50).catch(
      (error: unknown) => error,
    );
    expect(String(failure)).toContain("did not settle during teardown");
    expect(printed()).toContain("recording its processes failed: Error: pidfd_open unavailable");
  });

  test("a process that outlives SIGKILL fails teardown with the hang as its cause", async () => {
    const owner = hungOwner({
      recorded: true,
      members: () => [process.pid],
      kill: () => released([process.pid], () => [process.pid]),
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
      await guarded(async () => {
        const context = await creation;
        await navigateTestPage(await context.newPage(), "about:blank");
        expect(processes.recorded).toBe(true);
        expect(processes.members().length).toBeGreaterThan(1);
        await confirmGone(processes.kill(), "browser processes outlived SIGKILL");
        expect(processes.members()).toEqual([]);
      }, [
        // Only processes still proven to be this browser's are signalled; none remain on success.
        () => confirmGone(processes.kill(), "browser processes outlived SIGKILL"),
        // Playwright rejects a close after the browser was killed; it must still settle.
        () =>
          settledWithin(
            creation.then((context) => context.close()),
            "context close",
          ),
        () => rmSync(root, { recursive: true, force: true }),
      ]);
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
    let leader: ReturnType<typeof leaderAt>;
    await guarded(async () => {
      await lifecycle.init(root);
      const before = new Set(children());
      const context = await lifecycle.persistent(
        "webkit",
        await lifecycle.directory(lifecycle.scratch, "profile-"),
      );
      await navigateTestPage(await context.newPage(), "about:blank");
      const launched = children().filter((pid) => !before.has(pid));
      expect(launched).toHaveLength(1);
      leader = leaderAt(launched[0]!);
      if (!leader) throw new Error(`${launched[0]} does not lead its own process group`);
      // A stopped MiniBrowser tree never answers Playwright's graceful close.
      const stopped = signalGroup(leader, "SIGSTOP");
      stopped.release();
      expect(stopped.pids.length).toBeGreaterThan(1);
      await lifecycle.close();
      const output = errors.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(output).toContain("did not settle during teardown; its processes:");
      expect(output).toContain("MiniBrowser");
      expect(output).toContain("SIGKILL stopped ");
      expect(liveInGroup(leader.pid)).toEqual([]);
    }, [
      // Only processes still proven to be this browser's are signalled; none remain on success.
      () => leader && confirmGone(signalGroup(leader, "SIGKILL"), "WebKit outlived SIGKILL"),
      () => settledWithin(lifecycle.close(), "runner teardown"),
      () => errors.mockRestore(),
      () => rmSync(root, { recursive: true, force: true }),
    ]);
  },
  SUBPROCESS_TEST_MS,
);
