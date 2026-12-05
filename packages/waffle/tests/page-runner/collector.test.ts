import { storagePolicy, listIds } from "../../testing/page-runner/storage-policy.js";
import { expect, test, setDefaultTimeout } from "bun:test";
import { Collector } from "../../testing/page-runner/collector.js";
import { reportingDetailLimit } from "../../testing/page-runner/report-control.js";
import {
  exactInventory,
  parseMessage,
  storageBudgets,
  validateWorkerLabel,
  type Body,
} from "../../testing/page-runner/protocol.js";
import { storageInventory } from "../../testing/page-runner/storage-host.js";
import { opfsStorageTests, storageTests } from "../../testing/storage-browser.js";
import { SUBPROCESS_TEST_MS } from "../subprocess-caps.ts";

// Starts subprocesses or Workers that load Waffle's source: see subprocess-caps.ts.
setDefaultTimeout(SUBPROCESS_TEST_MS);
const first = "indexeddb: first",
  second = "opfs: second";
function fixture() {
  let now = 0;
  const collector = new Collector(
    "run",
    [first, second],
    [first, second],
    storagePolicy,
    () => now,
  );
  const state = collector.expect(
    { id: "case", role: "case", caseIds: [first] },
    "token",
    "http://runner/",
    "root",
  );
  let seq = 0;
  const send = (body: Body) =>
    collector.receive({ run: "run", doc: "document", seq: seq++, ...body });
  send({ kind: "hello", token: "token", group: "case" });
  return {
    collector,
    state,
    send,
    clock: (value: number) => {
      now = value;
    },
  };
}
function passed() {
  const f = fixture();
  f.send({ kind: "case-start", caseId: first });
  f.send({ kind: "case-end", caseId: first, status: "pass" });
  return f;
}
test("inventory includes each case reported by both storage factories", () => {
  const worker = "/fs-worker.js";
  const indexeddb = storageTests(worker).map(({ label }) => label);
  const opfs = opfsStorageTests(worker).map(({ label }) => label);
  expect(indexeddb.length).toBeGreaterThan(0);
  expect(opfs).toContain(
    "OPFS root starts through native channels after MessageChannel is replaced",
  );

  const required = listIds({ indexeddb, opfs });
  const inventory = storageInventory();
  expect(inventory.map(({ id }) => id)).toEqual(required);
  expect(inventory.map(({ backend, label }) => `${backend}: ${label}`)).toEqual(required);
  expect(() => exactInventory(required, required.slice(1))).toThrow();
  expect(() => exactInventory([first, second], [first, first])).toThrow();
});
test("list arrays and fulfilled Worker answer are checked rather than relabelled", () => {
  for (const value of [null, {}, { indexeddb: [], opfs: [3] }, { indexeddb: ["x", "x"], opfs: [] }])
    expect(() => listIds(value)).toThrow();
  expect(() => validateWorkerLabel("wrong", "expected")).toThrow("Wrong Worker label");
  expect(() => validateWorkerLabel(undefined, "expected")).toThrow();
});
for (const seq of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
  test(`reject invalid sequence ${seq}`, () =>
    expect(() => parseMessage({ run: "r", doc: "d", kind: "doc-complete", seq })).toThrow());
}
for (const kind of ["control", "expect", "transition", "new-window", "actions"]) {
  test(`storage v1 rejects unused ${kind}`, () => {
    const f = fixture();
    expect(() => f.collector.receive({ run: "run", doc: "document", seq: 1, kind })).toThrow();
    expect(f.collector.failures.length).toBeGreaterThan(0);
  });
}
for (const body of [
  { kind: "case-start", caseId: "unknown" },
  { kind: "case-start", caseId: second },
  { kind: "case-end", caseId: first, status: "pass" },
  { kind: "doc-complete" },
  { kind: "run-complete", remaining: [] },
] satisfies Body[]) {
  test(`illegal case transition ${JSON.stringify(body)} stays failed`, () => {
    const f = fixture();
    expect(() => f.send(body)).toThrow();
    expect(f.collector.failures.length).toBeGreaterThan(0);
  });
}
test("identical transport retry is acknowledged, new-sequence terminal is not a retry", () => {
  const f = passed();
  expect(
    f.collector.receive({
      run: "run",
      doc: "document",
      seq: 2,
      kind: "case-end",
      caseId: first,
      status: "pass",
    }),
  ).toEqual({ ackedThrough: 2 });
  expect(() => f.send({ kind: "case-end", caseId: first, status: "pass" })).toThrow();
  expect(f.collector.outcomes[first]).toEqual({ status: "pass", provisional: true });
  expect(f.collector.failures.length).toBeGreaterThan(0);
});
test("conflicting retry, duplicate hello, duplicate start and sequence gap fail", () => {
  const conflict = fixture();
  expect(() =>
    conflict.collector.receive({
      run: "run",
      doc: "document",
      seq: 0,
      kind: "hello",
      token: "wrong",
      group: "case",
    }),
  ).toThrow();
  const duplicate = fixture();
  duplicate.send({ kind: "case-start", caseId: first });
  expect(() => duplicate.send({ kind: "case-start", caseId: first })).toThrow();
  const gap = fixture();
  expect(() =>
    gap.collector.receive({ run: "run", doc: "document", seq: 10, kind: "doc-complete" }),
  ).toThrow();
  const hello = fixture();
  expect(() => hello.send({ kind: "hello", token: "token", group: "case" })).toThrow();
});
test("pass then window error cannot become a clean pass", () => {
  const f = passed();
  f.send({ kind: "error", message: "late rejection" });
  f.send({ kind: "doc-complete" });
  expect(f.collector.failures).toContainEqual({
    group: "case",
    category: "page-error",
    detail: "late rejection",
  });
});
test("list and finish page errors have run/group failures without a running case", () => {
  for (const role of ["list", "finish"] as const) {
    const collector = new Collector("run", [], [], storagePolicy);
    collector.expect({ id: role, role, caseIds: [] }, role, "http://runner/", "root");
    collector.receive({ run: "run", doc: role, seq: 0, kind: "hello", token: role, group: role });
    collector.receive({ run: "run", doc: role, seq: 1, kind: "error", message: `${role} failed` });
    expect(collector.failures.map((failure) => failure.group)).toEqual([role]);
  }
});
test("case pass remains provisional through doc-complete until acknowledged retirement", () => {
  const f = passed();
  f.send({ kind: "doc-complete" });
  expect(() => f.collector.retire(f.state, 3)).toThrow();
  f.state.retiring = true;
  f.send({ kind: "retire-ready" });
  f.collector.retire(f.state, 4);
  expect(f.collector.outcomes[first]).toEqual({ status: "pass", provisional: false });
});
test("an old report cannot enter the next group and old heartbeats cannot extend it", () => {
  const f = passed();
  f.send({ kind: "doc-complete" });
  f.state.retiring = true;
  f.send({ kind: "retire-ready" });
  f.collector.retire(f.state, 4);
  const next = f.collector.expect(
    { id: "next", role: "case", caseIds: [second] },
    "next",
    "http://next/",
    "root",
  );
  f.clock(5000);
  f.collector.heartbeat({
    run: "run",
    doc: "document",
    kind: "heartbeat",
    failure: null,
    detail: null,
  });
  expect(next.heartbeatAt).toBe(0);
  expect(() => f.send({ kind: "error", message: "after cutoff" })).toThrow("cutoff");
  expect(f.collector.failures).toHaveLength(0);
  expect(f.collector.outcomes[second]).toEqual({ status: "pending" });
});
test("unexpected old document report before cutoff is sticky and attributed to old group", () => {
  const f = passed();
  f.collector.expect(
    { id: "next", role: "case", caseIds: [second] },
    "next",
    "http://next/",
    "root",
  );
  expect(() => f.send({ kind: "error", message: "not retired" })).toThrow();
  expect(f.collector.failures[0]?.group).toBe("case");
});
test("fake monotonic clock separates live-heartbeat case deadline and reporting loss", () => {
  const f = fixture(),
    budgets = { ...storageBudgets, run: 300_000 };
  f.send({ kind: "case-start", caseId: first });
  f.clock(budgets.case - 1_000);
  f.collector.heartbeat({
    run: "run",
    doc: "document",
    kind: "heartbeat",
    failure: null,
    detail: null,
  });
  expect(f.collector.deadline(budgets, 0)).toBeNull();
  f.clock(budgets.case);
  expect(f.collector.deadline(budgets, 0)).toBe("case-hang");
  const terminal = passed();
  terminal.clock(10_000);
  expect(terminal.collector.deadline(budgets, 0)).toBe("heartbeat-lost");
  terminal.clock(budgets.group);
  terminal.collector.heartbeat({
    run: "run",
    doc: "document",
    kind: "heartbeat",
    failure: null,
    detail: null,
  });
  expect(terminal.collector.deadline(budgets, 0)).toBe("group-timeout");
  terminal.clock(300_000);
  expect(terminal.collector.deadline(budgets, 0)).toBe("run-timeout");
});
test("exact run allocation ledger includes derived names and rejects foreign allocations", () => {
  const f = fixture();
  f.send({ kind: "case-start", caseId: first });
  for (const suffix of ["x", "x-0", "x-1"])
    f.send({
      kind: "allocation",
      entry: { kind: "indexeddb", name: `waffle-diskfs-bun-wasm-storage-test-run-${suffix}` },
    });
  expect(f.collector.ledger).toHaveLength(3);
  expect(() =>
    f.send({
      kind: "allocation",
      entry: { kind: "indexeddb", name: "waffle-diskfs-bun-wasm-storage-test-foreign" },
    }),
  ).toThrow();
});

function opfsAllocation(name: string) {
  const collector = new Collector("run", [second], [second], storagePolicy);
  collector.expect(
    { id: "opfs", role: "case", caseIds: [second] },
    "token",
    "http://runner/",
    "root",
  );
  collector.receive({
    run: "run",
    doc: "opfs-doc",
    seq: 0,
    kind: "hello",
    token: "token",
    group: "opfs",
  });
  collector.receive({ run: "run", doc: "opfs-doc", seq: 1, kind: "case-start", caseId: second });
  return {
    collector,
    report: {
      run: "run",
      doc: "opfs-doc",
      seq: 2,
      kind: "allocation",
      entry: { kind: "opfs-directory", name },
    },
  };
}
function malformedOpfsName(variant: string, logical: string, canonical: string): string {
  if (variant === "foreign-prefix") return `foreign!!${canonical}`;
  if (variant === "padding") return `bun-wasm-${canonical}=`;
  return `bun-wasm-${btoa(` ${JSON.stringify(logical)}`).replaceAll("=", "")}`;
}
for (const variant of ["foreign-prefix", "padding", "noncanonical-json"]) {
  test(`OPFS ledger rejects ${variant} before accepting cleanup authority`, () => {
    const logical = "bun-wasm-opfs-test-run-own";
    const canonical = btoa(JSON.stringify(logical))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
    const name = malformedOpfsName(variant, logical, canonical);
    const { collector, report } = opfsAllocation(name);
    expect(() => collector.receive(report)).toThrow();
    expect(collector.ledger).toHaveLength(0);
  });
}
test("malformed retired-document reports respect cutoff rather than failing the next group", () => {
  const f = passed();
  f.send({ kind: "doc-complete" });
  f.state.retiring = true;
  f.send({ kind: "retire-ready" });
  f.collector.retire(f.state, 4);
  f.collector.expect(
    { id: "next", role: "case", caseIds: [second] },
    "next",
    "http://next/",
    "root",
  );
  expect(() =>
    f.collector.receive({ run: "run", doc: "document", seq: 5, kind: "unknown" }),
  ).toThrow("cutoff");
  expect(f.collector.failures).toHaveLength(0);
});
test("malformed reports from an observed older document keep their original group", () => {
  const f = passed();
  f.collector.expect(
    { id: "next", role: "case", caseIds: [second] },
    "next",
    "http://next/",
    "root",
  );
  expect(() =>
    f.collector.receive({ run: "run", doc: "document", seq: 5, kind: "unknown" }),
  ).toThrow();
  expect(f.collector.failures.map((failure) => failure.group)).toEqual(["case"]);
});

function hostFixture() {
  let now = 0;
  const collector = new Collector(
    "host-run",
    ["host"],
    ["host"],
    { listIds: () => ["host"], check() {} },
    () => now,
  );
  const state = collector.expect(
    { id: "host", role: "case", caseIds: ["host"], execution: "host" },
    "token",
    "http://runner/",
    "root",
  );
  let sequence = 0;
  const send = (body: Body) =>
    collector.receive({ run: "host-run", doc: "doc", seq: sequence++, ...body });
  send({ kind: "hello", token: "token", group: "host" });
  return {
    collector,
    state,
    send,
    clock(value: number) {
      now = value;
    },
  };
}
test("host case admission, body, task and teardown transitions stay distinct", () => {
  const f = hostFixture();
  f.send({ kind: "case-ready", caseId: "host" });
  f.clock(100);
  f.collector.beginHost(f.state, "host");
  f.collector.registerTask(f.state, "task");
  f.send({ kind: "task-end", caseId: "host", operation: "task", status: "pass" });
  f.clock(200);
  f.send({ kind: "case-teardown", caseId: "host" });
  expect(f.state.host).toEqual({ kind: "teardown", enteredAt: 200 });
  f.send({
    kind: "case-end",
    caseId: "host",
    status: "fail",
    error: "BODY; DISPOSAL",
    result: { body: "BODY", teardown: "DISPOSAL" },
  });
  expect(f.collector.results.host).toEqual({ body: "BODY", teardown: "DISPOSAL" });
  expect(f.collector.failures).toEqual([]);
});
for (const body of [
  { kind: "case-start", caseId: "host" },
  { kind: "case-ready", caseId: "wrong" },
  { kind: "case-teardown", caseId: "host" },
  { kind: "task-end", caseId: "host", operation: "unregistered", status: "pass" },
] satisfies Body[]) {
  test(`host rejects out-of-phase report ${body.kind} before mutation`, () => {
    const f = hostFixture();
    expect(() => f.send(body)).toThrow();
    expect(f.collector.outcomes.host?.status).toBe("pending");
    expect(f.state.host?.kind).toBe("awaiting-ready");
    expect(f.state.tasks.size).toBe(0);
  });
}
test("page-driven case cannot accept host admission", () => {
  const f = fixture();
  expect(() => f.send({ kind: "case-ready", caseId: first })).toThrow();
});
test("host task wait expiry does not retire execution or make a no-op hook containment", () => {
  const f = hostFixture();
  f.send({ kind: "case-ready", caseId: "host" });
  f.collector.beginHost(f.state, "host");
  f.collector.registerTask(f.state, "late-module");
  f.send({ kind: "case-teardown", caseId: "host" });
  f.send({
    kind: "case-end",
    caseId: "host",
    status: "fail",
    error: "body timeout",
    result: { teardown: { status: "pass" } },
  });
  expect(f.state.tasks.get("late-module")).toEqual({ status: "pending" });
  f.send({ kind: "task-end", caseId: "host", operation: "late-module", status: "pass" });
  expect(f.state.tasks.get("late-module")).toEqual({ status: "pass" });
  expect(f.collector.outcomes.host?.status).toBe("fail");
});
test("host document and hook reporting clocks do not reuse the original body budget", () => {
  const f = hostFixture();
  const b = {
    hello: 20,
    heartbeat: 10000,
    case: 60,
    teardown: 60,
    caseDocument: 150,
    group: 90,
    run: 2160,
  };
  f.send({ kind: "case-ready", caseId: "host" });
  f.clock(10);
  f.collector.beginHost(f.state, "host");
  f.clock(70);
  f.send({ kind: "case-teardown", caseId: "host" });
  f.clock(130);
  expect(f.collector.deadline(b, 0)).toBeNull();
  f.clock(150);
  expect(f.collector.deadline(b, 0)).toBe("group-timeout");
});

test("failed compact evidence is checked before terminal classification or result mutation", () => {
  const f = fixture();
  f.send({ kind: "case-start", caseId: first });
  expect(() =>
    f.send({
      kind: "case-end",
      caseId: first,
      status: "fail",
      error: "ORIGINAL",
      result: "x".repeat(48 * 1024),
    }),
  ).toThrow("oversized");
  expect(f.collector.outcomes[first]?.status).toBe("running");
  expect(f.collector.results).toEqual({});
});
test("pre-start host admission remains bounded by the startup clock", () => {
  const f = hostFixture();
  f.clock(20);
  expect(
    f.collector.deadline(
      { hello: 20, heartbeat: 100, case: 60, group: 90, caseDocument: 150, run: 2160 },
      0,
    ),
  ).toBe("no-case-ready");
  expect(f.collector.outcomes.host?.status).toBe("pending");
});
const heartbeatDetail = "Collector heartbeat failed after 10004 ms: TimeoutError: signal timed out";
test("a page reporting failure keeps the page's own reason next to its category", () => {
  const f = fixture();
  f.collector.heartbeat({
    run: "run",
    doc: "document",
    kind: "heartbeat",
    failure: "cancelled",
    detail: heartbeatDetail,
  });
  expect(f.collector.failures.map(({ category, detail }) => [category, detail])).toEqual([
    ["page-reporting", `cancelled: ${heartbeatDetail}`],
  ]);
});
test("a heartbeat without a bounded failure detail is refused", () => {
  for (const detail of [undefined, 7, "x".repeat(reportingDetailLimit + 1)]) {
    const f = fixture();
    expect(() =>
      f.collector.heartbeat({
        run: "run",
        doc: "document",
        kind: "heartbeat",
        failure: null,
        detail,
      }),
    ).toThrow("Unbound heartbeat");
  }
});
