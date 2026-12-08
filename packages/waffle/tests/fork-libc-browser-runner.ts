import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { engines, runIsolatedPages } from "./isolated-page-runner.js";
import type { LibcFixtureReport } from "./libc-fixture-browser.js";

const directory = process.env.WAFFLE_LIBC_FIXTURES;
if (!directory) throw new Error("set WAFFLE_LIBC_FIXTURES to the built libc fixture directory");

const s2qExpected = readFileSync(
  resolve(import.meta.dirname, "fixtures/libc-fork-s2q.expected"),
  "utf8",
);
const startCommandExpected = readFileSync(
  resolve(import.meta.dirname, "fixtures/libc-fork-start-command.expected"),
  "utf8",
);

interface BrowserCase {
  readonly file: string;
  readonly args: readonly string[];
  readonly expected?: string;
  readonly expectFailure?: boolean;
}

// Minimal valid Wasm module with exported memory but no _start export (precommit ENOEXEC).
const noStartWasmBytes = [
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x0a, 0x01,
  0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
];
const badWasmBytes = [0x00, 0x61, 0x73, 0x6d, 0xff, 0xff, 0xff, 0xff];

const cases: readonly BrowserCase[] = [
  { file: "libc-fork-s2q-O0.wasm", args: [], expected: s2qExpected },
  { file: "libc-fork-s2q-O2.wasm", args: [], expected: s2qExpected },
  { file: "libc-fork-s2q-Oz-lto.wasm", args: [], expected: s2qExpected },
  { file: "libc-fork-s2q-O0-opt.wasm", args: [], expected: s2qExpected },
  { file: "libc-fork-s2q-O2-opt.wasm", args: [], expected: s2qExpected },
  { file: "libc-fork-s2q-Oz-lto-opt.wasm", args: [], expected: s2qExpected },
  { file: "libc-fork-wrapper-O2.wasm", args: [], expectFailure: true },
  { file: "libc-fork-wrapper-Oz-lto-opt.wasm", args: [], expectFailure: true },
  {
    file: "libc-fork-start-command.wasm",
    args: ["--enoexec-targets", "/bin/no-start", "/bin/bad-wasm"],
    expected: startCommandExpected,
  },
];

const binaries = new Map<string, Uint8Array<ArrayBuffer>>();
for (const entry of cases) {
  if (binaries.has(entry.file)) continue;
  binaries.set(entry.file, new Uint8Array(readFileSync(resolve(directory, entry.file))));
}

const requestedEngines = process.argv.slice(2);

await runIsolatedPages({
  label: "fork-libc-browser",
  scratchRoot: resolve(process.env.WASI_LIBC_SCRATCH_ROOT ?? "/work/tmp"),
  scratchPrefix: "wlibc-fork-",
  port: 0,
  sources: {
    "/tests.js": "libc-fixture-browser.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
  },
  route: (path, headers) => {
    const file = path.startsWith("/") ? path.slice(1) : path;
    const wasm = binaries.get(file);
    if (!wasm) return undefined;
    return new Response(wasm, {
      headers: { ...headers, "content-type": "application/wasm" },
    });
  },
  names: requestedEngines.length > 0 ? requestedEngines : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name();
    const results = [];
    for (const entry of cases) {
      const report: LibcFixtureReport = await page.evaluate(
        async ({ file, args, noStart, badWasm }) => {
          const path = "/tests.js";
          const module: typeof import("./libc-fixture-browser.js") = await import(path);
          const source = new Uint8Array(await (await fetch(`/${file}`)).arrayBuffer());
          const extra: Record<string, Uint8Array> =
            args[0] === "--enoexec-targets"
              ? {
                  "/bin/no-start": new Uint8Array(noStart),
                  "/no-start": source,
                  "/bin/bad-wasm": new Uint8Array(badWasm),
                  "/rel-dir/rel-cmd": source,
                }
              : {};
          return module.runLibcFixture(file, source, args, extra);
        },
        {
          file: entry.file,
          args: entry.args,
          noStart: noStartWasmBytes,
          badWasm: badWasmBytes,
        },
      );
      console.log(
        JSON.stringify({ engine, file: entry.file, args: entry.args, exit: report.exit }),
      );
      if (entry.expectFailure) {
        const failed = report.exit?.kind === "exited" && report.exit.code === 1;
        const uncaughtWasmException = /WebAssembly\.Exception|wasm exception/i.test(report.stderr);
        if (!failed || !uncaughtWasmException || report.stdout !== "wrapper-child-before-exit\n") {
          throw new Error(
            `${engine}: ${entry.file} wrapper control did not trap on escaped fork frame\nexit: ${JSON.stringify(report.exit)}\nstdout:\n${report.stdout}\nstderr:\n${report.stderr}`,
          );
        }
      } else {
        const exited = report.exit?.kind === "exited" && report.exit.code === 0;
        if (!exited || report.stdout !== entry.expected || report.stderr !== "") {
          throw new Error(
            `${engine}: ${entry.file} failed\nstdout:\n${report.stdout}\nstderr:\n${report.stderr}`,
          );
        }
      }
      results.push({ file: entry.file, args: entry.args, ok: true });
    }
    return { engine, results };
  },
});
