import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { engines, runIsolatedPages } from "./isolated-page-runner.js";
import type { LibcProcessReport } from "./libc-process-browser.js";

// The libc process fixture on real Waffle Workers. `bun run test:libc` builds the fixture and
// runs it natively too; every engine must print the native expected output.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;
if (!fixtures) throw new Error("set WAFFLE_LIBC_FIXTURES to the built libc fixture directory");
const wasm = new Uint8Array(readFileSync(resolve(fixtures, "libc-process.wasm")));
const expected = readFileSync(
  resolve(import.meta.dirname, "fixtures/libc-process.expected"),
  "utf8",
);

await runIsolatedPages({
  label: "libc-process-browser",
  scratchRoot: resolve(process.env.WASI_LIBC_SCRATCH_ROOT ?? "/work/tmp"),
  scratchPrefix: "wlibc-process-",
  port: 0,
  sources: {
    "/tests.js": "libc-process-browser.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
  },
  route: (path, headers) =>
    path === "/libc-process.wasm"
      ? new Response(wasm, { headers: { ...headers, "content-type": "application/wasm" } })
      : undefined,
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name();
    const report: LibcProcessReport = await page.evaluate(async () => {
      const path = "/tests.js";
      const fixture: typeof import("./libc-process-browser.js") = await import(path);
      const source = new Uint8Array(await (await fetch("/libc-process.wasm")).arrayBuffer());
      return fixture.runLibcProcess(source);
    });
    console.log(JSON.stringify({ engine, exit: report.exit, stderr: report.stderr }));
    const exited = report.exit?.kind === "exited" && report.exit.code === 0;
    if (!exited || report.stdout !== expected)
      throw new Error(
        `${engine}: libc process fixture differs from native\n${report.stdout}\n${report.stderr}`,
      );
    return { engine, lines: report.stdout.split("\n").length - 1 };
  },
});
