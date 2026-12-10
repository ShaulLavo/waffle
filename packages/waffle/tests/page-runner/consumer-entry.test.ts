import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  runPageSuite,
  ownedDatabase,
  type SuiteAdapter,
  type RunOptions,
  type HostCase,
  type HostKey,
  type Driver,
  type DriverPressControl,
  type AssetHoldCallback,
  type HeldAssetRequest,
  type HostPeer,
  type HostVerdict,
  type SuiteCase,
} from "@waffle-os/runtime/testing/page-runner";
import {
  isHostedPage,
  type HostPageRun,
  type PageSuite,
} from "@waffle-os/runtime/testing/page-runner/page";
import { Collector, type CollectorPolicy } from "../../testing/page-runner/collector.js";
import { FakeDriver } from "./fake-driver.js";
import {
  processSuiteHost,
  runPageSuiteWith,
  serveCollector,
  type SuiteResult,
} from "../../testing/page-runner/suite-host.js";
import { SteppedHost } from "./stepped-host.js";
import type { Body } from "../../testing/page-runner/protocol.js";

const id = "consumer: default";
const policy: CollectorPolicy = {
  listIds: () => [id],
  requireResult: true,
  allocation: ownedDatabase("consumer"),
  check(_id, result) {
    if (result !== true) throw new Error("Wrong consumer result");
  },
};
function adapter(): SuiteAdapter<{ databaseName: string }> {
  return {
    suite: "consumer",
    policy,
    inventory: () => [
      {
        id,
        label: "default",
        request: (run) => ({ databaseName: `waffle-diskfs-consumer-${run}` }),
      },
    ],
    assets: async () => ({}),
    budgets: () => ({ hello: 2000, heartbeat: 2000, case: 3000, group: 4000, run: 10_000 }),
  };
}
async function fixture(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir(), "w1-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
/** A cleanup bound that prompt teardown never reaches, even on a loaded machine. */
const promptCleanupMs = 2000;
/** The cleanup bound for tests that hold a producer or driver stop open past it. */
const heldCleanupMs = 40;
function options(root: string, extra: Partial<RunOptions> = {}): RunOptions {
  return {
    scratchRoot: root,
    resultPath: join(root, "result.json"),
    cleanupTimeoutMs: promptCleanupMs,
    ...extra,
  };
}
function driver(): FakeDriver {
  return new FakeDriver("pass", { list: { ids: [id] }, result: true });
}
const root = resolve(import.meta.dir, "../..");
for (const [entry, target] of [
  ["consumer.ts", "bun"],
  ["consumer-page.ts", "browser"],
] as const) {
  test(`${entry} contains only test host dependencies`, async () => {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "../../testing/page-runner", entry)],
      target,
      metafile: true,
    });
    expect(built.success).toBe(true);
    if (!built.metafile) throw new Error("Missing consumer graph");
    const inputs = Object.keys(built.metafile.inputs);
    expect(
      inputs.filter((path) =>
        /playwright|network-relay|native-peer|browser-runner-lifecycle|storage-browser|host-storage-control|(?:^|\/)(index|runtime)\.ts$|\/(core|fs|proc|browser|network)\//.test(
          path,
        ),
      ),
    ).toEqual([]);
    if (target === "browser") expect(inputs.filter((path) => path.startsWith("node:"))).toEqual([]);
  });
}
for (const entry of ["index.ts", "runtime.ts", "browser/worker.ts"]) {
  test(`${entry} never includes test delivery code`, async () => {
    const built = await Bun.build({
      entrypoints: [join(root, entry)],
      target: "browser",
      metafile: true,
    });
    expect(built.success).toBe(true);
    if (!built.metafile) throw new Error("Missing runtime graph");
    expect(
      Object.keys(built.metafile.inputs).filter((path) => /\/tests(?:ing)?\//.test(path)),
    ).toEqual([]);
  });
}
test("page import and hosted accessor need no window", () => {
  expect(isHostedPage()).toBe(false);
});
for (const role of ["list", "case", "finish"] as const) {
  test(`exact database policy rejects unauthorized allocations during ${role} before ACK`, () => {
    const c = new Collector("r", [id], [id], policy);
    const state = c.expect(
      { id, role, caseIds: role === "case" ? [id] : [] },
      "t",
      "http://test/",
      "h",
    );
    let seq = 0;
    const send = (body: Body) => c.receive({ run: "r", doc: "d", seq: seq++, ...body });
    send({ kind: "hello", token: "t", group: id });
    if (role === "case") send({ kind: "case-start", caseId: id });
    const before = state.messages.length;
    expect(() =>
      send({
        kind: "allocation",
        entry: {
          kind: "indexeddb",
          name: role === "case" ? "waffle-diskfs-consumer-r-1" : "waffle-diskfs-consumer-r",
        },
      }),
    ).toThrow();
    expect(c.ledger).toEqual([]);
    expect(state.messages).toHaveLength(before);
  });
}
for (const entry of [
  { kind: "indexeddb", name: "waffle-diskfs-consumer-other" },
  { kind: "indexeddb", name: "waffle-diskfs-consumer-r-suffix" },
  { kind: "indexeddb", name: "waffle-diskfs-waffle-workspace" },
  { kind: "indexeddb", name: "consumer-r" },
  { kind: "opfs-directory", name: "waffle-diskfs-consumer-r" },
] as const) {
  test(`exact policy rejects ${entry.kind} ${entry.name}`, () => {
    expect(() => ownedDatabase("consumer")(entry, [id], "r")).toThrow();
  });
}
test("sequential exact-name reuse keeps one ledger entry", () => {
  const c = new Collector("r", [id], [id], policy);
  c.expect({ id, role: "case", caseIds: [id] }, "t", "http://test/", "h");
  const bodies: Body[] = [
    { kind: "hello", token: "t", group: id },
    { kind: "case-start", caseId: id },
  ];
  const allocations = Array.from({ length: 2 }, (): Body => ({
    kind: "allocation",
    entry: { kind: "indexeddb", name: "waffle-diskfs-consumer-r" },
  }));
  bodies
    .concat(allocations)
    .forEach((body, seq) => c.receive({ run: "r", doc: "d", seq, ...body }));
  expect(c.ledger).toEqual([{ kind: "indexeddb", name: "waffle-diskfs-consumer-r" }]);
});
for (const startedAt of [NaN, Infinity, -Infinity, performance.now() + 1e9]) {
  test(`rejects invalid monotonic start ${startedAt}`, () =>
    fixture(async (root) => {
      let calls = 0;
      await expect(
        runPageSuite(
          adapter(),
          () => {
            calls++;
            return driver();
          },
          options(root, { startedAt }),
        ),
      ).rejects.toThrow("monotonic");
      expect(calls).toBe(0);
      expect(await readdir(root)).toEqual([]);
    }));
}
for (const port of [0, 80, 65536, NaN, 4186.5]) {
  test(`rejects invalid explicit port ${port} before preparation`, () =>
    fixture(async (root) => {
      const a = adapter();
      a.assets = () => {
        throw new Error("Unexpected producer");
      };
      await expect(runPageSuite(a, driver, options(root, { port }))).rejects.toThrow("port");
      expect(await readdir(root)).toEqual([]);
    }));
}
test("occupied explicit port never starts producer or driver", () =>
  fixture(async (root) => {
    const occupied = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("foreign"),
    });
    let produced = 0,
      allocated = 0;
    const a = adapter();
    a.assets = async () => {
      produced++;
      return {};
    };
    try {
      const result = await runPageSuite(
        a,
        () => {
          allocated++;
          return driver();
        },
        options(root, { port: occupied.port }),
      );
      expect(result.exit).toBe(2);
      expect([produced, allocated]).toEqual([0, 0]);
      expect(await (await fetch(`http://127.0.0.1:${occupied.port}`)).text()).toBe("foreign");
    } finally {
      await occupied.stop(true);
    }
  }));
test("later exact bind conflict fails without port fallback", () =>
  fixture(async (root) => {
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = probe.port;
    probe.stop(true);
    let occupied: ReturnType<typeof Bun.serve> | undefined;
    const a = adapter();
    a.assets = async () => {
      occupied = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("foreign") });
      return {};
    };
    try {
      const result = await runPageSuite(
        a,
        () => {
          throw new Error("Unexpected driver");
        },
        options(root, { port }),
      );
      expect(result.exit).toBe(2);
      expect(result.cleanup.server.status).toBe("not-created");
    } finally {
      await occupied?.stop(true);
    }
  }));
test("omitted port retains the storage environment binding", async () => {
  const previous = process.env.STORAGE_TEST_PORT;
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  process.env.STORAGE_TEST_PORT = String(port);
  const f = serveCollector(new Collector("r", [], [], policy), {});
  try {
    expect(f.server.port).toBe(port);
  } finally {
    await f.server.stop(true);
    if (previous === undefined) delete process.env.STORAGE_TEST_PORT;
    else process.env.STORAGE_TEST_PORT = previous;
  }
});
test("expired entry calls no producer or driver", () =>
  fixture(async (root) => {
    const a = adapter();
    let produced = 0,
      allocated = 0;
    a.assets = async () => {
      produced++;
      return {};
    };
    const result = await runPageSuite(
      a,
      () => {
        allocated++;
        return driver();
      },
      options(root, { startedAt: performance.now() - 120_001 }),
    );
    expect(result.exit).toBe(2);
    expect(result.failures.some((f) => f.category === "run-timeout")).toBe(true);
    expect([produced, allocated]).toEqual([0, 0]);
    expect(result.documents).toEqual([]);
  }));
async function expiredBoundary(root: string, phase: "preparation" | "factory"): Promise<void> {
  const a = adapter(),
    d = driver(),
    clock = { now: 1_000_000 };
  d.uncertain = true;
  const now = spyOn(performance, "now").mockImplementation(() => clock.now),
    serving = spyOn(Bun, "serve"),
    starting = spyOn(d, "start");
  let factories = 0;
  a.budgets = () => ({ hello: 1000, heartbeat: 1000, case: 1000, group: 1000, run: 100 });
  a.assets = async () => {
    if (phase === "preparation") clock.now += 101;
    return {};
  };
  const factory = () => {
    factories++;
    if (phase === "factory") clock.now += 101;
    return d;
  };
  try {
    const result = await runPageSuite(a, factory, options(root));
    expect(result.exit).toBe(2);
    expect(result.failures.some((failure) => failure.category === "run-timeout")).toBe(true);
    expect(serving.mock.calls).toHaveLength(phase === "preparation" ? 0 : 1);
    expect(factories).toBe(phase === "preparation" ? 0 : 1);
    expect(starting.mock.calls).toHaveLength(0);
    expect(result.documents).toEqual([]);
    expect(result.cleanup.scratch.status).toBe("confirmed");
  } finally {
    now.mockRestore();
    serving.mockRestore();
    starting.mockRestore();
  }
}
for (const phase of ["preparation", "factory"] as const) {
  test(`synchronous ${phase} expiry stops later allocations before the watchdog runs`, () =>
    fixture((root) => expiredBoundary(root, phase)));
}
test("119-second-old setup expires under the original 120-second clock", () =>
  fixture(async (root) => {
    const a = adapter();
    a.budgets = () => ({
      hello: 20_000,
      heartbeat: 10_000,
      case: 120_000,
      group: 120_000,
      run: 120_000,
    });
    let scratch = "",
      allocated = 0;
    a.assets = async (context) => {
      scratch = context.scratch;
      await new Promise<void>((resolve) =>
        context.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return {};
    };
    const before = performance.now();
    const result = await runPageSuite(
      a,
      () => {
        allocated++;
        return driver();
      },
      options(root, { startedAt: before - 119_000 }),
    );
    expect(performance.now() - before).toBeLessThan(2000);
    expect(result.failures.some((f) => f.category === "run-timeout")).toBe(true);
    expect(result.cleanup.scratch.status).toBe("confirmed");
    expect(allocated).toBe(0);
    expect(await Bun.file(scratch).exists()).toBe(false);
  }));
for (const settles of [true, false]) {
  test(`interrupt joins producer or retains its scratch, settles=${settles}`, () =>
    fixture(async (root) => {
      const a = adapter(),
        controller = new AbortController();
      const { promise, resolve } = Promise.withResolvers<Record<string, Blob | string>>();
      let scratch = "",
        allocated = 0,
        calls = 0;
      a.assets = (context) => {
        scratch = context.scratch;
        calls++;
        context.signal.addEventListener(
          "abort",
          () => {
            if (settles) setTimeout(resolve, 10, {});
          },
          { once: true },
        );
        controller.abort("interrupt while producing");
        return promise;
      };
      const result = await runPageSuite(
        a,
        () => {
          allocated++;
          return driver();
        },
        options(root, {
          signal: controller.signal,
          cleanupTimeoutMs: settles ? promptCleanupMs : heldCleanupMs,
        }),
      );
      expect(result.exit).toBe(2);
      expect([allocated, calls]).toEqual([0, 1]);
      expect(result.documents).toEqual([]);
      expect(result.cleanup.scratch.status).toBe(settles ? "confirmed" : "unconfirmed");
      if (!settles) expect((await stat(scratch)).isDirectory()).toBe(true);
      resolve({});
      await promise;
      await Bun.sleep(30);
      expect(allocated).toBe(0);
    }));
}
/**
 * The 220 ms run budget is a mocked-clock instant, never a race against the run's own work:
 * teardown jumps the clock far past it and ticks every live poller. A watchdog that outlived the
 * completed run is still registered at that point. Only the watchdog is stepped; document polls
 * keep their real-time pause, so a stalled document yields to the cap instead of spinning. The
 * real-time cap only bounds a hang: it aborts the run and halts the fake, and the test timeout
 * sits above it so the run is always joined and the clock restored before Bun times the test out.
 */
const watchdogCapMs = 20_000;
test(
  "a completed run stops its execution watchdog before slow bounded teardown",
  () =>
    fixture(async (root) => {
      const clock = { now: 1_000_000 };
      const now = spyOn(performance, "now").mockImplementation(() => clock.now);
      const stepped = new SteppedHost(),
        host = { ...processSuiteHost, every: stepped.every },
        d = driver(),
        a = adapter(),
        cancel = new AbortController();
      a.policy = { ...policy, allocation: undefined };
      const original = d.stop.bind(d);
      let pollersAtStop = -1;
      d.stop = async () => {
        pollersAtStop = stepped.ticks.length;
        clock.now += 60_000;
        stepped.tick();
        return original();
      };
      let capped = false;
      const cap = setTimeout(() => {
        capped = true;
        cancel.abort(new Error("Watchdog run hang cap"));
        d.halt();
      }, watchdogCapMs);
      try {
        const result = await runPageSuiteWith(
          a,
          () => d,
          options(root, {
            cleanupTimeoutMs: 1000,
            budgets: { hello: 2000, heartbeat: 2000, case: 2000, group: 2000, run: 220 },
            signal: cancel.signal,
          }),
          host,
        );
        if (capped) throw new Error("Watchdog run hang cap fired");
        expect(result.failures).toEqual([]);
        expect(result.exit).toBe(0);
        expect(d.stopCalls).toBe(1);
        expect(pollersAtStop).toBe(0);
      } finally {
        clearTimeout(cap);
        now.mockRestore();
      }
    }),
  watchdogCapMs + 15_000 + 1000 + 10_000,
);
/** The late report the host refused, by kind. */
type LateRejection = { kind: string; error: string };
/** Hooks a test uses to place a clock page's steps against the host's pollers. */
type ClockSteps = {
  /** Resolves when the case page may jump the clock and report; a 35 ms real wait by default. */
  ready?: () => Promise<void>;
  /** Runs synchronously after the clock jump, before the page reports. */
  jumped?: () => void;
  /** Runs synchronously as each document's page starts, with the document's role. */
  started?: (role: unknown) => void;
  /** Runs synchronously as the host lists windows, as a document probe does first. */
  listed?: () => void;
};
/**
 * A page whose result arrives after a mocked-clock delay. Its late report can race the host's
 * deadline: the host may cut the document off first and reject it with 410, which is the
 * outcome under test, so the rejection is recorded, never left unhandled to end the test while
 * its run continues. Once the host navigates away or the fake halts, the old page's requests are
 * aborted and it reports nothing more.
 *
 * With `holdUntilNavigation`, the page sends `case-end` before the clock can reach the cutoff,
 * then holds `doc-complete` until the host navigates away. The host navigates to its cleanup
 * document only after it has cut the case document off, so that report always meets the cutoff.
 */
class ClockDriver extends FakeDriver {
  pending: Promise<void> | undefined;
  lateRejection: LateRejection | undefined;
  private reporting = "";
  private generation = 0;
  private gate: PromiseWithResolvers<void> | undefined;
  constructor(
    readonly clock: { now: number },
    readonly navigation: number,
    readonly resultDelay: number,
    readonly holdUntilNavigation = false,
    readonly steps: ClockSteps = {},
  ) {
    super("pass", { list: { ids: [id] }, result: true });
  }
  override halt(): void {
    super.halt();
    this.gate?.resolve();
  }
  override async handles(): Promise<string[]> {
    this.steps.listed?.();
    return super.handles();
  }
  override async navigate(url: string, signal?: AbortSignal): Promise<void> {
    // A page holding its report sends it as the host navigates away, then the page is left.
    if (this.gate) {
      this.gate.resolve();
      await this.pending;
    }
    this.generation++;
    return super.navigate(url, signal);
  }
  protected override async run(role: unknown, request: unknown): Promise<void> {
    this.steps.started?.(role);
    if (role !== "case") return super.run(role, request);
    await this.send({ kind: "case-start", caseId: id });
    this.clock.now += this.navigation;
    // The gate is armed before the clock can reach the cutoff.
    if (this.holdUntilNavigation) this.gate = Promise.withResolvers<void>();
    this.pending = this.publish(this.generation).catch((error: unknown) => {
      // A left page's aborted request is not a refusal by the host.
      if (error instanceof Error && error.name === "AbortError") return;
      this.lateRejection = { kind: this.reporting, error: String(error) };
    });
  }
  private async report(body: Body): Promise<void> {
    this.reporting = body.kind;
    await this.send(body);
  }
  private async publish(generation: number): Promise<void> {
    await (this.steps.ready?.() ?? Bun.sleep(35));
    if (this.gate) {
      await this.report({ kind: "case-end", caseId: id, status: "pass", result: true });
      this.clock.now += this.resultDelay;
      await this.gate.promise;
    } else {
      this.clock.now += this.resultDelay;
      this.steps.jumped?.();
      if (generation !== this.generation) return;
      await this.report({ kind: "case-end", caseId: id, status: "pass", result: true });
    }
    if (generation !== this.generation) return;
    this.reporting = "doc-complete";
    await this.completeDocument();
  }
  override async stop() {
    await this.pending;
    return super.stop();
  }
}
/**
 * Hang caps in real time, not speed checks: the mocked clock never advances on its own. A row takes
 * about 0.15 s on an idle host and over 20 s on a heavily loaded one, so the run cap leaves room
 * for a slow but valid cleanup. When it fires, the run is aborted and the fake halts, so no
 * navigation starts again. A cleanup document already open is bounded by the suite's 15 s cleanup
 * operation allowance, and driver stop by `cleanupTimeoutMs`. The test timeout sits above their
 * sum, so the test always joins the run itself.
 */
const clockRunCapMs = 60_000;
const suiteCleanupAllowanceMs = 15_000;
const clockCleanupTimeoutMs = 1_000;
const clockTestTimeoutMs = clockRunCapMs + suiteCleanupAllowanceMs + clockCleanupTimeoutMs + 10_000;
type ClockDeadline = "result-timeout" | "run-timeout" | null;
/**
 * The failures a clock row may record: its deadline, then the host's drive ending on it. A run
 * that cut its cleanup short also records `storage-cleanup`, `cleanup` or `interrupted`, and a
 * host failure that names something else, such as the hang cap.
 */
function deadlineFailures(deadline: ClockDeadline) {
  if (!deadline) return [];
  return [
    { category: deadline, detail: expect.any(String) },
    { category: "host", detail: expect.stringContaining(deadline) },
  ];
}
/** What a clock row's joined run must show. */
function expectClockRun(
  result: SuiteResult,
  d: ClockDriver,
  deadline: ClockDeadline,
  hold: boolean,
): void {
  expect(result.exit).toBe(deadline ? 2 : 0);
  const failures = result.failures.map(({ category, detail }) => ({ category, detail }));
  expect(failures).toEqual(deadlineFailures(deadline));
  expect(result.cleanup.session.status).toBe("confirmed");
  expect(result.cleanup.storage.status).toBe("confirmed");
  expect(result.cleanup.scratch.status).toBe("confirmed");
  // Only an expired run may refuse the late report, and only as an expired document.
  if (!deadline) expect(d.lateRejection).toBeUndefined();
  if (d.lateRejection) expect(d.lateRejection.error).toBe("Error: Fake reporter rejected 410");
  if (!hold) return;
  expect(d.lateRejection).toEqual({
    kind: "doc-complete",
    error: "Error: Fake reporter rejected 410",
  });
  expect(d.stopCalls).toBe(1);
}
type ClockRow = {
  navigation: number;
  resultDelay: number;
  deadline: ClockDeadline;
  hold: boolean;
  /** Pollers the test steps itself; the process's timers otherwise. */
  host?: SteppedHost;
  steps?: (clock: { now: number }, fireCap: () => void) => ClockSteps;
};
/** Runs one clock row in `root` and checks the run it joins. */
async function clockRow(root: string, row: ClockRow): Promise<void> {
  const { navigation, resultDelay, deadline, hold, host, steps } = row;
  const clock = { now: 1_000_000 };
  const now = spyOn(performance, "now").mockImplementation(() => clock.now);
  const a = adapter();
  a.resultWaitMs = 90_000;
  a.budgets = () => ({
    hello: 20_000,
    heartbeat: 120_000,
    case: 120_000,
    group: 120_000,
    run: 120_000,
  });
  const cancel = new AbortController();
  let capped = false;
  const d = new ClockDriver(
    clock,
    navigation,
    resultDelay,
    hold,
    steps?.(clock, () => fireCap()),
  );
  const fireCap = () => {
    if (capped) return;
    capped = true;
    cancel.abort(new Error("Clock run hang cap"));
    d.halt();
    host?.release();
  };
  const cap = setTimeout(fireCap, clockRunCapMs);
  try {
    const runOptions = options(root, {
      cleanupTimeoutMs: clockCleanupTimeoutMs,
      signal: cancel.signal,
    });
    const result = await (host
      ? runPageSuiteWith(a, () => d, runOptions, host)
      : runPageSuite(a, () => d, runOptions));
    // The cap only bounds a hang: check it before result assertions so a cap fires cleanly.
    if (capped) throw new Error("Clock run hang cap fired");
    expectClockRun(result, d, deadline, hold);
  } finally {
    clearTimeout(cap);
    d.halt();
    host?.release();
    await d.pending;
    now.mockRestore();
  }
}
for (const [navigation, resultDelay, deadline, hold] of [
  [20_000, 85_000, null, false],
  [20_000, 91_000, "result-timeout", false],
  [40_000, 85_000, "run-timeout", false],
  [40_000, 85_000, "run-timeout", true],
] as const) {
  const name = hold ? " with doc-complete held until cutoff" : "";
  test(
    `post-navigation result clock ${navigation} + ${resultDelay}${name} remains under absolute 120 s`,
    () => fixture((root) => clockRow(root, { navigation, resultDelay, deadline, hold })),
    clockTestTimeoutMs,
  );
}
type Poller = "run watchdog" | "result poll";
/**
 * Holds the case document's result poll as the clock jumps, then lets `first` see the passed
 * deadlines before the other poller.
 */
function overlapSteps(host: SteppedHost, first: Poller): ClockSteps {
  let probing = false;
  const runFirst = () => {
    host.tick();
    host.release();
  };
  // The result poll decides as it resumes; the watchdog ticks once that poll probes the page.
  const resultFirst = () => {
    probing = true;
    host.release();
  };
  const listed = () => {
    if (!probing) return;
    probing = false;
    host.tick();
  };
  return {
    ready: () => host.nextPoll(),
    jumped: first === "run watchdog" ? runFirst : resultFirst,
    listed,
  };
}
/**
 * Advances the clock past the run deadline as the cleanup document opened after a case's result
 * expiry starts, then runs every live periodic poller. A failed run opens no other finish document.
 */
function cleanupSteps(host: SteppedHost) {
  return (clock: { now: number }): ClockSteps => ({
    ready: () => host.nextPoll(false),
    started: (role) => {
      if (role !== "finish") return;
      clock.now += 10_000;
      host.tick();
    },
  });
}
/**
 * Both deadlines have passed when the page's late report lands, and the test steps the run's
 * pollers in a forced order. The deadline that expired first is the run's one verdict in either
 * order, and no later poller records another. At 40 000 + 91 000 the run deadline (1 120 000)
 * passes before the result deadline (1 130 000); at 20 000 + 100 000 the result deadline
 * (1 110 000) passes first.
 */
const overlapRows = [
  { navigation: 40_000, resultDelay: 91_000, deadline: "run-timeout" },
  { navigation: 20_000, resultDelay: 100_000, deadline: "result-timeout" },
] as const;
const pollers: readonly Poller[] = ["run watchdog", "result poll"];
for (const { navigation, resultDelay, deadline, first } of overlapRows.flatMap((row) =>
  pollers.map((first) => ({ ...row, first })),
))
  test(
    `overlapping deadlines at ${navigation} + ${resultDelay} settle on ${deadline} when the ${first} sees them first`,
    () => {
      const host = new SteppedHost();
      const steps = () => overlapSteps(host, first);
      return fixture((root) =>
        clockRow(root, { navigation, resultDelay, deadline, hold: false, host, steps }),
      );
    },
    clockTestTimeoutMs,
  );
test(
  "a result expiry's cleanup document finishes after the run deadline passes",
  () => {
    const host = new SteppedHost();
    const row = { navigation: 20_000, resultDelay: 91_000, deadline: "result-timeout" } as const;
    return fixture((root) =>
      clockRow(root, { ...row, hold: false, host, steps: cleanupSteps(host) }),
    );
  },
  clockTestTimeoutMs,
);
test("SteppedHost.release unblocks pending and parked polls without rearming the hold", async () => {
  // Releasing a pending nextPoll(true) before any poll must not arm the hold on the next pause.
  const host = new SteppedHost();
  const pendingBeforePoll = host.nextPoll(true);
  host.release();
  await pendingBeforePoll;
  expect(host.parkedCount).toBe(0);
  await host.pause(10);
  expect(host.parkedCount).toBe(0);

  // Releasing after a poll parks must resume the parked poll and leave subsequent polls unheld.
  const parkedSignal = host.nextPoll(true);
  let resumed = false;
  const parked = host.pause(10).then(() => {
    resumed = true;
  });
  await parkedSignal;
  expect(host.parkedCount).toBe(1);
  await new Promise((resolve) => setImmediate(resolve));
  expect(resumed).toBe(false);
  host.release();
  await parked;
  expect(resumed).toBe(true);
  expect(host.parkedCount).toBe(0);
  await host.pause(10);
  expect(host.parkedCount).toBe(0);
});
/** Parks the document's state poll, records the parked count, then fires the hang cap. */
function parkedCapSteps(host: SteppedHost, counts: { before: number; after: number }) {
  return (_clock: { now: number }, fireCap: () => void): ClockSteps => ({
    ready: async () => {
      await host.nextPoll(true);
      counts.before = host.parkedCount;
      fireCap();
      counts.after = host.parkedCount;
    },
  });
}
test(
  "the clock row hang cap releases a parked stepped poll so the run joins and fails the cap check",
  () =>
    fixture(async (root) => {
      const host = new SteppedHost();
      const counts = { before: 0, after: -1 };
      await expect(
        clockRow(root, {
          navigation: 20_000,
          resultDelay: 91_000,
          deadline: "result-timeout",
          hold: false,
          host,
          steps: parkedCapSteps(host, counts),
        }),
      ).rejects.toThrow("Clock run hang cap fired");
      expect(counts.before).toBeGreaterThan(0);
      expect(counts.after).toBe(0);
      expect(host.parkedCount).toBe(0);
    }),
  clockTestTimeoutMs,
);
/**
 * The run deadline passes while the case document retires: either during its initial retirement
 * probe (`handles`) or during the retirement barrier script (`r.retired = true`). The fake driver
 * stays healthy, so the run records its own expiry and ends on its own reason, not on a lost
 * driver or sticky failure.
 */
for (const phase of ["probe", "barrier"] as const)
  test(`a run deadline that passes during document retirement (${phase}) ends the run with its own reason`, () =>
    fixture(async (root) => {
      const clock = { now: 1_000_000 };
      const now = spyOn(performance, "now").mockImplementation(() => clock.now);
      const host = new SteppedHost(),
        d = driver();
      let expired = false;
      if (phase === "probe") {
        const handles = d.handles.bind(d);
        d.handles = async (signal?: AbortSignal) => {
          if (d.navigations === 2 && !expired) {
            expired = true;
            clock.now += 10_001;
            host.tick();
            signal?.throwIfAborted();
          }
          return handles();
        };
      } else {
        const script = d.script.bind(d);
        d.script = async (source: string) => {
          if (d.navigations === 2 && source.includes("r.retired = true") && !expired) {
            expired = true;
            clock.now += 10_001;
            host.tick();
            return null;
          }
          return script(source);
        };
      }
      try {
        const result = await runPageSuiteWith(adapter(), () => d, options(root), host);
        expect(expired).toBe(true);
        expect(result.failures.map(({ category, detail }) => ({ category, detail }))).toEqual([
          { category: "run-timeout", detail: "Absolute run deadline" },
          { category: "host", detail: "run-timeout" },
        ]);
        expect(d.uncertain).toBe(false);
        expect(d.stopCalls).toBe(1);
      } finally {
        now.mockRestore();
      }
    }));
/**
 * A late external interruption after the run deadline has already latched must not record a second
 * `interrupted` outcome or replace `run-timeout`.
 */
test("a late interrupt after a latched run deadline records only run-timeout", () =>
  fixture(async (root) => {
    const clock = { now: 1_000_000 };
    const now = spyOn(performance, "now").mockImplementation(() => clock.now);
    const host = new SteppedHost(),
      controller = new AbortController(),
      a = adapter();
    a.budgets = () => ({ hello: 2000, heartbeat: 2000, case: 3000, group: 4000, run: 1000 });
    a.assets = async () => {
      clock.now += 1001;
      host.tick();
      controller.abort("late interrupt");
      return {};
    };
    try {
      const result = await runPageSuiteWith(
        a,
        driver,
        options(root, { signal: controller.signal }),
        host,
      );
      expect(result.failures.map(({ category, detail }) => ({ category, detail }))).toEqual([
        { category: "run-timeout", detail: "Absolute run deadline" },
        { category: "host", detail: "run-timeout" },
      ]);
    } finally {
      now.mockRestore();
    }
  }));
/**
 * A late external interruption while a latched `result-timeout` probes a healthy document must not
 * abort the probe or turn the result timeout into `interrupted` + `driver-lost`.
 */
test("a late interrupt during a latched result-timeout probe preserves result-timeout", () =>
  fixture(async (root) => {
    const clock = { now: 1_000_000 };
    const now = spyOn(performance, "now").mockImplementation(() => clock.now);
    const host = new SteppedHost(),
      controller = new AbortController();
    class HangingCaseDriver extends FakeDriver {
      protected override async run(role: unknown, request: unknown): Promise<void> {
        if (role !== "case") return super.run(role, request);
        await this.send({ kind: "case-start", caseId: id });
        void host.nextPoll(false).then(() => {
          clock.now += 101;
          host.tick();
        });
      }
    }
    const d = new HangingCaseDriver("pass", { list: { ids: [id] }, result: true });
    const handles = d.handles.bind(d);
    let interruptedProbe = false;
    d.handles = async (signal?: AbortSignal) => {
      if (d.navigations === 2 && !interruptedProbe) {
        interruptedProbe = true;
        controller.abort("late interrupt");
        signal?.throwIfAborted();
      }
      return handles();
    };
    const a = adapter();
    a.resultWaitMs = 100;
    try {
      const result = await runPageSuiteWith(
        a,
        () => d,
        options(root, { signal: controller.signal }),
        host,
      );
      expect(interruptedProbe).toBe(true);
      expect(result.failures.map(({ category, detail }) => ({ category, detail }))).toEqual([
        { category: "result-timeout", detail: "result-timeout" },
        { category: "host", detail: "Error: result-timeout" },
      ]);
      expect(d.uncertain).toBe(false);
    } finally {
      now.mockRestore();
    }
  }));
/**
 * A run abort observed inside `FixtureOwner.start` or an admitted JSON route ends cleanly on the
 * run's reason without adding synthetic `fixture` or `collector` failures.
 */
for (const stage of ["start", "route"] as const)
  test(`a clean run abort during fixture ${stage} records only run-timeout and confirms fixture cleanup`, () =>
    fixture(async (root) => {
      const clock = { now: 1_000_000 };
      const now = spyOn(performance, "now").mockImplementation(() => clock.now);
      const host = new SteppedHost();
      class RouteDriver extends FakeDriver {
        protected override async run(role: unknown, request: unknown): Promise<void> {
          if (role !== "case") return super.run(role, request);
          await this.send({ kind: "case-start", caseId: id });
          const token = new URL(this.currentURL).searchParams.get("token") ?? "";
          const response = await fetch(`${this.origin}/fixture-data`, {
            headers: { "X-Waffle-Fixture": token, "X-Waffle-Document": this.currentDoc },
          }).catch(() => undefined);
          if (response?.ok) await this.completeDocument();
        }
      }
      const d =
        stage === "route"
          ? new RouteDriver("pass", { list: { ids: [id] }, result: true })
          : driver();
      const a = adapter();
      a.fixture = {
        caseId: id,
        create: () => ({
          async start({ signal }) {
            if (stage === "start") {
              clock.now += 10_001;
              host.tick();
              signal.throwIfAborted();
            }
            return [
              {
                path: "/fixture-data",
                async get({ signal: routeSignal }) {
                  clock.now += 10_001;
                  host.tick();
                  routeSignal.throwIfAborted();
                  return { ok: true };
                },
              },
            ];
          },
          async close() {},
        }),
      };
      try {
        const result = await runPageSuiteWith(a, () => d, options(root), host);
        expect(result.failures.map(({ category, detail }) => ({ category, detail }))).toEqual([
          { category: "run-timeout", detail: "Absolute run deadline" },
          { category: "host", detail: "run-timeout" },
        ]);
        expect(result.cleanup.fixture.status).toBe("confirmed");
        expect(result.cleanup.callbacks.status).toBe("confirmed");
      } finally {
        now.mockRestore();
      }
    }));

for (const path of [
  "https://foreign/page",
  "//foreign/page",
  "/../page",
  "/current/?query",
  "/current/#fragment",
  '/x" onload="bad',
  "/report",
]) {
  test(`rejects nonlocal or reserved document path ${path}`, () =>
    fixture(async (root) => {
      const a = adapter();
      a.page = { path, script: "/page.js" };
      await expect(runPageSuite(a, driver, options(root))).rejects.toThrow();
      expect(await readdir(root)).toEqual([]);
    }));
}
test("producer expiry retains unjoined scratch and never resumes dispatch after late resolution", () =>
  fixture(async (root) => {
    const a = adapter();
    const { promise, resolve } = Promise.withResolvers<Record<string, Blob | string>>();
    let allocated = 0,
      scratch = "";
    a.assets = async (context) => {
      scratch = context.scratch;
      return promise;
    };
    a.budgets = () => ({ hello: 100, heartbeat: 100, case: 100, group: 100, run: 80 });
    const result = await runPageSuite(
      a,
      () => {
        allocated++;
        return driver();
      },
      options(root, { cleanupTimeoutMs: heldCleanupMs }),
    );
    expect(result.exit).toBe(2);
    expect(result.cleanup.scratch.status).toBe("unconfirmed");
    expect((await stat(scratch)).isDirectory()).toBe(true);
    expect(result.failures.some((failure) => failure.category === "run-timeout")).toBe(true);
    resolve({});
    await promise;
    await Bun.sleep(30);
    expect(allocated).toBe(0);
  }));
for (const failure of ["reject", "hang"] as const) {
  test(`failed driver teardown ${failure} prevents success and retains owned scratch`, () =>
    fixture(async (root) => {
      const a = adapter(),
        d = driver();
      d.stop = () =>
        failure === "hang" ? new Promise(() => {}) : Promise.reject(new Error("STOP_FAILURE"));
      const result = await runPageSuite(
        a,
        () => d,
        options(root, { cleanupTimeoutMs: heldCleanupMs }),
      );
      expect(result.exit).toBe(2);
      expect(result.runComplete).toBe(true);
      expect(result.cleanup.session.status).toBe("unconfirmed");
      expect(result.cleanup.scratch.status).toBe("unconfirmed");
    }));
}
test("a driver teardown that outlasts the cleanup bound has its stop signal aborted", () =>
  fixture(async (root) => {
    const a = adapter(),
      d = driver();
    const stopped = Promise.withResolvers<AbortSignal | undefined>();
    // Like a browser close waiting for orphaned helpers, this stop ends only when told to.
    d.stop = (signal?: AbortSignal) => {
      stopped.resolve(signal);
      return new Promise((_, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("orphan wait cancelled")), {
          once: true,
        }),
      );
    };
    const result = await runPageSuite(a, () => d, options(root, { cleanupTimeoutMs: 200 }));
    const signal = await stopped.promise;
    expect(signal).toBeInstanceOf(AbortSignal);
    // The signal shares the cleanup bound; the cap only bounds a hang.
    for (let polls = 0; !signal?.aborted && polls < 500; polls++) await Bun.sleep(10);
    expect(signal?.aborted).toBe(true);
    expect(result.cleanup.session.status).toBe("unconfirmed");
    expect(result.exit).toBe(2);
  }));
function interruptAdded<T>(
  before: readonly T[],
  current: readonly T[],
  invoke: (listener: T) => void,
): number {
  let called = 0;
  for (const listener of current) {
    if (before.includes(listener)) continue;
    invoke(listener);
    called++;
  }
  return called;
}
test("signals during bounded teardown neither resurrect dispatch nor invent execution expiry", () =>
  fixture(async (root) => {
    const d = driver(),
      a = adapter(),
      controller = new AbortController();
    const original = d.stop.bind(d);
    const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
    d.stop = async () => {
      controller.abort("during teardown");
      expect(interruptAdded(before.SIGINT, process.listeners("SIGINT"), (fn) => fn("SIGINT"))).toBe(
        1,
      );
      expect(
        interruptAdded(before.SIGTERM, process.listeners("SIGTERM"), (fn) => fn("SIGTERM")),
      ).toBe(1);
      await Bun.sleep(40);
      return original();
    };
    const result = await runPageSuite(
      a,
      () => d,
      options(root, { signal: controller.signal, cleanupTimeoutMs: 1000 }),
    );
    expect(result.exit).toBe(0);
    expect(result.failures).toEqual([]);
    expect(d.stopCalls).toBe(1);
    expect(d.navigations).toBe(3);
  }));
test("a watchdog setup failure leaves no interrupt listener registered", () =>
  fixture(async (root) => {
    const controller = new AbortController();
    const abortListeners = new Set<unknown>();
    spyOn(controller.signal, "addEventListener").mockImplementation(
      (type: string, listener: unknown) => {
        if (type === "abort") abortListeners.add(listener);
      },
    );
    spyOn(controller.signal, "removeEventListener").mockImplementation(
      (type: string, listener: unknown) => {
        if (type === "abort") abortListeners.delete(listener);
      },
    );
    const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
    const host = {
      ...processSuiteHost,
      every: () => {
        throw new Error("WATCHDOG_SETUP");
      },
    };
    let factoryCalls = 0;
    const run = runPageSuiteWith(
      adapter(),
      () => {
        factoryCalls++;
        return driver();
      },
      options(root, { signal: controller.signal }),
      host,
    );
    await expect(run).rejects.toThrow("WATCHDOG_SETUP");
    expect(factoryCalls).toBe(0);
    expect(process.listeners("SIGINT")).toEqual(before.SIGINT);
    expect(process.listeners("SIGTERM")).toEqual(before.SIGTERM);
    expect(abortListeners.size).toBe(0);
  }));
test("expiry immediately before finish retirement stays a genuine execution failure", () =>
  fixture(async (root) => {
    const clock = { now: 1_000_000 },
      d = driver(),
      a = adapter();
    const now = spyOn(performance, "now").mockImplementation(() => clock.now);
    const script = d.script.bind(d);
    d.script = async (source) => {
      if (d.navigations === 3 && source.includes("r.retired = true")) clock.now += 120_001;
      return script(source);
    };
    a.budgets = () => ({
      hello: 20_000,
      heartbeat: 10_000,
      case: 120_000,
      group: 120_000,
      run: 120_000,
    });
    try {
      const result = await runPageSuite(a, () => d, options(root));
      expect(result.exit).toBe(2);
      expect(result.failures.some((failure) => failure.category === "run-timeout")).toBe(true);
      expect(d.stopCalls).toBe(1);
    } finally {
      now.mockRestore();
    }
  }));

test("unconfirmed collector stop prevents a successful result", () =>
  fixture(async (root) => {
    const serve = spyOn(Bun, "serve");
    let close: (() => void | Promise<void>) | undefined;
    let restore = () => {};
    try {
      const result = await runPageSuite(
        adapter(),
        () => {
          const call = serve.mock.results[0];
          if (!call || call.type !== "return") throw new Error("Missing owned collector");
          const server = call.value;
          close = server.stop.bind(server, true);
          const stop = spyOn(server, "stop").mockRejectedValue(new Error("COLLECTOR_STOP_FAILURE"));
          restore = stop.mockRestore.bind(stop);
          return driver();
        },
        options(root),
      );
      expect(result.exit).toBe(2);
      expect(result.cleanup.server.status).toBe("unconfirmed");
      expect(result.cleanup.server.detail).toContain("COLLECTOR_STOP_FAILURE");
    } finally {
      restore();
      serve.mockRestore();
      await close?.();
    }
  }));
test("scratch deletion failure remains unconfirmed after consumers stop", () =>
  fixture(async (root) => {
    const { mkdir, chmod } = await import("node:fs/promises");
    const a = adapter();
    let locked = "";
    a.assets = async ({ scratch }) => {
      locked = join(scratch, "locked");
      await mkdir(locked);
      await Bun.write(join(locked, "fixture"), "owned");
      await chmod(locked, 0);
      return {};
    };
    try {
      const result = await runPageSuite(a, driver, options(root));
      expect(result.exit).toBe(2);
      expect(result.cleanup.session.status).toBe("confirmed");
      expect(result.cleanup.scratch.status).toBe("unconfirmed");
    } finally {
      if (locked) await chmod(locked, 0o700);
    }
  }));

test("public entries expose authoritative host domain types without widening driver access", async () => {
  const item: SuiteCase<null> = {
    query: (run) => ({ test: "1", renderer: "canvas", workspace: `typed-${run}` }),
    id: "typed-host",
    label: "typed",
    request: () => null,
    drive: async (host: HostCase) => {
      host.signal.throwIfAborted();
      const callback: AssetHoldCallback = async (request: HeldAssetRequest) => {
        const continued: Promise<void> = request.continue();
        await continued;
        // @ts-expect-error ordinary requests cannot be replaced
        request.continue({ body: "replacement" });
        // @ts-expect-error private HTTP authority never enters the callback
        void request.headers;
      };
      host.holdAsset("/programs/shell-engine.wasm", callback);
      // @ts-expect-error a response-valued callback cannot replace the ordinary response
      host.holdAsset("/programs/test-guest.wasm", async () => new Response("replacement"));
      // @ts-expect-error synchronous replacements are not held callbacks
      host.holdAsset("/programs/test-guest.wasm", () => {});
      const updated: void = host.setTimeout(60_000);
      void updated;
      const key: HostKey = "Enter";
      const pressed: Promise<void> = host.press(key);
      await pressed;
      await host.press("Home");
      await host.press("ArrowUp");
      await host.press("ArrowRight");
      // @ts-expect-error shortcuts are unsupported
      host.press("Control+c");
      // @ts-expect-error arbitrary actions are unsupported
      host.press({ actions: [] });
      // @ts-expect-error whole-text insertion is separate
      host.insertText("text");
      // @ts-expect-error no optional modifiers or target
      host.press("Enter", { target: "textarea" });
      await host.script("return null");
      await host.task("await Promise.resolve()");
      const peer = await host.openPeer();
      await peer.script("return null");
      await peer.task("await Promise.resolve()");
      // @ts-expect-error raw browser authority is not a callback capability
      void host.driver;
      // @ts-expect-error peer identities are host assigned
      peer.generation = 4;
      // @ts-expect-error peer selection is private to the queue
      peer.selectWindow("raw");
      // @ts-expect-error caller IDs cannot construct a generation capability
      const forged: HostPeer = { peer: "caller", generation: 0 };
      void forged;
      const successor = await peer.reload();
      await successor.close();
      const database: Promise<string> = host.allocateDatabase("consumer");
      await database;
      await host.sleep(0);
      return { remaining: host.remainingMs() };
    },
  };
  const run: HostPageRun<null> = {
    kind: "host",
    peer: async (_request, allocate) => {
      await allocate({ kind: "indexeddb", name: "typed" });
    },
    teardown: async (_request, body: HostVerdict) => body.status,
  };
  const suite: PageSuite<null> = {
    list: async () => [item.id],
    run,
    finish: async (ledger) => ledger.slice(),
  };
  expect(await suite.list()).toEqual(["typed-host"]);
  expect(typeof item.drive).toBe("function");
});

test("public declarations and page context carry domain capabilities only", () => {
  const a: SuiteAdapter<null> = {
    ...adapter(),
    inventory: () => [{ id, label: id, request: () => null }],
    serviceWorker: { caseId: id, script: "/sw.js" },
    fixture: {
      caseId: id,
      create: () => ({
        start: async ({ origin, signal }) => [
          {
            path: "/config",
            get: async ({ signal: requestSignal }) => {
              signal.throwIfAborted();
              requestSignal.throwIfAborted();
              return { origin };
            },
          },
        ],
        close: async () => {},
      }),
    },
  };
  const page: PageSuite<null> = {
    list: async () => [id],
    finish: async (ledger) => ledger.slice(),
    run: async (_request, allocate, context) => {
      if (context.serviceWorker) {
        const registration = await context.serviceWorker.register();
        context.serviceWorker.controls(registration, navigator.serviceWorker.controller);
        await context.serviceWorker.unregister(registration);
      }
      await context.fetchFixture("/config");
      await allocate({
        kind: "service-worker",
        name: "http://localhost/scope/",
        clientURL: "http://localhost/scope/client",
        scriptURL: "http://localhost/sw.js",
      });
      return null;
    },
  };
  expect(a.serviceWorker?.caseId).toBe(id);
  expect(typeof page.run).toBe("function");
});

test("explicit ephemeral port does not inherit the storage environment port", () =>
  fixture(async (root) => {
    const previous = process.env.STORAGE_TEST_PORT;
    const occupied = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("foreign"),
    });
    process.env.STORAGE_TEST_PORT = String(occupied.port);
    const d = driver();
    try {
      const result = await runPageSuite(
        adapter(),
        () => d,
        options(root, { port: "ephemeral", cleanupTimeoutMs: 1000 }),
      );
      expect(result.exit).toBe(0);
      expect(new URL(d.origin).port).not.toBe(String(occupied.port));
      expect(await (await fetch(`http://127.0.0.1:${occupied.port}`)).text()).toBe("foreign");
    } finally {
      await occupied.stop(true);
      if (previous === undefined) delete process.env.STORAGE_TEST_PORT;
      else process.env.STORAGE_TEST_PORT = previous;
    }
  }));
test("document tokens and generated worker queries are bound to their exact host URL", async () => {
  const c = new Collector("r", [id], [id], policy);
  const f = serveCollector(c, { "/page.js": "", "/sw.js": "" }, undefined, 0);
  const entry = {
    kind: "service-worker",
    name: `${f.origin}/_waffle_owned/r/`,
    clientURL: `${f.origin}/_waffle_owned/r/client.html?token=t`,
    scriptURL: `${f.origin}/sw.js?waffle-run=r`,
  } as const;
  c.declareWorker(id, entry);
  c.expect({ id, role: "case", caseIds: [id] }, "t", entry.clientURL, "h");
  f.configurations.set("t", {});
  try {
    expect((await fetch(entry.clientURL)).status).toBe(200);
    expect((await fetch(`${f.origin}/?token=t`)).status).toBe(404);
    expect((await fetch(entry.clientURL.replace("token=t", "token=wrong"))).status).toBe(404);
    expect((await fetch(entry.scriptURL)).status).toBe(200);
    expect(
      (await fetch(entry.scriptURL.replace("waffle-run=r", "waffle-run=foreign"))).status,
    ).toBe(404);
    expect((await fetch(entry.scriptURL + "&extra=1")).status).toBe(404);
  } finally {
    await f.server.stop(true);
  }
});

test("public custom drivers require the authoritative press control", () => {
  const press: Driver["press"] = async (key: HostKey, control: DriverPressControl) => {
    control.signal.throwIfAborted();
    const value: string = await control.dispatch(async () => key);
    expect(value).toBe("Enter");
  };
  function withoutPress(driver: Omit<Driver, "press">): Driver {
    // @ts-expect-error all matching drivers must implement press
    return driver;
  }
  void withoutPress;
  expect(typeof press).toBe("function");
});

test("the tiny native key control loads no Playwright driver or guest suites", async () => {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "key-press-controls-native.ts")],
    target: "bun",
    metafile: true,
  });
  expect(built.success).toBe(true);
  if (!built.metafile) throw new Error("Missing native control graph");
  const inputs = Object.keys(built.metafile.inputs);
  expect(
    inputs.filter((path) =>
      /playwright|browser-runner-lifecycle|storage-browser|network-relay|\/(core|fs|proc|browser|network)\//.test(
        path,
      ),
    ),
  ).toEqual([]);
  expect(inputs.some((path) => path.endsWith("/native.ts"))).toBe(true);
  expect(inputs.some((path) => path.endsWith("/host-drive.ts"))).toBe(true);
  expect(inputs.some((path) => path.endsWith("/safari-driver.ts"))).toBe(true);
});
