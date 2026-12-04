import { readFileSync, writeFileSync, writeSync } from "node:fs";

export const wireText =
  "GET / HTTP/1.1\r\nx-waffle-navigation-id: page-1-target\r\n\r\n" +
  "HTTP/1.1 200 OK\r\nContent-Length: 53\r\n\r\n" +
  "<!doctype html><title>Process transport tests</title>";
export const captureDiagnostics = "synthetic capture warning\nlistening on lo, synthetic\n";
export const captureTail =
  "synthetic capture error\n2 packets captured\n0 packets dropped by kernel\n";

/** Stops this process at a test checkpoint when `variable` is set; the test resumes it. */
function checkpoint(variable: string): void {
  if (process.env[variable] === "1") process.kill(process.pid, "SIGSTOP");
}

/** Resolves once `pid` is stopped, at its checkpoint. Linux only: it reads procfs. */
export async function whenStopped(pid: number): Promise<void> {
  const start = performance.now();
  while (readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] !== "T") {
    if (performance.now() - start > 30_000) throw new Error(`Process ${pid} never stopped`);
    await Bun.sleep(1);
  }
}

/** Holds `pid` at its checkpoint for `ms`, as a storage or scheduler stall would, then resumes it. */
export async function holdAtCheckpoint(pid: number, ms: number): Promise<void> {
  await whenStopped(pid);
  try {
    await Bun.sleep(ms);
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
  try {
    await diagnostic.collectionPreflight(root);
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
  // stalled writer would, so the collector's drain outlasts the child's exit.
  const linger = Number(process.env.ROOT_COLLECTION_LINGER_MS ?? 0);
  if (linger > 0)
    Bun.spawn(["sleep", String(linger / 1000)], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    }).unref();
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

async function runCollector(): Promise<void> {
  const path = process.env.ROOT_DIAGNOSTIC_PATH;
  const root = process.env.ROOT_NAVIGATION_EVIDENCE;
  if (!path || !root) throw new Error("Missing synthetic collector paths");
  const diagnostic: typeof import("../process-root-navigation-diagnostic.ts") = await import(path);
  const collection = [process.execPath, import.meta.filename, "--collection"];
  // A wrapper that stays the child's parent, as strace does for the real root child.
  const wrapper = ["/bin/sh", "-c", '"$@"; exit $?', "wrapper"];
  process.exitCode = await diagnostic.collectChild(
    process.env.ROOT_COLLECTION_WRAPPER === "1" ? wrapper.concat(collection) : collection,
    root,
    { beforeAcknowledge: () => checkpoint("ROOT_COLLECTOR_HOLD") },
  );
}

if (import.meta.main) {
  if (process.argv.includes("--collector")) await runCollector();
  else if (process.argv.includes("--collection")) await runCollection();
  else if (process.argv.includes("--capture")) runCapture();
  else if (process.argv.includes("--setup")) await runSetup();
  else await runObserver();
}
