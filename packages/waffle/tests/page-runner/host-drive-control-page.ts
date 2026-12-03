import {
  startPage,
  cleanupStorage,
  type HostPageRun,
} from "@waffle-os/runtime/testing/page-runner/page";
import { record } from "../../testing/page-runner/protocol.js";

declare const HOST_CONTROL: string;
type Request = { mode: string };
declare global {
  interface Window {
    __queryInitial?: string;
    __queryOpens?: number;
    __hostFixture?: { value: number; disposed: number };
  }
}
if (HOST_CONTROL.startsWith("query-deadline")) {
  window.__queryInitial = location.search;
  window.__queryOpens = 0;
  const open = indexedDB.open.bind(indexedDB);
  indexedDB.open = (...args) => {
    window.__queryOpens = (window.__queryOpens ?? 0) + 1;
    return open(...args);
  };
}
let hookClockFloor = 0;
if (HOST_CONTROL === "separate-hook" && window.__suiteConfiguration.role === "case") {
  const now = performance.now.bind(performance);
  performance.now = () => Math.max(now(), hookClockFloor);
}
const originalFetch = globalThis.fetch.bind(globalThis);
let lostTaskAck = false;
if (["retry", "admission-ack", "teardown-report", "final-ack"].includes(HOST_CONTROL)) {
  Reflect.set(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await originalFetch(input, init);
    const body = String(init?.body);
    if (HOST_CONTROL === "final-ack" && body.includes('"kind":"retire-ready"'))
      throw new Error("Lost final ACK");
    if (HOST_CONTROL === "teardown-report" && body.includes('"kind":"case-teardown"'))
      await new Promise((resolve) => setTimeout(resolve, 200));
    if (HOST_CONTROL === "admission-ack" && !lostTaskAck && body.includes('"kind":"case-ready"')) {
      lostTaskAck = true;
      // Twice the 150 ms admission-ack case budget: a clock started at receipt expires.
      await new Promise((resolve) => setTimeout(resolve, 300));
      throw new Error("Lost admission ACK");
    }
    if (
      HOST_CONTROL === "retry" &&
      !lostTaskAck &&
      String(init?.body).includes('"kind":"task-end"')
    ) {
      lostTaskAck = true;
      throw new Error("Synthetic lost task acknowledgement");
    }
    return response;
  });
}
const run: HostPageRun<Request> = {
  kind: "host",
  async teardown(request, body) {
    const fixture = window.__hostFixture;
    if (fixture) fixture.disposed++;
    if (request.mode === "disposal-fail") throw new Error("DISPOSAL_FAILURE");
    if (request.mode === "large-errors") throw new Error('😀\u0000"\\'.repeat(16_384));
    if (request.mode === "disposal-hang") await new Promise(() => {});
    if (request.mode === "sync-hook") {
      const until = performance.now() + 80;
      while (performance.now() < until) performance.now();
    }
    if (request.mode === "separate-hook" && body.status === "pass") {
      const result = body.result;
      if (
        !record(result) ||
        typeof result.bodyDeadline !== "number" ||
        !Number.isFinite(result.bodyDeadline)
      )
        throw new Error("Missing body deadline");
      // Settle past the body cutoff without spending the host's retirement budget.
      hookClockFloor = result.bodyDeadline - performance.timeOrigin + 1;
    }
    if (
      ["verdict-delivery", "teardown-report", "interruption", "deadline-teardown"].includes(
        request.mode,
      )
    )
      await new Promise((resolve) => setTimeout(resolve, 80));
    if (request.mode === "late-error")
      setTimeout(() => {
        throw new Error("LATE_PAGE_ERROR");
      }, 0);
    return { disposed: fixture?.disposed ?? 0, unavailable: true, bodyStatus: body.status };
  },
};
startPage<Request>({
  list: async () => {
    if (window.__hostFixture) throw new Error("List installed fixture");
    return { ids: ["host", "unselected"] };
  },
  run,
  finish: async (ledger) => {
    if (window.__hostFixture) throw new Error("Finish installed fixture");
    return HOST_CONTROL.startsWith("query-deadline") ? cleanupStorage(ledger) : ledger.slice();
  },
});
