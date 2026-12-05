import { swiftShaderArgs } from "./gpu-browser-qualification.js";
import { expect, jest, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { engines, BrowserRunnerLifecycle } from "../testing/browser-runner-lifecycle.ts";
import { browserLaunchTimeoutMs } from "../testing/browser-timeouts.ts";
import type { BrowserResourceOwner } from "../testing/process-recycling-browser-runner-control.ts";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("cleanup aggregation retains all original failures and nested causes in ordinary JSON", async () => {
  const contextFailure = new Error("context failed", {
    cause: new Error("context cause"),
  });
  const browserFailure = new AggregateError(
    [new Error("browser child", { cause: new Error("browser cause") })],
    "browser failed",
    { cause: { code: "TRANSPORT_CLOSED" } },
  );
  const lifecycle = new BrowserRunnerLifecycle(60000, 50, undefined, "caller");
  const ledger = lifecycle as unknown as {
    contexts: Set<BrowserResourceOwner>;
    browsers: Set<BrowserResourceOwner>;
  };
  ledger.contexts.add({
    creation: Promise.resolve({ close: () => Promise.reject(contextFailure) }),
    stopped: false,
  });
  ledger.browsers.add({
    creation: Promise.resolve({ close: () => Promise.reject(browserFailure) }),
    stopped: false,
  });
  const failure: unknown = await lifecycle.close().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw new Error("Expected cleanup aggregation");
  expect(failure.errors).toEqual([contextFailure, browserFailure]);
  expect(failure.errors[0]).toBe(contextFailure);
  expect(failure.errors[1]).toBe(browserFailure);
  expect(JSON.parse(JSON.stringify(failure))).toMatchObject({
    name: "AggregateError",
    message: "Browser runner cleanup failed",
    stack: expect.any(String),
    errors: [
      { message: "context failed", cause: { message: "context cause" } },
      {
        message: "browser failed",
        cause: { code: "TRANSPORT_CLOSED" },
        errors: [{ message: "browser child", cause: { message: "browser cause" } }],
      },
    ],
  });
});
for (const phase of ["creation", "closure"] as const)
  test(`persistent ${phase} timeout cannot erase independent ownership`, async () => {
    const root = await mkdtemp(resolve(tmpdir(), "vfs-owner-"));
    const profile = resolve(root, "profile");
    await mkdir(profile);
    const lifecycle = new BrowserRunnerLifecycle(60000, 5);
    // Deliberately fault-inject the ownership ledger, with no actual browser or
    // enclosing Browser. An initially empty browser set is not shutdown evidence.
    const ledger = lifecycle as unknown as {
      contexts: Set<BrowserResourceOwner>;
      directories: Set<Promise<string>>;
    };
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const resource = {
      close: () => (phase === "closure" ? gate : Promise.resolve()),
      browser: () => null,
    };
    const creation = phase === "creation" ? gate.then(() => resource) : Promise.resolve(resource);
    const owner: BrowserResourceOwner = { creation, stopped: false };
    ledger.contexts.add(owner);
    ledger.directories.add(Promise.resolve(profile));
    try {
      await expect(lifecycle.close()).rejects.toThrow("cleanup failed");
      expect(ledger.contexts.has(owner)).toBe(true);
      expect((await stat(profile)).isDirectory()).toBe(true);
    } finally {
      finish();
      await creation;
      await gate;
      // Late closure is still attached to the original owner, not abandoned.
      await nextTurn();
      expect(owner.stopped).toBe(true);
      await rm(root, { recursive: true, force: true });
    }
  });

test("ordinary browser closure failure is not a controller interruption", async () => {
  const lifecycle = new BrowserRunnerLifecycle(60000, 5);
  const context = {
    close: () => Promise.reject(new Error("Target page, context or browser has been closed")),
    browser: () => null,
  };
  const owner = { creation: Promise.resolve(context), stopped: false };
  (lifecycle as unknown as { contexts: Set<BrowserResourceOwner> }).contexts.add(owner);
  await expect(
    lifecycle.closeContext(context as unknown as Parameters<typeof lifecycle.closeContext>[0]),
  ).rejects.toThrow("has been closed");
  expect(lifecycle.controllerInterrupted).toBe(false);
  await expect(lifecycle.close()).rejects.toThrow("cleanup failed");
});

test("controller deadline marks interruption before closing owned resources", () => {
  const script = `import { BrowserRunnerLifecycle } from ${JSON.stringify(resolve(import.meta.dir, "../testing/browser-runner-lifecycle.ts"))};
    const lifecycle = new BrowserRunnerLifecycle(5);
    (lifecycle as unknown as { contexts: Set<unknown> }).contexts.add({ creation: Promise.resolve({ close: async () => console.log("controller-interrupted=" + lifecycle.controllerInterrupted) }), stopped: false });`;
  const result = Bun.spawnSync([process.execPath, "--eval", script], {
    timeout: CHILD_LIMIT_MS,
  });
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain("controller-interrupted=true");
  expect(result.stderr.toString()).toContain("Browser runner timed out");
});

test.skipIf(process.platform === "win32")(
  "missing Firefox executable leaves the caller's temporary directory intact",
  async () => {
    const root = await mkdtemp(resolve("/tmp", "w-ff-"));
    const callerTmp = resolve(root, "tmp");
    const scratch = resolve(root, "scratch");
    const existingProfile = "playwright_firefoxdev_profile-existing";
    try {
      await mkdir(resolve(callerTmp, existingProfile), { recursive: true });
      const script = `import { BrowserRunnerLifecycle } from ${JSON.stringify(resolve(import.meta.dir, "../testing/browser-runner-lifecycle.ts"))};
      const lifecycle = new BrowserRunnerLifecycle(60_000, undefined, undefined, "caller");
      await lifecycle.init(${JSON.stringify(scratch)});
      try {
        await lifecycle.launch("firefox");
      } catch (error) {
        console.error(String(error));
        process.exitCode = 1;
      } finally {
        await lifecycle.close();
      }`;
      const child = Bun.spawn([process.execPath, "--eval", script], {
        env: {
          ...process.env,
          PLAYWRIGHT_BROWSERS_PATH: resolve(root, "empty-cache"),
          TMPDIR: callerTmp,
        },
        stdout: "ignore",
        stderr: "pipe",
        timeout: CHILD_LIMIT_MS,
      });
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(await readdir(callerTmp)).toEqual([existingProfile]);
      expect(await readdir(scratch)).toEqual([]);
      expect(exit).toBe(1);
      expect(stderr).toContain("Firefox executable doesn't exist");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  SUBPROCESS_TEST_MS,
);

for (const engine of ["chromium", "firefox", "webkit"] as const) {
  for (const args of [undefined, swiftShaderArgs] as const) {
    test(`persistent ${engine} preserves profile and owned paths with ${args ? "explicit" : "default"} args`, async () => {
      const lifecycle = new BrowserRunnerLifecycle();
      lifecycle.scratch = "/work/tmp/gpu-async-launch";
      const launch = spyOn(engines[engine], "launchPersistentContext").mockRejectedValue(
        new Error("launch boundary"),
      );
      try {
        await expect(lifecycle.persistent(engine, "/work/tmp/exact-profile", args)).rejects.toThrow(
          "launch boundary",
        );
        const options = {
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
          headless: true,
          timeout: browserLaunchTimeoutMs,
          artifactsDir: lifecycle.scratch,
          downloadsPath: lifecycle.scratch,
          tracesDir: lifecycle.scratch,
        };
        expect(launch.mock.calls[0]).toEqual([
          "/work/tmp/exact-profile",
          args === undefined ? options : { ...options, args: Array.from(args) },
        ]);
        if (args) expect(launch.mock.calls[0]?.[1]?.args).not.toBe(args);
      } finally {
        await expect(lifecycle.close()).rejects.toThrow("cleanup failed");
        launch.mockRestore();
      }
    });
  }
}

test("embedded ownership leaves signal listeners and both process fences to the caller", async () => {
  const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const timer = spyOn(globalThis, "setTimeout");
  const lifecycle = new BrowserRunnerLifecycle(600_000, 5000, undefined, "caller");
  try {
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
    await lifecycle.close();
    expect(timer.mock.calls.filter((call) => call[1] === 600_000 || call[1] === 60_000)).toEqual(
      [],
    );
  } finally {
    await lifecycle.close();
    timer.mockRestore();
  }
  expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
});

test("standalone lifecycle retains its default execution and cleanup fences", async () => {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const counts = () => signals.map((signal) => process.listenerCount(signal));
  const before = counts();
  const timer = spyOn(globalThis, "setTimeout");
  const lifecycle = new BrowserRunnerLifecycle();
  try {
    expect(counts()).toEqual(before.map((count) => count + 1));
    await lifecycle.close();
    expect(timer.mock.calls.filter((call) => call[1] === 600_000)).toHaveLength(1);
    expect(timer.mock.calls.filter((call) => call[1] === 60_000)).toHaveLength(1);
  } finally {
    await lifecycle.close();
    timer.mockRestore();
  }
  expect(counts()).toEqual(before);
});

async function fillProfile(profile: string): Promise<void> {
  for (let dir = 0; dir < 10; dir++) {
    const cache = resolve(profile, "Default", `d${dir}`);
    await mkdir(cache, { recursive: true });
    for (let file = 0; file < 100; file++) await writeFile(resolve(cache, `f${file}`), "x");
  }
}
test("concurrent removal of a profile and its scratch directory removes both", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "vfs-remove-"));
  try {
    for (let round = 0; round < 10; round++) {
      const lifecycle = new BrowserRunnerLifecycle(60_000, 5000, undefined, "caller");
      await lifecycle.init(root);
      const profile = await lifecycle.directory(lifecycle.scratch, "vb-");
      await fillProfile(profile);
      // The caller's teardown removes the profile while an interrupted cleanup
      // removes the scratch directory that encloses it.
      await Promise.all([lifecycle.removeDirectory(profile), lifecycle.close()]);
      expect(
        await Array.fromAsync(new Bun.Glob("*").scan({ cwd: root, onlyFiles: false })),
      ).toEqual([]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("a removal that outlives its timeout still holds back the next removal", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "vfs-slow-remove-"));
  const lifecycle = new BrowserRunnerLifecycle(60_000, 5000, undefined, "caller");
  const realRm = fsPromises.rm;
  const started: string[] = [];
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  let entered = () => {};
  const profileEntered = new Promise<void>((done) => (entered = done));
  const rm = spyOn(fsPromises, "rm").mockImplementation(async (path, options) => {
    started.push(String(path));
    if (String(path).endsWith("vb-held")) {
      entered();
      await held;
    }
    return realRm(path, options);
  });
  try {
    await lifecycle.init(root);
    const profile = resolve(lifecycle.scratch, "vb-held");
    await mkdir(profile);
    jest.useFakeTimers();
    const first = lifecycle.removeDirectory(profile).then(
      () => "removed",
      (error: Error) => error.message,
    );
    await profileEntered;
    jest.advanceTimersByTime(10_001);
    expect(await first).toContain("timed out");
    // The profile's deletion is still running; the enclosing directory must wait.
    const second = lifecycle.removeDirectory(lifecycle.scratch);
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    expect(started).toEqual([profile]);
    jest.useRealTimers();
    release();
    await second;
    expect(started).toEqual([profile, lifecycle.scratch]);
    expect(
      await stat(lifecycle.scratch).then(
        () => "present",
        () => "gone",
      ),
    ).toBe("gone");
  } finally {
    jest.useRealTimers();
    release();
    rm.mockRestore();
    await lifecycle.close();
    await realRm(root, { recursive: true, force: true });
  }
});

/** The tail of each child stream a failed start reports. */
const START_OUTPUT_TAIL = 4096;

interface StartingChild {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
}

/**
 * Resolves once the child prints "ready". A child whose stdout ends first failed to start:
 * reject with its exit code and output tails, so the failure shows the cause.
 */
async function childReady(child: StartingChild): Promise<void> {
  const decoder = new TextDecoder();
  let stdout = "";
  for await (const chunk of child.stdout) {
    stdout += decoder.decode(chunk, { stream: true });
    if (stdout.includes("ready")) return;
  }
  const stderr = await new Response(child.stderr).text();
  throw new Error(
    `child exited ${await child.exited} before printing "ready"\n` +
      `stdout: ${stdout.slice(-START_OUTPUT_TAIL)}\nstderr: ${stderr.slice(-START_OUTPUT_TAIL)}`,
  );
}

test("a child that fails before ready reports its stderr", async () => {
  const child = Bun.spawn([process.execPath, "--eval", 'import "./missing-signal-fixture.ts";'], {
    cwd: tmpdir(),
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    await expect(childReady(child)).rejects.toThrow("missing-signal-fixture");
  } finally {
    child.kill("SIGKILL");
  }
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  test(`${signal} exits only after the profile and its scratch directory are removed`, async () => {
    const root = await mkdtemp(resolve(tmpdir(), "vfs-signal-"));
    // A context that takes a while to close, so a second signal lands mid-teardown.
    const script = `import { BrowserRunnerLifecycle } from ${JSON.stringify(resolve(import.meta.dir, "../testing/browser-runner-lifecycle.ts"))};
      const lifecycle = new BrowserRunnerLifecycle(60_000);
      await lifecycle.init(${JSON.stringify(root)});
      const profile = await lifecycle.directory(lifecycle.scratch, "vb-");
      await Bun.write(profile + "/state", "x");
      (lifecycle as unknown as { contexts: Set<unknown> }).contexts.add({ creation: Promise.resolve({ close: () => new Promise((done) => setTimeout(done, 300)) }), stopped: false });
      console.log("ready");
      await new Promise(() => setInterval(() => {}, 1000));`;
    const child = Bun.spawn([process.execPath, "--eval", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      await childReady(child);
      child.kill(signal);
      await Bun.sleep(50);
      child.kill(signal);
      expect(await child.exited).toBe(1);
      expect(child.signalCode).toBeNull();
      expect(
        await Array.fromAsync(new Bun.Glob("*").scan({ cwd: root, onlyFiles: false })),
      ).toEqual([]);
    } finally {
      child.kill("SIGKILL");
      await rm(root, { recursive: true, force: true });
    }
  });

for (const interruption of ["caller", "standalone"] as const)
  test(`${interruption} browser launch owns its signals and startup timeout`, async () => {
    const lifecycle = new BrowserRunnerLifecycle(600_000, 5000, undefined, interruption);
    const launch = spyOn(engines.chromium, "launchPersistentContext").mockRejectedValue(
      new Error("launch boundary"),
    );
    try {
      await expect(lifecycle.persistent("chromium", "/unused/profile")).rejects.toThrow(
        "launch boundary",
      );
      expect(launch.mock.calls[0]?.[1]).toMatchObject({
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        timeout: interruption === "standalone" ? browserLaunchTimeoutMs : 20_000,
      });
    } finally {
      await expect(lifecycle.close()).rejects.toThrow("cleanup failed");
      launch.mockRestore();
    }
  });

test("concurrent embedded lifecycles keep a short caller TMPDIR alive without clobbering it", async () => {
  const root = await mkdtemp(resolve("/tmp", "w-tmp-"));
  const previousTmp = process.env.TMPDIR;
  const previousScratch = process.env.SCRATCH;
  process.env.TMPDIR = root;
  delete process.env.SCRATCH;
  const first = new BrowserRunnerLifecycle(600_000, 5000, undefined, "caller");
  const second = new BrowserRunnerLifecycle(600_000, 5000, undefined, "caller");
  try {
    await Promise.all([first.init(root), second.init(root)]);
    expect(process.env.TMPDIR).toBe(root);
    await first.close();
    expect(process.env.TMPDIR).toBe(root);
    expect((await stat(root)).isDirectory()).toBe(true);
    await second.close();
    expect(process.env.TMPDIR).toBe(root);
    expect((await stat(root)).isDirectory()).toBe(true);
  } finally {
    await Promise.allSettled([first.close(), second.close()]);
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    if (previousScratch === undefined) delete process.env.SCRATCH;
    else process.env.SCRATCH = previousScratch;
    await rm(root, { recursive: true, force: true });
  }
});
