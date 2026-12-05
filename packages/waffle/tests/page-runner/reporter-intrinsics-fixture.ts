/**
 * Proves the reporter keeps the timers, fetch and abort helpers it captured before a page fixture
 * patches them. Patching them is process-wide, so `reporter.test.ts` runs this file in its own
 * process and expects the line printed at the end.
 */
import { Reporter } from "../../testing/page-runner/reporter.js";
import { record } from "../../testing/page-runner/protocol.js";

Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
let attempts = 0;
let observedTimers = 0;
let retired = false;
const reporter = new Reporter(
  "r",
  async (url, init) => {
    if (url.startsWith("/retire")) {
      retired = true;
      return Response.json({ kind: "live", retire: true });
    }
    if (++attempts === 1) throw new Error("Lost ACK");
    const body: unknown = JSON.parse(String(init.body));
    if (!record(body)) throw new Error("Missing report");
    return Response.json({ ackedThrough: body.seq });
  },
  500,
);
function refuse(name: string) {
  return () => {
    throw new Error(`Patched ${name}`);
  };
}
Reflect.set(globalThis, "fetch", refuse("fetch"));
Reflect.set(globalThis, "setTimeout", () => {
  observedTimers++;
  throw new Error("Observed reporter timeout");
});
Reflect.set(globalThis, "setInterval", refuse("setInterval"));
Reflect.set(globalThis, "clearTimeout", refuse("clearTimeout"));
Reflect.set(globalThis, "clearInterval", refuse("clearInterval"));
Reflect.set(AbortSignal, "timeout", refuse("AbortSignal.timeout"));
Reflect.set(AbortSignal, "any", refuse("AbortSignal.any"));
reporter.startHeartbeat(1000);
await reporter.send({ kind: "doc-complete" });
await reporter.readyForRetirement();
await reporter.stop();
console.log(`${retired ? "retired" : "live"} ${attempts} ${observedTimers}`);
