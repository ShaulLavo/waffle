import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandAdapter, type CommandRequest } from "./command-suites.js";
import { checkedGuestWatchControl } from "./guest-watch-controls-runner.js";
import { FakeDriver, type FakeCommand, type FakeMode } from "./fake-driver.js";
import {
  runPageSuite,
  type RunOptions,
  type SuiteAdapter,
} from "../../testing/page-runner/suite-host.js";

// Above the generous budgets below, so a budget, not the runner, decides a slow run.
setDefaultTimeout(30_000);
/**
 * The fake driver sends no heartbeats, so the heartbeat budget must cover a whole document.
 * Generous budgets keep a host pause, such as a full collection in a large shared heap, from
 * adding a heartbeat-lost failure. A pause over the old 500 ms turned every exit 1 into exit 2.
 */
const generous: NonNullable<RunOptions["budgets"]> = {
  hello: 5_000,
  heartbeat: 5_000,
  case: 5_000,
  group: 8_000,
  run: 20_000,
};
/** Blocks the whole process once after its first document completes, as a long collection can. */
class PausingDriver extends FakeDriver {
  constructor(
    mode: FakeMode,
    command: FakeCommand,
    private pauseMs: number,
  ) {
    super(mode, command);
  }
  protected override async completeDocument(): Promise<void> {
    await super.completeDocument();
    const until = performance.now() + this.pauseMs;
    this.pauseMs = 0;
    while (performance.now() < until);
  }
}
async function control(
  adapter: SuiteAdapter<CommandRequest>,
  command: Omit<FakeCommand, "list"> & { list?: unknown },
  mode: FakeMode = "pass",
  options: Partial<RunOptions> = {},
  pauseMs = 0,
) {
  const root = await mkdtemp(join(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir(), "cmd-host-"));
  const ids = adapter.inventory().map((item) => item.id);
  const driver = new PausingDriver(mode, { list: { ids }, ...command }, pauseMs);
  try {
    const result = await runPageSuite(adapter, () => driver, {
      assets: {},
      resultPath: join(root, "result.json"),
      scratchRoot: root,
      budgets: generous,
      ...options,
    });
    expect(await Bun.file(join(root, "result.json")).json()).toEqual(result);
    expect(driver.stopCalls).toBe(options.signal?.aborted ? 0 : 1);
    expect(result.cleanup.storage).toEqual({
      status: "not-created",
      detail: "suite declares no durable allocations",
    });
    expect(result.ledger).toEqual([]);
    return result;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const guest = commandAdapter("guest-watch");
test("one command retains the actual result and retires every document", async () => {
  const actual = { early: 101, late: 99, quietWakes: 4, relay: { iterations: 200_000 } };
  const result = await control(guest, { result: actual });
  expect(result.suite).toBe("guest-watch");
  expect(result.required).toHaveLength(1);
  expect(result.selected).toEqual(result.required);
  expect(result.omitted).toEqual([]);
  expect(result.results).toEqual({ ["guest-watch: guestWatchCase"]: actual });
  expect(result.documents.map((doc) => doc.group)).toEqual([
    "list",
    "guest-watch: guestWatchCase",
    "finish",
  ]);
  expect(result.documents.every((doc) => doc.doc !== null && doc.cutoff !== null)).toBe(true);
  expect(Object.values(result.outcomes)).toEqual([{ status: "pass", provisional: false }]);
  expect(result.failures).toEqual([]);
  expect(result.exit).toBe(0);
});
for (const actual of [
  null,
  [],
  "200",
  { early: null, late: 200 },
  { early: true, late: 199 },
  { early: -1, late: 201 },
  { early: 0.5, late: 199.5 },
  { early: 1 },
  { early: 1, late: 198 },
]) {
  test(`guest result check fails without a protocol error for ${JSON.stringify(actual)}`, async () => {
    const result = await control(guest, { result: actual });
    expect(result.exit).toBe(1);
    expect(result.runComplete).toBe(true);
    expect(result.results).toEqual({ ["guest-watch: guestWatchCase"]: actual });
    expect(result.failures).toEqual([]);
    expect(Object.values(result.outcomes)[0]).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("Host assertion"),
    });
  });
}
for (const list of [
  null,
  {},
  { ids: [2] },
  { ids: [] },
  { ids: ["foreign"] },
  { ids: ["x", "x"] },
]) {
  test(`malformed or incomplete command inventory fails ${JSON.stringify(list)}`, async () => {
    const result = await control(guest, {
      list,
      result: { early: 100, late: 100, relay: { iterations: 200_000 } },
    });
    expect(result.exit).toBe(2);
    expect(result.results).toEqual({});
    expect(result.failures.some((item) => item.category === "protocol")).toBe(true);
  });
}
test("missing result is a protocol failure rather than a host assertion", async () => {
  const result = await control(guest, {});
  expect(result.exit).toBe(2);
  expect(result.results).toEqual({});
  expect(
    result.failures.some((item) => item.detail.includes("Missing required command result")),
  ).toBe(true);
});
test("direct multibyte overflow cannot bypass the collector result bound", async () => {
  const result = await control(guest, { result: { text: "界".repeat(17_000) } });
  expect(result.exit).toBe(2);
  expect(result.results).toEqual({});
  expect(result.failures.some((item) => item.detail.includes("oversized"))).toBe(true);
});
// A 900 ms pause exceeds both fixture deadlines that used to apply: the 500 ms heartbeat and
// the 800 ms group budget a retirement test once relied on.
for (const pauseMs of [0, 900]) {
  const paused = pauseMs ? ` through a ${pauseMs} ms host pause` : "";
  test(`a pass without retirement is not final success${paused}`, async () => {
    const result = await control(
      guest,
      { result: { early: 100, late: 100, relay: { iterations: 200_000 } } },
      "close",
      {},
      pauseMs,
    );
    expect(result.exit).toBe(2);
    expect(Object.values(result.outcomes)).toEqual([{ status: "pass", provisional: true }]);
  });
  test(`a guest result check failure stays exit 1${paused}`, async () => {
    const result = await control(guest, { result: { early: 1 } }, "pass", {}, pauseMs);
    expect(result.exit).toBe(1);
    expect(result.failures).toEqual([]);
  });
}
test("command allocations are rejected and interrupted finish grants no cleanup authority", async () => {
  const result = await control(guest, {
    result: { early: 100, late: 100, relay: { iterations: 200_000 } },
    allocation: { kind: "indexeddb", name: "foreign" },
  });
  expect(result.exit).toBe(2);
  expect(result.runComplete).toBe(true);
  expect(result.documents.at(-1)?.group).toBe("cleanup-finish");
  expect(result.failures.some((item) => item.category === "protocol")).toBe(true);
});
test("pre-entry interruption creates no command storage or driver", async () => {
  const result = await control(guest, {}, "pass", { signal: AbortSignal.abort("cancelled") });
  expect(result.exit).toBe(2);
  expect(result.documents).toEqual([]);
  expect(result.cleanup.session.status).toBe("not-created");
});

for (const relay of [
  undefined,
  null,
  {},
  { iterations: 0 },
  { iterations: 199_999 },
  { iterations: "200000" },
]) {
  test(`guest watch cannot pass without complete relay result ${JSON.stringify(relay)}`, async () => {
    const actual = { early: 100, late: 100, relay };
    const result = await control(guest, { result: actual });
    expect(result.exit).toBe(1);
    expect(() => checkedGuestWatchControl(result, "missing-relay")).not.toThrow();
    expect(result.runComplete).toBe(true);
    expect(Object.values(result.results)).toEqual([actual]);
    expect(result.failures).toEqual([]);
    expect(Object.values(result.outcomes)[0]).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("relay proof did not finish"),
    });
  });
}
