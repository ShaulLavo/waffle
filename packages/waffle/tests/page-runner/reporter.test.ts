import { expect, test, setDefaultTimeout } from "bun:test";
import { join } from "node:path";
import { Reporter } from "../../testing/page-runner/reporter.js";
import { heartbeatBudgetMs, record } from "../../testing/page-runner/protocol.js";
import { SUBPROCESS_TEST_MS } from "../subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);
/** Hang cap, not a speed check: the fixture is a fresh Bun process. */
const fixtureCapMs = 30_000;
/** Builds a Reporter with `page` as `window` for its construction only, the one place it reads it. */
function pageReporter(page: object, ...args: ConstructorParameters<typeof Reporter>): Reporter {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: page });
  try {
    return new Reporter(...args);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
}
function reporterFor(...args: ConstructorParameters<typeof Reporter>): Reporter {
  return pageReporter({}, ...args);
}
function acknowledge(init: RequestInit): Response {
  const body: unknown = JSON.parse(String(init.body));
  if (!record(body)) throw new Error("Missing report");
  return Response.json({ ackedThrough: body.seq });
}
test("suite page reporter waits for control replies as long as the host heartbeat budget", async () => {
  expect(reporterFor("r").heartbeatMs).toBe(heartbeatBudgetMs);
  const configured = { __suiteConfiguration: { run: "r", heartbeatMs: 1800 } };
  expect(pageReporter(configured, "r").heartbeatMs).toBe(1800);
});
test("reporter outbox has a fixed bound and overflow remains sticky after draining", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reporter = reporterFor("r", async (_url, init) => {
    await gate;
    return acknowledge(init);
  });
  const pending = Array.from({ length: 64 }, () =>
    reporter.send({ kind: "error", message: "queued" }),
  );
  await expect(reporter.send({ kind: "error", message: "overflow" })).rejects.toThrow("capacity");
  expect(reporter.observation.pending).toBe(64);
  release();
  await Promise.all(pending);
  expect(reporter.observation.failure).toContain("capacity");
  expect(reporter.observation.pending).toBe(0);
});
test("reporter retries identical sequence and body after lost acknowledgement", async () => {
  const bodies: string[] = [];
  const reporter = reporterFor(
    "r",
    async (_url, init) => {
      bodies.push(String(init.body));
      if (bodies.length === 1) throw new Error("Acknowledgement lost after acceptance");
      return acknowledge(init);
    },
    500,
  );
  await reporter.send({ kind: "doc-complete" });
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toBe(bodies[1]);
  expect(reporter.observation.ackedThrough).toBe(0);
});
test("heartbeat is independent of a blocked report and permits only one request in flight", async () => {
  let release!: () => void,
    beats = 0,
    reports = 0;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reporter = reporterFor("r", async (url, init) => {
    if (url === "/heartbeat") beats++;
    else reports++;
    await gate;
    return url === "/heartbeat" ? Response.json({ kind: "live", retire: true }) : acknowledge(init);
  });
  const pending = reporter.send({ kind: "doc-complete" });
  reporter.startHeartbeat(2);
  try {
    await Bun.sleep(25);
    expect(reports).toBe(1);
    expect(beats).toBe(1);
  } finally {
    reporter.stop();
    release();
    await pending;
  }
});

async function intrinsicsFixtureRetires(): Promise<void> {
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "reporter-intrinsics-fixture.ts")],
    {
      stdout: "pipe",
      stderr: "pipe",
      timeout: fixtureCapMs,
    },
  );
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect({ exit, stdout, stderr }).toEqual({ exit: 0, stdout: "retired 3 0\n", stderr: "" });
}
// Patching the intrinsics would leak into every reporter built meanwhile, so the check runs alone.
// The test outlives the child's cap, so the cap reaps a stalled child before Bun abandons the test.
test(
  "report retry and retirement use pre-fixture dependencies while instrumentation remains active",
  intrinsicsFixtureRetires,
  fixtureCapMs * 2,
);
test("ordinary retirement stops on collector cancellation and rejects old boolean commands", async () => {
  for (const command of [{ kind: "cancelled" }, true]) {
    let polls = 0;
    const reporter = reporterFor("run", async () => {
      if (++polls > 1) throw new Error("Unexpected replacement retirement poll");
      return Response.json(command);
    });
    await expect(reporter.readyForRetirement()).rejects.toThrow();
    expect(reporter.signal.aborted).toBe(true);
    await expect(reporter.readyForRetirement()).rejects.toThrow();
    expect(polls).toBe(1);
  }
});
test("heartbeat holds one physical parse after abort and reports one sticky failure scalar", async () => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let beats = 0;
  const failures: unknown[] = [];
  const reporter = reporterFor("run", async (_url, init) => {
    beats++;
    const body: unknown = JSON.parse(String(init.body));
    if (record(body)) failures.push(body.failure);
    const response = Response.json({ kind: "cancelled" });
    const read = response.text.bind(response);
    response.text = async () => {
      entered.resolve();
      await gate.promise;
      return read();
    };
    return response;
  });
  reporter.closeAdmission("capacity", "Reporter outbox capacity exceeded");
  reporter.startHeartbeat(2);
  try {
    await entered.promise;
    reporter.cancelDelivery("abort does not settle parse");
    await Bun.sleep(15);
    expect(beats).toBe(1);
    expect(failures).toEqual(["capacity"]);
  } finally {
    reporter.stop();
    gate.resolve();
    await Bun.sleep(0);
  }
});

type HeartbeatPhase = "fetch" | "parse";
/** Answers a heartbeat, holding `phase` until `release` settles and signalling `entered` first. */
async function heldHeartbeat(
  phase: HeartbeatPhase,
  entered: PromiseWithResolvers<void>,
  release: Promise<void>,
): Promise<Response> {
  if (phase === "fetch") {
    entered.resolve();
    await release;
    return Response.json({ kind: "live", retire: false });
  }
  const response = Response.json({ kind: "live", retire: false });
  const read = response.text.bind(response);
  response.text = async () => {
    entered.resolve();
    await release;
    return read();
  };
  return response;
}
async function stopJoinsHeartbeat(phase: HeartbeatPhase): Promise<void> {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const reporter = reporterFor("run", () => heldHeartbeat(phase, entered, release.promise));
  reporter.startHeartbeat(1);
  let stopped = false;
  try {
    await entered.promise;
    reporter.cancelDelivery("CPU cancellation");
    const stopping = Promise.resolve(reporter.stop()).then(() => {
      stopped = true;
    });
    await Bun.sleep(0);
    expect(stopped).toBe(false);
    release.resolve();
    await stopping;
    expect(stopped).toBe(true);
  } finally {
    release.resolve();
    await reporter.stop();
  }
}
for (const phase of ["fetch", "parse"] as const)
  test(`reporter stop joins physical heartbeat ${phase} after cancellation`, () =>
    stopJoinsHeartbeat(phase));
