// The npm bin's flag form (`serve --dev`), which the conformance launcher does not drive: it prints
// a development token, serves health, exits 0 on SIGTERM and releases its port. Retired with the
// bin at S7 (conformance/retired.json).
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

test("serve --dev prints a token, serves health, exits 0 on SIGTERM and releases its port", async () => {
  const port = await freePort();
  const child = spawn(
    "node",
    [
      fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
      "serve",
      "--dev",
      "--port",
      String(port),
      "--origin",
      "http://127.0.0.1:43912",
      "--destination",
      "db.waffle.internal,5432,127.0.0.1,9",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = once(child, "exit");
  try {
    let stderr = "";
    child.stdout.resume();
    const token = new Promise<void>((resolve) =>
      child.stderr.on("data", (bytes: Buffer) => {
        stderr += bytes.toString();
        if (/\nv1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\n/.test(stderr)) resolve();
      }),
    );
    await Promise.race([
      token,
      exited.then(() => Promise.reject(new Error(`exited early: ${stderr}`))),
    ]);
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    child.kill("SIGTERM");
    expect((await exited)[0]).toBe(0);
    const probe = createServer().listen(port, "127.0.0.1");
    await once(probe, "listening");
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}, 30_000);
