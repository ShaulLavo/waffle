import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeResult } from "../../testing/page-runner/result-file.js";
import { swiftShaderArgs } from "../gpu-browser-qualification.js";
import { expect, jest, setDefaultTimeout, spyOn, test } from "bun:test";
import { BrowserRunnerLifecycle, engines } from "../../testing/browser-runner-lifecycle.js";
import { PlaywrightDriver } from "../../testing/page-runner/playwright-driver.js";
import { LocalBrowserDriver } from "../../testing/page-runner/local-browser-driver.js";
import { fakePlaywrightPage } from "./fake-playwright-page.js";
import { SUBPROCESS_TEST_MS } from "../subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

test("browser temporary roots are siblings of host scratch under a CI supervisor", async () => {
  const root = "/home/runner/work/_temp/wb-123456";
  let requested: string | undefined;
  const init = spyOn(BrowserRunnerLifecycle.prototype, "init").mockImplementation(async (value) => {
    requested = value;
    throw new Error("Stopped at the owned allocation boundary");
  });
  const driver = new PlaywrightDriver("chromium", `${root}/w-pr-123456`);
  try {
    await expect(driver.start(AbortSignal.timeout(1000))).rejects.toThrow("allocation boundary");
    expect(requested).toBe(root);
  } finally {
    await driver.stop();
    init.mockRestore();
  }
});

for (const args of [undefined, swiftShaderArgs] as const) {
  test(`local driver forwards readonly launch args ${args ? "when supplied" : "only when supplied"}`, async () => {
    const root = "/work/tmp/gpu-async-driver";
    const init = spyOn(BrowserRunnerLifecycle.prototype, "init").mockImplementation(async function (
      this: BrowserRunnerLifecycle,
    ) {
      this.scratch = root;
    });
    const directory = spyOn(BrowserRunnerLifecycle.prototype, "directory").mockResolvedValue(
      `${root}/p-profile`,
    );
    const persistent = spyOn(BrowserRunnerLifecycle.prototype, "persistent").mockRejectedValue(
      new Error("launch boundary"),
    );
    const driver = new PlaywrightDriver("chromium", `${root}/host`, args);
    try {
      await expect(driver.start(AbortSignal.timeout(1000))).rejects.toThrow("launch boundary");
      expect(persistent.mock.calls[0]).toEqual(
        args === undefined
          ? ["chromium", `${root}/p-profile`]
          : ["chromium", `${root}/p-profile`, args],
      );
    } finally {
      await driver.stop();
      persistent.mockRestore();
      directory.mockRestore();
      init.mockRestore();
    }
  });
}

test("GPU controls retain the exact stock SwiftShader flags and order", () => {
  expect(swiftShaderArgs).toEqual([
    "--enable-unsafe-webgpu",
    "--enable-features=Vulkan",
    "--use-vulkan=swiftshader",
    "--use-webgpu-adapter=swiftshader",
    "--use-angle=swiftshader",
    "--disable-vulkan-surface",
  ]);
});

test("embedded driver construction and repeated stop never acquire process interruption", async () => {
  const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  for (let index = 0; index < 5; index++) {
    const driver = new PlaywrightDriver("chromium", "/unused/host");
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
    await driver.stop();
    await driver.stop();
  }
  expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
});

function launchFixtureRoot(): Promise<string> {
  return mkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "w-pw-"));
}

test("Firefox startup can reject after teardown begins and still release its profile", async () => {
  const root = await launchFixtureRoot();
  const driver = new PlaywrightDriver("firefox", join(root, "host"));
  const entered = Promise.withResolvers<void>();
  const launch = Promise.withResolvers<never>();
  const launchError = Object.assign(
    new Error(
      "launchPersistentContext: Failed to launch firefox because executable doesn't exist at /missing",
    ),
    { log: [] },
  );
  const launcher = spyOn(engines.firefox, "launchPersistentContext").mockImplementation(() => {
    entered.resolve();
    return launch.promise;
  });
  const started = driver.start(new AbortController().signal).catch((error: unknown) => error);
  try {
    await Promise.race([entered.promise, started.then((error) => Promise.reject(error))]);
    jest.useFakeTimers();
    const stopping = driver.stop();
    await Promise.resolve();
    jest.advanceTimersByTime(5001);
    jest.useRealTimers();
    launch.reject(launchError);
    expect(await started).toBe(launchError);
    expect((await stopping).session.status).toBe("confirmed");
    expect(await readdir(root)).toEqual([]);
  } finally {
    jest.useRealTimers();
    launch.reject(launchError);
    await driver.stop();
    await started;
    launcher.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("a launch that never settles leaves its profile and reports unconfirmed cleanup", async () => {
  const root = await launchFixtureRoot();
  const driver = new PlaywrightDriver("firefox", join(root, "host"));
  const entered = Promise.withResolvers<string>();
  const launch = Promise.withResolvers<never>();
  const launcher = spyOn(engines.firefox, "launchPersistentContext").mockImplementation(
    (profile) => {
      entered.resolve(profile);
      return launch.promise;
    },
  );
  void driver.start(new AbortController().signal).catch(entered.reject);
  try {
    const marker = join(await entered.promise, "keep");
    await writeFile(marker, "owned");
    jest.useFakeTimers();
    const stopping = driver.stop();
    await Promise.resolve();
    jest.advanceTimersByTime(10_001);
    jest.useRealTimers();
    const result = await Promise.race([stopping, Bun.sleep(0).then(() => undefined)]);
    if (!result) throw new Error("Teardown is still waiting on the hung launch");
    expect(result.session.status).toBe("unconfirmed");
    expect(result.session.detail).toContain("resource creation did not settle during teardown");
    expect(await readFile(marker, "utf8")).toBe("owned");
  } finally {
    jest.useRealTimers();
    launch.reject(new Error("fault injection finished"));
    await driver.stop();
    launcher.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")(
  "a rejected macOS WebKit launch retains its profile after its process group exits",
  async () => {
    const root = await launchFixtureRoot();
    const driver = new PlaywrightDriver("webkit", join(root, "host"));
    const profile = Promise.withResolvers<string>();
    const child = Bun.spawn([process.execPath, "-e", ""], { detached: true });
    await child.exited;
    const error = Object.assign(new Error("WebKit startup failed"), {
      log: ["  - <launching> webkit", `  - <launched> pid=${child.pid}`],
    });
    const launcher = spyOn(engines.webkit, "launchPersistentContext").mockImplementation(
      async (path) => {
        await writeFile(join(path, "keep"), "owned");
        profile.resolve(path);
        throw error;
      },
    );
    try {
      await expect(driver.start(new AbortController().signal)).rejects.toBe(error);
      const result = await driver.stop();
      expect(result.session.status).toBe("unconfirmed");
      expect(result.session.detail).toContain("Cannot confirm webkit shutdown from process groups");
      expect(await readFile(join(await profile.promise, "keep"), "utf8")).toBe("owned");
    } finally {
      await driver.stop();
      launcher.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

function killFixture(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
    throw error;
  }
}

async function waitForFixtureReady(path: string, signal: AbortSignal): Promise<void> {
  while (!(await Bun.file(path).exists())) {
    signal.throwIfAborted();
    await Bun.sleep(10);
  }
}

test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "a timed-out Firefox launch retains its profile until the live child exits",
  async () => {
    const root = await launchFixtureRoot();
    const executablePath = join(root, "firefox.ts");
    const pidFile = join(root, "firefox.pid");
    const readyFile = join(root, "firefox.ready");
    const launchTimeout = 60_000;
    await writeFile(
      executablePath,
      `#!${process.execPath}
import { createReadStream, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
createReadStream("", { fd: 3, autoClose: false }).once("data", () => {
  writeFileSync(${JSON.stringify(readyFile)}, "ready");
});
process.stdout.write("Juggler listening to the pipe\\n");
setInterval(() => {}, 1000);
`,
      { mode: 0o700 },
    );
    const nativeLaunch = engines.firefox.launchPersistentContext.bind(engines.firefox);
    const launched = Promise.withResolvers<string>();
    const launcher = spyOn(engines.firefox, "launchPersistentContext").mockImplementation(
      (profile, options) => {
        launched.resolve(profile);
        return nativeLaunch(profile, { ...options, executablePath, timeout: launchTimeout });
      },
    );
    const driver = new PlaywrightDriver("firefox", join(root, "host"));
    const realKill = process.kill.bind(process);
    const readySignal = new AbortController();
    const nativeSetTimeout = globalThis.setTimeout;
    let expireLaunch: (() => void) | undefined;
    const clock = spyOn(globalThis, "setTimeout").mockImplementation(
      new Proxy(nativeSetTimeout, {
        apply(timer, receiver: unknown, args: unknown[]) {
          // Capture the launch watchdog while leaving the fixture's I/O on real timers.
          const [callback, delay] = args;
          if (
            typeof callback === "function" &&
            typeof delay === "number" &&
            delay > 30_000 &&
            delay <= launchTimeout
          )
            expireLaunch = () => Reflect.apply(callback, undefined, args.slice(2));
          return Reflect.apply(timer, receiver, args);
        },
      }),
    );
    let pid: number | undefined;
    let releaseSent = false;
    try {
      const starting = driver.start(new AbortController().signal);
      await Promise.race([
        waitForFixtureReady(
          readyFile,
          AbortSignal.any([readySignal.signal, AbortSignal.timeout(15_000)]),
        ),
        starting,
      ]);
      const expire = expireLaunch;
      if (!expire) throw new Error("Playwright did not arm the launch timeout");
      expireLaunch = undefined;
      expire();
      await expect(starting).rejects.toMatchObject({ name: "TimeoutError" });
      const profile = await launched.promise;
      const childPid = Number(await readFile(pidFile, "utf8"));
      pid = childPid;
      const observed = Promise.withResolvers<void>();
      const signal = spyOn(process, "kill").mockImplementation((target, name) => {
        const result = realKill(target, name);
        if (target === -childPid && name === 0) observed.resolve();
        return result;
      });
      try {
        const stopping = driver.stop();
        expect(
          await Promise.race([
            observed.promise.then(() => "process alive"),
            stopping.then(() => "cleanup returned"),
          ]),
        ).toBe("process alive");
        expect(await readdir(profile)).toBeArray();
        realKill(childPid, "SIGKILL");
        releaseSent = true;
        expect((await stopping).session.status).toBe("confirmed");
        expect((await readdir(root)).toSorted()).toEqual([
          "firefox.pid",
          "firefox.ready",
          "firefox.ts",
        ]);
      } finally {
        signal.mockRestore();
      }
    } finally {
      readySignal.abort();
      clock.mockRestore();
      expireLaunch?.();
      const childPid = pid ?? Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (childPid > 1 && !releaseSent) killFixture(childPid);
      await driver.stop();
      launcher.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

for (const outcome of ["fulfill", "reject"] as const) {
  test(`raw evaluation survives its bounded timeout and context close until late ${outcome}`, async () => {
    const raw = Promise.withResolvers<unknown>();
    let evaluations = 0;
    const driver = new LocalBrowserDriver("chromium", "/unused/key-control", undefined, {
      page: fakePlaywrightPage({
        evaluate() {
          evaluations++;
          return raw.promise;
        },
      }),
    });
    const close = spyOn(BrowserRunnerLifecycle.prototype, "close").mockResolvedValue();
    let stopped = false;
    try {
      await expect(
        driver.script("return true;", new AbortController().signal),
      ).rejects.toMatchObject({ name: "WebDriverError", code: "script timeout" });
      expect(driver.uncertain).toBe(true);
      const stopping = driver.stop();
      void stopping.then(() => {
        stopped = true;
      });
      await Bun.sleep(10);
      expect(close).toHaveBeenCalledTimes(1);
      expect(stopped).toBe(false);
      if (outcome === "fulfill") raw.resolve(true);
      else raw.reject(new Error("late raw rejection"));
      expect((await stopping).session.status).toBe("confirmed");
      expect(stopped).toBe(true);
      expect(evaluations).toBe(1);
      expect(driver.stop()).toBe(stopping);
    } finally {
      raw.resolve(null);
      await driver.stop();
      close.mockRestore();
    }
  }, 8000);
}

test("observer failure does not skip the existing browser owner's containment", async () => {
  const driver = new LocalBrowserDriver("chromium", "/unused/observer-control", undefined, {
    observations: new Map([["owned", { stop: () => Promise.reject(new Error("observer lost")) }]]),
  });
  const closed = spyOn(BrowserRunnerLifecycle.prototype, "close").mockResolvedValue();
  try {
    const result = await driver.stop();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(result.session.status).toBe("unconfirmed");
    expect(result.session.detail).toContain("observer lost");
  } finally {
    await driver.stop();
    closed.mockRestore();
  }
});

test("driver cleanup and final result file preserve every nested close error", async () => {
  const root = await mkdtemp(join(tmpdir(), "waffle-error-json-"));
  const leaf = new Error("Firefox transport closed");
  const child = new Error("context close failed", { cause: leaf });
  const nested = new AggregateError([child], "nested close", { cause: new Error("nested cause") });
  const failure = new AggregateError([nested, new Error("browser close failed")], "cleanup failed");
  const close = spyOn(BrowserRunnerLifecycle.prototype, "close").mockRejectedValue(failure);
  try {
    const driver = new PlaywrightDriver("firefox", root);
    const cleanup = await driver.stop();
    expect(cleanup.session.status).toBe("unconfirmed");
    expect(cleanup.launcher).toEqual(cleanup.session);
    expect(close).toHaveBeenCalledTimes(1);
    const tree: unknown = JSON.parse(cleanup.session.detail.split("; browser root ")[0]!);
    expect(tree).toMatchObject({
      errors: [
        {
          message: "nested close",
          cause: { message: "nested cause" },
          errors: [
            {
              message: child.message,
              stack: child.stack,
              cause: {
                name: leaf.name,
                message: leaf.message,
                stack: leaf.stack,
              },
            },
          ],
        },
        { message: "browser close failed" },
      ],
    });
    const path = join(root, "result.json");
    await writeResult(path, { cleanup, failure });
    expect(await Bun.file(path).json()).toEqual({ cleanup, failure: tree });
    expect(await readdir(root)).toEqual(["result.json"]);
  } finally {
    close.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["confirmed", "failed"])(
  "every observation failure survives the final JSON when lifecycle closure is %s",
  async (outcome) => {
    const root = await mkdtemp(join(tmpdir(), "waffle-error-json-"));
    const first = new Error("first observer", { cause: new Error("first cause") });
    const second = new AggregateError(
      [new Error("second child", { cause: new Error("second cause") })],
      "second observer",
    );
    const lifecycle = new AggregateError(
      [new Error("context close", { cause: new Error("transport close") })],
      "lifecycle failed",
      { cause: new Error("lifecycle cause") },
    );
    const close = spyOn(BrowserRunnerLifecycle.prototype, "close").mockImplementation(() =>
      outcome === "failed" ? Promise.reject(lifecycle) : Promise.resolve(),
    );
    const stopped: string[] = [];
    const observations = new Map<string, { stop(): Promise<void> }>([
      [
        "first",
        {
          stop: () => {
            stopped.push("first");
            return Promise.reject(first);
          },
        },
      ],
      [
        "second",
        {
          stop: () => {
            stopped.push("second");
            return Promise.reject(second);
          },
        },
      ],
      [
        "successful",
        {
          stop: () => {
            stopped.push("successful");
            return Promise.resolve();
          },
        },
      ],
    ]);
    const driver = new LocalBrowserDriver("firefox", root, undefined, { observations });
    try {
      const stopping = driver.stop();
      expect(driver.stop()).toBe(stopping);
      const cleanup = await stopping;
      expect(stopped).toEqual(["first", "second", "successful"]);
      expect(close).toHaveBeenCalledTimes(1);
      expect(cleanup.session.status).toBe("unconfirmed");
      expect(cleanup.launcher).toEqual(cleanup.session);
      const errors: unknown[] = [
        { message: "first observer", cause: { message: "first cause" } },
        {
          message: "second observer",
          errors: [{ message: "second child", cause: { message: "second cause" } }],
        },
      ];
      if (outcome === "failed")
        errors.push({
          message: "lifecycle failed",
          cause: { message: "lifecycle cause" },
          errors: [{ message: "context close", cause: { message: "transport close" } }],
        });
      const tree: unknown = JSON.parse(cleanup.session.detail.split("; browser root ")[0]!);
      expect(tree).toMatchObject({ name: "AggregateError", errors });
      const path = join(root, "result.json");
      // Match suite-host's final structured clone before writing the JSON result.
      await writeResult(path, structuredClone({ cleanup }));
      expect(await Bun.file(path).json()).toEqual({ cleanup });
    } finally {
      close.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

for (const late of [false, true]) {
  test(`a short owner deadline ${late ? "still times out after" : "does not race"} the probe bound`, async () => {
    const raw = Promise.withResolvers<unknown>();
    const driver = new LocalBrowserDriver("chromium", "/unused/owner-deadline", undefined, {
      page: fakePlaywrightPage({ evaluate: () => raw.promise }),
    });
    try {
      const pending = driver.script(
        "return true;",
        new AbortController().signal,
        performance.now() + 20,
      );
      if (!late) {
        await Bun.sleep(40);
        raw.resolve(JSON.stringify({ value: true }));
        expect(await pending).toBe(true);
        expect(driver.uncertain).toBe(false);
        return;
      }
      await expect(pending).rejects.toMatchObject({
        name: "WebDriverError",
        code: "script timeout",
      });
      expect(driver.uncertain).toBe(true);
    } finally {
      raw.resolve(null);
    }
  }, 10_000);
}

/** Runs the driver's page function in this process, standing in for the page's main world. */
function localPage(answers: unknown[]) {
  return fakePlaywrightPage({
    async evaluate(pageFunction: (script: string) => unknown, script: string) {
      const answer = await pageFunction(script);
      answers.push(answer);
      return answer;
    },
  });
}

test("script answers cross Playwright as one JSON string with WebDriver value semantics", async () => {
  const answers: unknown[] = [];
  const driver = new LocalBrowserDriver("chromium", "/unused/script-transport", undefined, {
    page: localPage(answers),
  });
  const signal = new AbortController().signal;
  expect(
    await driver.script(
      "return Promise.resolve({kept: 1, dropped: undefined, nan: NaN, list: [undefined, 2]});",
      signal,
    ),
  ).toEqual({ kept: 1, nan: null, list: [null, 2] });
  expect(await driver.script("const unused = 1;", signal)).toBeUndefined();
  const large = await driver.script("return Array.from({length:196608},(_,i)=>i%251);", signal);
  expect(Array.isArray(large) && large.length === 196608 && large[196607] === 196607 % 251).toBe(
    true,
  );
  expect(answers.every((answer) => typeof answer === "string")).toBe(true);
  expect(driver.uncertain).toBe(false);
});

test.each([
  ["oversized", "return 'x'.repeat(4 * 1024 * 1024);", /exceeds 4 MiB/],
  ["cyclic", "const value = {}; value.self = value; return value;", /cyclic|circular/i],
])("a %s script answer fails and marks the driver uncertain", async (_, source, message) => {
  const driver = new LocalBrowserDriver("chromium", "/unused/script-transport", undefined, {
    page: localPage([]),
  });
  await expect(driver.script(source, new AbortController().signal)).rejects.toThrow(message);
  expect(driver.uncertain).toBe(true);
});

test("a supplied page is the started root window: stop without start closes exactly that page", async () => {
  let closes = 0;
  const driver = new LocalBrowserDriver("chromium", "/unused/supplied", undefined, {
    page: fakePlaywrightPage({
      isClosed: () => closes > 0,
      close: async () => {
        closes++;
      },
    }),
  });
  expect(await driver.handles(new AbortController().signal)).toEqual(["root"]);
  const cleanup = await driver.stop();
  expect(closes).toBe(1);
  expect(cleanup.session).toEqual({ status: "confirmed", detail: "Supplied page closed" });
  expect(driver.stop()).toBe(driver.stop());
});

test("a supplied page that fails to close leaves cleanup unconfirmed", async () => {
  const driver = new LocalBrowserDriver("chromium", "/unused/supplied", undefined, {
    page: fakePlaywrightPage({
      close: () => Promise.reject(new Error("supplied page close lost")),
    }),
  });
  const cleanup = await driver.stop();
  expect(cleanup.session.status).toBe("unconfirmed");
  expect(cleanup.session.detail).toContain("supplied page close lost");
});

test("start refuses after a supplied page and launches nothing", async () => {
  const init = spyOn(BrowserRunnerLifecycle.prototype, "init");
  let closes = 0;
  const driver = new LocalBrowserDriver("chromium", "/unused/supplied", undefined, {
    page: fakePlaywrightPage({
      close: async () => {
        closes++;
      },
    }),
  });
  try {
    await expect(driver.start(new AbortController().signal)).rejects.toThrow(
      "The driver already owns a supplied page",
    );
    expect(init).not.toHaveBeenCalled();
    expect((await driver.stop()).session.status).toBe("confirmed");
    expect(closes).toBe(1);
  } finally {
    init.mockRestore();
  }
});

test("a supplied page that fails to close after a script probe timeout reports cleanup without draining its evaluation", async () => {
  const raw = Promise.withResolvers<unknown>();
  const driver = new LocalBrowserDriver("chromium", "/unused/supplied", undefined, {
    page: fakePlaywrightPage({
      evaluate: () => raw.promise,
      close: () => Promise.reject(new Error("supplied page close lost")),
    }),
  });
  try {
    await expect(driver.script("return true;", new AbortController().signal)).rejects.toMatchObject(
      { name: "WebDriverError", code: "script timeout" },
    );
    const cleanup = await driver.stop();
    expect(cleanup.session.status).toBe("unconfirmed");
    expect(cleanup.session.detail).toContain("supplied page close lost");
  } finally {
    raw.resolve(null);
  }
}, 10_000);
