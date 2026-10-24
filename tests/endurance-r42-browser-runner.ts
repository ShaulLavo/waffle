import { formatEnduranceFailure, type runMixedEndurance } from "./endurance-r42-browser.js";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Browser, ConsoleMessage, Worker as BrowserWorker } from "playwright";
import { BrowserRunnerLifecycle, browserBundle } from "./browser-runner-lifecycle.js";
import type { EnduranceEvent } from "./endurance-r42-contract.js";

type Receipt = Awaited<ReturnType<typeof runMixedEndurance>>;
function workerMain() {
  const emit = (event: EnduranceEvent) => globalThis.postMessage({ kind: "event", event });
  globalThis.onmessage = async () => {
    let describe = (error: unknown) =>
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    try {
      const path = "/endurance.js";
      const module: {
        runMixedEndurance: typeof runMixedEndurance;
        formatEnduranceFailure: typeof formatEnduranceFailure;
      } = await import(path);
      describe = module.formatEnduranceFailure;
      const result = await module.runMixedEndurance(emit);
      globalThis.postMessage({ kind: "done", result });
    } catch (error) {
      globalThis.postMessage({
        kind: "error",
        error: describe(error),
      });
    }
  };
}
function pageRequest(): Promise<Receipt> {
  const completion = Promise.withResolvers<Receipt>();
  const worker = new Worker("/worker.js", { type: "module" });
  worker.onmessage = (
    event: MessageEvent<
      | { kind: "event"; event: EnduranceEvent }
      | { kind: "done"; result: Receipt }
      | { kind: "error"; error: string }
    >,
  ) => {
    const value = event.data;
    if (value.kind === "event") {
      console.log(`r42-event ${JSON.stringify(value.event)}`);
      return;
    }
    worker.terminate();
    if (value.kind === "error") completion.reject(new Error(value.error));
    else completion.resolve(value.result);
  };
  worker.onerror = (event) => {
    worker.terminate();
    completion.reject(new Error(event.message));
  };
  worker.onmessageerror = () => {
    worker.terminate();
    completion.reject(new Error("endurance worker decode failure"));
  };
  worker.postMessage(null);
  return completion.promise;
}
function consoleEvent(message: ConsoleMessage, record: (value: unknown) => void) {
  if (!message.text().startsWith("r42-event ")) return;
  record(JSON.parse(message.text().slice(10)));
}

function observe(worker: BrowserWorker) {
  const completion = Promise.withResolvers<void>();
  worker.once("close", () => completion.resolve());
  return completion.promise;
}
async function nativeCase(browser: Browser, origin: string, record: (value: unknown) => void) {
  const closed: Promise<void>[] = [];
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    page.on("console", (message) => consoleEvent(message, record));
    page.on("pageerror", (error) => record({ kind: "pageerror", error: error.stack }));
    page.on("worker", (worker) => closed.push(observe(worker)));
    await page.goto(origin);
    const result = await page.evaluate(pageRequest);
    await context.close();
    await Promise.all(closed);
    if (closed.length !== 1) throw new Error("exact original endurance worker not observed");
    record({ kind: "workerClosed", count: closed.length });
    return result;
  } finally {
    await context.close();
  }
}
export async function runEnduranceBrowser(path: string | undefined) {
  if (!path) throw new Error("ENDURANCE_R42_REPORT must name a new evidence file");
  writeFileSync(path, "", { flag: "wx" });
  const record = (value: unknown) => appendFileSync(path, `${JSON.stringify(value)}\n`);
  const lifecycle = new BrowserRunnerLifecycle(120000);
  try {
    await lifecycle.init();
    record({
      kind: "manifest",
      base: "b80e8dfcef0e27392121190fca8023bacca46e53",
      scratch: lifecycle.scratch,
      at: new Date().toISOString(),
    });
    const origin = lifecycle.serve({
      "/": "<!doctype html><title>Mixed component endurance r42</title>",
      "/worker.js": `(${workerMain.toString()})();`,
      "/endurance.js": await browserBundle(resolve(import.meta.dir, "endurance-r42-browser.ts")),
    });
    const browser = await lifecycle.launch("chromium");
    record({ kind: "browser", version: browser.version(), origin });
    const result = await nativeCase(browser, origin, record);
    record({ kind: "result", result });
  } catch (error) {
    record({
      kind: "runnerFailed",
      error: formatEnduranceFailure(error),
    });
    throw error;
  } finally {
    await lifecycle.close();
    record({
      kind: "runnerCleanup",
      scratch: lifecycle.scratch,
      removed: !existsSync(lifecycle.scratch),
    });
  }
}
if (import.meta.main) await runEnduranceBrowser(process.env.ENDURANCE_R42_REPORT);
