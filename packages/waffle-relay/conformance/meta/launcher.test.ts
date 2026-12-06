// The launcher's stop: a graceful stop must end with exit 0, a SIGKILL stop by SIGKILL, or with the
// explicit status a row expects. A crash or another status fails the stop, and an
// accepted status still fails when a reported port stayed bound. A server whose output pipes a
// leftover process holds past its exit fails within the drain bound, with its scratch released.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "../launcher.ts";

const scratch = mkdtempSync(join(scratchRoot(), "relay-conformance-launcher-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const binary = join(scratch, "server");
const stub = join(import.meta.dir, "../fixtures/server-stub.ts");
writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${stub}" "$@"\n`, {
  mode: 0o755,
});

async function probe(
  onTerm: "exit" | "exit1" | "exit42" | "crash",
  signal = "SIGTERM",
  extra: Record<string, string> = {},
  cwd?: string,
): Promise<unknown> {
  // The probe runs the stub binary, never an image this suite run or a .env file selected.
  const { WAFFLE_RELAY_SERVER_IMAGE: _image, ...inherited } = process.env;
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", join(import.meta.dir, "../fixtures/launcher-probe.ts")],
    {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...inherited,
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

test("a helper holding the output pipes past the server's exit fails the stop within its bound", async () => {
  const pidFile = join(scratch, "output.pid");
  const started = performance.now();
  try {
    expect(await probe("exit", "SIGTERM", { STUB_HELD_OUTPUT_PID_FILE: pidFile })).toEqual({
      error:
        "server output not drained within 5000 ms of its exit: a process it started holds its pipes",
    });
    // Released: the stop returned well before the helper's 60 s, and removed the server's scratch.
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(readdirSync(scratch).filter((name) => name.startsWith("relay-conformance-"))).toEqual(
      [],
    );
  } finally {
    if (existsSync(pidFile)) process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
  }
}, 60_000);

test("a binary without execute permission fails startup with its cause and releases its scratch", async () => {
  const unexecutable = join(scratch, "server-0644");
  writeFileSync(unexecutable, readFileSync(binary), { mode: 0o644 });
  const result = (await probe("exit", "SIGTERM", { WAFFLE_RELAY_SERVER_BIN: unexecutable })) as {
    launchError?: string;
  };
  expect(result.launchError).toContain(`server failed to start ${unexecutable}`);
  expect(result.launchError).toContain("EACCES");
  expect(readdirSync(scratch).filter((name) => name.startsWith("relay-conformance-"))).toEqual([]);
}, 60_000);

test("a .env image setting never interferes with the stub launcher probe", async () => {
  const dotenvDir = mkdtempSync(join(scratchRoot(), "relay-launcher-dotenv-"));
  try {
    writeFileSync(
      join(dotenvDir, ".env"),
      "WAFFLE_RELAY_SERVER_IMAGE=ghcr.io/example/relay:dotenv\n",
    );
    expect(await probe("exit", "SIGTERM", {}, dotenvDir)).toEqual({
      status: { code: 0, signal: null },
    });
  } finally {
    rmSync(dotenvDir, { recursive: true, force: true });
  }
}, 60_000);
