// Serves the built site with `astro preview` on a loopback port, runs the smoke check against it,
// and always retires both, with everything they started (Chromium included), whether the check
// passes, fails or this process is interrupted.
//
//   bun run build && ENGINES=chromium bun scripts/smoke-ci.ts
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { startOwned, type OwnedCommand } from "../../packages/waffle/scripts/owned-command.ts";

const siteRoot = resolve(import.meta.dir, "..");
const host = "127.0.0.1";
/** Generous cap for a static preview server that starts in about a second. */
const READY_CAP_MS = 60_000;
const READY_POLL_MS = 250;
/** Hang cap for the whole smoke check; it finishes in well under a minute per engine. */
const SMOKE_CAP_MS = 15 * 60_000;
/** The server outlives the check; it is stopped explicitly, so its cap only bounds a hang. */
const SERVER_CAP_MS = READY_CAP_MS + SMOKE_CAP_MS;
const SIGINT = "SIGINT";
const SIGTERM = "SIGTERM";
/** Astro prints the address it bound; it may differ from the requested port if that was taken. */
const LISTENING = new RegExp(`http://${host.replaceAll(".", "\\.")}:(\\d+)/`);
const ANSI = /\x1b\[[0-9;]*m/g;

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

/** Forwards the server's output and resolves with the first address it reports listening on. */
function listeningAddress() {
  const decoder = new TextDecoder();
  const found = Promise.withResolvers<string>();
  let seen = "";
  const onChunk = (stream: NodeJS.WriteStream) => (chunk: Uint8Array) => {
    stream.write(chunk);
    seen += decoder.decode(chunk, { stream: true }).replace(ANSI, "");
    const match = LISTENING.exec(seen);
    if (match) found.resolve(`http://${host}:${match[1]}/`);
  };
  return {
    url: found.promise,
    onStdout: onChunk(process.stdout),
    onStderr: onChunk(process.stderr),
  };
}

async function waitReady(address: Promise<string>, server: OwnedCommand): Promise<string> {
  const deadline = Date.now() + READY_CAP_MS;
  // The losers settle later; they resolve to errors so neither becomes an unhandled rejection.
  const exited = server.exited.then(
    (code) => new Error(`astro preview exited with ${code} before it was ready`),
  );
  let cap: ReturnType<typeof setTimeout> | undefined;
  const capped = new Promise<Error>((done) => {
    cap = setTimeout(
      () => done(new Error(`astro preview reported no address within ${READY_CAP_MS} ms`)),
      READY_CAP_MS,
    );
  });
  const url = await Promise.race([address, exited, capped]);
  clearTimeout(cap);
  if (url instanceof Error) throw url;
  while (Date.now() < deadline) {
    if (await answers(url)) return url;
    await Bun.sleep(READY_POLL_MS);
  }
  throw new Error(`astro preview did not answer ${url} within ${READY_CAP_MS} ms`);
}

async function smoke(url: string, signal: AbortSignal): Promise<number> {
  const check = startOwned([process.execPath, join(siteRoot, "scripts/smoke.ts")], {
    cwd: siteRoot,
    env: { ...process.env, SITE_URL: url },
    output: "inherit",
    signal,
    timeoutMs: SMOKE_CAP_MS,
  });
  const { exitCode, stopped } = await check.result;
  return stopped ? 1 : exitCode;
}

const stop = new AbortController();
for (const signal of [SIGINT, SIGTERM] as const) process.once(signal, () => stop.abort());

const address = listeningAddress();
// `--ignore-lock` keeps the server a foreground child this script owns: without it Astro detaches a
// background server when it detects an automated caller, and shares one lock file per project.
const server = startOwned(
  [
    join(siteRoot, "node_modules/.bin/astro"),
    "preview",
    "--ignore-lock",
    "--host",
    host,
    "--port",
    String(await freePort()),
  ],
  {
    cwd: siteRoot,
    output: "pipe",
    onStdout: address.onStdout,
    onStderr: address.onStderr,
    signal: stop.signal,
    timeoutMs: SERVER_CAP_MS,
  },
);

let exitCode = 1;
try {
  const url = await waitReady(address.url, server);
  if (!stop.signal.aborted) exitCode = await smoke(url, stop.signal);
} finally {
  stop.abort();
  await server.result;
}
process.exit(exitCode);
