// The launcher's stop: a graceful stop must end with exit 0, a SIGKILL stop by SIGKILL, or with the
// status a row expects for a recorded divergence. A crash or another status fails the stop, and an
// accepted status still fails when a reported port stayed bound. The TypeScript server's SIGSEGV on g5.wt.negative-origin went
// unnoticed without this.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "../launcher.ts";

const scratch = mkdtempSync(join(scratchRoot(), "relay-conformance-launcher-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const binary = join(scratch, "server");
const stub = join(import.meta.dir, "../fixtures/server-stub.ts");
writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${stub}" "$@"\n`, { mode: 0o755 });

async function probe(
  onTerm: "exit" | "exit1" | "exit42" | "crash",
  signal = "SIGTERM",
  extra: Record<string, string> = {},
): Promise<unknown> {
  // The probe runs the stub binary, never an image this suite run selected.
  const { WAFFLE_RELAY_SERVER_IMAGE: _image, ...inherited } = process.env;
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "../fixtures/launcher-probe.ts")],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...inherited,
        WAFFLE_RELAY_CONFORMANCE_SERVER: "native",
        WAFFLE_RELAY_SERVER_BIN: binary,
        CONFORMANCE_SCRATCH_ROOT: scratch,
        STUB_ON_TERM: onTerm,
        PROBE_SIGNAL: signal,
        ...extra,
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

const EXIT_1 = JSON.stringify({ code: 1, signal: null });

test("a row may expect exit 1, and that stop is accepted with its ports released", async () => {
  expect(await probe("exit1", "SIGTERM", { PROBE_EXPECT: EXIT_1 })).toEqual({
    status: { code: 1, signal: null },
  });
}, 60_000);

test("an expected exit 1 still fails while a reported port stays bound", async () => {
  const pidFile = join(scratch, "held.pid");
  try {
    const outcome = (await probe("exit1", "SIGTERM", {
      PROBE_EXPECT: EXIT_1,
      STUB_HELD_PID_FILE: pidFile,
    })) as { error?: string };
    expect(outcome.error).toMatch(/^TCP 127\.0\.0\.1:\d+ not released: /);
  } finally {
    if (existsSync(pidFile)) process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
  }
}, 60_000);

test("exit 0 fails a stop that expects exit 1", async () => {
  expect(await probe("exit", "SIGTERM", { PROBE_EXPECT: EXIT_1 })).toEqual({
    error: "server stopped with SIGTERM ended with exit 0",
  });
}, 60_000);
