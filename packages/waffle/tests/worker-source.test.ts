import { expect, test } from "bun:test";
import { RuntimeService, serviceWorkerSource } from "../browser/worker/source.ts";

const source = new URL("../browser/worker/source.ts", import.meta.url).href;

/** Runs `body` in a fresh Bun with no DOM `Worker`, as on Node, and returns what it printed. */
function withoutDomWorker(body: string): string {
  const script = `
    globalThis.Worker = undefined;
    const { RuntimeService, createModuleWorker, serviceWorkerSource } = await import(${JSON.stringify(source)});
    const message = (run) => { try { run(); return "started"; } catch (error) { return error.constructor.name + ": " + error.message; } };
    ${body}
  `;
  const child = Bun.spawnSync([process.execPath, "--eval", script], { stderr: "pipe" });
  expect(child.stderr.toString()).toBe("");
  return child.stdout.toString();
}

test("a host with a DOM Worker falls back to one shared default per service", () => {
  const first = serviceWorkerSource(RuntimeService.Notification, undefined);
  expect(serviceWorkerSource(RuntimeService.Notification, undefined)).toBe(first);
  expect(serviceWorkerSource(RuntimeService.Filesystem, undefined)).not.toBe(first);
  const given = () => new Worker("data:text/javascript,");
  expect(serviceWorkerSource(RuntimeService.Notification, given)).toBe(given);
});

test("without a DOM Worker, a missing source names the key and the remedy that supplies it", () => {
  const lines = withoutDomWorker(`
    console.log(message(() => serviceWorkerSource(RuntimeService.Filesystem, undefined)));
    console.log(message(() => serviceWorkerSource(RuntimeService.Gpu, undefined)));
  `).split("\n");
  expect(lines[0]).toBe(
    "TypeError: This host has no DOM Worker to start the fs service: pass workers.fs " +
      "(on Node, workers: nodeWorkers() from @waffle-os/runtime/adapter/node)",
  );
  // nodeWorkers() has no GPU entry, so the GPU error does not send the reader there.
  expect(lines[1]).toBe(
    "TypeError: This host has no DOM Worker to start the gpu service: the GPU service is " +
      "browser-only, so pass workers.gpu as a Worker factory",
  );
});

test("without a DOM Worker, a URL source fails with a TypeError and a factory still starts", () => {
  const lines = withoutDomWorker(`
    console.log(message(() => createModuleWorker("/fs-worker.js")));
    console.log(message(() => createModuleWorker(() => ({}))));
  `).split("\n");
  expect(lines[0]).toBe(
    "TypeError: This host has no DOM Worker to start /fs-worker.js: pass a Worker factory " +
      "(on Node, workers: nodeWorkers() from @waffle-os/runtime/adapter/node)",
  );
  expect(lines[1]).toBe("started");
});
