import { expect, mock, setDefaultTimeout, test } from "bun:test";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Browser, BrowserContext, Page } from "playwright";
import { BrowserRunnerLifecycle } from "../testing/browser-runner-lifecycle.ts";
import { forwardBrowserLog } from "../testing/browser-log.ts";
import { browserNavigationTimeoutMs } from "../testing/browser-timeouts.ts";
import {
  NavigationDiagnostics,
  navigationServerError,
  runStoragePage,
  storageNavigationResponse,
  type NavigationServerEvent,
} from "../testing/storage-navigation-diagnostics.ts";
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";
import { hostileErrorField } from "./fixtures/hostile-error.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

test("navigation capture stays bounded and labels construction without claiming delivery", () => {
  const diagnostics = new NavigationDiagnostics();
  for (let index = 0; index < 97; index++) diagnostics.record(`event ${index}`);
  diagnostics.record("third\ncontinued");

  const report = diagnostics.report("webkit opfs: labelled case");

  expect(report).toContain("Navigation diagnostics for webkit opfs: labelled case");
  expect(report).not.toContain("event 0");
  expect(report).toContain("event 96");
  expect(report).toContain("third continued");
  expect(report).toContain("2 earlier event(s) dropped");
  expect(report).toContain(
    "response-constructed is local only; wire delivery and native cancellation reason remain unknown",
  );
});

test("a case keeps the newest browser log bytes and reports them after its events", () => {
  const diagnostics = new NavigationDiagnostics();
  expect(diagnostics.report("webkit indexeddb: quiet case")).not.toContain("Browser log");
  diagnostics.record("case start");
  diagnostics.browserLog("pw:browser [pid=7][err] \x1b[33mFIRST\x1b[0m");
  const payload = "x".repeat(1024);
  for (let index = 0; index < 70; index++)
    diagnostics.browserLog(`pw:browser [pid=7][err] ${payload}`);
  diagnostics.browserLog("pw:browser [pid=7][err] WebProcess CRASHED");
  diagnostics.browserLog("pw:browser [pid=7] <process did exit: exitCode=null, signal=SIGKILL>");

  const report = diagnostics.report("webkit indexeddb: labelled case");

  expect(report).not.toContain("FIRST");
  expect(report).toMatch(/\n\d+ earlier browser log line\(s\) dropped\n/);
  expect(report).toContain("[pid=7][err] WebProcess CRASHED");
  expect(report).toContain("<process did exit: exitCode=null, signal=SIGKILL>");
  expect(report).not.toContain("\x1b[");
  expect(report.indexOf("case start")).toBeLessThan(report.indexOf("Browser log (pw:browser)"));
  const kept = report.slice(report.indexOf("Browser log (pw:browser)"));
  expect(Buffer.byteLength(kept)).toBeLessThan(66 * 1024);
});

/** The browser log lines a report keeps, with the newline that joins each. */
function keptBrowserBytes(report: string): number {
  const lines = report.slice(report.indexOf("Browser log (pw:browser)")).split("\n").slice(1);
  return lines
    .filter((line) => !/^\d+ earlier browser log line\(s\) dropped$/.test(line))
    .reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);
}

test("the browser log keeps at most its cap of stored bytes, however many lines arrive", () => {
  const diagnostics = new NavigationDiagnostics();
  const payload = "y".repeat(1000);
  for (let index = 0; index < 500; index++)
    diagnostics.browserLog(`pw:browser [pid=7][err] ${index} ${payload}`);
  const kept = keptBrowserBytes(diagnostics.report("webkit indexeddb: chatty case"));
  expect(kept).toBeLessThanOrEqual(64 * 1024);
  // Eviction counts what it stored: it never frees more than it removes.
  expect(kept).toBeGreaterThan(62 * 1024);
});

test("a single browser log line longer than the cap keeps its newest bytes", () => {
  const diagnostics = new NavigationDiagnostics();
  diagnostics.browserLog("pw:browser [pid=7][err] EARLIER");
  // Multi-byte characters, so the cut must land on a character boundary.
  diagnostics.browserLog(`pw:browser [pid=7][err] HEAD ${"é€".repeat(30_000)} TAIL`);
  const report = diagnostics.report("webkit indexeddb: huge line");
  expect(report).not.toContain("EARLIER");
  expect(report).not.toContain("HEAD");
  expect(report).toContain(" TAIL");
  expect(report).toContain("[cut] ");
  expect(report).not.toContain("\uFFFD");
  expect(keptBrowserBytes(report)).toBeLessThanOrEqual(64 * 1024);
});

test("the browser log forwarder hands Playwright's pw:browser lines to its sink until restored", () => {
  const { debug } = createRequire(import.meta.resolve("playwright"))(
    "playwright-core/lib/utilsBundle",
  ) as {
    debug: (namespace: string) => ((message: string) => void) & { useColors: boolean };
  };
  const lines: string[] = [];
  const restore = forwardBrowserLog((line) => lines.push(line));
  try {
    const browser = debug("pw:browser");
    browser("[pid=7][err] FORWARDED_COLOR_DEFAULT");
    // Exercise both colorized (TTY / DEBUG_COLORS=1) and plain formatting on every run.
    browser.useColors = !browser.useColors;
    browser("[pid=7][err] FORWARDED_COLOR_TOGGLED");
    debug("pw:protocol")("NOT_BROWSER");
  } finally {
    restore();
  }
  debug("pw:browser")("[pid=7][err] AFTER_RESTORE");

  const plain = lines.map(stripVTControlCharacters);
  expect(
    plain.some((line) => line.includes("pw:browser [pid=7][err] FORWARDED_COLOR_DEFAULT")),
  ).toBe(true);
  expect(
    plain.some((line) => line.includes("pw:browser [pid=7][err] FORWARDED_COLOR_TOGGLED")),
  ).toBe(true);
  expect(plain.some((line) => line.includes("NOT_BROWSER"))).toBe(false);
  expect(plain.some((line) => line.includes("AFTER_RESTORE"))).toBe(false);
});

function navigationFixture() {
  type NavigationPage = Parameters<typeof runStoragePage>[0]["page"];
  const page = {
    context: () => ({ browser: () => null }),
    route: mock<Page["route"]>(),
    unroute: mock<Page["unroute"]>().mockResolvedValue(),
    on: mock<(event: string, listener: (...args: never[]) => void) => Page>(),
    off: mock<(event: string, listener: (...args: never[]) => void) => Page>(),
    mainFrame: mock<NavigationPage["mainFrame"]>(),
    goto: mock<Page["goto"]>().mockResolvedValue(null),
  };
  const context = {
    on: mock<(event: string, listener: (...args: never[]) => void) => BrowserContext>(),
    off: mock<(event: string, listener: (...args: never[]) => void) => BrowserContext>(),
  };
  const browser = {
    on: mock<(event: string, listener: (...args: never[]) => void) => Browser>(),
    off: mock<(event: string, listener: (...args: never[]) => void) => Browser>(),
  };
  return { page, context, browser };
}

function expectListenersRemoved({ page, context, browser }: ReturnType<typeof navigationFixture>) {
  expect(page.on.mock.calls.map(([event]) => event)).toEqual([
    "request",
    "response",
    "requestfailed",
    "requestfinished",
    "framenavigated",
    "load",
    "domcontentloaded",
    "crash",
    "close",
    "pageerror",
  ]);
  expect(page.off.mock.calls).toEqual(page.on.mock.calls);
  expect(context.on.mock.calls.map(([event]) => event)).toEqual(["close"]);
  expect(context.off.mock.calls).toEqual(context.on.mock.calls);
  expect(browser.on.mock.calls.map(([event]) => event)).toEqual(["disconnected"]);
  expect(browser.off.mock.calls).toEqual(browser.on.mock.calls);
}

async function rejectionOf(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
  } catch (error) {
    return error;
  }
  throw new Error("Expected operation to reject");
}

async function navigateWithThrowingReporter(
  fixture: ReturnType<typeof navigationFixture>,
  cleanup: () => void,
): Promise<void> {
  try {
    await runStoragePage({
      diagnostics: new NavigationDiagnostics(),
      page: fixture.page,
      context: fixture.context,
      browser: fixture.browser,
      target: "http://127.0.0.1:33049/",
      caseName: "webkit opfs: labelled case",
      run: async () => {},
      report() {
        throw new Error("diagnostic reporter failure");
      },
    });
  } finally {
    cleanup();
  }
}

function emitPageCallback(
  fixture: ReturnType<typeof navigationFixture>,
  event: string,
  argument: unknown,
): void {
  const registration = fixture.page.on.mock.calls.find(([name]) => name === event);
  expect(registration).toBeDefined();
  if (!registration) return;
  // A removed listener hears nothing, as on a real page.
  const removed = fixture.page.off.mock.calls.some(
    ([name, listener]) => name === event && listener === registration[1],
  );
  if (removed) return;
  Reflect.apply(registration[1], fixture.page, [argument]);
}

const navigationRejections: unknown[] = [
  new Error("original navigation failure"),
  0,
  false,
  null,
  undefined,
  "",
];
for (const [index, original] of navigationRejections.entries())
  test(`throwing reporter preserves original rejection and cleanup ${index}`, async () => {
    const fixture = navigationFixture();
    fixture.page.goto.mockImplementation(() => Promise.reject(original));
    const cleanup = mock<() => void>();

    const rejection = await rejectionOf(navigateWithThrowingReporter(fixture, cleanup));

    expect(rejection).toBe(original);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expectListenersRemoved(fixture);
  });

test("failed navigation dumps its capture before unregistering every listener", async () => {
  const fixture = navigationFixture();
  const navigationError = new Error("labelled navigation failure");
  fixture.page.goto.mockRejectedValue(navigationError);
  const report = mock<(diagnostic: string) => void>(() => {
    expect(fixture.page.off).not.toHaveBeenCalled();
    expect(fixture.context.off).not.toHaveBeenCalled();
    expect(fixture.browser.off).not.toHaveBeenCalled();
  });
  const diagnostics = new NavigationDiagnostics();
  diagnostics.record("before navigation");

  await expect(
    runStoragePage({
      diagnostics,
      page: fixture.page,
      context: fixture.context,
      browser: fixture.browser,
      target: "http://127.0.0.1:33049/",
      caseName: "webkit opfs: labelled case",
      run: async () => {},
      report,
    }),
  ).rejects.toBe(navigationError);

  expect(report).toHaveBeenCalledTimes(1);
  expect(report.mock.calls[0]?.[0]).toContain("before navigation");
  expect(report.mock.calls[0]?.[0]).toContain("webkit opfs: labelled case");
  expectListenersRemoved(fixture);
});

test("successful navigation preserves the target and stays silent", async () => {
  const fixture = navigationFixture();
  const report = mock<(diagnostic: string) => void>();

  await runStoragePage({
    diagnostics: new NavigationDiagnostics(),
    page: fixture.page,
    context: fixture.context,
    browser: fixture.browser,
    target: "http://127.0.0.1:33049/",
    caseName: "webkit indexeddb: labelled case",
    run: async () => {},
    report,
  });

  expect(fixture.page.goto).toHaveBeenCalledWith("http://127.0.0.1:33049/", {
    timeout: browserNavigationTimeoutMs,
  });
  expect(report).not.toHaveBeenCalled();
  expectListenersRemoved(fixture);
});

test("a page that crashes under the case reports it before the listeners are removed", async () => {
  const fixture = navigationFixture();
  const closed = new Error("evaluate: Target page, context or browser has been closed");
  let removedBeforeReport: number | undefined;
  // The runner swallows reporter errors, so assert on what was captured, after it settles.
  const report = mock<(diagnostic: string) => void>(() => {
    removedBeforeReport = fixture.page.off.mock.calls.length;
  });

  await expect(
    runStoragePage({
      diagnostics: new NavigationDiagnostics(),
      page: fixture.page,
      context: fixture.context,
      browser: fixture.browser,
      target: "http://127.0.0.1:33049/",
      caseName: "webkit indexeddb: labelled case",
      report,
      run: async () => {
        emitPageCallback(fixture, "crash", undefined);
        throw closed;
      },
    }),
  ).rejects.toBe(closed);

  expect(report).toHaveBeenCalledTimes(1);
  expect(removedBeforeReport).toBe(0);
  const diagnostic = report.mock.calls[0]?.[0] ?? "";
  expect(diagnostic).toContain("case start");
  expect(diagnostic).toMatch(/page crash \(host free memory \d+ of \d+ MiB\)/);
  expect(diagnostic.indexOf("case start")).toBeLessThan(diagnostic.indexOf("page crash"));
  expectListenersRemoved(fixture);
});

test("request abort is recorded once without changing the constructed response", async () => {
  const controller = new AbortController();
  const request = new Request("http://127.0.0.1/", { signal: controller.signal });
  const events: NavigationServerEvent[] = [];

  const response = storageNavigationResponse(request, { "/": "ok" }, (event) => events.push(event));
  controller.abort();
  controller.abort();

  expect(response.status).toBe(200);
  expect(await response.text()).toBe("ok");
  expect(events).toEqual([
    { kind: "request", method: "GET", path: "/" },
    { kind: "response-constructed", path: "/", status: 200 },
    { kind: "request-aborted", path: "/" },
  ]);
});

const navigationResponseCases = [
  {
    path: "/module.wasm",
    body: new Blob(["wasm fixture"], { type: "application/wasm" }),
    status: 200,
    contentType: "application/wasm",
    text: "wasm fixture",
  },
  {
    path: "/data.bin",
    body: new Blob(["binary fixture"], { type: "application/octet-stream" }),
    status: 200,
    contentType: "application/octet-stream",
    text: "binary fixture",
  },
  {
    path: "/empty.js",
    body: new Blob(["empty JS"]),
    status: 200,
    contentType: "text/javascript",
    text: "empty JS",
  },
  {
    path: "/empty.wasm",
    body: new Blob(["empty WASM"]),
    status: 200,
    contentType: "text/html",
    text: "empty WASM",
  },
  {
    path: "/index.js",
    body: "export {}",
    status: 200,
    contentType: "text/javascript",
    text: "export {}",
  },
  {
    path: "/",
    body: "<!doctype html><title>Storage tests</title>",
    status: 200,
    contentType: "text/html",
    text: "<!doctype html><title>Storage tests</title>",
  },
  {
    path: "/missing",
    body: undefined,
    status: 404,
    contentType: "text/html",
    text: "Not found",
  },
];

for (const testCase of navigationResponseCases)
  test(`navigation response ${testCase.path} preserves its body, headers, and events`, async () => {
    const events: NavigationServerEvent[] = [];
    const routes = testCase.body === undefined ? {} : { [testCase.path]: testCase.body };

    const response = storageNavigationResponse(
      new Request(`http://127.0.0.1${testCase.path}`),
      routes,
      (event) => events.push(event),
    );

    expect(response.status).toBe(testCase.status);
    expect(response.headers.get("content-type")).toBe(testCase.contentType);
    expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    expect(response.headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe(testCase.text);
    expect(events).toEqual([
      { kind: "request", method: "GET", path: testCase.path },
      { kind: "response-constructed", path: testCase.path, status: testCase.status },
    ]);
  });

test("navigation response preserves a real Bun WASM build artifact MIME", async () => {
  const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "entry.ts")],
    target: "browser",
    plugins: [
      {
        name: "navigation-wasm-fixture",
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ path }) => ({
            path,
            namespace: "navigation-wasm-fixture",
          }));
          builder.onLoad({ filter: /entry\.ts$/, namespace: "navigation-wasm-fixture" }, () => ({
            contents: 'import url from "./module.wasm"; console.log(url);',
            loader: "ts",
          }));
          builder.onLoad({ filter: /module\.wasm$/, namespace: "navigation-wasm-fixture" }, () => ({
            contents: wasm,
            loader: "file",
          }));
        },
      },
    ],
  });
  expect(build.success).toBe(true);
  const artifact = build.outputs.find((output) => output.path.endsWith(".wasm"));
  expect(artifact).toBeDefined();
  if (!artifact) return;
  expect(artifact.type).toBe("application/wasm");
  expect(artifact instanceof Blob).toBe(false);
  const events: NavigationServerEvent[] = [];

  const response = storageNavigationResponse(
    new Request("http://127.0.0.1/module.wasm"),
    { "/module.wasm": artifact },
    (event) => events.push(event),
  );

  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/wasm");
  expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
  expect(response.headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(wasm);
  expect(events).toEqual([
    { kind: "request", method: "GET", path: "/module.wasm" },
    { kind: "response-constructed", path: "/module.wasm", status: 200 },
  ]);
});

test("real loopback preserves the root response and records only local server milestones", async () => {
  const interruptListeners = process.listenerCount("SIGINT");
  const terminateListeners = process.listenerCount("SIGTERM");
  const lifecycle = new BrowserRunnerLifecycle(60_000, 5);
  const events: NavigationServerEvent[] = [];
  try {
    const origin = lifecycle.serve(
      { "/": "<!doctype html><title>Storage tests</title>" },
      0,
      () => (event) => events.push(event),
    );

    const response = await fetch(origin);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    expect(response.headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe("text/html");
    expect(await response.text()).toBe("<!doctype html><title>Storage tests</title>");
    expect(events).toEqual([
      { kind: "request", method: "GET", path: "/" },
      { kind: "response-constructed", path: "/", status: 200 },
    ]);
  } finally {
    await lifecycle.close();
  }
  expect(process.listenerCount("SIGINT")).toBe(interruptListeners);
  expect(process.listenerCount("SIGTERM")).toBe(terminateListeners);
});

test("throwing request, response, and abort observers preserve the response", async () => {
  const controller = new AbortController();
  const request = new Request("http://127.0.0.1/", { signal: controller.signal });

  const response = storageNavigationResponse(request, { "/": "ok" }, () => {
    throw new Error("diagnostic observer failure");
  });
  controller.abort();

  expect(response.status).toBe(200);
  expect(await response.text()).toBe("ok");
});

for (const mode of ["acquire", "emit"])
  test(`real loopback survives throwing observer ${mode}`, async () => {
    const lifecycle = new BrowserRunnerLifecycle(60_000, 5);
    const getObserver = () => {
      if (mode === "acquire") throw new Error("diagnostic acquisition failure");
      return () => {
        throw new Error("diagnostic emission failure");
      };
    };
    try {
      const origin = lifecycle.serve({ "/": "ok" }, 0, getObserver);

      const response = await fetch(origin);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("ok");
    } finally {
      await lifecycle.close();
    }
  });

test("real route errors remain outside diagnostic guards", () => {
  const routes: Record<string, Blob | string> = {
    get "/"(): string {
      throw new TypeError("real route failure");
    },
  };

  expect(() =>
    storageNavigationResponse(new Request("http://127.0.0.1/"), routes, () => {
      throw new Error("diagnostic observer failure");
    }),
  ).toThrow("real route failure");
});

test("throwing error observers leave real route errors to Bun", () => {
  const script = `import { BrowserRunnerLifecycle } from ${JSON.stringify(resolve(import.meta.dir, "../testing/browser-runner-lifecycle.ts"))};
    const lifecycle = new BrowserRunnerLifecycle(60000, 5);
    const routes = { get "/fail"() { throw new TypeError("real route failure"); } };
    try {
      const origin = lifecycle.serve(routes, 0, () => () => { throw new Error("diagnostic observer failure"); });
      const response = await fetch(origin + "/fail");
      console.log(JSON.stringify({ status: response.status }));
    } finally {
      await lifecycle.close();
    }`;

  const result = Bun.spawnSync([process.execPath, "--eval", script], { timeout: CHILD_LIMIT_MS });

  expect(result.stdout.toString()).toBe('{"status":500}\n');
  expect(result.stderr.toString()).toContain("real route failure");
  expect(result.stderr.toString()).not.toContain("diagnostic observer failure");
});

test("registered page callbacks record fixed categories instead of sensitive text", async () => {
  const marker = "SensitiveCategoryProbe token=synthetic-test-token";
  const fixture = navigationFixture();
  const navigationError = new Error("original navigation failure");
  const synthetic = new Error("sensitive error message");
  synthetic.name = marker;
  fixture.page.goto.mockImplementation(async () => {
    emitPageCallback(fixture, "pageerror", synthetic);
    emitPageCallback(fixture, "requestfailed", {
      url: () => "http://127.0.0.1/",
      failure: () => ({ errorText: marker }),
    });
    throw navigationError;
  });
  let report = "";

  await expect(
    runStoragePage({
      diagnostics: new NavigationDiagnostics(),
      page: fixture.page,
      context: fixture.context,
      browser: fixture.browser,
      target: "http://127.0.0.1:33049/",
      caseName: "callback probe",
      run: async () => {},
      report: (text) => {
        report = text;
      },
    }),
  ).rejects.toBe(navigationError);

  expect(report).not.toContain(marker);
  expect(report).not.toContain("sensitive error message");
  expect(report).toContain("page pageerror Error");
  expect(report).toContain("page requestfailed / failed");
});

test("registered pageerror snapshots a mutable category once", async () => {
  const marker = "SyntheticSensitiveMarker";
  const fixture = navigationFixture();
  const navigationError = new Error("original navigation failure");
  const changing = new Error("sensitive error message");
  const throwing = new Error("sensitive error message");
  let changingReads = 0;
  let throwingReads = 0;
  hostileErrorField(changing, "name", {
    get() {
      return ++changingReads === 1 ? "TypeError" : marker;
    },
  });
  hostileErrorField(throwing, "name", {
    get() {
      throwingReads++;
      throw new Error("accessor failure");
    },
  });
  fixture.page.goto.mockImplementation(async () => {
    emitPageCallback(fixture, "pageerror", changing);
    emitPageCallback(fixture, "pageerror", throwing);
    throw navigationError;
  });
  let report = "";

  const rejection = await rejectionOf(
    runStoragePage({
      diagnostics: new NavigationDiagnostics(),
      page: fixture.page,
      context: fixture.context,
      browser: fixture.browser,
      target: "http://127.0.0.1:33049/",
      caseName: "accessor callback probe",
      run: async () => {},
      report: (text) => {
        report = text;
      },
    }),
  );

  expect(rejection).toBe(navigationError);
  expect(changingReads).toBe(1);
  expect(throwingReads).toBe(1);
  expect(report).not.toContain(marker);
  expect(report).toContain("page pageerror TypeError");
  expect(report).toContain("page pageerror Error");
  expectListenersRemoved(fixture);
});

test("server errors snapshot mutable categories and contain accessor failures", () => {
  const changing = new Error("secret message");
  const throwing = new Error("secret message");
  let changingReads = 0;
  let throwingReads = 0;
  hostileErrorField(changing, "name", {
    get() {
      return ++changingReads === 1 ? "TypeError" : "SyntheticSensitiveMarker";
    },
  });
  hostileErrorField(throwing, "name", {
    get() {
      throwingReads++;
      throw new Error("accessor failure");
    },
  });

  expect(navigationServerError(changing)).toEqual({ kind: "server-error", name: "TypeError" });
  expect(navigationServerError(throwing)).toEqual({ kind: "server-error", name: "Error" });
  expect(changingReads).toBe(1);
  expect(throwingReads).toBe(1);
});

test("server errors retain only their error category", () => {
  const synthetic = new TypeError("secret message");
  synthetic.name = "SensitiveCategoryProbe token=synthetic-test-token";
  expect(navigationServerError(synthetic)).toEqual({
    kind: "server-error",
    name: "Error",
  });
  expect(navigationServerError(new TypeError("secret message"))).toEqual({
    kind: "server-error",
    name: "TypeError",
  });
  expect(navigationServerError("secret message")).toEqual({
    kind: "server-error",
    name: "NonError",
  });
});
