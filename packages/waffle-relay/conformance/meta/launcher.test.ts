// The launcher's stop: a graceful stop must end with exit 0, a SIGKILL stop by SIGKILL. A crash or
// a nonzero exit fails the stop. The TypeScript server's SIGSEGV on g5.wt.negative-origin went
// unnoticed without this.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "../launcher.ts";

const scratch = mkdtempSync(join(scratchRoot(), "relay-conformance-launcher-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const binary = join(scratch, "server");
const stub = join(import.meta.dir, "../fixtures/server-stub.ts");
writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${stub}" "$@"\n`, { mode: 0o755 });

async function probe(onTerm: "exit" | "exit42" | "crash", signal = "SIGTERM"): Promise<unknown> {
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "../fixtures/launcher-probe.ts")],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        WAFFLE_RELAY_CONFORMANCE_SERVER: "native",
        WAFFLE_RELAY_SERVER_BIN: binary,
        CONFORMANCE_SCRATCH_ROOT: scratch,
        STUB_ON_TERM: onTerm,
        PROBE_SIGNAL: signal,
      },
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  return JSON.parse(stdout);
}

test("a server that exits on SIGTERM stops cleanly", async () => {
  expect(await probe("exit")).toEqual({ status: { code: 0, signal: null } });
}, 60_000);

test("a server that dies by another signal after SIGTERM fails the stop", async () => {
  expect(await probe("crash")).toEqual({ error: "server stopped with SIGTERM ended by SIGKILL" });
}, 60_000);

test("a server that exits nonzero after SIGTERM fails the stop", async () => {
  expect(await probe("exit42")).toEqual({
    error: "server stopped with SIGTERM ended with exit 42",
  });
}, 60_000);

test("a server stopped with SIGKILL reports that signal without failing", async () => {
  expect(await probe("crash", "SIGKILL")).toEqual({ status: { code: null, signal: "SIGKILL" } });
}, 60_000);
