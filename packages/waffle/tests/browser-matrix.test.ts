import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandCleanupError, runOwned } from "../scripts/owned-command.ts";

const runners = [
  "process-recycling",
  "storage",
  "browser-navigation",
  "publication-cross-tab",
  "publication",
  "network",
  "network-listener",
  "threads-runtime",
  "link",
  "safe-staging",
  "storage-lock",
  "multitab",
  "search-executor",
  "guest-watch",
  "rooted-watch",
  "filesystem-transport",
  "running-member-reuse",
  "stop-order",
  "wait-async",
  "process-start",
  "interrupt-symbols",
  "gpu",
];
const continuity = "workspace-continuity";
const rootContinuity = "root-continuity";
const rootControls = "root-continuity-controls";
const networkControls = "network-controls";
const recovery = "recovery-r42";
const nativeGpu = "gpu-native";
const asyncGpu = "gpu-async";
const bootstrapArrival = "bootstrap-arrival";
const memoryGroup = "memory-group";
const chromiumOnly = [continuity, rootContinuity, rootControls, networkControls, memoryGroup];
const socket = "fs-socket";
const notification = "notification";
const assetRecovery = "asset-load-recovery";
const notificationFairness = "notification-fairness";
const reporterPrepare = "reporter-controls-prepare";
const reporterChromium = "reporter-controls-chromium";
const reporterWebkit = "reporter-controls-webkit";
const reporterControls = [reporterPrepare, reporterChromium, reporterWebkit];
const processControls = "process-recycling-controls";
const gpuAsyncControls = "gpu-async-controls";
const runtimeIsolatedRunners = chromiumOnly.concat([
  socket,
  processControls,
  gpuAsyncControls,
  notification,
  assetRecovery,
  notificationFairness,
]);
const isolatedRunners = runtimeIsolatedRunners.concat(reporterControls);
function isolatedEngines(runner: string): string {
  if (runner === notification || runner === assetRecovery || runner === notificationFairness)
    return "";
  if (runner === reporterPrepare) return "--prepare";
  if (runner === reporterChromium) return "chromium,--prepared";
  if (runner === reporterWebkit) return "webkit,--prepared";
  if (runner === gpuAsyncControls) return "--ci,chromium,webkit";
  if (runner === socket) return "firefox";
  if (runner === rootControls || runner === processControls || runner === networkControls)
    return "--page-controls,chromium";
  return "chromium";
}
const splitEngineRunners = ["process-recycling", "storage", "gpu"];
function runnerParallelPhases(runner: string): readonly string[] {
  return splitEngineRunners.includes(runner) ? ["chromium", "firefox"] : ["chromium,firefox"];
}
function expectedParallelMarkers(runner: string): readonly [string, string][] {
  return splitEngineRunners.includes(runner)
    ? [
        [`${runner}.parallel.chromium.finished`, "chromium"],
        [`${runner}.parallel.firefox.finished`, "firefox"],
      ]
    : [[`${runner}.parallel.finished`, "chromium,firefox"]];
}
function expectedRunnerPath(entry: string, name: string | undefined): string {
  if (entry.startsWith(`${gpuAsyncControls}:`))
    return "tests/page-runner/gpu-async-controls-runner.ts";
  if (entry.startsWith("reporter-controls-")) return "tests/page-runner/browser-controls-runner.ts";
  if (entry.startsWith(`${processControls}:`)) return "tests/process-recycling-browser-runner.ts";
  if (entry.startsWith(`${networkControls}:`)) return "tests/network-browser-runner.ts";
  if (entry.startsWith(`${rootControls}:`)) return `tests/${rootContinuity}-browser-runner.ts`;
  return `${name === "storage" ? "testing" : "tests"}/${name}-browser-runner.ts`;
}
function expectedFailureMessage(entry: string): string {
  const [name, rawEngines = ""] = entry.split(":");
  const runner = expectedRunnerPath(entry, name);
  const engines = rawEngines ? rawEngines.split(",").join(" ") : "";
  return engines ? `${runner} ${engines} failed` : `${runner} failed`;
}
const parallelFinishedHelper = `
const split = ${JSON.stringify(splitEngineRunners)};
const parallelFinished = (entry) =>
  split.includes(entry)
    ? existsSync(entry + ".parallel.chromium.finished") && existsSync(entry + ".parallel.firefox.finished")
    : existsSync(entry + ".parallel.finished");
`;
const fixture = `
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
const names = ${JSON.stringify(runners)};
${parallelFinishedHelper}
const file = process.argv[1].endsWith("/gpu-async-controls-runner.ts") ? "gpu-async-controls" : process.argv[1].includes("/page-runner/") ? "reporter-controls" : process.argv[1].split("/").at(-1).replace("-browser-runner.ts", "");
const modes = ${JSON.stringify({ "root-continuity": "root-continuity-controls", "process-recycling": "process-recycling-controls", network: networkControls })};
const reporter = process.argv[2] === "--prepare" ? "reporter-controls-prepare" : "reporter-controls-" + process.argv[2];
const name = file === "reporter-controls" ? reporter : process.argv[2] === "--page-controls" ? modes[file] : file;
const engines = process.argv.slice(2).join(",");
if (${JSON.stringify(isolatedRunners)}.includes(name)) {
  appendFileSync(name + ".invocations", engines + "\\n");
  const expected = ${JSON.stringify(Object.fromEntries(isolatedRunners.map((name) => [name, isolatedEngines(name)])))};
  if (engines !== expected[name]) throw Error("isolated engine repeated or changed");
  if (existsSync(name + ".finished")) throw Error("continuity repeated");
  const scratch = process.env.STORAGE_SCRATCH_ROOT;
  if (scratch !== process.cwd() && !scratch?.startsWith(process.cwd() + "/wb-")) throw Error("scratch missing");
  if (process.platform === "linux" && process.env.PROCESS_SCRATCH_ROOT !== scratch) throw Error("supervised scratch missing");
  if (!statSync(scratch).isDirectory() || realpathSync(scratch) !== scratch) throw Error("scratch not an actual directory");
  if (process.platform === "linux") {
    if (!scratch.startsWith(process.cwd() + "/wb-")) throw Error("scratch not supervisor-owned");
    if (!readFileSync("/proc/" + process.ppid + "/cmdline", "utf8").includes("/scripts/browser-supervisor.ts")) throw Error("supervisor not running");
    if (!statSync(process.env.WAFFLE_BROWSER_SHM_ROOT).isDirectory()) throw Error("supervised shared scratch missing");
  }
  if (!names.every((entry) => existsSync(entry + ".webkit.finished"))) throw Error("early continuity");
  if (!existsSync("bootstrap-arrival.finished") || !existsSync("gpu-async.webkit.finished")) throw Error("early isolated before webkit");
  if (name === "reporter-controls-prepare" && !${JSON.stringify(runtimeIsolatedRunners)}.every((entry) => existsSync(entry + ".finished"))) throw Error("early reporter prepare");
  if ((name === "reporter-controls-chromium" || name === "reporter-controls-webkit") && !existsSync("reporter-controls-prepare.finished")) throw Error("reporter engine ran before prepare");
  writeFileSync(name + ".scratch", scratch);
  writeFileSync(name + ".finished", engines);
  if (process.env.MATRIX_FAIL.split("|").includes(name + ":" + engines)) throw Error("fixture failure");
  process.exit(0);
}
const isSplitParallel = split.includes(name) && (engines === "chromium" || engines === "firefox");
const isPairedParallel = !split.includes(name) && engines === "chromium,firefox";
if (isSplitParallel || isPairedParallel) {
  const cohort = names.filter((entry) => entry !== "gpu");
  if (name === "gpu") {
    if (existsSync("gpu-async.parallel.finished")) throw Error("async ran before compiled draw");
    if (!cohort.every(parallelFinished)) throw Error("GPU overlapped another browser suite");
  }
  const marker = isSplitParallel ? name + ".parallel." + engines + ".finished" : name + ".parallel.finished";
  writeFileSync(marker, engines);
} else if (engines === "webkit") {
  if (!names.every(parallelFinished)) throw Error("early WebKit");
  if (!existsSync("gpu-async.parallel.finished")) throw Error("early WebKit before async");
  writeFileSync(name + ".webkit.finished", engines);
} else throw Error("missing engine");
if (process.env.MATRIX_FAIL.split("|").includes(name + ":" + engines)) throw Error("fixture failure");
`;

const recoveryFixture = `
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
const names = ${JSON.stringify(runners)};
${parallelFinishedHelper}
const engines = process.argv.slice(2);
const scratch = process.env.STORAGE_SCRATCH_ROOT;
const supervised = Boolean(process.env.WAFFLE_BROWSER_PARENT);
const ownedScratch = Boolean(scratch && existsSync(scratch) && scratch === process.env.PROCESS_SCRATCH_ROOT);
appendFileSync("recovery-r42.invocations", JSON.stringify({ engines, supervised, ownedScratch }) + "\\n");
if (!names.every(parallelFinished)) throw Error("early recovery");
if (names.some((entry) => existsSync(entry + ".webkit.finished"))) throw Error("late recovery");
if (!scratch || !statSync(scratch).isDirectory() || realpathSync(scratch) !== scratch) throw Error("recovery scratch not an actual directory");
if (process.platform === "linux") {
  if (!scratch.startsWith(process.cwd() + "/wb-")) throw Error("recovery scratch not supervisor-owned");
  if (!readFileSync("/proc/" + process.ppid + "/cmdline", "utf8").includes("/scripts/browser-supervisor.ts")) throw Error("recovery supervisor not running");
  if (!statSync(process.env.WAFFLE_BROWSER_SHM_ROOT).isDirectory()) throw Error("recovery shared scratch missing");
}
writeFileSync("recovery-r42.scratch", scratch);
if (process.env.MATRIX_FAIL?.split("|").includes("recovery-r42:chromium")) throw Error("recovery fixture failure");
`;

const nativeGpuFixture = recoveryFixture.replaceAll("recovery-r42", "gpu-native");

const asyncGpuFixture = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
${parallelFinishedHelper}
const engines = process.argv.slice(2).join(",");
const scratch = process.env.STORAGE_SCRATCH_ROOT;
const phase = engines === "chromium,firefox" ? "parallel" : "webkit";
if (engines !== "chromium,firefox" && engines !== "webkit") throw Error("changed async engine group");
appendFileSync("gpu-async.invocations", engines + "\\n");
if (existsSync("gpu-async." + phase + ".finished")) throw Error("async repeated");
if (phase === "parallel" && !${JSON.stringify(runners)}.every(parallelFinished)) throw Error("async ran before compiled draw");
if (phase === "webkit" && !existsSync("gpu-async.parallel.finished")) throw Error("early async WebKit");
writeFileSync("gpu-async." + phase + ".scratch", scratch);
writeFileSync("gpu-async.scratch", scratch);
writeFileSync("gpu-async." + phase + ".finished", engines);
if (process.env.MATRIX_FAIL.split("|").includes("gpu-async:" + engines)) throw Error("async fixture failure");
`;

const bootstrapArrivalFixture = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const engines = process.argv.slice(2).join(",");
if (engines !== "webkit") throw Error("changed bootstrap arrival engine");
if (!existsSync("gpu-async.parallel.finished")) throw Error("early bootstrap arrival");
if (existsSync("bootstrap-arrival.finished")) throw Error("repeated bootstrap arrival");
appendFileSync("bootstrap-arrival.invocations", engines + "\\n");
writeFileSync("bootstrap-arrival.scratch", process.env.STORAGE_SCRATCH_ROOT);
writeFileSync("bootstrap-arrival.finished", engines);
if (process.env.MATRIX_FAIL.split("|").includes("bootstrap-arrival:" + engines)) throw Error("bootstrap arrival fixture failure");
`;

const matrixEntry = `
import { writeFileSync } from "node:fs";
let failures = [];
try {
  await import("./test-browser.ts");
} catch (error) {
  failures = error instanceof AggregateError ? error.errors.map((entry) => entry.message) : [String(error)];
  throw error;
} finally {
  writeFileSync("failures.json", JSON.stringify(failures));
}
`;

async function matrix(failing: readonly string[]): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "waffle-browser-matrix-"));
  let cleanupError: CommandCleanupError | undefined;
  try {
    await mkdir(join(root, "scripts"));
    await mkdir(join(root, "tests"));
    await mkdir(join(root, "testing"));
    await copyFile(
      join(import.meta.dir, "../scripts/test-browser.ts"),
      join(root, "scripts/test-browser.ts"),
    );
    await copyFile(
      join(import.meta.dir, "../scripts/owned-command.ts"),
      join(root, "scripts/owned-command.ts"),
    );
    for (const name of ["browser-command.ts", "browser-supervisor.ts"])
      await copyFile(join(import.meta.dir, "../scripts", name), join(root, "scripts", name));
    await writeFile(join(root, "scripts/matrix-entry.ts"), matrixEntry);
    for (const runner of runners
      .concat(chromiumOnly, [socket, notification, assetRecovery, notificationFairness])
      .filter((name) => name !== rootControls && name !== networkControls))
      await writeFile(
        join(root, runner === "storage" ? "testing" : "tests", `${runner}-browser-runner.ts`),
        fixture,
      );
    await writeFile(join(root, "tests/recovery-r42-browser-runner.ts"), recoveryFixture);
    await writeFile(join(root, "tests/gpu-native-browser-runner.ts"), nativeGpuFixture);
    await writeFile(join(root, "tests/gpu-async-browser-runner.ts"), asyncGpuFixture);
    await writeFile(
      join(root, "tests/bootstrap-arrival-browser-runner.ts"),
      bootstrapArrivalFixture,
    );
    await mkdir(join(root, "tests/page-runner"));
    await writeFile(join(root, "tests/page-runner/browser-controls-runner.ts"), fixture);
    await writeFile(join(root, "tests/page-runner/gpu-async-controls-runner.ts"), fixture);
    let failure: unknown;
    try {
      await runOwned([process.execPath, "scripts/matrix-entry.ts"], {
        cwd: root,
        env: {
          ...process.env,
          STORAGE_TEST_PORT: undefined,
          WAFFLE_BROWSER_GROUP: undefined,
          MATRIX_FAIL: failing.join("|"),
          STORAGE_SCRATCH_ROOT: root,
        },
        timeoutMs: 5000,
      });
    } catch (error) {
      cleanupError = error instanceof CommandCleanupError ? error : undefined;
      failure = error;
    }
    for (const runner of [recovery, nativeGpu]) {
      const discovery = Bun.file(join(root, `${runner}.invocations`));
      expect(await discovery.exists()).toBe(true);
      const invocations: unknown[] = (await discovery.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(invocations).toEqual([
        {
          engines: ["chromium"],
          supervised: process.platform === "linux",
          ownedScratch: process.platform === "linux",
        },
      ]);
      const recoveryScratch = await readFile(join(root, `${runner}.scratch`), "utf8");
      expect(
        recoveryScratch.startsWith(root + "/wb-") ||
          (process.platform !== "linux" && recoveryScratch === root),
      ).toBe(true);
    }
    for (const runner of isolatedRunners) {
      const engine = isolatedEngines(runner);
      expect(await readFile(join(root, `${runner}.finished`), "utf8")).toBe(engine);
      expect(await readFile(join(root, `${runner}.invocations`), "utf8")).toBe(engine + "\n");
      const scratch = await readFile(join(root, `${runner}.scratch`), "utf8");
      expect(
        scratch.startsWith(root + "/wb-") || (process.platform !== "linux" && scratch === root),
      ).toBe(true);
    }
    expect((await readdir(root)).filter((name) => name.startsWith("wb-"))).toEqual([]);
    expect(cleanupError).toBeUndefined();
    expect(failure instanceof Error).toBe(failing.length !== 0);
    const expectedFailures = failing.map(expectedFailureMessage).toSorted();
    expect(
      (JSON.parse(await readFile(join(root, "failures.json"), "utf8")) as string[]).toSorted(),
    ).toEqual(expectedFailures);
    expect(await readFile(join(root, "gpu-async.invocations"), "utf8")).toBe(
      "chromium,firefox\nwebkit\n",
    );
    expect(await readFile(join(root, `${bootstrapArrival}.invocations`), "utf8")).toBe("webkit\n");
    for (const runner of runners) {
      for (const [marker, expected] of expectedParallelMarkers(runner))
        expect(await readFile(join(root, marker), "utf8")).toBe(expected);
      expect(await readFile(join(root, `${runner}.webkit.finished`), "utf8")).toBe("webkit");
    }
  } finally {
    if (cleanupError) console.error(`Retained browser matrix scratch: ${root}`, cleanupError);
    else await rm(root, { recursive: true, force: true });
  }
}

test("browser matrix overlaps Chromium and Firefox suites before running WebKit suites alone", async () => {
  await matrix([]);
}, 15_000);

test("bootstrap arrival failure remains independently blocking before later serial controls", async () => {
  await matrix([`${bootstrapArrival}:webkit`]);
}, 15_000);

for (const runner of runners) {
  for (const phase of runnerParallelPhases(runner).concat(["webkit"])) {
    test(`${runner} ${phase} failure remains blocking without hiding other suites`, async () => {
      await matrix([`${runner}:${phase}`]);
    }, 15_000);
  }
}

test("continuity Chromium failure remains blocking in its single supervised invocation", async () => {
  await matrix([`${continuity}:chromium`]);
}, 15_000);

test("root continuity Chromium failure remains blocking in its single supervised invocation", async () => {
  await matrix([`${rootContinuity}:chromium`]);
}, 15_000);

test("root continuity hosted controls fail independently after the stock command", async () => {
  await matrix([`${rootControls}:--page-controls,chromium`]);
}, 15_000);

test("both root continuity modes retain their independent blocking failures", async () => {
  await matrix([`${rootContinuity}:chromium`, `${rootControls}:--page-controls,chromium`]);
}, 15_000);

test("browser matrix reports ordered failures after every other suite finishes", async () => {
  await matrix([
    `${rootContinuity}:chromium`,
    "storage:chromium",
    `${continuity}:chromium`,
    "safe-staging:chromium,firefox",
    "network:webkit",
  ]);
}, 15_000);

test("Chromium-only recovery failure blocks matrix without hiding later WebKit suites", async () => {
  await matrix([`${recovery}:chromium`]);
}, 15_000);

test("recovery failure preserves earlier and later suite failures in the aggregate", async () => {
  await matrix(["storage:firefox", `${recovery}:chromium`, "publication:webkit"]);
}, 15_000);

test("combined isolated Chromium failures retain supervised order and cleanup", async () => {
  await matrix([
    `${rootContinuity}:chromium`,
    "network:webkit",
    `${continuity}:chromium`,
    `${recovery}:chromium`,
    "storage:chromium",
  ]);
}, 15_000);

test("socket Firefox attachment failure remains blocking in its single invocation", async () => {
  await matrix([`${socket}:firefox`]);
}, 15_000);

for (const runner of reporterControls)
  test(`page-owned reporter ${runner} failure remains independently blocking`, async () => {
    await matrix([`${runner}:${isolatedEngines(runner)}`]);
  }, 15_000);

test("native GPU failure remains blocking in its single supervised Chromium invocation", async () => {
  await matrix([`${nativeGpu}:chromium`]);
}, 15_000);

async function discoverCommands(
  group: string | undefined,
  failingRunner?: string,
  extraEnv?: Record<string, string | undefined>,
): Promise<{
  commands: string[];
  storageObservers: string[];
  failures: unknown;
  failed: boolean;
  peakConcurrency: number;
}> {
  const root = await mkdtemp(join(tmpdir(), "waffle-native-discovery-"));
  let cleanupError: CommandCleanupError | undefined;
  try {
    await mkdir(join(root, "scripts"));
    await copyFile(
      join(import.meta.dir, "../scripts/test-browser.ts"),
      join(root, "scripts/test-browser.ts"),
    );
    await writeFile(join(root, "scripts/matrix-entry.ts"), matrixEntry);
    await writeFile(
      join(root, "scripts/browser-command.ts"),
      `
import { appendFileSync, writeFileSync } from "node:fs";
let active = 0;
let peak = 0;
export async function runBrowserSuite(command, options) {
  active++;
  if (active > peak) {
    peak = active;
    writeFileSync("peak-concurrency.txt", String(peak));
  }
  appendFileSync("commands.jsonl", JSON.stringify(command.slice(1)) + "\\n");
  if (command[1] === "testing/storage-browser-runner.ts")
    appendFileSync("storage-observers.txt", command.slice(2).join(",") + "=" + (options.env.STORAGE_LIFECYCLE_OBSERVER ?? "") + "\\n");
  await Bun.sleep(5);
  active--;
  const failed = process.env.MATRIX_FAIL === "gpu-async-controls" ? "tests/page-runner/gpu-async-controls-runner.ts" : "tests/" + process.env.MATRIX_FAIL + "-browser-runner.ts";
  if (command[1] === failed) throw Error("GPU control failed");
}
`,
    );
    let failure: unknown;
    try {
      await runOwned([process.execPath, "scripts/matrix-entry.ts"], {
        cwd: root,
        env: {
          ...process.env,
          STORAGE_TEST_PORT: undefined,
          WAFFLE_BROWSER_GROUP: group,
          MATRIX_FAIL: failingRunner ?? "",
          ...extraEnv,
        },
      });
    } catch (error) {
      cleanupError = error instanceof CommandCleanupError ? error : undefined;
      failure = error;
    }
    expect(cleanupError).toBeUndefined();
    const log = Bun.file(join(root, "commands.jsonl"));
    const commands = (await log.exists()) ? (await log.text()).trimEnd().split("\n") : [];
    const observerLog = Bun.file(join(root, "storage-observers.txt"));
    const storageObservers = (await observerLog.exists())
      ? (await observerLog.text()).trimEnd().split("\n")
      : [];
    const peakFile = Bun.file(join(root, "peak-concurrency.txt"));
    const peakConcurrency = (await peakFile.exists()) ? Number(await peakFile.text()) : 0;
    const failures: unknown = JSON.parse(await readFile(join(root, "failures.json"), "utf8"));
    return {
      commands,
      storageObservers,
      failures,
      failed: failure instanceof Error,
      peakConcurrency,
    };
  } finally {
    if (cleanupError) console.error(`Retained native discovery scratch: ${root}`, cleanupError);
    else await rm(root, { recursive: true, force: true });
  }
}

async function nativeDiscovery(
  group: "parallel" | "serial",
  failingRunner?: string,
): Promise<void> {
  const result = await discoverCommands(group, failingRunner);
  expect(result.failed).toBe(failingRunner !== undefined);
  const commands: string[][] = result.commands.map((line) => JSON.parse(line));
  expect(
    commands.filter((command) => command[0] === "tests/threads-runtime-browser-runner.ts"),
  ).toEqual([
    group === "parallel"
      ? ["tests/threads-runtime-browser-runner.ts", "chromium", "firefox"]
      : ["tests/threads-runtime-browser-runner.ts", "webkit"],
  ]);
  expect(commands.filter((command) => command[0] === "tests/gpu-native-browser-runner.ts")).toEqual(
    group === "parallel" ? [["tests/gpu-native-browser-runner.ts", "chromium"]] : [],
  );
  expect(commands.filter((command) => command[0] === "tests/gpu-async-browser-runner.ts")).toEqual(
    group === "parallel"
      ? [["tests/gpu-async-browser-runner.ts", "chromium", "firefox"]]
      : [["tests/gpu-async-browser-runner.ts", "webkit"]],
  );
  expect(
    commands.filter((command) => command[0] === "tests/page-runner/gpu-async-controls-runner.ts"),
  ).toEqual(
    group === "serial"
      ? [["tests/page-runner/gpu-async-controls-runner.ts", "--ci", "chromium", "webkit"]]
      : [],
  );
  expect(
    commands.filter((command) => command[0] === "tests/notification-browser-runner.ts"),
  ).toEqual(group === "serial" ? [["tests/notification-browser-runner.ts"]] : []);
  expect(
    commands.filter((command) => command[0] === "tests/asset-load-recovery-browser-runner.ts"),
  ).toEqual(group === "serial" ? [["tests/asset-load-recovery-browser-runner.ts"]] : []);
  expect(
    commands.filter((command) => command[0] === "tests/notification-fairness-browser-runner.ts"),
  ).toEqual(group === "serial" ? [["tests/notification-fairness-browser-runner.ts"]] : []);
  const failed =
    failingRunner === "gpu-async-controls"
      ? "tests/page-runner/gpu-async-controls-runner.ts"
      : `tests/${failingRunner}-browser-runner.ts`;
  const matching = failingRunner ? commands.filter((command) => command[0] === failed) : [];
  expect(result.failures).toEqual(matching.map((command) => `${command.join(" ")} failed`));
}

test("CI shards dispatch each command in the full browser matrix exactly once within pool limits", async () => {
  const [full, runtime, reporter, parallel, serial] = await Promise.all([
    discoverCommands(undefined),
    discoverCommands("runtime"),
    discoverCommands("reporter"),
    discoverCommands("parallel"),
    discoverCommands("serial"),
  ]);
  for (const run of [full, runtime, reporter, parallel, serial]) {
    expect(run.failed).toBe(false);
    expect(run.commands.length).toBeGreaterThan(0);
    expect(new Set(run.commands).size).toBe(run.commands.length);
  }
  expect(full.commands).toHaveLength(66);
  const listenerRunner = "tests/network-listener-browser-runner.ts";
  expect(full.commands.filter((command) => command.includes(listenerRunner))).toEqual([
    JSON.stringify([listenerRunner, "chromium", "firefox"]),
    JSON.stringify([listenerRunner, "webkit"]),
  ]);
  expect(runtime.commands.concat(reporter.commands).toSorted()).toEqual(full.commands.toSorted());
  expect(parallel.peakConcurrency).toBeGreaterThan(1);
  expect(parallel.peakConcurrency).toBeLessThanOrEqual(6);
  expect(serial.peakConcurrency).toBeGreaterThan(1);
  expect(serial.peakConcurrency).toBeLessThanOrEqual(4);
  expect(reporter.peakConcurrency).toBe(2);
});

test("a configured STORAGE_TEST_PORT keeps storage Chromium and Firefox paired", async () => {
  const fixedPort = await discoverCommands("runtime", undefined, { STORAGE_TEST_PORT: "41234" });
  expect(fixedPort.failed).toBe(false);
  const commands: string[][] = fixedPort.commands.map((line) => JSON.parse(line));
  expect(commands.filter((command) => command[0] === "testing/storage-browser-runner.ts")).toEqual([
    ["testing/storage-browser-runner.ts", "chromium", "firefox"],
    ["testing/storage-browser-runner.ts", "webkit"],
  ]);
  expect(fixedPort.storageObservers).toEqual(["chromium,firefox=1", "webkit=0"]);
});

test("the runtime shard preserves batch order and storage observer scope after an early failure", async () => {
  const [parallel, serial, reporter, runtime] = await Promise.all([
    discoverCommands("parallel"),
    discoverCommands("serial"),
    discoverCommands("reporter"),
    discoverCommands("runtime", "gpu-native"),
  ]);
  const reporterCommands = new Set(reporter.commands);
  expect(serial.commands.filter((command) => reporterCommands.has(command))).toEqual(
    reporter.commands,
  );
  expect(runtime.failed).toBe(true);
  expect(runtime.failures).toEqual(["tests/gpu-native-browser-runner.ts chromium failed"]);
  expect(runtime.commands).toEqual(
    parallel.commands.concat(serial.commands.filter((command) => !reporterCommands.has(command))),
  );
  expect(runtime.storageObservers.slice(0, 2).toSorted()).toEqual(["chromium=1", "firefox=1"]);
  expect(runtime.storageObservers.slice(2)).toEqual(["webkit=0"]);
});

test("an unknown CI shard fails before dispatch", async () => {
  const result = await discoverCommands("unknown");
  expect(result.failed).toBe(true);
  expect(result.commands).toEqual([]);
  expect(result.failures).toEqual(["Error: Unknown WAFFLE_BROWSER_GROUP: unknown"]);
});

for (const group of ["parallel", "serial"] as const)
  test(`native GPU executable discovery in CI ${group} group`, () =>
    nativeDiscovery(group, undefined));

for (const group of ["parallel", "serial"] as const)
  test(`Runtime threads run their default full inventory once and block the ${group} CI group`, () =>
    nativeDiscovery(group, "threads-runtime"));

test("native GPU error exits the designated CI group nonzero", () =>
  nativeDiscovery("parallel", "gpu-native"));
test("draw-heavy GPU work runs in its own batch without changing engine groups", async () => {
  await matrix([]);
}, 15_000);

test("process page controls fail separately after reporter controls without repeating the original desktop campaign", async () => {
  await matrix([`${processControls}:--page-controls,chromium`]);
}, 15_000);

test("both process modes retain their independent failures in normal discovery order", async () => {
  await matrix(["process-recycling:chromium", `${processControls}:--page-controls,chromium`]);
}, 15_000);

for (const engines of ["chromium,firefox", "webkit"])
  test(
    `compiled async ${engines} failure blocks without overlapping native controls`,
    () => matrix([`${asyncGpu}:${engines}`]),
    15_000,
  );

for (const group of ["parallel", "serial"] as const)
  test(`compiled async error exits the ${group} CI group nonzero`, () =>
    nativeDiscovery(group, "gpu-async"));

test("page-owned GPU async controls are a separate blocking supervised CI command", async () => {
  await matrix([`${gpuAsyncControls}:--ci,chromium,webkit`]);
}, 15_000);

test("stock and page-owned GPU async failures remain independently blocking", async () => {
  await matrix([`${asyncGpu}:chromium,firefox`, `${gpuAsyncControls}:--ci,chromium,webkit`]);
}, 15_000);

test("page-owned GPU async controls fail the serial CI group", () =>
  nativeDiscovery("serial", "gpu-async-controls"));

test("notification stock command runs once with its original empty engine arguments", async () => {
  await matrix([]);
}, 15_000);

test("notification stock command failure remains blocking after the other commands", async () => {
  await matrix([`${notification}:`]);
}, 15_000);

test("notification failure exits only its designated serial CI group nonzero", () =>
  nativeDiscovery("serial", "notification"));

test("asset recovery failure remains blocking in its single serial invocation", async () => {
  await matrix([`${assetRecovery}:`]);
}, 30_000);

test("asset recovery failure exits its designated serial CI group nonzero", () =>
  nativeDiscovery("serial", "asset-load-recovery"));

test("notification fairness failure remains blocking in its single serial invocation", async () => {
  await matrix([`${notificationFairness}:`]);
}, 30_000);

test("notification fairness failure exits its designated serial CI group nonzero", () =>
  nativeDiscovery("serial", "notification-fairness"));
test("network controls fail independently without repeating the complete positive matrix", async () => {
  await matrix([`${networkControls}:--page-controls,chromium`]);
}, 15_000);
