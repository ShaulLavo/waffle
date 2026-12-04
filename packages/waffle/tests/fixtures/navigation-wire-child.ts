import { readFileSync, writeFileSync, writeSync } from "node:fs";

export const wireText =
  "GET / HTTP/1.1\r\nx-waffle-navigation-id: page-1-target\r\n\r\n" +
  "HTTP/1.1 200 OK\r\nContent-Length: 53\r\n\r\n" +
  "<!doctype html><title>Process transport tests</title>";
export const captureDiagnostics = "synthetic capture warning\nlistening on lo, synthetic\n";
export const captureTail =
  "synthetic capture error\n2 packets captured\n0 packets dropped by kernel\n";

/**
 * Records `path` once, the first time a wait is still pending `variable` milliseconds in: the
 * wait has outlived that cutoff. Inert when `variable` is unset.
 */
function overdue(
  diagnostic: typeof import("../process-root-navigation-diagnostic.ts"),
  variable: string,
  path: string,
): ((elapsedMs: number) => void) | undefined {
  const cutoff = Number(process.env[variable] ?? 0);
  if (cutoff <= 0) return undefined;
  let recorded = false;
  return (elapsedMs) => {
    if (recorded || elapsedMs < cutoff) return;
    recorded = true;
    diagnostic.durableJSON(path, { elapsedMs });
  };
}

/** Stops this process at a test checkpoint when `variable` is set; the test resumes it. */
function checkpoint(variable: string): void {
  if (process.env[variable] === "1") process.kill(process.pid, "SIGSTOP");
}

/** Resolves once `pid` is stopped, at its checkpoint. Linux only: it reads procfs. */
export async function whenStopped(pid: number, until = performance.now() + 30_000): Promise<void> {
  while (readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] !== "T") {
    if (performance.now() > until) throw new Error(`Process ${pid} never stopped`);
    await Bun.sleep(1);
  }
}

/** Holds `pid` at its checkpoint, as a storage or scheduler stall would, until `release` settles. */
export async function holdAtCheckpoint(
  pid: number,
  release: () => Promise<unknown>,
  until?: number,
): Promise<void> {
  await whenStopped(pid, until);
  try {
    await release();
  } finally {
    process.kill(pid, "SIGCONT");
  }
}

function runCapture(): void {
  if (process.env.WIRE_FILL === "1") writeSync(1, "x".repeat(600 * 1024));
  writeSync(1, wireText);
  writeSync(2, captureDiagnostics);
  process.once("SIGINT", () => {
    writeSync(2, captureTail);
    process.exit(7);
  });
  setInterval(() => {}, 1000);
}

async function runObserver(): Promise<void> {
  const observerPath = process.env.OBSERVER_PATH;
  const resultPath = process.env.RESULT_PATH;
  if (!observerPath || !resultPath) throw new Error("Missing controlled-child paths");
  const observer: typeof import("../process-navigation-observer.ts") = await import(observerPath);
  const primary = Object.freeze({ kind: "primary-interruption" });
  const interruption = Promise.withResolvers<never>();
  const consumed = Promise.withResolvers<void>();
  const captured = (message: unknown) => {
    if (
      typeof message === "object" &&
      message !== null &&
      "kind" in message &&
      message.kind === "capture-consumed"
    )
      consumed.resolve();
  };
  process.on("message", captured);
  process.once("SIGTERM", () => interruption.reject(primary));
  const originalLog = console.log;
  let capturePid = 0;
  console.log = (label: unknown, value: unknown) => {
    if (label === "PROCESS_NAVIGATION_CAPTURE_OWNER" && typeof value === "string")
      capturePid = JSON.parse(value).pid;
    if (capturePid) process.send?.({ kind: "capture-owned", capturePid });
    originalLog(label, value);
  };
  let caught: unknown;
  try {
    await observer.startNavigationCapture(12345);
    await consumed.promise;
    if (process.env.WIRE_QUIET !== "1")
      observer.NavigationObservation.begin("synthetic", "retention").failed(primary);
    process.send?.({
      kind: "ready",
      capturePid,
      wireCaptured: observer.navigationCaptureSnapshot().output.text.endsWith(wireText),
    });
    await interruption.promise;
  } catch (error) {
    caught = error;
  } finally {
    process.off("message", captured);
    await observer.stopNavigationCapture();
  }
  writeFileSync(
    resultPath,
    JSON.stringify({
      primaryPreserved: caught === primary,
      errors: observer.navigationDiagnosticErrors().map(String),
    }),
  );
  process.exitCode = caught === primary ? 23 : 24;
}

async function runSetup(): Promise<void> {
  const observerPath = process.env.OBSERVER_PATH;
  if (!observerPath) throw new Error("Missing controlled-child observer path");
  const observer: typeof import("../process-navigation-observer.ts") = await import(observerPath);
  try {
    await observer.startNavigationCapture(12345);
    checkpoint("WIRE_SETUP_HOLD");
    if (process.env.WIRE_STRICT === "1") observer.assertNavigationCaptureReady();
  } catch (error) {
    console.error(String(error));
    process.exitCode = 24;
  } finally {
    await observer.stopNavigationCapture();
  }
}

async function runCollection(): Promise<void> {
  const path = process.env.ROOT_DIAGNOSTIC_PATH;
  const root = process.env.ROOT_NAVIGATION_EVIDENCE;
  if (!path || !root) throw new Error("Missing synthetic collection paths");
  const diagnostic: typeof import("../process-root-navigation-diagnostic.ts") = await import(path);
  const held = process.env.ROOT_COLLECTOR_HOLD === "1";
  if (held) diagnostic.durableJSON(`${root}/collection-pid.json`, { pid: process.pid });
  try {
    await diagnostic.collectionPreflight(root, {
      pending: overdue(diagnostic, "ROOT_ADMISSION_OVERDUE_MS", `${root}/admission-overdue.json`),
    });
  } catch (error) {
    diagnostic.durableJSON(`${root}/preflight-error.json`, { message: String(error) });
    throw error;
  }
  writeSync(1, Buffer.from([0, 255, 128, 13, 10]));
  writeSync(2, "synthetic child stderr\n");
  const interrupted = Promise.withResolvers<never>();
  const primary = new Error("synthetic primary interruption");
  process.once("SIGTERM", () => interrupted.reject(primary));
  diagnostic.durableJSON(`${root}/fixture-ready.json`, { pid: process.pid });
  // A descendant that outlives this process keeps the output pipes open without writing, as a
  // stalled writer would. The test releases it once the collector is draining.
  if (process.env.ROOT_COLLECTION_HOLD_WRITER === "1") {
    const writer = Bun.spawn(["sleep", "600"], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    });
    writer.unref();
    diagnostic.durableJSON(`${root}/writer.json`, { pid: writer.pid });
  }
  const keepAlive = setInterval(() => {}, 1000);
  try {
    if (process.env.ROOT_COLLECTION_MODE === "wait") await interrupted.promise;
    throw primary;
  } catch (error) {
    writeSync(2, `${String(error)}\n`);
    process.exitCode = error === primary ? 23 : 24;
  } finally {
    clearInterval(keepAlive);
    writeSync(2, "synthetic child cleanup\n");
  }
}

/**
 * The collection child's command, optionally under a wrapper that stays its parent: `sh`, or
 * strace with the root child's own flags (`strace`), or with its trace in a file (`strace-file`).
 */
function wrapped(
  diagnostic: typeof import("../process-root-navigation-diagnostic.ts"),
  root: string,
): string[] {
  const collection = [process.execPath, import.meta.filename, "--collection"];
  const strace = process.env.ROOT_COLLECTION_STRACE;
  switch (process.env.ROOT_COLLECTION_WRAPPER) {
    case "sh":
      return ["/bin/sh", "-c", '"$@"; exit $?', "wrapper"].concat(collection);
    case "strace":
      return diagnostic.tracedCommand(collection, strace);
    case "strace-file":
      return diagnostic.tracedCommand(["-o", `${root}/../trace.txt`].concat(collection), strace);
    default:
      return collection;
  }
}

async function runCollector(): Promise<void> {
  const path = process.env.ROOT_DIAGNOSTIC_PATH;
  const root = process.env.ROOT_NAVIGATION_EVIDENCE;
  if (!path || !root) throw new Error("Missing synthetic collector paths");
  const diagnostic: typeof import("../process-root-navigation-diagnostic.ts") = await import(path);
  process.exitCode = await diagnostic.collectChild(wrapped(diagnostic, root), root, {
    beforeAcknowledge: () => checkpoint("ROOT_COLLECTOR_HOLD"),
    drainPending: overdue(diagnostic, "ROOT_DRAIN_OVERDUE_MS", `${root}/drain-overdue.json`),
  });
}

if (import.meta.main) {
  if (process.argv.includes("--collector")) await runCollector();
  else if (process.argv.includes("--collection")) await runCollection();
  else if (process.argv.includes("--capture")) runCapture();
  else if (process.argv.includes("--setup")) await runSetup();
  else await runObserver();
}
