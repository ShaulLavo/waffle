// The Node host conformance run. `conformance.ts` bundles this file with the shared fixtures and
// runs it with Node against a packed install: every runtime import resolves to the installed
// package, and every service runs from the package's production Worker entries.
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { createRuntime, type Runtime, type RuntimeOptions } from "@waffle-os/runtime";
import { NodeWorker, nodeWorkers, type NodeWorkers } from "@waffle-os/runtime/adapter/node";
import { processGroupFailures, runProcessGroupScenarios } from "../fixtures/process-groups-e2e.js";
import { runTtyScenarios, ttyFailures } from "../fixtures/tty-e2e.js";
import {
  NODE_HOST_CASES,
  NODE_HOST_GUESTS,
  NODE_HOST_LIBC_OPTION,
  NODE_HOST_LIBC_RELEASE,
  NODE_HOST_RESULT_PREFIX,
  type NodeHostCase,
  type NodeHostLibcFixture,
  type NodeHostResult,
  type NodeHostResultId,
  LOADED_MODULES,
} from "./cases.js";

type Guests = Record<string, Uint8Array<ArrayBuffer>>;

/** Generous cap on a wait that should settle at once; outcomes, not durations, are checked. */
const SETTLE_CAP_MS = 30_000;
/** A hang cap only, as in the browser runner; each libc fixture finishes in well under a second. */
const LIBC_DEADLINE_MS = 60_000;
const decoder = new TextDecoder();
const encoder = new TextEncoder();
const hosts: NodeWorkers[] = [];

/** The second page of `independent-runtimes`, started from this same file. */
interface PageData {
  readonly guests: string;
}

async function loadGuests(directory: string, file: string): Promise<Guests> {
  const encoded = JSON.parse(await readFile(join(directory, file), "utf8")) as Record<
    string,
    string
  >;
  return Object.fromEntries(
    Object.entries(encoded).map(([path, base64]) => [
      path,
      Uint8Array.from(Buffer.from(base64, "base64")),
    ]),
  );
}

function workers(): NodeWorkers {
  const host = nodeWorkers();
  hosts.push(host);
  return host;
}

function within<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle`)), SETTLE_CAP_MS);
  });
  return Promise.race([promise, cap]).finally(() => clearTimeout(timer));
}

/** A runtime whose guests launch on the host's Preview 1 Worker, as the shared fixtures do. */
async function guestRuntime(host: NodeWorkers, guests: Guests): Promise<Runtime> {
  const runtime = createRuntime({ filesystem: { storage: "memory" }, workers: host });
  runtime.registerAdapter("node-host", (context, service) =>
    service.launchWorker(context, {
      worker: host.preview1,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    }),
  );
  for (const [path, source] of Object.entries(guests)) {
    runtime.registerProgram(path, { adapter: "node-host", source });
    await runtime.filesystem.writeFile(path, source, { mode: 0o755 });
  }
  return runtime;
}

/** Built next to this file from tests/fixtures/node-worker-scope-entry.ts. */
const scopeEntry = new URL("./node-worker-scope-entry.js", import.meta.url);

function next(worker: NodeWorker, type: "message" | "error"): Promise<Event> {
  return within(
    new Promise((resolve) => worker.addEventListener(type, resolve, { once: true })),
    `Worker ${type}`,
  );
}

async function reply(worker: NodeWorker, message: string): Promise<Record<string, unknown>> {
  const received = next(worker, "message");
  worker.postMessage(message);
  return ((await received) as MessageEvent).data as Record<string, unknown>;
}

/** Once `terminate()` starts, nothing the thread already queued is delivered, as in a browser. */
async function floodThenTerminate(): Promise<string[]> {
  const worker = new NodeWorker(scopeEntry);
  let afterTerminate = 0;
  let terminating = false;
  worker.addEventListener("message", () => {
    if (terminating) afterTerminate += 1;
  });
  const first = next(worker, "message");
  worker.postMessage("flood");
  await first;
  terminating = true;
  await within(worker.terminate(), "terminate during a flood");
  await within(worker.exited, "exit during a flood");
  await new Promise((resolve) => setImmediate(resolve));
  return afterTerminate === 0 ? [] : [`${afterTerminate} messages arrived after terminate()`];
}

/**
 * A parent started with `-e` and a V8 flag starts service threads that inherit its flags and do
 * not run its inline script again: the script's first line prints exactly once.
 */
function evalParent(): string[] {
  const script = `
    console.log("parent ran");
    import("@waffle-os/runtime/adapter/node").then(({ NodeWorker }) => {
      const worker = new NodeWorker(process.argv[1]);
      worker.onerror = (event) => { console.log("error " + event.message); worker.terminate(); };
      worker.onmessage = ({ data }) => { console.log("reply " + data.echo + " " + data.heapFlag); worker.terminate(); };
      worker.postMessage("eval");
    });
  `;
  const child = spawnSync(
    process.execPath,
    ["--max-old-space-size=4096", "-e", script, fileURLToPath(scopeEntry)],
    { encoding: "utf8", timeout: SETTLE_CAP_MS },
  );
  const lines = child.stdout.trim().split("\n");
  if (JSON.stringify(lines) === JSON.stringify(["parent ran", "reply eval true"])) return [];
  return [`-e parent printed ${JSON.stringify(lines)} (status ${child.status}): ${child.stderr}`];
}

/**
 * The thread scope behaves as a browser's dedicated Worker scope: messages sent before the
 * entry loaded reach it, an uncaught error fires `error` on the Worker and the thread keeps
 * running, an unhandled rejection stays inside, and a thread that ends by itself reports it.
 */
async function workerScope(): Promise<string[]> {
  const failures: string[] = [];
  const expect = (label: string, actual: unknown, expected: unknown) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      failures.push(
        `${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
      );
  };
  const worker = new NodeWorker(scopeEntry, { name: "probe" });
  let errors = 0;
  worker.addEventListener("error", () => (errors += 1));
  try {
    const first = await reply(worker, "first");
    expect("first reply", first, {
      echo: "first",
      self: true,
      isolated: true,
      name: "probe",
      errors: 0,
      rejections: 0,
      hooks: true,
      heapFlag: true,
    });
    // A post that cannot be cloned throws and sends nothing; the next message is the next reply.
    let refused = false;
    try {
      worker.postMessage(() => {});
    } catch {
      refused = true;
    }
    expect("uncloneable post refused", refused, true);
    expect("reply after a refused post", (await reply(worker, "next")).echo, "next");
    const failed = next(worker, "error");
    worker.postMessage("throw");
    expect("uncaught error", ((await failed) as ErrorEvent).message, "thrown in the worker");
    worker.postMessage("reject");
    expect("after errors", await reply(worker, "after"), {
      echo: "after",
      self: true,
      isolated: true,
      name: "probe",
      errors: 1,
      rejections: 1,
      hooks: true,
      heapFlag: true,
    });
    expect("Worker error events", errors, 1);
    const ended = next(worker, "error");
    worker.postMessage("exit");
    expect("self exit", ((await ended) as ErrorEvent).message, "Worker thread exited with code 3");
  } finally {
    await worker.terminate();
  }
  const stopped = new NodeWorker(scopeEntry);
  stopped.addEventListener("error", () => failures.push("terminate fired error"));
  await within(stopped.terminate(), "terminate");
  await within(stopped.exited, "exit after terminate");
  return failures.concat(await floodThenTerminate(), evalParent());
}

const processBroker = "/dist/browser/process-broker.js";

function loadedModules(): ReadonlySet<string> {
  const loaded = (globalThis as { [LOADED_MODULES]?: ReadonlySet<string> })[LOADED_MODULES];
  if (!loaded) throw new Error("run with --import load-hooks.js");
  return loaded;
}

/** The page loads the process implementation on its first spawn, not when the runtime starts. */
async function firstSpawn(guests: Guests): Promise<string[]> {
  const failures: string[] = [];
  const loaded = () => Array.from(loadedModules()).some((url) => url.endsWith(processBroker));
  if (loaded()) failures.push("process broker loaded before the runtime started");
  const runtime = await guestRuntime(workers(), { "/bin/exit130": guests.exit130! });
  try {
    if (loaded()) failures.push("process broker loaded before the first spawn");
    await runtime.run("/bin/exit130");
    if (!loaded()) failures.push("first spawn ran without loading the process broker");
  } finally {
    await runtime.dispose();
  }
  return failures;
}

/** A program's stdout, stderr and exit code through the production services. */
async function programOutput(guests: Guests): Promise<string[]> {
  const failures: string[] = [];
  const runtime = await guestRuntime(workers(), {
    "/bin/tee": guests.tee!,
    "/bin/exit130": guests.exit130!,
  });
  try {
    const tee = await runtime.run("/bin/tee", [], {
      stdin: encoder.encode("hello node"),
      stdout: { limitBytes: 1024 },
      stderr: { limitBytes: 1024 },
    });
    const out = decoder.decode(tee.stdout.bytes);
    const err = decoder.decode(tee.stderr.bytes);
    if (out !== "hello node") failures.push(`tee stdout ${JSON.stringify(out)}`);
    if (err !== "hello node") failures.push(`tee stderr ${JSON.stringify(err)}`);
    if (tee.exit?.kind !== "exited" || tee.exit.code !== 0)
      failures.push(`tee exit ${JSON.stringify(tee.exit)}`);
    const exit = (await runtime.run("/bin/exit130")).exit;
    if (exit?.kind !== "exited" || exit.code !== 130)
      failures.push(`exit130 exit ${JSON.stringify(exit)}`);
  } finally {
    await runtime.dispose();
  }
  return failures;
}

async function processGroups(guests: Guests): Promise<string[]> {
  const host = workers();
  const reports = await runProcessGroupScenarios({
    guests,
    fsWorker: host.fs,
    processOwnerWorker: host.processOwner,
    notificationWorker: host.notification,
    preview1Worker: host.preview1,
  });
  return processGroupFailures(reports);
}

async function tty(guests: Guests): Promise<string[]> {
  const host = workers();
  const reports = await runTtyScenarios({
    guests,
    fsWorker: host.fs,
    processOwnerWorker: host.processOwner,
    notificationWorker: host.notification,
    preview1Worker: host.preview1,
  });
  return ttyFailures(reports);
}

/** A runtime's own file is there and the other page's is not. */
async function ownsFiles(runtime: Runtime, own: string, other: string): Promise<string[]> {
  const failures: string[] = [];
  if ((await runtime.filesystem.stat(`/${other}`)) !== undefined)
    failures.push(`${own} sees ${other}'s file`);
  const read = decoder.decode(await runtime.filesystem.readFile(`/${own}`));
  if (read !== own) failures.push(`${own} reads ${JSON.stringify(read)}`);
  return failures;
}

async function exits130(runtime: Runtime, label: string): Promise<string[]> {
  const exit = (await runtime.run("/bin/exit130")).exit;
  if (exit?.kind === "exited" && exit.code === 130) return [];
  return [`${label} exit ${JSON.stringify(exit)}`];
}

/** The second page: its own runtime, written while the first page's runtime is live. */
async function secondPage(guests: Guests): Promise<string[]> {
  const runtime = await guestRuntime(workers(), { "/bin/exit130": guests.exit130! });
  try {
    await runtime.filesystem.writeFile("/page-b", "page-b");
    const failures = await ownsFiles(runtime, "page-b", "page-a");
    return failures.concat(await exits130(runtime, "page-b"));
  } finally {
    await runtime.dispose();
  }
}

/**
 * Two runtimes live at once in one Node process: this page and a second page thread, each with
 * its own Worker sources. Neither sees the other's files, and both run programs.
 */
async function independentRuntimes(directory: string, guests: Guests): Promise<string[]> {
  const runtime = await guestRuntime(workers(), { "/bin/exit130": guests.exit130! });
  try {
    await runtime.filesystem.writeFile("/page-a", "page-a");
    const page = new Worker(new URL(import.meta.url), {
      workerData: { guests: directory } satisfies PageData,
    });
    const reply = new Promise<string[]>((resolve, reject) => {
      page.once("message", resolve);
      page.once("error", reject);
    });
    const [mine, theirs] = await Promise.all([
      exits130(runtime, "page-a"),
      within(reply, "second page"),
    ]);
    await page.terminate();
    return mine.concat(theirs, await ownsFiles(runtime, "page-a", "page-b"));
  } finally {
    await runtime.dispose();
  }
}

/**
 * Expects `options` to be refused with a TypeError that names the remedy. A runtime that starts
 * is the failure; it is still disposed, and a dispose error is reported beside it.
 */
async function refusedRuntime(
  label: string,
  options: RuntimeOptions,
  remedy: RegExp,
): Promise<string[]> {
  let runtime: Runtime;
  try {
    runtime = createRuntime(options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof TypeError && remedy.test(message)) return [];
    return [`${label}: ${String(error)}`];
  }
  const failures = [`${label}: the runtime started`];
  await runtime
    .dispose()
    .catch((error: unknown) => failures.push(`${label}: dispose failed: ${String(error)}`));
  return failures;
}

/**
 * Node has no DOM Worker, so no browser default applies: a runtime that names no filesystem
 * source, or names one by URL, fails at once with an error that names the option, and leaves
 * the page to the next one.
 */
async function missingWorkerSource(guests: Guests): Promise<string[]> {
  const memory = { storage: "memory" } as const;
  const failures = (
    await refusedRuntime(
      "missing filesystem source",
      { filesystem: memory },
      /fs service.*nodeWorkers\(\)/,
    )
  ).concat(
    await refusedRuntime(
      "URL filesystem source",
      { filesystem: memory, workers: { fs: "/fs-worker.js" } },
      /start \/fs-worker\.js.*nodeWorkers\(\)/,
    ),
  );
  const runtime = await guestRuntime(workers(), { "/bin/exit130": guests.exit130! });
  try {
    return failures.concat(await exits130(runtime, "after the refused runtimes"));
  } finally {
    await runtime.dispose();
  }
}

/** Every thread any case started has exited once its runtime was disposed. */
async function workerRelease(): Promise<string[]> {
  const failures: string[] = [];
  await within(Promise.all(hosts.map((host) => host.exited())), "Worker thread exit").catch(
    (error: unknown) => failures.push(String(error)),
  );
  const running = hosts.reduce((total, host) => total + host.running, 0);
  if (running !== 0) failures.push(`${running} Worker threads still running`);
  if (hosts.length === 0) failures.push("no Worker sources were used");
  return failures;
}

async function runCase(id: NodeHostCase, directory: string): Promise<string[]> {
  const command = () => loadGuests(directory, NODE_HOST_GUESTS.command);
  switch (id) {
    case "worker-scope":
      return workerScope();
    case "first-spawn-loads-process-code":
      return firstSpawn(await command());
    case "program-output":
      return programOutput(await command());
    case "process-groups":
      return processGroups(await loadGuests(directory, NODE_HOST_GUESTS.processGroups));
    case "tty":
      return tty(await loadGuests(directory, NODE_HOST_GUESTS.tty));
    case "independent-runtimes":
      return independentRuntimes(directory, await command());
    case "missing-worker-source":
      return missingWorkerSource(await command());
    case "worker-release":
      return workerRelease();
  }
}

/**
 * A libc oracle fixture run as an installed command on the production services, as the browser
 * runner runs it: it prints its native Linux output, nothing on stderr, and exits 0.
 */
async function libcFixture(fixture: NodeHostLibcFixture): Promise<string[]> {
  const path = `/${fixture.name}`;
  const source = Uint8Array.from(Buffer.from(fixture.wasm, "base64"));
  const runtime = await guestRuntime(workers(), { [path]: source });
  try {
    const result = await runtime.run(path, [], { deadlineMs: LIBC_DEADLINE_MS });
    const stdout = decoder.decode(result.stdout.bytes);
    const stderr = decoder.decode(result.stderr.bytes);
    const failures: string[] = [];
    if (result.exit?.kind !== "exited" || result.exit.code !== 0)
      failures.push(`exit ${JSON.stringify(result.exit)}`);
    if (stdout !== fixture.expected) failures.push(`stdout differs from native:\n${stdout}`);
    if (stderr !== "") failures.push(`stderr ${JSON.stringify(stderr)}`);
    return failures;
  } finally {
    await runtime.dispose();
  }
}

/** Runs one case and prints its outcome; a thrown error is the case's failure. */
async function report(id: NodeHostResultId, run: () => Promise<string[]>): Promise<void> {
  const failures = await run().catch((error: unknown) => [
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  ]);
  const result: NodeHostResult = { id, failures };
  console.log(NODE_HOST_RESULT_PREFIX + JSON.stringify(result));
  if (failures.length > 0) process.exitCode = 1;
}

async function main(directory: string): Promise<void> {
  for (const id of NODE_HOST_CASES) await report(id, () => runCase(id, directory));
}

async function libcMain(directory: string): Promise<void> {
  const encoded = await readFile(join(directory, NODE_HOST_GUESTS.libc), "utf8");
  const fixtures = JSON.parse(encoded) as readonly NodeHostLibcFixture[];
  for (const fixture of fixtures) await report(fixture.name, () => libcFixture(fixture));
  await report(NODE_HOST_LIBC_RELEASE, workerRelease);
}

if (isMainThread) {
  const { values, positionals } = parseArgs({
    options: { [NODE_HOST_LIBC_OPTION]: { type: "boolean", default: false } },
    allowPositionals: true,
  });
  const [directory] = positionals;
  if (positionals.length !== 1 || directory === undefined)
    throw new Error(`usage: node runner.js [--${NODE_HOST_LIBC_OPTION}] <guest-directory>`);
  await (values[NODE_HOST_LIBC_OPTION] ? libcMain(directory) : main(directory));
} else {
  const { guests } = workerData as PageData;
  const failures = await secondPage(await loadGuests(guests, NODE_HOST_GUESTS.command)).catch(
    (error: unknown) => [String(error)],
  );
  parentPort!.postMessage(failures);
}
