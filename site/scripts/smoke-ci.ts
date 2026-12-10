// Serves the built site with `astro preview` on a free loopback port, runs the smoke check against
// it, and always stops the server, whether the check passes, fails or this process is interrupted.
//
//   bun run build && ENGINES=chromium bun scripts/smoke-ci.ts
import { createServer } from "node:net";
import { join, resolve } from "node:path";

const siteRoot = resolve(import.meta.dir, "..");
const host = "127.0.0.1";
/** Generous cap for a static preview server that starts in about a second. */
const READY_CAP_MS = 60_000;
const READY_POLL_MS = 250;
/** Generous cap for the server to exit after SIGTERM before it is killed. */
const STOP_CAP_MS = 10_000;
const SIGTERM = "SIGTERM";
const SIGKILL = "SIGKILL";

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? done(port) : fail(new Error("no free port"))));
    });
  });
}

async function answers(url: string): Promise<boolean> {
  try {
    const response = await fetch(url);
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

async function waitReady(url: string, server: Bun.Subprocess): Promise<void> {
  const deadline = Date.now() + READY_CAP_MS;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`astro preview exited with ${server.exitCode}`);
    if (await answers(url)) return;
    await Bun.sleep(READY_POLL_MS);
  }
  throw new Error(`astro preview did not answer ${url} within ${READY_CAP_MS} ms`);
}

async function stop(server: Bun.Subprocess): Promise<void> {
  if (server.exitCode !== null || server.signalCode !== null) return;
  server.kill(SIGTERM);
  const timer = setTimeout(() => server.kill(SIGKILL), STOP_CAP_MS);
  await server.exited;
  clearTimeout(timer);
}

const port = await freePort();
const url = `http://${host}:${port}/`;
// `--ignore-lock` keeps the server a foreground child this script owns: without it Astro detaches a
// background server when it detects an automated caller, and shares one lock file per project.
const server = Bun.spawn(
  [
    join(siteRoot, "node_modules/.bin/astro"),
    "preview",
    "--ignore-lock",
    "--host",
    host,
    "--port",
    String(port),
  ],
  { cwd: siteRoot, stdout: "inherit", stderr: "inherit" },
);
for (const signal of ["SIGINT", SIGTERM] as const)
  process.once(signal, () => void stop(server).finally(() => process.exit(1)));

let exitCode = 1;
try {
  await waitReady(url, server);
  const smoke = Bun.spawn([process.execPath, join(siteRoot, "scripts/smoke.ts")], {
    cwd: siteRoot,
    env: { ...process.env, SITE_URL: url },
    stdout: "inherit",
    stderr: "inherit",
  });
  exitCode = await smoke.exited;
} finally {
  await stop(server);
}
process.exit(exitCode);
