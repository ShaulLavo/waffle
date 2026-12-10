import { BrowserObservation, requestEvent } from "../../testing/page-runner/browser-observation.js";
import { loadBootstrap } from "./bootstrap-control.js";
import type { DriverObservationBinding } from "../../testing/page-runner/driver.js";
import { LocalBrowserDriver } from "../../testing/page-runner/local-browser-driver.js";
import { fakePlaywrightPage } from "./fake-playwright-page.js";
import { BrowserRunnerLifecycle } from "../../testing/browser-runner-lifecycle.js";
import { expect, test, spyOn } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { ownedDatabase } from "../../testing/page-runner/storage-policy.js";
import { HostDrive, type HostRun } from "../../testing/page-runner/host-drive.js";
import { HostConsumers } from "../../testing/page-runner/owned-consumers.js";
import { Collector } from "../../testing/page-runner/collector.js";
import { FakeDriver } from "./fake-driver.js";
import type { Observation } from "../../testing/page-runner/ordered-reporter.js";
import {
  probeDocument,
  runPageSuite,
  runPageSuiteWith,
  type SuiteAdapter,
} from "../../testing/page-runner/suite-host.js";
import { SteppedHost } from "./stepped-host.js";
import {
  record,
  formatHostError,
  type Body,
  type Budgets,
  type HostCase,
  type HostVerdict,
} from "../../testing/page-runner/protocol.js";

class HostDriver extends FakeDriver {
  readonly verdicts: HostVerdict[] = [];
  readonly receiver = { phase: "ready" };
  get phase() {
    return this.receiver.phase;
  }
  set phase(phase: string) {
    this.receiver.phase = phase;
  }
  config: Record<string, unknown> = {};
  effects: number[] = [];
  reportFailure: string | null = null;
  controlFailure: Observation["controlFailure"] = null;
  retired = false;
  dispatchGate: Promise<void> | undefined;
  completionBeforeResponse = false;
  readonly allocations: string[] = [];
  readonly allocationCompleted = Promise.withResolvers<void>();
  allocationResponse: Promise<void> | undefined;
  taskGate: Promise<void> | undefined;
  taskCompletion: Promise<void> | undefined;
  readonly taskEntered = Promise.withResolvers<void>();
  constructor() {
    super("pass", { list: { ids: ["host"] } });
  }
  override async navigate(url: string): Promise<void> {
    await super.navigate(url);
    this.config = this.configuration;
  }
  protected override async run(role: unknown, request: unknown): Promise<void> {
    if (role !== "case") return super.run(role, request);
    this.phase = "ready";
    await this.send({ kind: "case-ready", caseId: "host" });
  }
  private async terminal(verdict: HostVerdict): Promise<void> {
    await this.send({ kind: "case-teardown", caseId: "host" });
    await this.send({
      kind: "case-end",
      caseId: "host",
      ...verdict,
      result: { body: verdict, teardown: { status: "pass" } },
    });
    this.phase = "terminal";
    await this.completeDocument();
  }
  override async script(source: string): Promise<unknown> {
    if (!source.startsWith("const identity = ")) return super.script(source);
    const receiver = this.receiver;
    const runner = await super.script("return window.__pageRunner || null");
    const window = {
      __suiteConfiguration: this.config,
      __pageRunner: record(runner)
        ? {
            ...runner,
            failure: this.reportFailure,
            retired: this.retired,
            controlFailure: this.controlFailure,
          }
        : runner,
      effects: this.effects,
      __hostCase: {
        get phase() {
          return receiver.phase;
        },
        set phase(phase: string) {
          receiver.phase = phase;
        },
        verdict: (value: HostVerdict) => {
          this.verdicts.push(value);
          this.phase = "teardown";
          // Like the real host page, the fake reports in the background. An interrupted run
          // may close its collector first, so a rejected report must not escape the test.
          void this.terminal(value).catch(() => {});
        },
        allocateDatabase: (operation: string, name: string) => {
          this.allocations.push(name);
          this.dispatchGate = this.send({ kind: "allocation", entry: { kind: "indexeddb", name } })
            .then(() => this.send({ kind: "task-end", caseId: "host", operation, status: "pass" }))
            .then(() => {
              this.completionBeforeResponse = true;
              this.allocationCompleted.resolve();
              return this.allocationResponse;
            });
        },
        task: (operation: string) => {
          this.taskEntered.resolve();
          if (this.taskGate) {
            this.taskCompletion = this.taskGate.then(() =>
              this.send({ kind: "task-end", caseId: "host", operation, status: "pass" }),
            );
            return;
          }
          const reporting = this.send({
            kind: "task-end",
            caseId: "host",
            operation,
            status: "pass",
          });
          this.dispatchGate = reporting.then(async () => {
            this.completionBeforeResponse = true;
            await Bun.sleep(10);
          });
        },
      },
    };
    const value: unknown = new Function("window", "location", source)(window, {
      href: this.currentURL,
    });
    await this.dispatchGate;
    this.dispatchGate = undefined;
    return value;
  }
}
/** Budgets no prompt case reaches, even on a loaded machine. */
const budgets = {
  hello: 1000,
  heartbeat: 1000,
  case: 2000,
  teardown: 1000,
  caseDocument: 2000,
  group: 2000,
  run: 5000,
};
/** A case budget for tests whose body outlasts it on purpose. */
const expiringCase = { ...budgets, case: 80 };
function adapter(
  drive: (host: HostCase) => Promise<unknown>,
  limits: Budgets = budgets,
): SuiteAdapter<null> {
  return {
    suite: "host-unit",
    inventory: () => [{ id: "host", label: "host", request: () => null, drive }],
    policy: { listIds: () => ["host"], requireResult: true, check() {} },
    assets: async () => ({}),
    budgets: () => limits,
  };
}
async function fixture(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir(), "hdu-"));
  const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
    expect(process.listeners("SIGINT")).toEqual(before.SIGINT);
    expect(process.listeners("SIGTERM")).toEqual(before.SIGTERM);
  }
}
test("host fixtures use the configured scratch root", async () => {
  const previous = process.env.STORAGE_SCRATCH_ROOT;
  const parent = await mkdtemp(join(previous ?? tmpdir(), "hdu-root-"));
  process.env.STORAGE_SCRATCH_ROOT = parent;
  try {
    await fixture(async (root) => {
      expect(dirname(root)).toBe(parent);
    });
  } finally {
    if (previous === undefined) delete process.env.STORAGE_SCRATCH_ROOT;
    else process.env.STORAGE_SCRATCH_ROOT = previous;
    await rm(parent, { recursive: true, force: true });
  }
});
/** A cleanup bound that prompt teardown never reaches, even on a loaded machine. */
const promptCleanupMs = 2000;
/**
 * The cleanup bound for tests that hold a callback, command or preflight open past it, so the
 * bound itself is what ends their cleanup wait.
 */
const heldCleanupMs = 35;
function options(root: string, cleanupTimeoutMs = promptCleanupMs) {
  return { scratchRoot: root, resultPath: join(root, "result.json"), cleanupTimeoutMs };
}
/**
 * A `performance.now()` the test holds still and steps. A host body's deadline, the case monitor
 * and host sleeps all read this clock, so a deadline passes exactly when the test steps past it,
 * however slow the machine is. `release` lets time run on from the held reading.
 */
function heldClock() {
  const real = performance.now.bind(performance);
  let held: number | undefined = real();
  let offset = 0;
  const now = spyOn(performance, "now").mockImplementation(() => held ?? real() + offset);
  return {
    step(ms: number): void {
      held = (held ?? real() + offset) + ms;
    },
    release(): void {
      if (held === undefined) return;
      offset = held - real();
      held = undefined;
    },
    restore: () => now.mockRestore(),
  };
}
type HeldClock = ReturnType<typeof heldClock>;
/** Lets time run on and settles `expired` once a body's signal aborts. */
function releaseOnExpiry(
  signal: AbortSignal,
  clock: HeldClock,
  expired: PromiseWithResolvers<void>,
): void {
  signal.addEventListener(
    "abort",
    () => {
      clock.release();
      expired.resolve();
    },
    { once: true },
  );
}
const bodyTimeout = { status: "fail", detail: "Error: Host setup/body timed out" };

test("host admission has no page case-start and task completion may precede dispatch response", () =>
  fixture(async (root) => {
    const d = new HostDriver();
    const result = await runPageSuite(
      adapter(async (host) => {
        await host.task("await Promise.resolve()");
        return true;
      }),
      () => d,
      options(root),
    );
    expect(result.exit).toBe(0);
    expect(d.completionBeforeResponse).toBe(true);
    expect(d.verdicts).toEqual([{ status: "pass", result: true }]);
    expect(d.stopCalls).toBe(1);
  }));
for (const late of [false, true]) {
  test(`callback ${late ? "late" : "unsettled"} is revoked and retains scratch until actual host settlement`, () =>
    fixture(async (root) => {
      const release = Promise.withResolvers<void>();
      const d = new HostDriver();
      let attempted = 0,
        rejected = 0;
      const a = adapter(async (host) => {
        await release.promise;
        attempted++;
        try {
          await host.script("window.effects.push(9)");
        } catch {
          rejected++;
        }
        return true;
      }, expiringCase);
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (late) {
        const callback = a.inventory()[0]?.drive;
        if (!callback) throw new Error("Missing callback");
        a.inventory = () => [
          {
            id: "host",
            label: "host",
            request: () => null,
            drive: (host) => {
              host.signal.addEventListener(
                "abort",
                () => {
                  timer = setTimeout(release.resolve, budgets.teardown + 300);
                },
                { once: true },
              );
              return callback(host);
            },
          },
        ];
      }
      try {
        const result = await runPageSuite(a, () => d, options(root, heldCleanupMs));
        expect(result.exit).toBe(2);
        expect(result.cleanup.session.status).toBe("confirmed");
        expect(result.cleanup.scratch.status).toBe("unconfirmed");
        expect(d.verdicts).toHaveLength(1);
        expect(d.effects).toEqual([]);
        expect(result.failures.some((failure) => /Host callback/.test(failure.detail))).toBe(true);
      } finally {
        clearTimeout(timer);
        release.resolve();
        await Bun.sleep(100);
      }
      expect(attempted).toBe(1);
      expect(rejected).toBe(1);
      expect(d.effects).toEqual([]);
    }));
}
test("callback ownership precedes synchronous signal reentry and session destruction", () =>
  fixture(async (root) => {
    const controller = new AbortController(),
      release = Promise.withResolvers<void>(),
      d = new HostDriver();
    try {
      const result = await runPageSuite(
        adapter(async () => {
          controller.abort("synchronous reentry");
          await release.promise;
          return true;
        }),
        () => d,
        { ...options(root, heldCleanupMs), signal: controller.signal },
      );
      expect(result.cleanup.session.status).toBe("confirmed");
      expect(result.cleanup.scratch.status).toBe("unconfirmed");
      expect(d.stopCalls).toBe(1);
    } finally {
      release.resolve();
      await release.promise;
    }
  }));
test("synchronous callback expiry cannot pass even before its timer tick", () =>
  fixture(async (root) => {
    const d = new HostDriver();
    const a = adapter(async () => {
      const until = performance.now() + 100;
      while (performance.now() < until) {
        performance.now();
      }
      return true;
    }, expiringCase);
    const result = await runPageSuite(a, () => d, options(root));
    expect(result.exit).toBe(1);
    expect(d.verdicts[0]?.status).toBe("fail");
    expect(result.cleanup.scratch.status).toBe("confirmed");
    expect((await stat(`${options(root).resultPath}.diagnostics.json`)).isFile()).toBe(true);
  }));
test("a caught binding rejection stays infrastructure failure", () =>
  fixture(async (root) => {
    const d = new HostDriver();
    const result = await runPageSuite(
      adapter(async (host) => {
        d.currentDoc = "replacement";
        try {
          await host.script("window.effects.push(1)");
        } catch {}
        return true;
      }),
      () => d,
      options(root),
    );
    expect(result.exit).toBe(2);
    expect(result.failures.some((failure) => failure.category === "host-command")).toBe(true);
    expect(d.effects).toEqual([]);
    expect(d.verdicts).toEqual([]);
  }));
test("known expression rejection is an ordinary case failure with teardown and finish", () =>
  fixture(async (root) => {
    const d = new HostDriver();
    const result = await runPageSuite(
      adapter(async (host) => {
        await host.script("throw new Error('ORIGINAL')");
        return true;
      }),
      () => d,
      options(root),
    );
    expect(result.exit).toBe(1);
    expect(result.failures).toEqual([]);
    expect(result.runComplete).toBe(true);
    expect(JSON.stringify(result.results)).toContain("ORIGINAL");
  }));
test("callback and command registration survives synchronous throw", async () => {
  const consumers = new HostConsumers();
  await expect(
    consumers.invoke(() => {
      throw new Error("SYNC");
    }),
  ).rejects.toThrow("SYNC");
  expect(await consumers.join(30)).toBe(true);
});

function unitDrive(limits: Budgets = budgets, now = () => performance.now()) {
  const c = new Collector("r", ["host"], ["host"], { listIds: () => ["host"], check() {} }, now);
  const state = c.expect(
    { id: "host", role: "case", caseIds: ["host"], execution: "host" },
    "token",
    "http://fixture/",
    "root",
  );
  let seq = 0;
  const send = (body: Body) => c.receive({ run: "r", doc: "doc", seq: seq++, ...body });
  send({ kind: "hello", token: "token", group: "host" });
  send({ kind: "case-ready", caseId: "host" });
  const d = new HostDriver(),
    consumers = new HostConsumers(),
    run = new AbortController();
  const hostRun: HostRun = {
    decide: () => {
      if (c.terminal) return c.terminal.kind;
      c.terminate("run-timeout", "run-timeout");
      c.fail("run-timeout", "Absolute run deadline");
      run.abort("run-timeout");
      return "run-timeout";
    },
    conclude: (kind, reason = new Error(kind)) => c.terminate(kind, reason).kind,
    every: (ms, tick) => {
      const interval = setInterval(tick, ms);
      return () => clearInterval(interval);
    },
  };
  return {
    c,
    state,
    send,
    d,
    consumers,
    host: new HostDrive(
      d,
      c,
      state,
      consumers,
      limits,
      performance.now(),
      run.signal,
      undefined,
      undefined,
      undefined,
      hostRun,
    ),
  };
}

test("diagnostics retain the occupied owner queue and oldest queued purpose without dispatching another command", async () => {
  const f = unitDrive();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  f.d.selectWindow = async () => {
    entered.resolve();
    await release.promise;
  };
  const signal = new AbortController().signal;
  const first = f.host.transport.selectWindow("private-handle", signal);
  const second = f.host.transport.selectWindow("private-handle", signal);
  try {
    await entered.promise;
    const queue = f.c.diagnostics.snapshot().current.queue;
    expect(queue.actualPending).toBe(2);
    expect(queue.currentOrdinal).toBe(queue.active[0]?.ordinal ?? null);
    expect(queue.oldestWaiting?.ordinal).toBe(queue.active[1]?.ordinal);
    expect(queue.active.map((entry) => entry.stages.at(-1)?.stage)).toEqual(["started", "queued"]);
    expect(queue.active.map((entry) => entry.facts.purpose)).toEqual([
      "other-command",
      "other-command",
    ]);
    expect(queue.active[0]?.stages[0]?.at).toBeLessThanOrEqual(queue.active[1]?.stages[0]?.at ?? 0);
    expect(JSON.stringify(queue)).not.toContain("private-handle");
    release.resolve();
    await Promise.all([first, second]);
    expect(f.c.diagnostics.snapshot().current.queue.active).toEqual([]);
    expect(f.c.diagnostics.snapshot().current.queue.completed).toHaveLength(2);
  } finally {
    release.resolve();
    await Promise.allSettled([first, second]);
    expect(await f.consumers.join(100)).toBe(true);
  }
});

async function failDiagnosticCleanupSelection(): Promise<void> {
  throw Error("CLEANUP_SELECTION");
}

test("a body failure freezes owner evidence before a later cleanup selection failure", () =>
  fixture(async (root) => {
    const d = new HostDriver();
    const result = await runPageSuite(
      adapter(async () => {
        d.selectWindow = failDiagnosticCleanupSelection;
        throw Error("ORIGINAL_BODY");
      }),
      () => d,
      options(root),
    );
    expect(result.results.host).toMatchObject({
      body: { status: "fail", error: expect.stringContaining("ORIGINAL_BODY") },
    });
    const saved = result.diagnostics.firstFailure;
    expect(JSON.stringify(saved)).toContain("body-failed");
    expect(JSON.stringify(saved)).not.toContain('"context":"cleanup"');
    expect(JSON.stringify(result.diagnostics.current.queue)).toContain('"context":"cleanup"');
    expect(result.diagnostics.firstFailure).toEqual(saved);
  }));
test("host phase clock starts after admission, not case-ready receipt", () => {
  const now = spyOn(performance, "now").mockReturnValue(100);
  try {
    const f = unitDrive();
    now.mockReturnValue(1900);
    f.c.beginHost(f.state, "host");
    expect(f.c.outcomes.host).toEqual({ status: "running", startedAt: 1900 });
    expect(f.c.deadline({ ...budgets, case: 1, heartbeat: 5000 }, 0)).toBeNull();
  } finally {
    now.mockRestore();
  }
});

for (const binding of ["run", "token", "caseId", "execution", "url", "handle", "phase", "closed"]) {
  test(`same-script ${binding} guard rejects mutation without a verdict replay`, () =>
    fixture(async (root) => {
      const d = new HostDriver();
      const result = await runPageSuite(
        adapter(async (host) => {
          if (["run", "token", "caseId", "execution"].includes(binding))
            d.config[binding] = "wrong";
          if (binding === "url") d.currentURL = "http://wrong/";
          if (binding === "handle") d.handle = async () => "foreign";
          if (binding === "phase") d.phase = "terminal";
          if (binding === "closed")
            d.script = async () => {
              d.uncertain = true;
              throw new Error("Closed page");
            };
          await host.script("window.effects.push(4)");
          return true;
        }),
        () => d,
        options(root),
      );
      expect(result.exit).toBe(2);
      expect(d.effects).toEqual([]);
      expect(d.verdicts.length).toBeLessThanOrEqual(1);
    }));
}
test("a command queued before expiry cannot mutate after its handle wait settles", () =>
  fixture(async (root) => {
    const d = new HostDriver();
    const handle = d.handle.bind(d);
    const waiting = Promise.withResolvers<void>();
    const expired = Promise.withResolvers<void>();
    let clock: HeldClock | undefined;
    let queuedBeforeExpiry = false;
    try {
      const result = await runPageSuite(
        adapter(async (host) => {
          const held = heldClock();
          clock = held;
          releaseOnExpiry(host.signal, held, expired);
          d.handle = async () => {
            waiting.resolve();
            await expired.promise;
            return handle();
          };
          const command = host.script("window.effects.push(11)");
          await waiting.promise;
          queuedBeforeExpiry = !host.signal.aborted;
          held.step(host.remainingMs() + 1);
          await command;
          return true;
        }, expiringCase),
        () => d,
        options(root),
      );
      expect(queuedBeforeExpiry).toBe(true);
      expect(result.outcomes.host).toMatchObject(bodyTimeout);
      expect(result.exit).toBe(1);
      expect(d.effects).toEqual([]);
      expect(d.verdicts).toHaveLength(1);
    } finally {
      clock?.restore();
      expired.resolve();
    }
  }));
test("a command with an expired waiter stays owned until its actual settlement", async () => {
  const consumers = new HostConsumers(),
    release = Promise.withResolvers<void>();
  const pending = consumers.invoke(() => release.promise);
  expect(await consumers.join(10)).toBe(false);
  release.resolve();
  await pending;
  expect(await consumers.join(10)).toBe(true);
});

test("a late in-flight command cannot dispatch after checked teardown retains its scratch", () =>
  fixture(async (root) => {
    const release = Promise.withResolvers<void>(),
      d = new HostDriver();
    const delayedHandle = async () => {
      await release.promise;
      return "root";
    };
    const a = adapter(async (host) => {
      d.handle = delayedHandle;
      await host.script("window.effects.push(99)");
      return true;
    });
    a.budgets = () => ({ ...budgets, run: 300 });
    try {
      const result = await runPageSuite(a, () => d, options(root, heldCleanupMs));
      const before = JSON.stringify(result);
      expect(result.exit).toBe(2);
      expect(result.cleanup.scratch.status).toBe("unconfirmed");
      expect(result.cleanup.session.status).toBe("confirmed");
      release.resolve();
      await Bun.sleep(30);
      expect(JSON.stringify(result)).toBe(before);
      expect(d.effects).toEqual([]);
      expect(d.verdicts).toEqual([]);
    } finally {
      release.resolve();
      await release.promise;
    }
  }));

test("full original matcher evidence is saved outside scratch without enlarging verdicts", () =>
  fixture(async (root) => {
    const actual = Array.from({ length: 196608 }, (_, i) => i % 251);
    actual[123456] = -1;
    const original = Object.assign(new Error("ORIGINAL_DIAGNOSTIC".repeat(2000)), { actual });
    const result = await runPageSuite(
      adapter(async () => {
        throw original;
      }),
      () => new HostDriver(),
      options(root),
    );
    expect(result.exit).toBe(1);
    expect(result.cleanup.scratch.status).toBe("confirmed");
    const evidence: unknown = await Bun.file(`${options(root).resultPath}.diagnostics.json`).json();
    if (
      !record(evidence) ||
      !Array.isArray(evidence.host) ||
      !record(evidence.host[0]) ||
      !record(evidence.host[0].body)
    )
      throw new Error("Missing original failure evidence");
    expect(evidence.host[0].body.message).toBe(String(original));
    const details = evidence.host[0].body.details;
    if (!record(details)) throw new Error("Missing matcher details");
    expect(details.actual).toEqual(actual);
  }));
test("failure to persist diagnostics retains scratch and does not replace the body cause", () =>
  fixture(async (root) => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(`${options(root).resultPath}.diagnostics.json`);
    const result = await runPageSuite(
      adapter(async () => {
        throw new Error("PRIMARY_BODY");
      }),
      () => new HostDriver(),
      options(root),
    );
    expect(result.exit).toBe(2);
    expect(result.cleanup.scratch.status).toBe("unconfirmed");
    expect(JSON.stringify(result.outcomes)).toContain("PRIMARY_BODY");
    expect(result.failures.some((failure) => failure.category === "diagnostics-write")).toBe(true);
  }));

test("escaped multibyte body and disposal errors fit both unchanged report bounds", () => {
  const original = '😀\u0000"\\'.repeat(16_384);
  const body = formatHostError(original),
    teardown = formatHostError(original);
  const result = {
    body: { status: "fail", error: body },
    teardown: { status: "fail", error: teardown },
  };
  const message = {
    run: "run",
    doc: "doc",
    seq: 1,
    kind: "case-end",
    caseId: "host",
    status: "fail",
    error: [body, teardown].join("; "),
    result,
  };
  expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThanOrEqual(
    48 * 1024,
  );
  expect(new TextEncoder().encode(JSON.stringify(message)).byteLength).toBeLessThanOrEqual(
    64 * 1024,
  );
  expect(body.length).toBeGreaterThan(0);
});

test("bound host guard retains the owning control failure and still refuses dispatch", () =>
  fixture(async (root) => {
    const d = new HostDriver();
    const result = await runPageSuite(
      adapter(async (host) => {
        d.reportFailure = "Collector heartbeat failed";
        d.controlFailure = {
          run: String(d.config.run),
          doc: d.currentDoc,
          method: "POST",
          path: "/heartbeat",
          phase: "transport",
          status: null,
          error: "TimeoutError: control timeout",
          abort: "TimeoutError: control timeout",
        };
        await host.script("window.effects.push(71)");
        return true;
      }),
      () => d,
      options(root),
    );
    expect(result.exit).toBe(2);
    expect(d.effects).toEqual([]);
    expect(result.failures[0]?.detail).toContain(JSON.stringify(d.controlFailure));
    expect(result.failures[0]?.detail).toContain("Collector heartbeat failed");
  }));

for (const failure of ["reporter", "collector"]) {
  test(
    `known ${failure} failure synchronously revokes ordinary dispatch`,
    () =>
      fixture(async (root) => {
        const d = new HostDriver();
        const result = await runPageSuite(
          adapter(async (host) => {
            if (failure === "reporter") d.reportFailure = "Report acknowledgement lost";
            else
              await fetch(`${new URL(d.currentURL).origin}/report`, {
                method: "POST",
                body: "null",
              });
            try {
              await host.script("window.effects.push(71)");
            } catch {}
            d.reportFailure = null;
            try {
              await host.script("window.effects.push(72)");
            } catch {}
            return true;
          }),
          () => d,
          options(root),
        );
        expect(result.exit).toBe(2);
        expect(d.effects).toEqual([]);
        expect(result.failures.length).toBeGreaterThan(0);
      }),
    20_000,
  );
}
for (const deadline of ["document", "heartbeat", "run"]) {
  test(`successful admission cannot cross the ${deadline} deadline`, async () => {
    const now = spyOn(performance, "now").mockReturnValue(100);
    try {
      const f = unitDrive();
      f.d.script = async () => {
        if (deadline === "document") f.state.startedAt = -1901;
        if (deadline === "heartbeat") f.state.heartbeatAt = -901;
        if (deadline === "run") now.mockReturnValue(5101);
        return { kind: "value", value: true };
      };
      await expect(f.host.admit()).rejects.toThrow();
      expect(f.c.failures.length).toBeGreaterThan(0);
      expect(await f.consumers.join(50)).toBe(true);
    } finally {
      now.mockRestore();
    }
  });
}
test("expiration between admission and callback never enters original setup", async () => {
  const now = spyOn(performance, "now").mockReturnValue(100);
  try {
    const f = unitDrive();
    f.d.script = async () => ({ kind: "value", value: true });
    await f.host.admit();
    f.state.startedAt = -1901;
    f.d.script = async () => {
      f.c.beginHost(f.state, "host");
      f.send({ kind: "case-teardown", caseId: "host" });
      f.send({ kind: "case-end", caseId: "host", status: "fail", error: "Expired admission" });
      return { kind: "void" };
    };
    let entered = false;
    await f.host.drive(async () => {
      entered = true;
      return true;
    });
    expect(entered).toBe(false);
    expect(f.c.failures.length).toBeGreaterThan(0);
    expect(await f.consumers.join(50)).toBe(true);
  } finally {
    now.mockRestore();
  }
});

test("interruption before verdict dispatch attempts the first verdict once under cleanup", () =>
  fixture(async (root) => {
    const controller = new AbortController(),
      d = new HostDriver();
    const result = await runPageSuite(
      adapter(async () => {
        d.handle = async () => {
          d.handle = async () => "root";
          controller.abort("ABORT_BEFORE_VERDICT_DISPATCH");
          return "root";
        };
        return true;
      }),
      () => d,
      { ...options(root), signal: controller.signal },
    );
    expect(result.exit).toBe(2);
    expect(d.verdicts).toHaveLength(1);
    expect(JSON.stringify(result.results)).toContain('"teardown":{"status":"pass"}');
    expect(result.cleanup.scratch.status).toBe("confirmed");
  }));

test("allocation returns the exact policy-owned name after actual dispatch response", () =>
  fixture(async (root) => {
    const d = new HostDriver();
    let returned = "";
    const a = adapter(async (host) => {
      returned = await host.allocateDatabase("host-storage");
      expect(d.completionBeforeResponse).toBe(true);
      await host.task("await Promise.resolve()");
      return { name: returned };
    });
    a.policy = { ...a.policy, allocation: ownedDatabase("host-storage") };
    const result = await runPageSuite(a, () => d, options(root));
    expect(result.exit).toBe(0);
    expect(returned).toBe(`host-storage-${result.run}`);
    const name = `waffle-diskfs-host-storage-${result.run}`;
    expect(d.allocations).toEqual([name]);
    expect(result.ledger).toEqual([{ kind: "indexeddb", name }]);
    expect(d.stopCalls).toBe(1);
  }));
for (const prefix of ["", "x".repeat(901)]) {
  test(`allocation rejects invalid prefix length ${prefix.length} before dispatch`, () =>
    fixture(async (root) => {
      const d = new HostDriver();
      const result = await runPageSuite(
        adapter(async (host) => {
          await expect(host.allocateDatabase(prefix)).rejects.toThrow("Invalid database prefix");
          return true;
        }),
        () => d,
        options(root),
      );
      expect(result.exit).toBe(0);
      expect(d.allocations).toEqual([]);
      expect(result.ledger).toEqual([]);
    }));
}
test("allocation retained by a callback rejects after capability revocation", () =>
  fixture(async (root) => {
    const d = new HostDriver();
    let saved: HostCase | undefined;
    const result = await runPageSuite(
      adapter(async (host) => {
        saved = host;
        return true;
      }),
      () => d,
      options(root),
    );
    if (!saved) throw new Error("Missing actual host capability");
    await expect(saved.allocateDatabase("host-storage")).rejects.toThrow();
    expect(result.exit).toBe(0);
    expect(d.allocations).toEqual([]);
  }));

for (const binding of [
  "run",
  "token",
  "doc",
  "caseId",
  "role",
  "execution",
  "url",
  "handle",
  "phase",
  "retired",
  "reporter",
  "closed",
]) {
  test(`allocation same-script ${binding} guard rejects without dispatch or constructor`, () =>
    fixture(async (root) => {
      const d = new HostDriver();
      const a = adapter(async (host) => {
        if (["run", "token", "caseId", "role", "execution"].includes(binding))
          d.config[binding] = "wrong";
        if (binding === "doc") d.currentDoc = "replacement";
        if (binding === "url") d.currentURL = "http://wrong/";
        if (binding === "handle") d.handle = async () => "foreign";
        if (binding === "phase") d.phase = "terminal";
        if (binding === "retired") d.retired = true;
        if (binding === "reporter") d.reportFailure = "REPORT_FAILURE";
        if (binding === "closed") d.uncertain = true;
        await host.allocateDatabase("host-storage");
        await host.script("window.effects.push(1)");
        return true;
      });
      a.policy = { ...a.policy, allocation: ownedDatabase("host-storage") };
      const result = await runPageSuite(a, () => d, options(root));
      expect(result.exit).toBe(2);
      expect(d.allocations).toEqual([]);
      expect(d.effects).toEqual([]);
      expect(result.ledger).toEqual([]);
      expect(d.stopCalls).toBe(1);
    }));
}
for (const policy of [undefined, ownedDatabase("other")]) {
  test(`allocation with ${policy ? "wrong" : "absent"} policy cannot return a name or ledger`, () =>
    fixture(async (root) => {
      const d = new HostDriver();
      const a = adapter(async (host) => {
        await host.allocateDatabase("host-storage");
        await host.script("window.effects.push(1)");
        return true;
      });
      a.policy = { ...a.policy, allocation: policy };
      const result = await runPageSuite(a, () => d, options(root));
      expect(result.exit).toBe(2);
      expect(result.ledger).toEqual([]);
      expect(d.effects).toEqual([]);
    }));
}
async function allocationDispatchOrder(root: string, atDeadline: boolean): Promise<void> {
  const now = spyOn(performance, "now").mockReturnValue(100);
  const d = new HostDriver(),
    response = Promise.withResolvers<void>();
  d.allocationResponse = response.promise;
  let returned = false;
  const a = adapter(async (host) => {
    await host.allocateDatabase("host-storage");
    returned = true;
    return true;
  }, expiringCase);
  a.policy = { ...a.policy, allocation: ownedDatabase("host-storage") };
  const running = runPageSuite(a, () => d, options(root));
  try {
    await Promise.race([
      d.allocationCompleted.promise,
      running.then((result) => {
        throw new Error(`Allocation never completed: ${JSON.stringify(result)}`);
      }),
    ]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(d.completionBeforeResponse).toBe(true);
    expect(returned).toBe(false);
    now.mockReturnValue(100 + expiringCase.case - (atDeadline ? 0 : 1));
    response.resolve();
    const result = await running;
    expect(result.exit, JSON.stringify(result)).toBe(atDeadline ? 1 : 0);
    expect(returned).toBe(!atDeadline);
    expect(result.results.host).toEqual({
      body: atDeadline
        ? { status: "fail", error: "Error: Host setup/body timed out" }
        : { status: "pass", result: true },
      teardown: { status: "pass" },
    });
    expect(result.failures).toEqual([]);
    expect(result.ledger).toEqual([
      { kind: "indexeddb", name: `waffle-diskfs-host-storage-${result.run}` },
    ]);
    expect(result.runComplete).toBe(true);
    expect(result.cleanup.scratch.status).toBe("confirmed");
    expect(d.stopCalls).toBe(1);
  } finally {
    response.resolve();
    await running.finally(() => now.mockRestore());
  }
}
for (const atDeadline of [false, true]) {
  test(`allocation may settle before its dispatch response but cannot return early, response ${atDeadline ? "at" : "before"} deadline`, () =>
    fixture((root) => allocationDispatchOrder(root, atDeadline)));
}
test("uncertain dispatch after accepted allocation and task completion never returns its name", () =>
  fixture(async (root) => {
    const d = new HostDriver(),
      script = d.script.bind(d);
    d.script = async (source) => {
      const answer = await script(source);
      if (!source.includes("h.allocateDatabase(")) return answer;
      d.uncertain = true;
      throw new Error("ACTUAL_RESPONSE_LOST");
    };
    const a = adapter(async (host) => {
      await host.allocateDatabase("host-storage");
      await host.script("window.effects.push(1)");
      return true;
    });
    a.policy = { ...a.policy, allocation: ownedDatabase("host-storage") };
    const result = await runPageSuite(a, () => d, options(root));
    expect(result.exit).toBe(2);
    expect(result.ledger).toHaveLength(1);
    expect(d.completionBeforeResponse).toBe(true);
    expect(d.effects).toEqual([]);
    expect(result.runComplete).toBe(false);
  }));
for (const deadline of ["body", "document", "heartbeat", "run"]) {
  test(`queued allocation cannot cross ${deadline} deadline after handle wait`, () =>
    fixture(async (root) => {
      const d = new HostDriver();
      const a = adapter(async (host) => {
        const handle = d.handle.bind(d);
        d.handle = async () => {
          await Bun.sleep(deadline === "run" ? 220 : 100);
          return handle();
        };
        await host.allocateDatabase("host-storage");
        await host.script("window.effects.push(1)");
        return true;
      });
      a.policy = { ...a.policy, allocation: ownedDatabase("host-storage") };
      a.budgets = () => ({
        ...budgets,
        case: deadline === "body" ? 60 : 1000,
        caseDocument: deadline === "document" ? 60 : 2000,
        heartbeat: deadline === "heartbeat" ? 60 : 1000,
        run: deadline === "run" ? 150 : 5000,
      });
      const result = await runPageSuite(a, () => d, options(root));
      expect(result.exit).not.toBe(0);
      expect(d.allocations).toEqual([]);
      expect(result.ledger).toEqual([]);
      expect(d.effects).toEqual([]);
    }));
}
/** Rejects with `signal`'s reason once it has aborted. */
function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
/** Runs the case monitor the run's stepped host holds after its run watchdog. */
function tickCaseMonitor(host: SteppedHost): void {
  const [, monitor] = host.ticks;
  if (!monitor) throw new Error("Missing host case monitor");
  monitor();
}
/**
 * The run deadline passes inside a host callback, and the callback's next command or the case
 * monitor sees it first. The run records its own expiry and its abort reason ends the case: no
 * host command failure, and the verdict delivery the deadline cuts short reports the run's reason.
 */
for (const first of ["host command", "case monitor"] as const)
  test(`a run deadline the ${first} sees first ends the case with the run's reason`, () =>
    fixture(async (root) => {
      const clock = { now: 100 };
      const now = spyOn(performance, "now").mockImplementation(() => clock.now);
      const host = new SteppedHost(),
        d = new HostDriver();
      const a = adapter(async (hostCase) => {
        clock.now += budgets.run + 1;
        if (first === "host command") return hostCase.script("window.effects.push(1)");
        tickCaseMonitor(host);
        return aborted(hostCase.signal);
      });
      try {
        const result = await runPageSuiteWith(a, () => d, options(root), host);
        expect(result.failures.map(({ category, detail }) => ({ category, detail }))).toEqual([
          { category: "run-timeout", detail: "Absolute run deadline" },
          { category: "host", detail: "run-timeout" },
        ]);
        expect(d.effects).toEqual([]);
      } finally {
        now.mockRestore();
      }
    }));
/** The failures a run recorded, without their group fields. */
function failureList(result: { failures: readonly { category: string; detail: string }[] }) {
  return result.failures.map(({ category, detail }) => ({ category, detail }));
}
/**
 * The run deadline passes inside a dispatched keypress. Both the dispatch and the press see the
 * run's abort; neither is a command failure, and the run records only its own expiry.
 */
test("a run deadline that passes during a dispatched keypress records no command failure", () =>
  fixture(async (root) => {
    const clock = { now: 100 };
    const now = spyOn(performance, "now").mockImplementation(() => clock.now);
    const host = new SteppedHost(),
      d = new HostDriver();
    d.press = async (_key, control) => {
      await control.dispatch(async () => {
        clock.now += budgets.run + 1;
        host.tick();
        control.signal.throwIfAborted();
      });
    };
    const a = adapter(async (hostCase) => {
      await hostCase.press("Enter");
      return true;
    });
    try {
      const result = await runPageSuiteWith(a, () => d, options(root), host);
      expect(failureList(result)).toEqual([
        { category: "run-timeout", detail: "Absolute run deadline" },
        { category: "host", detail: "run-timeout" },
      ]);
    } finally {
      now.mockRestore();
    }
  }));
/**
 * When a keypress timer capped by the absolute run deadline fires before the watchdog ticks, the
 * run records only `run-timeout` with confirmed driver cleanup. A shorter operation deadline that
 * fires before the run deadline still records a `host-command` timeout.
 */
function captureNextTimeout(expectedMs: number, controlled: AbortSignal) {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  let captured = false;
  const spy = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    if (!captured && ms === expectedMs) {
      captured = true;
      return controlled;
    }
    return realTimeout(ms);
  });
  return { spy, captured: () => captured };
}
for (const kind of ["run-capped", "operation-only"] as const)
  test(`a keypress timer expiry (${kind}) attributes the deadline without misclassifying the run`, () =>
    fixture(async (root) => {
      const clock = { now: 100 };
      const now = spyOn(performance, "now").mockImplementation(() => clock.now);
      const expectedMs = kind === "run-capped" ? 5_000 : 1_000;
      const controlled = new AbortController();
      const timeoutError = new DOMException("The operation timed out.", "TimeoutError");
      let capture: ReturnType<typeof captureNextTimeout> | undefined;
      const host = new SteppedHost(),
        d = new HostDriver();
      let observed: { aborted: boolean; reason: unknown } | undefined;
      d.press = async (_key, control) => {
        await control.dispatch(async () => {
          clock.now += expectedMs + 1;
          controlled.abort(timeoutError);
          observed = { aborted: control.signal.aborted, reason: control.signal.reason };
          control.signal.throwIfAborted();
        });
      };
      const a = adapter(async (hostCase) => {
        // Arm immediately before `press` so `admit`'s own timeout is never captured instead.
        capture = captureNextTimeout(expectedMs, controlled.signal);
        await hostCase.press("Enter");
        return true;
      });
      a.budgets = () => ({
        ...budgets,
        run: 5_000,
        case: 10_000,
        caseDocument: 10_000,
        group: 10_000,
        heartbeat: 10_000,
        ...(kind === "operation-only" ? { operation: 1_000 } : {}),
      });
      try {
        const result = await runPageSuiteWith(a, () => d, options(root), host);
        expect(capture?.captured()).toBe(true);
        expect(observed?.aborted).toBe(true);
        expect(observed?.reason).toBe(timeoutError);
        expect(result.cleanup.session.status).toBe("confirmed");
        if (kind === "run-capped") {
          expect(failureList(result)).toEqual([
            { category: "run-timeout", detail: "Absolute run deadline" },
            { category: "host", detail: "run-timeout" },
          ]);
          expect(d.uncertain).toBe(false);
        } else {
          expect(
            result.failures.some(
              (failure) =>
                failure.category === "host-command" &&
                failure.detail.includes("The operation timed out."),
            ),
          ).toBe(true);
          expect(result.failures.some((failure) => failure.category === "run-timeout")).toBe(false);
        }
      } finally {
        capture?.spy.mockRestore();
        now.mockRestore();
      }
    }));
/**
 * A latched `result-timeout` on a hosted case still runs its read-only liveness probe through
 * `HostDrive.transport` so a healthy driver records `result-timeout` rather than `driver-lost`.
 */
test("a latched result deadline still probes a healthy hosted document as responsive", () =>
  fixture(async (root) => {
    const clock = { now: 100 };
    const now = spyOn(performance, "now").mockImplementation(() => clock.now);
    const host = new SteppedHost(),
      d = new HostDriver();
    d.beforeSend = (body) => {
      if (body.kind !== "case-end") return;
      clock.now += 101;
      host.tick();
    };
    const a = adapter(async () => true);
    a.resultWaitMs = 100;
    try {
      const result = await runPageSuiteWith(a, () => d, options(root), host);
      expect(failureList(result)).toEqual([
        { category: "result-timeout", detail: "result-timeout" },
        { category: "host", detail: "Error: result-timeout" },
      ]);
      expect(d.uncertain).toBe(false);
      expect(d.stopCalls).toBe(1);
    } finally {
      now.mockRestore();
    }
  }));
/**
 * The page's heartbeat expires inside a host callback and the case monitor sees it first; later
 * the run deadline passes too and every poller ticks. The heartbeat is the run's one outcome: no
 * run expiry follows, the liveness probe it starts records nothing more, and the case ends on it.
 */
test("a heartbeat expiry the case monitor sees is the run's only outcome", () =>
  fixture(async (root) => {
    const clock = { now: 100 };
    const now = spyOn(performance, "now").mockImplementation(() => clock.now);
    const host = new SteppedHost(),
      d = new HostDriver();
    const a = adapter(async (hostCase) => {
      clock.now = 1_101;
      tickCaseMonitor(host);
      clock.now = 5_101;
      host.tick();
      return aborted(hostCase.signal);
    });
    a.budgets = () => ({ ...budgets, case: 2_000 });
    try {
      const result = await runPageSuiteWith(a, () => d, options(root), host);
      expect(failureList(result)).toEqual([
        { category: "heartbeat-lost", detail: "Host case infrastructure deadline" },
        { category: "host", detail: "Error: heartbeat-lost" },
      ]);
    } finally {
      now.mockRestore();
    }
  }));
test("allocation accepts the same 900-character prefix bound as ownedDatabase", () =>
  fixture(async (root) => {
    const prefix = "x".repeat(900),
      d = new HostDriver();
    const a = adapter(async (host) => ({ name: await host.allocateDatabase(prefix) }));
    a.policy = { ...a.policy, allocation: ownedDatabase(prefix) };
    const result = await runPageSuite(a, () => d, options(root));
    expect(result.exit).toBe(0);
    expect(d.allocations).toEqual([`waffle-diskfs-${prefix}-${result.run}`]);
  }));

for (const when of ["before-dispatch", "after-acceptance"]) {
  test(`interruption ${when} prevents allocation return and constructors`, () =>
    fixture(async (root) => {
      const d = new HostDriver(),
        controller = new AbortController();
      const a = adapter(async (host) => {
        if (when === "before-dispatch")
          d.handle = async () => {
            controller.abort("INTERRUPTED_BEFORE_ALLOCATION");
            return "root";
          };
        else {
          const script = d.script.bind(d);
          d.script = async (source) => {
            const answer = await script(source);
            if (source.includes("h.allocateDatabase("))
              controller.abort("INTERRUPTED_AFTER_ACCEPTANCE");
            return answer;
          };
        }
        await host.allocateDatabase("host-storage");
        await host.script("window.effects.push(1)");
        return true;
      });
      a.policy = { ...a.policy, allocation: ownedDatabase("host-storage") };
      const result = await runPageSuite(a, () => d, {
        ...options(root),
        signal: controller.signal,
      });
      expect(result.exit).toBe(2);
      expect(result.ledger).toHaveLength(when === "before-dispatch" ? 0 : 1);
      expect(d.effects).toEqual([]);
      expect(d.stopCalls).toBe(1);
    }));
}
test("aborted allocation wait retains its actual command and callback until they join", () =>
  fixture(async (root) => {
    const d = new HostDriver(),
      release = Promise.withResolvers<void>(),
      dispatched = Promise.withResolvers<void>();
    const script = d.script.bind(d);
    d.script = async (source) => {
      const answer = await script(source);
      if (!source.includes("h.allocateDatabase(")) return answer;
      dispatched.resolve();
      await release.promise;
      return answer;
    };
    const a = adapter(async (host) => {
      await host.allocateDatabase("host-storage");
      await host.script("window.effects.push(1)");
      return true;
    });
    a.policy = { ...a.policy, allocation: ownedDatabase("host-storage") };
    a.budgets = () => ({ ...budgets, run: 300 });
    try {
      const result = await runPageSuite(a, () => d, options(root, heldCleanupMs));
      await dispatched.promise;
      const saved = JSON.stringify(result);
      expect(result.exit).toBe(2);
      expect(result.cleanup.session.status).toBe("confirmed");
      expect(result.cleanup.scratch.status).toBe("unconfirmed");
      release.resolve();
      await Bun.sleep(30);
      expect(JSON.stringify(result)).toBe(saved);
      expect(d.effects).toEqual([]);
      expect(d.stopCalls).toBe(1);
    } finally {
      release.resolve();
      await release.promise;
    }
  }));

test("late window selection cannot dispatch a retained user script after revocation", () =>
  fixture(async (root) => {
    const driver = new HostDriver();
    const original = driver.selectWindow.bind(driver);
    const selecting = Promise.withResolvers<void>();
    const expired = Promise.withResolvers<void>();
    driver.selectWindow = async (handle) => {
      if (driver.phase === "driving") {
        selecting.resolve();
        await expired.promise;
      }
      await original(handle);
    };
    let clock: HeldClock | undefined;
    let selectedBeforeExpiry = false;
    try {
      const result = await runPageSuite(
        adapter(async (host) => {
          const held = heldClock();
          clock = held;
          releaseOnExpiry(host.signal, held, expired);
          const command = host.script("window.effects.push(17);");
          await selecting.promise;
          selectedBeforeExpiry = !host.signal.aborted;
          held.step(host.remainingMs() + 1);
          await command;
          return true;
        }, expiringCase),
        () => driver,
        options(root),
      );
      expect(selectedBeforeExpiry).toBe(true);
      expect(result.outcomes.host).toMatchObject(bodyTimeout);
      expect(driver.effects).toEqual([]);
      expect(result.exit).toBe(1);
      expect(result.cleanup.session.status).toBe("confirmed");
    } finally {
      clock?.restore();
      expired.resolve();
    }
  }));
test("several individually bounded operations can exceed the operation budget in total", () =>
  fixture(async (root) => {
    const driver = new HostDriver();
    const a = adapter(async (host) => {
      const started = performance.now();
      for (let index = 0; index < 12; index++) await host.task("await Promise.resolve();");
      expect(performance.now() - started).toBeGreaterThan(100);
      return true;
    });
    a.budgets = () => ({ ...budgets, case: 1000, operation: 100 });
    const result = await runPageSuite(a, () => driver, options(root));
    expect(result.exit).toBe(0);
    expect(driver.verdicts).toEqual([{ status: "pass", result: true }]);
  }));
test("one overdue operation fails within a still-valid body deadline", () =>
  fixture(async (root) => {
    const driver = new HostDriver();
    const original = driver.selectWindow.bind(driver);
    driver.selectWindow = async (handle) => {
      if (driver.phase === "driving") await Bun.sleep(80);
      await original(handle);
    };
    const a = adapter(async (host) => {
      await host.script("window.effects.push(19);");
      return true;
    });
    a.budgets = () => ({ ...budgets, case: 1000, operation: 30 });
    const result = await runPageSuite(a, () => driver, options(root));
    expect(result.exit).not.toBe(0);
    expect(driver.effects).toEqual([]);
    expect(result.outcomes.host?.status).not.toBe("pass");
  }));

function withHostFixture(run: (root: string) => Promise<void>): () => Promise<void> {
  return () => fixture(run);
}
test("original 60-second body credits two storage intervals but no setup or shell polling", async () => {
  const now = spyOn(performance, "now").mockReturnValue(100);
  try {
    const f = unitDrive({
      hello: 20_000,
      heartbeat: 200_000,
      case: 60_000,
      teardown: 60_000,
      caseDocument: 260_000,
      group: 90_000,
      run: 300_000,
    });
    f.d.script = async () => {
      f.send({ kind: "case-teardown", caseId: "host" });
      f.send({ kind: "case-end", caseId: "host", status: "pass", result: true });
      return { kind: "void" };
    };
    await f.host.drive(async (host) => {
      now.mockReturnValue(1100);
      expect(host.remainingMs()).toBe(59_000);
      host.setTimeout(120_000);
      now.mockReturnValue(60_100);
      host.setTimeout(119_000);
      expect(host.remainingMs()).toBe(59_000);
      now.mockReturnValue(65_600);
      expect(host.remainingMs()).toBe(53_500);
      host.setTimeout(179_000);
      now.mockReturnValue(85_600);
      host.setTimeout(139_000);
      expect(host.remainingMs()).toBe(53_500);
      now.mockReturnValue(90_600);
      expect(host.remainingMs()).toBe(48_500);
      return true;
    });
    expect(f.c.outcomes.host?.status).toBe("pass");
    expect(await f.consumers.join(50)).toBe(true);
  } finally {
    now.mockRestore();
  }
});

test(
  "timeout decrease expires synchronously before the monitor and cannot revive",
  withHostFixture(async (root) => {
    const d = new HostDriver();
    let checked = false;
    const result = await runPageSuite(
      adapter(async (host) => {
        const now = spyOn(performance, "now").mockReturnValue(performance.now() + 40);
        try {
          expect(() => host.setTimeout(20)).toThrow("timed out");
          expect(host.signal.aborted).toBe(true);
          expect(() => host.setTimeout(1000)).toThrow("timed out");
          checked = true;
        } finally {
          now.mockRestore();
        }
        return true;
      }),
      () => d,
      options(root),
    );
    expect(checked).toBe(true);
    expect(result.exit).toBe(1);
    expect(result.cleanup.scratch.status).toBe("confirmed");
  }),
);

for (const timeout of [0, -1, NaN, Infinity, -Infinity]) {
  test(
    `invalid timeout ${timeout} leaves the body unchanged`,
    withHostFixture(async (root) => {
      const result = await runPageSuite(
        adapter(async (host) => {
          const before = host.remainingMs();
          expect(() => host.setTimeout(timeout)).toThrow("positive and finite");
          expect(host.signal.aborted).toBe(false);
          expect(host.remainingMs()).toBeLessThanOrEqual(before);
          return true;
        }),
        () => new HostDriver(),
        options(root),
      );
      expect(result.exit).toBe(0);
    }),
  );
}

test(
  "an already expired body rejects an extension and a returned capability stays revoked",
  withHostFixture(async (root) => {
    let captured: HostCase | undefined;
    let rejected = false;
    const result = await runPageSuite(
      adapter(async (host) => {
        captured = host;
        const expiredAt = performance.now() + host.remainingMs() + 1;
        const now = spyOn(performance, "now").mockReturnValue(expiredAt);
        try {
          // An extension well past the original case budget, still inside the document bound.
          expect(() => host.setTimeout(1000)).toThrow("timed out");
          rejected = true;
        } finally {
          now.mockRestore();
        }
        return true;
      }, expiringCase),
      () => new HostDriver(),
      options(root),
    );
    expect(rejected).toBe(true);
    expect(result.outcomes.host).toMatchObject(bodyTimeout);
    expect(result.exit).toBe(1);
    expect(() => captured?.setTimeout(1000)).toThrow();
  }),
);

test(
  "in-flight dispatch and sleep follow an extension instead of the old body timer",
  withHostFixture(async (root) => {
    const d = new HostDriver();
    const script = d.script.bind(d);
    const entered = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    d.script = async (source) => {
      if (source.includes("window.effects.push(23)")) {
        entered.resolve();
        await held.promise;
      }
      return script(source);
    };
    let clock: HeldClock | undefined;
    let crossed = false;
    try {
      const result = await runPageSuite(
        adapter(async (host) => {
          const time = heldClock();
          clock = time;
          const command = host.script("window.effects.push(23);");
          await entered.promise;
          const original = host.remainingMs();
          // The sleep's timer is armed for the original deadline; it wakes 30 ms past it.
          const sleeping = host.sleep(original + 30);
          host.setTimeout(400);
          time.step(original + 30);
          await sleeping;
          crossed = host.remainingMs() < 400 - expiringCase.case;
          expect(host.signal.aborted).toBe(false);
          held.resolve();
          await command;
          time.release();
          return true;
        }, expiringCase),
        () => d,
        { ...options(root), cleanupTimeoutMs: 500 },
      );
      expect(crossed).toBe(true);
      expect(result.exit).toBe(0);
      expect(d.effects).toEqual([23]);
      expect(result.cleanup.scratch.status).toBe("confirmed");
    } finally {
      clock?.restore();
      held.resolve();
    }
  }),
);

for (const end of ["extended", "decreased", "cancelled", "operation"] as const) {
  test(
    `an actual pending task is owned through ${end} body time`,
    withHostFixture(async (root) => {
      const d = new HostDriver(),
        held = Promise.withResolvers<void>();
      const controller = new AbortController();
      d.taskGate = held.promise;
      const script = d.script.bind(d);
      d.script = async (source) => {
        if (source.includes("h.verdict(")) {
          held.resolve();
          await d.taskCompletion;
        }
        return script(source);
      };
      let taskSettled = false;
      const a = adapter(async (host) => {
        const task = host.task("await actualPendingTask;");
        void task.then(
          () => {
            taskSettled = true;
          },
          () => {
            taskSettled = true;
          },
        );
        await d.taskEntered.promise;
        await host.script("return true;");
        host.setTimeout(400);
        if (end === "decreased") host.setTimeout(1);
        if (end === "cancelled") controller.abort("TASK_CANCELLED");
        if (end !== "extended") return task;
        await host.sleep(110);
        expect(taskSettled).toBe(false);
        await host.script("window.effects.push(29);");
        held.resolve();
        await task;
        return true;
      });
      if (end === "operation") a.budgets = () => ({ ...budgets, operation: 35 });
      try {
        const result = await runPageSuite(a, () => d, {
          ...options(root),
          signal: controller.signal,
        });
        expect(result.exit).toBe(end === "extended" ? 0 : 2);
        expect(d.effects).toEqual(end === "extended" ? [29] : []);
        if (end !== "extended") {
          expect(
            result.failures.some((failure) => failure.category === "page-task-unconfirmed"),
          ).toBe(true);
          expect(result.outcomes.host?.status).not.toBe("pass");
        }
      } finally {
        held.resolve();
        await d.taskCompletion?.catch(() => {});
      }
    }),
  );
}

for (const [limit, remainingBudget] of [
  ["run", 300],
  ["document", 2000],
  ["heartbeat", 5000],
] as const) {
  test(
    `timeout extension never changes the ${limit} clock`,
    withHostFixture(async (root) => {
      const d = new HostDriver();
      let bounded = false;
      const a = adapter(async (host) => {
        host.setTimeout(100_000);
        expect(host.remainingMs()).toBeLessThanOrEqual(remainingBudget);
        const now = spyOn(performance, "now").mockReturnValue(performance.now() + 2100);
        try {
          expect(() => host.setTimeout(200_000)).toThrow();
          bounded = true;
        } finally {
          now.mockRestore();
        }
        return true;
      });
      if (limit === "run") a.budgets = () => ({ ...budgets, run: 300 });
      if (limit === "document") a.budgets = () => ({ ...budgets, heartbeat: 5000 });
      if (limit === "heartbeat") a.budgets = () => ({ ...budgets, caseDocument: 5000 });
      await runPageSuite(a, () => d, options(root));
      expect(bounded).toBe(true);
      expect(budgets.teardown).toBe(1000);
    }),
  );
}

test(
  "the host command guard retains every initial case query parameter",
  withHostFixture(async (root) => {
    const d = new HostDriver();
    const item = adapter(async (host) => {
      const changed = new URL(d.currentURL);
      changed.searchParams.set("renderer", "changed");
      d.currentURL = changed.href;
      await host.script("window.effects.push(31);");
      return true;
    });
    const inventory = item.inventory();
    item.inventory = () =>
      inventory.map((entry) => ({ ...entry, query: () => ({ test: "1", renderer: "canvas" }) }));
    const result = await runPageSuite(item, () => d, options(root));
    expect(result.exit).toBe(2);
    expect(d.effects).toEqual([]);
    expect(JSON.stringify(result.failures)).toContain("binding changed");
  }),
);

test(
  "long sleeps cannot overflow the timer into an early successful return",
  withHostFixture(async (root) => {
    let checked = false;
    const result = await runPageSuite(
      adapter(async (host) => {
        await expect(host.sleep(2_147_483_648)).rejects.toThrow("timed out");
        checked = true;
        return true;
      }, expiringCase),
      () => new HostDriver(),
      options(root),
    );
    expect(checked).toBe(true);
    expect(result.exit).toBe(1);
  }),
);

test(
  "public holdAsset registers before evaluation and original finally releases after body failure",
  withHostFixture(async (root) => {
    const driver = new HostDriver();
    const release = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    let request: Promise<Response> | undefined;
    const a = adapter(async (host) => {
      host.holdAsset("/programs/shell-engine.wasm", async (held) => {
        entered.resolve();
        await release.promise;
        await held.continue();
      });
      try {
        request = fetch(`${driver.origin}/programs/shell-engine.wasm`, {
          headers: { Referer: driver.currentURL },
        });
        await entered.promise;
        throw new Error("ORIGINAL_BODY_ASSERTION");
      } finally {
        release.resolve();
      }
    });
    a.assets = async () => ({
      "/programs/shell-engine.wasm": new Blob(["original"], { type: "application/wasm" }),
    });
    try {
      const result = await runPageSuite(a, () => driver, options(root));
      expect(result.exit).toBe(1);
      expect(JSON.stringify(result.results)).toContain("ORIGINAL_BODY_ASSERTION");
      expect(request).toBeDefined();
      expect(await (await request)?.text()).toBe("original");
      expect(driver.navigations).toBe(3);
      expect(result.cleanup.scratch.status).toBe("confirmed");
    } finally {
      release.resolve();
      await request?.catch(() => {});
    }
  }),
);

for (const interrupted of [false, true]) {
  test(
    `actual asset callback debt forbids next case and finish after ${interrupted ? "interruption" : "response handoff"}`,
    withHostFixture(async (root) => {
      const driver = new HostDriver(),
        controller = new AbortController();
      const release = Promise.withResolvers<void>(),
        entered = Promise.withResolvers<void>();
      let request: Promise<Response> | undefined;
      const a = adapter(async (host) => {
        host.holdAsset("/programs/test-guest.wasm", async (held) => {
          await held.continue();
          entered.resolve();
          await release.promise;
        });
        request = fetch(`${driver.origin}/programs/test-guest.wasm`, {
          headers: { Referer: driver.currentURL },
        });
        expect(await (await request).text()).toBe("guest");
        await entered.promise;
        if (interrupted) controller.abort("original interruption");
        return true;
      });
      a.assets = async () => ({
        "/programs/test-guest.wasm": new Blob(["guest"], { type: "application/wasm" }),
      });
      a.budgets = () => ({ ...budgets, teardown: 80 });
      try {
        const result = await runPageSuite(a, () => driver, {
          ...options(root, heldCleanupMs),
          signal: controller.signal,
        });
        expect(result.exit).toBe(2);
        expect(driver.navigations).toBe(2);
        expect(result.runComplete).toBe(false);
        expect(result.cleanup.scratch.status).toBe("unconfirmed");
        expect(
          result.failures.some((failure) => failure.category === "host-work-unconfirmed"),
        ).toBe(true);
      } finally {
        release.resolve();
        await request?.catch(() => {});
      }
    }),
  );
}

test(
  "verdict delivery and actual body join share the deadline from synchronous revocation",
  withHostFixture(async (root) => {
    const driver = new HostDriver(),
      controller = new AbortController();
    const release = Promise.withResolvers<void>();
    let deadline = 0,
      revokedAt = 0;
    const script = driver.script.bind(driver);
    driver.script = async (source) => {
      if (source.includes("h.verdict(")) {
        await Bun.sleep(70);
        const match = /h\.verdict\(.+, ([\d.]+)\);/.exec(source);
        deadline = Number(match?.[1]);
      }
      return script(source);
    };
    const a = adapter(async () => {
      revokedAt = performance.timeOrigin + performance.now();
      controller.abort("body cancellation");
      await release.promise;
      return true;
    });
    a.budgets = () => ({ ...budgets, teardown: 110 });
    const started = performance.now();
    try {
      const result = await runPageSuite(a, () => driver, {
        ...options(root, heldCleanupMs),
        signal: controller.signal,
      });
      expect(deadline - revokedAt).toBeGreaterThan(100);
      expect(deadline - revokedAt).toBeLessThan(125);
      expect(performance.now() - started).toBeLessThan(450);
      expect(result.cleanup.scratch.status).toBe("unconfirmed");
      expect(driver.navigations).toBe(2);
    } finally {
      release.resolve();
    }
  }),
);

test("heartbeat liveness probe shares the teardown deadline and joins its command", async () => {
  const limits = {
    hello: 1000,
    heartbeat: 70,
    case: 6000,
    caseDocument: 8000,
    group: 8000,
    teardown: 90,
    run: 10_000,
  };
  const f = unitDrive(limits);
  let revokedAt = 0;
  let probeAbortedAt = 0;
  f.d.handles = async (signal?: AbortSignal) => {
    if (!signal) throw new Error("Missing probe signal");
    const stopped = Promise.withResolvers<never>();
    const abort = () => {
      probeAbortedAt = performance.now();
      stopped.reject(signal.reason);
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    return stopped.promise;
  };
  try {
    await f.host
      .drive(async (host) => {
        const revoked = Promise.withResolvers<void>();
        const abort = () => {
          revokedAt = performance.now();
          revoked.resolve();
        };
        host.signal.addEventListener("abort", abort, { once: true });
        await revoked.promise;
        return null;
      })
      .catch(() => {});
    expect(revokedAt).toBeGreaterThan(0);
    expect(probeAbortedAt).toBeGreaterThanOrEqual(revokedAt);
    expect(probeAbortedAt - f.host.teardownDeadline()).toBeLessThan(150);
    expect(performance.now() - revokedAt).toBeLessThan(500);
    expect(await f.consumers.join(50)).toBe(true);
    expect(f.c.failures.some((failure) => failure.category === "heartbeat-lost")).toBe(true);
  } finally {
    f.consumers.revoke();
    await f.d.stop();
    expect(await f.consumers.join(100)).toBe(true);
  }
}, 10_000);

test(
  "settled asset work permits final cleanup without erasing its teardown failure",
  withHostFixture(async (root) => {
    const driver = new HostDriver();
    const entered = Promise.withResolvers<void>();
    // The asset work outlives the 40 ms teardown and settles once run cleanup starts.
    const settle = Promise.withResolvers<void>();
    const stop = driver.stop.bind(driver);
    driver.stop = () => {
      settle.resolve();
      return stop();
    };
    let request: Promise<Response> | undefined;
    const a = adapter(async (host) => {
      host.holdAsset("/programs/test-guest.wasm", async (held) => {
        await held.continue();
        entered.resolve();
        await settle.promise;
      });
      request = fetch(`${driver.origin}/programs/test-guest.wasm`, {
        headers: { Referer: driver.currentURL },
      });
      expect(await (await request).text()).toBe("guest");
      await entered.promise;
      return true;
    });
    a.assets = async () => ({
      "/programs/test-guest.wasm": new Blob(["guest"], { type: "application/wasm" }),
    });
    a.budgets = () => ({ ...budgets, teardown: 40 });
    try {
      const result = await runPageSuite(a, () => driver, {
        ...options(root),
        cleanupTimeoutMs: 1000,
      });
      expect(result.exit).toBe(2);
      expect(result.runComplete).toBe(false);
      expect(result.failures.some((failure) => failure.category === "host-work-unconfirmed")).toBe(
        true,
      );
      expect(driver.navigations).toBe(2);
      expect(result.cleanup.server.status).toBe("confirmed");
      expect(result.cleanup.scratch.status).toBe("confirmed");
    } finally {
      settle.resolve();
      await request?.catch(() => {});
    }
  }),
);

function keyUnit(
  limits: Budgets = { ...budgets, case: 500, teardown: 30 },
  now = () => performance.now(),
) {
  const f = unitDrive(limits, now);
  f.d.config = { run: "r", token: "token", caseId: "host", role: "case", execution: "host" };
  f.d.currentURL = "http://fixture/";
  f.d.currentDoc = "doc";
  f.d.phase = "driving";
  const script = f.d.script.bind(f.d);
  f.d.script = async (source) => {
    if (!source.includes("h.verdict(")) return script(source);
    f.send({ kind: "case-teardown", caseId: "host" });
    const result = f.c.results.host;
    const passed = record(result) && record(result.body) && result.body.status === "pass";
    f.send(
      passed
        ? { kind: "case-end", caseId: "host", status: "pass", result: true }
        : { kind: "case-end", caseId: "host", status: "fail", error: "host body failed" },
    );
    return { kind: "void" };
  };
  return f;
}
async function keyBody(
  f: ReturnType<typeof keyUnit>,
  callback: (host: HostCase) => Promise<unknown>,
): Promise<void> {
  try {
    await f.host.drive(callback);
  } catch {}
}
/** Admits a peer document that has not said hello, as `openPeer` does before navigation. */
function silentPeer(f: ReturnType<typeof keyUnit>) {
  const transition = f.c.prepareTransition(f.state, "create", performance.now() + 15_000);
  f.send({ kind: "transition-ready", transitionId: transition.id });
  f.c.executeTransition(transition, f.state.messages.length - 1);
  const target = transition.target;
  if (!target) throw new Error("Missing peer target");
  f.c.expectPeer(f.state, target.peer, 0, target.token, target.url, "peer-handle", transition);
  return target.peer;
}
for (const expiry of ["no-hello", "run-timeout"] as const) {
  test(`a command that sees ${expiry} before the monitor records it once, attributed exactly`, async () => {
    let skew = 0;
    const limits = {
      ...budgets,
      hello: 1000,
      heartbeat: 60_000,
      case: 5000,
      teardown: 30,
      caseDocument: 60_000,
      group: 60_000,
      run: expiry === "run-timeout" ? 2000 : 60_000,
    };
    const f = keyUnit(limits, () => performance.now() + skew);
    let peer = "";
    await keyBody(f, async (host) => {
      peer = silentPeer(f);
      // Both the peer's hello and, for run-timeout, the run expire at this one clock reading. The
      // command checks before the 25 ms monitor can run.
      skew = expiry === "run-timeout" ? 3000 : 1500;
      await host.script("window.effects.push(1)");
      return true;
    });
    const expected =
      expiry === "no-hello"
        ? {
            group: "host",
            category: "no-hello",
            detail: "Host case infrastructure deadline",
            document: { doc: null, peer, generation: 0, handle: "peer-handle" },
          }
        : { group: "host", category: "run-timeout", detail: "Absolute run deadline" };
    expect(f.c.failures[0]).toEqual(expected);
    // The fake driver has no peer window, so peer cleanup adds its own unrelated failure; only a
    // generic command fault repeating this deadline is a duplicate.
    const repeated = f.c.failures.filter(
      (failure) => failure.category === "host-command" && failure.detail.includes(expiry),
    );
    expect(repeated).toEqual([]);
    expect(f.d.effects).toEqual([]);
    expect(await f.consumers.join(100)).toBe(true);
  });
}

for (const outcome of ["fulfill", "driver-error"] as const) {
  test(`press guard settling with ${outcome} during teardown preserves peer deadline without duplicate command fault`, async () => {
    let skew = 0;
    const limits = {
      ...budgets,
      hello: 1000,
      heartbeat: 60_000,
      case: 5000,
      teardown: 1000,
      caseDocument: 60_000,
      group: 60_000,
      run: 60_000,
    };
    const f = keyUnit(limits, () => performance.now() + skew);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalScript = f.d.script.bind(f.d);
    let held = false;
    let sends = 0;
    let peer = "";
    f.d.script = async (source: string) => {
      const result = await originalScript(source);
      if (held || !source.startsWith("const identity = ") || f.d.phase !== "driving") return result;
      held = true;
      entered.resolve();
      await release.promise;
      if (outcome === "driver-error") throw new Error("GUARD_TRANSPORT_LOST");
      return result;
    };
    f.d.press = async (_key, control) => {
      await control.dispatch(async () => {
        sends++;
      });
    };
    const driving = keyBody(f, async (host) => {
      peer = silentPeer(f);
      await host.press("Enter");
      return true;
    });
    try {
      await entered.promise;
      skew = 1500;
      // Wait until drive()'s finally has cleared monitoring and recorded the body verdict.
      while (!f.c.results.host) await Bun.sleep(5);
      release.resolve();
      await driving;
      expect(sends).toBe(0);
      expect(f.c.failures[0]).toEqual({
        group: "host",
        category: "no-hello",
        detail: "Host case infrastructure deadline",
        document: { doc: null, peer, generation: 0, handle: "peer-handle" },
      });
      // The fake driver has no peer window, so peer cleanup records its own peer-scoped failure.
      // Check coordinator-scoped host-command entries to verify zero duplicate deadline faults.
      const commandFaults = f.c.failures.filter(
        (failure) => failure.category === "host-command" && failure.document === undefined,
      );
      if (outcome === "fulfill") {
        expect(commandFaults).toEqual([]);
      } else {
        expect(
          commandFaults.some((failure) => failure.detail.includes("GUARD_TRANSPORT_LOST")),
        ).toBe(true);
        expect(f.host.transport.uncertain).toBe(true);
      }
      expect(await f.consumers.join(100)).toBe(true);
    } finally {
      release.resolve();
      await driving;
    }
  });
}

function pendingPlaywrightPage(url: string, pending: Promise<unknown>) {
  return fakePlaywrightPage({
    isClosed: () => false,
    url: () => url,
    evaluate: () => pending,
  });
}

test("hosted probeDocument keeps the short driver probe bound and classifies pending script as page-unresponsive", async () => {
  const barePending = Promise.withResolvers<unknown>();
  const hostedPending = Promise.withResolvers<unknown>();
  const collector = new Collector("r", ["host"], ["host"], { listIds: () => ["host"], check() {} });
  const state = collector.expect(
    { id: "host", role: "case", caseIds: ["host"], execution: "host" },
    "token",
    "http://fixture/",
    "root",
  );
  collector.receive({ run: "r", doc: "doc", seq: 0, kind: "hello", token: "token", group: "host" });
  collector.receive({ run: "r", doc: "doc", seq: 1, kind: "case-ready", caseId: "host" });
  const barePage = pendingPlaywrightPage(state.expectedURL, barePending.promise);
  const hostedPage = pendingPlaywrightPage(state.expectedURL, hostedPending.promise);
  const bare = new LocalBrowserDriver("chromium", "/unused/probe-bare", undefined, {
    page: barePage,
  });
  const wrapped = new LocalBrowserDriver("chromium", "/unused/probe-hosted", undefined, {
    page: hostedPage,
  });
  const consumers = new HostConsumers();
  const host = new HostDrive(
    wrapped,
    collector,
    state,
    consumers,
    { ...budgets, operation: 15_000, run: 30_000 },
    performance.now(),
    new AbortController().signal,
  );
  try {
    const classifications = await Promise.all([
      probeDocument(state, bare, new AbortController().signal),
      probeDocument(state, host.transport, new AbortController().signal),
    ]);
    expect(classifications).toEqual(["page-unresponsive", "page-unresponsive"]);
    expect(await consumers.join(100)).toBe(true);
  } finally {
    barePending.resolve(null);
    hostedPending.resolve(null);
    await Promise.all([bare.stop(), wrapped.stop()]);
  }
}, 10_000);

test("runPageSuite records one run-timeout when a host command sees the absolute run deadline first", () =>
  fixture(async (root) => {
    const realNow = performance.now.bind(performance);
    let skew = 0;
    const now = spyOn(performance, "now").mockImplementation(() => realNow() + skew);
    const d = new HostDriver();
    try {
      const result = await runPageSuite(
        adapter(async (host) => {
          skew = budgets.run + 1000;
          await host.script("window.effects.push(1)");
          return true;
        }),
        () => d,
        options(root),
      );
      expect(result.exit).toBe(2);
      expect(d.effects).toEqual([]);
      const runTimeouts = result.failures.filter((failure) => failure.category === "run-timeout");
      expect(runTimeouts).toEqual([
        { group: "host", category: "run-timeout", detail: "Absolute run deadline" },
      ]);
      expect(result.failures.filter((failure) => failure.category === "host-command")).toEqual([]);
    } finally {
      now.mockRestore();
    }
  }));
for (const key of ["Home", "ArrowUp", "ArrowRight", "Enter"] as const) {
  test(`host press ${key} uses the existing queue and guarded script afterward`, async () => {
    // No deadline is under test, so the clock stays still for the whole case.
    const clock = heldClock();
    try {
      const f = keyUnit();
      const effects: string[] = [];
      f.d.press = async (actual, control) => {
        await control.dispatch(async () => {
          effects.push(actual);
        });
      };
      await keyBody(f, async (host) => {
        await host.script("window.effects.push(1)");
        await host.press(key);
        await host.script("window.effects.push(2)");
        return true;
      });
      expect(effects).toEqual([key]);
      expect(f.d.effects).toEqual([1, 2]);
      expect(await f.consumers.join(100)).toBe(true);
      expect(f.c.outcomes.host?.status).toBe("pass");
      expect("press" in f.host.transport).toBe(false);
    } finally {
      clock.restore();
    }
  });
}
test("malformed runtime keys and extra press arguments reject before remote work", async () => {
  const f = keyUnit();
  const selecting = spyOn(f.d, "selectWindow");
  let checked = false;
  await keyBody(f, async (host) => {
    const before = selecting.mock.calls.length;
    for (const key of [
      undefined,
      null,
      1,
      {},
      [],
      "",
      "Control+c",
      "NumpadEnter",
      "text",
      "\uE006",
    ]) {
      expect(() => Reflect.apply(host.press, host, [key])).toThrow("Unsupported host key");
    }
    expect(() => Reflect.apply(host.press, host, ["Enter", {}])).toThrow("only a key");
    expect(selecting.mock.calls.length).toBe(before);
    checked = true;
    return true;
  });
  expect(checked).toBe(true);
  selecting.mockRestore();
});
for (const binding of [
  "run",
  "token",
  "caseId",
  "role",
  "execution",
  "url",
  "doc",
  "phase",
  "retired",
  "reporter",
  "cutoff",
  "physical",
  "handle",
] as const) {
  test(`press rejects changed ${binding} before input`, async () => {
    const f = keyUnit();
    let sent = 0;
    f.d.press = async (_key, control) => {
      await control.dispatch(async () => {
        sent++;
      });
    };
    await keyBody(f, async (host) => {
      if (["run", "token", "caseId", "role", "execution"].includes(binding))
        f.d.config[binding] = "wrong";
      if (binding === "url") f.d.currentURL = "http://wrong/";
      if (binding === "doc") f.d.currentDoc = "replacement";
      if (binding === "phase") f.d.phase = "terminal";
      if (binding === "retired") f.d.retired = true;
      if (binding === "reporter") f.d.reportFailure = "report failed";
      if (binding === "cutoff") f.state.cutoff = 0;
      if (binding === "physical") f.state.physical = "closed";
      if (binding === "handle") f.d.handle = async () => "foreign";
      await host.press("Home");
      return true;
    });
    expect(sent).toBe(0);
    expect(f.c.outcomes.host?.status).not.toBe("pass");
    expect(await f.consumers.join(100)).toBe(true);
  });
}
for (const boundary of ["select", "handle", "preflight", "first-request"] as const) {
  for (const reason of ["operation", "body", "run", "document", "collector", "reporter"] as const) {
    test(`press checks ${reason} synchronously after ${boundary} before another send`, async () => {
      const now = spyOn(performance, "now").mockReturnValue(100);
      const f = keyUnit({ ...budgets, case: 300, operation: 200, run: 1500, caseDocument: 1000 });
      let sends = 0;
      const expire = () => {
        if (reason === "operation") now.mockReturnValue(301);
        if (reason === "body") now.mockReturnValue(401);
        if (reason === "run") now.mockReturnValue(1601);
        if (reason === "document") now.mockReturnValue(1101);
        if (reason === "collector") f.c.fail("control", "sticky", f.state);
        if (reason === "reporter") f.d.reportFailure = "reporter revoked";
      };
      const select = f.d.selectWindow.bind(f.d),
        handle = f.d.handle.bind(f.d),
        script = f.d.script.bind(f.d);
      if (boundary === "select")
        f.d.selectWindow = async (value) => {
          await select(value);
          expire();
        };
      if (boundary === "handle")
        f.d.handle = async () => {
          const value = await handle();
          expire();
          return value;
        };
      if (boundary === "preflight")
        f.d.script = async (source) => {
          if (reason === "reporter") expire();
          const value = await script(source);
          if (reason !== "reporter") expire();
          return value;
        };
      f.d.press = async (_key, control) => {
        await control.dispatch(async () => {
          sends++;
          if (boundary === "first-request") expire();
        });
        await control.dispatch(async () => {
          sends++;
        });
      };
      try {
        await keyBody(f, async (host) => {
          await host.press("Home");
          return true;
        });
        expect(sends).toBe(boundary === "first-request" ? 1 : 0);
        expect(f.c.outcomes.host?.status).not.toBe("pass");
        expect(await f.consumers.join(100)).toBe(true);
      } finally {
        now.mockRestore();
      }
    });
  }
}
test("overlap reserves busy synchronously and sends no second preparation", async () => {
  const f = keyUnit();
  const held = Promise.withResolvers<void>();
  let selects = 0,
    inputs = 0;
  f.d.selectWindow = async () => {
    selects++;
    await held.promise;
  };
  f.d.press = async (_key, control) => {
    const first = control.dispatch(async () => {
      inputs++;
    });
    await expect(
      control.dispatch(async () => {
        inputs++;
      }),
    ).rejects.toThrow("Overlapping");
    expect(selects).toBe(1);
    held.resolve();
    await first;
  };
  try {
    await keyBody(f, async (host) => {
      await host.press("Enter");
      return true;
    });
    expect(inputs).toBe(0);
    expect(selects).toBe(1);
  } finally {
    held.resolve();
    expect(await f.consumers.join(100)).toBe(true);
  }
});
test("a retained dispatch rejects after normal press return while body is still active", async () => {
  const f = keyUnit();
  let retained: import("../../testing/page-runner/driver.js").DriverPressControl | undefined;
  let sends = 0;
  f.d.press = async (_key, control) => {
    retained = control;
    await control.dispatch(async () => {
      sends++;
    });
  };
  await keyBody(f, async (host) => {
    await host.press("Home");
    const selects = spyOn(f.d, "selectWindow");
    try {
      await expect(
        retained?.dispatch(async () => {
          sends++;
        }),
      ).rejects.toThrow("lease closed");
      expect(selects).not.toHaveBeenCalled();
      expect(host.signal.aborted).toBe(false);
    } finally {
      selects.mockRestore();
    }
    return true;
  });
  expect(sends).toBe(1);
  expect(f.c.outcomes.host?.status).toBe("pass");
});
for (const stage of ["preflight", "input"] as const) {
  for (const driverEnd of ["return", "throw"] as const) {
    for (const requestEnd of ["fulfill", "reject", "pending"] as const) {
      test(`early driver ${driverEnd} during ${stage}, request ${requestEnd}, holds the queue through real drainage`, async () => {
        const f = keyUnit({ ...budgets, case: 250, teardown: 30 });
        const held = Promise.withResolvers<void>(),
          entered = Promise.withResolvers<void>();
        let sends = 0,
          laterWork = 0,
          postflight = 0;
        const select = f.d.selectWindow.bind(f.d);
        f.d.selectWindow = async (value) => {
          postflight++;
          await select(value);
          if (stage === "preflight") {
            entered.resolve();
            await held.promise;
          }
        };
        let dispatch: Promise<void> | undefined;
        f.d.press = async (_key, control) => {
          dispatch = control.dispatch(async () => {
            sends++;
            entered.resolve();
            await held.promise;
          });
          void dispatch.catch(() => {});
          await entered.promise;
          if (driverEnd === "throw") throw new Error("early driver throw");
        };
        try {
          await keyBody(f, async (host) => {
            const pressing = host.press("Enter");
            const next = host.script("window.effects.push(55)").then(
              () => {
                laterWork++;
              },
              () => {},
            );
            await expect(pressing).rejects.toThrow();
            expect(await f.consumers.join(1)).toBe(false);
            if (requestEnd === "fulfill") held.resolve();
            if (requestEnd === "reject") held.reject(new Error("late request rejection"));
            await next;
            return true;
          });
          expect(laterWork).toBe(0);
          expect(f.d.effects).toEqual([]);
          expect(sends).toBe(stage === "input" ? 1 : 0);
          expect(postflight).toBe(1);
          expect(f.c.outcomes.host?.status).not.toBe("pass");
          expect(await f.consumers.join(1)).toBe(requestEnd !== "pending");
        } finally {
          held.resolve();
          await dispatch?.catch(() => {});
          expect(await f.consumers.join(100)).toBe(true);
        }
      });
    }
  }
}

for (const end of ["fulfill", "reject"] as const) {
  test(
    `real Playwright preflight timeout retains run scratch until raw ${end}, even after context close`,
    () =>
      fixture(async (root) => {
        const raw = Promise.withResolvers<unknown>();
        let evaluations = 0;
        const local = new LocalBrowserDriver("chromium", "/unused/raw-preflight", undefined, {
          page: fakePlaywrightPage({
            evaluate() {
              evaluations++;
              return raw.promise;
            },
          }),
        });
        const closed = spyOn(BrowserRunnerLifecycle.prototype, "close").mockResolvedValue();
        const driver = new HostDriver();
        const originalScript = driver.script.bind(driver),
          originalStop = driver.stop.bind(driver);
        let hold = false,
          inputs = 0,
          later = 0;
        driver.followUncertainty(local);
        driver.script = (source, signal?: AbortSignal) => {
          if (!hold || driver.phase !== "driving") return originalScript(source);
          hold = false;
          return local.script(source, signal ?? new AbortController().signal);
        };
        driver.press = async (_key, control) => {
          await control.dispatch(async () => {
            inputs++;
          });
        };
        driver.stop = () => {
          void originalStop();
          return local.stop();
        };
        const a = adapter(async (host) => {
          hold = true;
          try {
            await host.press("Home");
          } catch {}
          try {
            await host.press("Enter");
            later++;
          } catch {}
          try {
            await host.script("window.effects.push(91)");
            later++;
          } catch {}
          return true;
        });
        a.budgets = () => ({
          ...budgets,
          case: 8000,
          heartbeat: 10_000,
          operation: 5000,
          teardown: 40,
          caseDocument: 12_000,
          group: 12_000,
          run: 15_000,
        });
        try {
          const result = await runPageSuite(a, () => driver, options(root, heldCleanupMs));
          expect(result.exit).toBe(2);
          expect(result.cleanup.session.status).toBe("unconfirmed");
          expect(result.cleanup.scratch.status).toBe("unconfirmed");
          expect(closed).toHaveBeenCalledTimes(1);
          expect(JSON.stringify(result)).toContain("script timeout");
          expect(inputs).toBe(0);
          expect(later).toBe(0);
          expect(evaluations).toBe(1);
          expect(driver.effects).toEqual([]);
          const saved = JSON.stringify(result);
          if (end === "fulfill") raw.resolve({ kind: "void" });
          else raw.reject(new Error("late raw evaluation rejection"));
          expect((await local.stop()).session.status).toBe("confirmed");
          expect(JSON.stringify(result)).toBe(saved);
          expect(driver.stopCalls).toBe(1);
        } finally {
          raw.resolve(null);
          await local.stop();
          closed.mockRestore();
        }
      }),
    10_000,
  );
}
for (const end of ["fulfill", "reject", "pending"] as const) {
  test(`admitted opaque action ${end} is not rolled back, owns scratch, and blocks next task`, () =>
    fixture(async (root) => {
      const driver = new HostDriver();
      const held = Promise.withResolvers<void>();
      const edges: string[] = [];
      let dispatch: Promise<void> | undefined;
      driver.press = async (_key, control) => {
        dispatch = control.dispatch(async () => {
          edges.push("down");
          await held.promise;
          edges.push("up");
        });
        await dispatch;
      };
      let queued: Promise<void> | undefined;
      let taskEntered = false;
      void driver.taskEntered.promise.then(function markTaskEntered() {
        taskEntered = true;
      });
      const a = adapter(async (host) => {
        const pressing = host.press("Home");
        queued = host.task("await laterTask;").catch(ignoreKeyRejection);
        await expect(pressing).rejects.toThrow();
        if (end === "fulfill") held.resolve();
        if (end === "reject") held.reject(new Error("late native failure, key release unknown"));
        await queued;
        return true;
      });
      a.budgets = () => ({ ...expiringCase, teardown: 35 });
      try {
        const result = await runPageSuite(a, () => driver, options(root, heldCleanupMs));
        expect(result.exit).toBe(2);
        expect(edges).toEqual(end === "fulfill" ? ["down", "up"] : ["down"]);
        expect(taskEntered).toBe(false);
        expect(result.runComplete).toBe(false);
        expect(driver.navigations).toBe(2);
        expect(result.cleanup.scratch.status).toBe(end === "pending" ? "unconfirmed" : "confirmed");
        if (end === "pending") expect(result.cleanup.scratch.detail).toContain("Retained");
      } finally {
        held.resolve();
        await dispatch?.catch(() => {});
        await queued;
      }
    }));
}

function ignoreKeyRejection(): void {}

for (const expired of [false, true]) {
  test(`press queued behind a live script preserves ${expired ? "original admission deadline" : "ordering"}`, async () => {
    const now = spyOn(performance, "now").mockReturnValue(100);
    const f = keyUnit({ ...budgets, case: 1000, operation: 200, heartbeat: 5000 });
    const held = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    const original = f.d.script.bind(f.d);
    const order: string[] = [];
    f.d.script = async (source) => {
      if (source.includes("FIRST_QUEUED_COMMAND")) {
        entered.resolve();
        await held.promise;
        order.push("script");
      }
      return original(source);
    };
    f.d.press = async (key, control) => {
      await control.dispatch(async () => {
        order.push(key);
      });
    };
    try {
      await keyBody(f, async (host) => {
        const first = host.script("return 'FIRST_QUEUED_COMMAND';");
        await entered.promise;
        const next = host.press("Home");
        if (expired) now.mockReturnValue(301);
        held.resolve();
        await Promise.allSettled([first, next]);
        return true;
      });
      expect(order).toEqual(expired ? ["script"] : ["script", "Home"]);
      expect(await f.consumers.join(100)).toBe(true);
    } finally {
      held.resolve();
      now.mockRestore();
    }
  });
}

for (const kind of ["throw", "reject"] as const) {
  test(`synchronous send ${kind} stays sticky even if the driver catches it`, async () => {
    const f = keyUnit();
    let sends = 0;
    f.d.press = async (_key, control) => {
      await control
        .dispatch(() => {
          sends++;
          if (kind === "throw") throw new Error("synchronous send failed");
          return Promise.reject(new Error("rejected native action"));
        })
        .catch(ignoreKeyRejection);
    };
    await keyBody(f, async (host) => {
      await expect(host.press("Enter")).rejects.toThrow();
      await expect(host.task("await forbiddenTask;")).rejects.toThrow();
      return true;
    });
    expect(sends).toBe(1);
    expect(f.c.outcomes.host?.status).not.toBe("pass");
    expect(await f.consumers.join(100)).toBe(true);
  });
}

for (const stage of ["preflight", "input"] as const) {
  test(`early driver return with ${stage} still pending retains actual suite scratch`, () =>
    fixture(async (root) => {
      const driver = new HostDriver();
      const held = Promise.withResolvers<void>(),
        entered = Promise.withResolvers<void>();
      let dispatch: Promise<void> | undefined;
      let inputs = 0,
        next = false;
      const select = driver.selectWindow.bind(driver);
      driver.selectWindow = async (handle) => {
        await select(handle);
        if (stage === "preflight" && driver.phase === "driving") {
          entered.resolve();
          await held.promise;
        }
      };
      driver.press = async (_key, control) => {
        dispatch = control.dispatch(async () => {
          inputs++;
          entered.resolve();
          await held.promise;
        });
        void dispatch.catch(ignoreKeyRejection);
        await entered.promise;
      };
      const markNext = () => {
        next = true;
      };
      const a = adapter(async (host) => {
        const pressing = host.press("Enter");
        const later = host.task("await forbiddenTask;").then(markNext, ignoreKeyRejection);
        await expect(pressing).rejects.toThrow("active dispatch");
        await later;
        return true;
      });
      a.budgets = () => ({ ...budgets, teardown: 35 });
      try {
        const result = await runPageSuite(a, () => driver, options(root, heldCleanupMs));
        expect(result.exit).toBe(2);
        expect(result.cleanup.session.status).toBe("confirmed");
        expect(result.cleanup.scratch.status).toBe("unconfirmed");
        expect(result.runComplete).toBe(false);
        expect(driver.navigations).toBe(2);
        expect(inputs).toBe(stage === "input" ? 1 : 0);
        expect(next).toBe(false);
        const retained = result.cleanup.scratch.detail.match(/^Retained (.*), consumers/);
        if (!retained?.[1]) throw new Error("Missing retained scratch location");
        expect((await stat(retained[1])).isDirectory()).toBe(true);
      } finally {
        held.resolve();
        await dispatch?.catch(ignoreKeyRejection);
      }
    }));
}

class ObservedHostDriver extends HostDriver {
  readonly trace: string[] = [];
  ledger: BrowserObservation | undefined;
  override async navigate(url: string): Promise<void> {
    if (new URL(url).pathname === "/_waffle_observation_bootstrap") {
      await loadBootstrap(url);
      this.currentURL = url;
      this.trace.push("bootstrap");
      return;
    }
    if (this.ledger) {
      this.trace.push("case-navigation");
      this.ledger.created("native-fixture-worker", "https://owned.test/worker.js");
      this.ledger.requested(
        requestEvent(
          "Network.requestWillBeSent",
          {
            requestId: "early",
            frameId: "f",
            loaderId: "l",
            timestamp: 1,
            request: { url: new URL("/fs-worker.js", url).href },
          },
          1,
        ),
      );
    }
    await super.navigate(url);
  }
  async observe(binding: DriverObservationBinding) {
    expect(this.currentURL).toBe(binding.bootstrapURL);
    expect(binding.window).toBe("root");
    this.trace.push("armed");
    const ledger = new BrowserObservation("cpu-only-target", binding.consumers, async () => {
      this.trace.push("detached");
      this.ledger = undefined;
    });
    this.ledger = ledger;
    return ledger;
  }
}
async function observedHostCase(root: string): Promise<void> {
  const d = new ObservedHostDriver();
  const a = adapter(async (host) => {
    const requests: string[] = [];
    const drain = host.onRequest((url) => {
      requests.push(new URL(url).pathname);
    });
    expect(requests).toEqual(["/fs-worker.js"]);
    const first = await host.workers();
    expect(first).toHaveLength(1);
    expect((await host.workers())[0]).toBe(first[0]);
    d.ledger?.terminated("native-fixture-worker", "playwright-worker-close");
    expect(await host.workers()).toEqual([]);
    await drain();
    return { cpu: true };
  });
  const inventory = a.inventory();
  const selected = inventory[0];
  if (!selected) throw new Error("Missing CPU case");
  selected.observation = "workers-and-requests";
  a.inventory = () => inventory;
  const result = await runPageSuite(a, () => d, options(root));
  expect(result.exit).toBe(0);
  expect(d.trace).toEqual(["bootstrap", "armed", "case-navigation", "detached"]);
  expect(d.stopCalls).toBe(1);
}
test("declared observation arms before original navigation, replays requests and retires under the host owner", () =>
  fixture(observedHostCase));
async function undeclaredHostCase(root: string): Promise<void> {
  const drive = async (host: HostCase) => {
    await expect(host.workers()).rejects.toThrow("not declared");
    expect(() => host.onRequest(() => {})).toThrow("not declared");
    return null;
  };
  const result = await runPageSuite(adapter(drive), () => new HostDriver(), options(root));
  expect(result.exit).toBe(0);
}
test("undeclared browser observation refuses instead of substituting an empty inventory", () =>
  fixture(undeclaredHostCase));
