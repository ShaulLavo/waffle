import { expect, setDefaultTimeout, test } from "bun:test"
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { CommandCleanupError, runOwned, startOwned } from "../scripts/owned-command.ts"
import { installStorageBudget } from "./browser-matrix-fixture.ts"
import { sourceClosure } from "./helpers/source-graph.ts"
import { testCap } from "./subprocess-caps.ts"
import { scratchTemplate, SUPERVISED_TMPDIR_LAYOUT } from "../testing/browser-tmpdir.ts"

/**
 * Every test runs the matrix command (`scripts/matrix-entry.ts`), alone or several at once, under
 * this limit; the discovery tests run the same command.
 */
const MATRIX_LIMIT_MS = 45_000
setDefaultTimeout(testCap(1, MATRIX_LIMIT_MS))

const runners = [
  "process-recycling",
  "storage",
  "workspace-delete",
  "browser-navigation",
  "network",
  "network-listener",
  "n1-runtime-net",
  "threads-runtime",
  "link",
  "guest-watch",
  "running-member-reuse",
  "stop-order",
  "wait-async",
  "process-start",
  "fast-exit",
  "kernel-relay",
  "attachment-delivery",
  "vfs-silent-exit",
  "interrupt-symbols",
  "interrupt-admitted",
  "process-groups",
  "tty",
  "operation-diagnostics",
  "gpu",
]
const networkControls = "network-controls"
const nativeGpu = "gpu-native"
const asyncGpu = "gpu-async"
const bootstrapArrival = "bootstrap-arrival"
const memoryGroup = "memory-group"
const isolatedBase = [networkControls, memoryGroup]
const notification = "notification"
const assetRecovery = "asset-load-recovery"
const notificationFairness = "notification-fairness"
const reporterPrepare = "reporter-controls-prepare"
const reporterChromium = "reporter-controls-chromium"
const reporterFirefox = "reporter-controls-firefox"
const reporterWebkit = "reporter-controls-webkit"
const reporterEngines = [reporterChromium, reporterFirefox, reporterWebkit]
const reporterControls = [reporterPrepare].concat(reporterEngines)
const processControls = "process-recycling-controls"
const gpuAsyncControls = "gpu-async-controls"
const runtimeIsolatedRunners = isolatedBase.concat([
  processControls,
  gpuAsyncControls,
  notification,
  assetRecovery,
  notificationFairness,
])
const isolatedRunners = runtimeIsolatedRunners.concat(reporterControls)
function isolatedEngines(runner: string): string {
  if (runner === notification || runner === assetRecovery || runner === notificationFairness)
    return ""
  if (runner === reporterPrepare) return "--prepare"
  if (runner === reporterChromium) return "chromium,--prepared"
  if (runner === reporterFirefox) return "firefox,--prepared"
  if (runner === reporterWebkit) return "webkit,--prepared"
  if (runner === gpuAsyncControls) return "--ci,chromium,webkit"
  if (runner === processControls) return "--page-controls,chromium"
  if (runner === networkControls) return "--page-controls,chromium,webkit"
  return "chromium"
}
const splitEngineRunners = [
  "process-recycling",
  "storage",
  "running-member-reuse",
  "operation-diagnostics",
  "gpu",
]
function runnerParallelPhases(runner: string): readonly string[] {
  return splitEngineRunners.includes(runner) ? ["chromium", "firefox"] : ["chromium,firefox"]
}
function expectedParallelMarkers(runner: string): readonly [string, string][] {
  return splitEngineRunners.includes(runner)
    ? [
        [`${runner}.parallel.chromium.finished`, "chromium"],
        [`${runner}.parallel.firefox.finished`, "firefox"],
      ]
    : [[`${runner}.parallel.finished`, "chromium,firefox"]]
}
function expectedRunnerPath(entry: string, name: string | undefined): string {
  if (entry.startsWith(`${gpuAsyncControls}:`))
    return "tests/page-runner/gpu-async-controls-runner.ts"
  if (entry.startsWith("reporter-controls-")) return "tests/page-runner/browser-controls-runner.ts"
  if (entry.startsWith(`${processControls}:`)) return "tests/process-recycling-browser-runner.ts"
  if (entry.startsWith(`${networkControls}:`)) return "tests/network-browser-runner.ts"
  return `${name === "storage" ? "testing" : "tests"}/${name}-browser-runner.ts`
}
function expectedCommandArgv(entry: string): string[] {
  const [name, rawEngines = ""] = entry.split(":")
  const runner = expectedRunnerPath(entry, name)
  const engines = rawEngines ? rawEngines.split(",") : []
  return [runner].concat(engines)
}
function expectedCommandLabel(entry: string): string {
  return expectedCommandArgv(entry).join(" ")
}
function expectedFailureMessage(entry: string): string {
  return `${expectedCommandLabel(entry)} failed`
}
function expectedFullMatrixCommands(): string[] {
  const entries: string[] = [
    `${nativeGpu}:chromium`,
    `${asyncGpu}:chromium,firefox`,
    `${asyncGpu}:webkit`,
    `${bootstrapArrival}:webkit`,
  ]
  for (const runner of runners) {
    for (const phase of runnerParallelPhases(runner).concat(["webkit"])) {
      entries.push(`${runner}:${phase}`)
    }
  }
  for (const runner of isolatedRunners) {
    entries.push(`${runner}:${isolatedEngines(runner)}`)
  }
  return entries.map((entry) => JSON.stringify(expectedCommandArgv(entry))).toSorted()
}
const expectedFullCommands = expectedFullMatrixCommands()

function createLimiter(limit: number): <T>(work: () => Promise<T>) => Promise<T> {
  let active = 0
  const waiters: (() => void)[] = []
  return async <T>(work: () => Promise<T>): Promise<T> => {
    while (active >= limit) {
      const waiter = Promise.withResolvers<void>()
      waiters.push(waiter.resolve)
      await waiter.promise
    }
    active += 1
    try {
      return await work()
    } finally {
      active -= 1
      waiters.shift()?.()
    }
  }
}
const realMatrixLimit = createLimiter(4)
const discoveryLimit = createLimiter(8)
const parallelFinishedHelper = `
const split = ${JSON.stringify(splitEngineRunners)};
const parallelFinished = (entry) =>
  split.includes(entry)
    ? existsSync(entry + ".parallel.chromium.finished") && existsSync(entry + ".parallel.firefox.finished")
    : existsSync(entry + ".parallel.finished");
`
const fixture = `
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
const names = ${JSON.stringify(runners)};
${parallelFinishedHelper}
const file = process.argv[1].endsWith("/gpu-async-controls-runner.ts") ? "gpu-async-controls" : process.argv[1].includes("/page-runner/") ? "reporter-controls" : process.argv[1].split("/").at(-1).replace("-browser-runner.ts", "");
const modes = ${JSON.stringify({ "process-recycling": "process-recycling-controls", network: networkControls })};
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
  if (${JSON.stringify(reporterEngines)}.includes(name) && !existsSync("reporter-controls-prepare.finished")) throw Error("reporter engine ran before prepare");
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
`

const nativeGpuFixture = `
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
const names = ${JSON.stringify(runners)};
${parallelFinishedHelper}
const engines = process.argv.slice(2);
const scratch = process.env.STORAGE_SCRATCH_ROOT;
const supervised = Boolean(process.env.WAFFLE_BROWSER_PARENT);
const ownedScratch = Boolean(scratch && existsSync(scratch) && scratch === process.env.PROCESS_SCRATCH_ROOT);
appendFileSync("gpu-native.invocations", JSON.stringify({ engines, supervised, ownedScratch }) + "\\n");
if (!names.every(parallelFinished)) throw Error("early native GPU");
if (names.some((entry) => existsSync(entry + ".webkit.finished"))) throw Error("late native GPU");
if (!scratch || !statSync(scratch).isDirectory() || realpathSync(scratch) !== scratch) throw Error("native GPU scratch not an actual directory");
if (process.platform === "linux") {
  if (!scratch.startsWith(process.cwd() + "/wb-")) throw Error("native GPU scratch not supervisor-owned");
  if (!readFileSync("/proc/" + process.ppid + "/cmdline", "utf8").includes("/scripts/browser-supervisor.ts")) throw Error("native GPU supervisor not running");
  if (!statSync(process.env.WAFFLE_BROWSER_SHM_ROOT).isDirectory()) throw Error("native GPU shared scratch missing");
}
writeFileSync("gpu-native.scratch", scratch);
if (process.env.MATRIX_FAIL?.split("|").includes("gpu-native:chromium")) throw Error("native GPU fixture failure");
`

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
`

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
`

const matrixEntry = `
import { writeFileSync } from "node:fs";
let failures = [];
await Bun.sleep(Number(process.env.MATRIX_START_DELAY_MS ?? 0));
try {
  await import("./test-browser.ts");
} catch (error) {
  failures = error instanceof AggregateError ? error.errors.map((entry) => entry.message) : [String(error)];
  throw error;
} finally {
  writeFileSync("failures.json", JSON.stringify(failures));
  // Simulate a run that hangs after writing its report.
  if (process.env.MATRIX_STALL_AFTER_REPORT === "1") {
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
}
`

/** The matrix command and the supervisor it launches by path. */
const supervisorEntries = ["scripts/test-browser.ts", "scripts/browser-supervisor.ts"]
/** Written by `installStorageBudget`, so the copy leaves it alone. */
const STORAGE_BUDGET = "testing/storage-run-budget.ts"

async function matrix(failing: readonly string[]): Promise<void> {
  return realMatrixLimit(() => runMatrix(failing))
}

async function runMatrix(failing: readonly string[]): Promise<void> {
  // The matrix runs the real supervisor under this root.
  const root = await mkdtemp(scratchTemplate("wbm-", { layout: SUPERVISED_TMPDIR_LAYOUT }))
  let cleanupError: CommandCleanupError | undefined
  try {
    await mkdir(join(root, "scripts"))
    await mkdir(join(root, "tests"))
    await mkdir(join(root, "testing"))
    await installStorageBudget(root)
    // The real command and supervisor, with every module they import; the budget is stubbed.
    for (const path of sourceClosure(supervisorEntries, [STORAGE_BUDGET])) {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await copyFile(join(import.meta.dir, "..", path), join(root, path))
    }
    await writeFile(join(root, "scripts/matrix-entry.ts"), matrixEntry)
    for (const runner of runners
      .concat(isolatedBase, [notification, assetRecovery, notificationFairness])
      .filter((name) => name !== networkControls))
      await writeFile(
        join(root, runner === "storage" ? "testing" : "tests", `${runner}-browser-runner.ts`),
        fixture,
      )
    await writeFile(join(root, "tests/gpu-native-browser-runner.ts"), nativeGpuFixture)
    await writeFile(join(root, "tests/gpu-async-browser-runner.ts"), asyncGpuFixture)
    await writeFile(
      join(root, "tests/bootstrap-arrival-browser-runner.ts"),
      bootstrapArrivalFixture,
    )
    await mkdir(join(root, "tests/page-runner"))
    await writeFile(join(root, "tests/page-runner/browser-controls-runner.ts"), fixture)
    await writeFile(join(root, "tests/page-runner/gpu-async-controls-runner.ts"), fixture)
    let failure: unknown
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
        timeoutMs: MATRIX_LIMIT_MS,
      })
    } catch (error) {
      cleanupError = error instanceof CommandCleanupError ? error : undefined
      failure = error
    }
    for (const runner of [nativeGpu]) {
      const discovery = Bun.file(join(root, `${runner}.invocations`))
      expect(await discovery.exists()).toBe(true)
      const invocations: unknown[] = (await discovery.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      expect(invocations).toEqual([
        {
          engines: ["chromium"],
          supervised: process.platform === "linux",
          ownedScratch: process.platform === "linux",
        },
      ])
      const recoveryScratch = await readFile(join(root, `${runner}.scratch`), "utf8")
      expect(
        recoveryScratch.startsWith(root + "/wb-") ||
          (process.platform !== "linux" && recoveryScratch === root),
      ).toBe(true)
    }
    for (const runner of isolatedRunners) {
      const engine = isolatedEngines(runner)
      expect(await readFile(join(root, `${runner}.finished`), "utf8")).toBe(engine)
      expect(await readFile(join(root, `${runner}.invocations`), "utf8")).toBe(engine + "\n")
      const scratch = await readFile(join(root, `${runner}.scratch`), "utf8")
      expect(
        scratch.startsWith(root + "/wb-") || (process.platform !== "linux" && scratch === root),
      ).toBe(true)
    }
    expect((await readdir(root)).filter((name) => name.startsWith("wb-"))).toEqual([])
    expect(cleanupError).toBeUndefined()
    expect(failure instanceof Error).toBe(failing.length !== 0)
    const expectedFailures = failing.map(expectedFailureMessage).toSorted()
    expect(
      (JSON.parse(await readFile(join(root, "failures.json"), "utf8")) as string[]).toSorted(),
    ).toEqual(expectedFailures)
    expect(await readFile(join(root, "gpu-async.invocations"), "utf8")).toBe(
      "chromium,firefox\nwebkit\n",
    )
    expect(await readFile(join(root, `${bootstrapArrival}.invocations`), "utf8")).toBe("webkit\n")
    for (const runner of runners) {
      for (const [marker, expected] of expectedParallelMarkers(runner))
        expect(await readFile(join(root, marker), "utf8")).toBe(expected)
      expect(await readFile(join(root, `${runner}.webkit.finished`), "utf8")).toBe("webkit")
    }
  } finally {
    if (cleanupError) console.error(`Retained browser matrix scratch: ${root}`, cleanupError)
    else await rm(root, { recursive: true, force: true })
  }
}

test.concurrent("browser matrix overlaps Chromium and Firefox suites, isolates draw-heavy GPU and WebKit, and runs notification stock empty args", async () => {
  await matrix([])
})

test.concurrent("bootstrap arrival failure remains independently blocking before later serial controls", async () => {
  await matrix([`${bootstrapArrival}:webkit`])
})

test.concurrent("split-engine parallel storage failure remains blocking under real supervisor", async () => {
  await matrix(["storage:chromium"])
})

test.concurrent("WebKit network failure remains blocking under real supervisor", async () => {
  await matrix(["network:webkit"])
})

for (const runner of runners) {
  for (const phase of runnerParallelPhases(runner).concat(["webkit"])) {
    if (
      (runner === "storage" && phase === "chromium") ||
      (runner === "network" && phase === "webkit")
    )
      continue
    test.concurrent(`${runner} ${phase} failure remains blocking without hiding other suites`, async () => {
      await verifyMatrixBlocking([`${runner}:${phase}`])
    })
  }
}

test.concurrent("browser matrix reports ordered failures after every other suite finishes", async () => {
  await matrix([`${memoryGroup}:chromium`, "storage:chromium", "network:webkit"])
})

test.concurrent("native GPU failure preserves earlier and later suite failures in the aggregate", async () => {
  await matrix(["storage:firefox", `${nativeGpu}:chromium`, "link:webkit"])
})

test.concurrent("combined isolated Chromium failures retain supervised order and cleanup", async () => {
  await matrix([
    `${memoryGroup}:chromium`,
    "network:webkit",
    `${networkControls}:--page-controls,chromium,webkit`,
    "storage:chromium",
  ])
})

for (const runner of reporterControls)
  test.concurrent(`page-owned reporter ${runner} failure remains independently blocking`, async () => {
    await matrix([`${runner}:${isolatedEngines(runner)}`])
  })

test.concurrent("native GPU failure remains blocking in its single supervised Chromium invocation", async () => {
  await matrix([`${nativeGpu}:chromium`])
})

/** A discovery run stopped at its deadline, with the report its entry wrote first, if any. */
class DiscoveryTimeout extends Error {
  constructor(
    limitMs: number,
    readonly report: unknown,
  ) {
    super(`scripts/matrix-entry.ts hung past its ${limitMs} ms limit`)
  }
}

/** Settles once the entry's failure report exists; rejects if none appears within `ms`. */
async function reportWritten(root: string, ms: number): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await Bun.file(join(root, "failures.json")).exists())) {
    if (Date.now() >= deadline) throw Error(`no failure report within ${ms} ms`)
    await Bun.sleep(10)
  }
}

async function discoverCommands(
  group: string | undefined,
  failingRunner?: string,
  extraEnv?: Record<string, string | undefined>,
  /** Stall the entry after its report and stop it this long after that report exists. */
  stallAfterReportMs?: number,
  extraArgs: readonly string[] = [],
): Promise<{
  commands: string[]
  failures: unknown
  failed: boolean
  peakConcurrency: number
  storagePorts: { command: string[]; port: string | null }[]
}> {
  const root = await mkdtemp(join(tmpdir(), "waffle-native-discovery-"))
  let cleanupError: CommandCleanupError | undefined
  try {
    await mkdir(join(root, "scripts"))
    await installStorageBudget(root)
    await copyFile(
      join(import.meta.dir, "../scripts/test-browser.ts"),
      join(root, "scripts/test-browser.ts"),
    )
    await writeFile(join(root, "scripts/matrix-entry.ts"), matrixEntry)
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
  appendFileSync(
    "storage-ports.jsonl",
    JSON.stringify({ command: command.slice(1), port: options?.env?.STORAGE_TEST_PORT ?? null }) + "\\n",
  );
  await Bun.sleep(5);
  active--;
  const exactFailures = process.env.MATRIX_FAIL_COMMANDS
    ? JSON.parse(process.env.MATRIX_FAIL_COMMANDS)
    : [];
  const argv = command.slice(1);
  const matchesExact = exactFailures.some(
    (expected) =>
      expected.length === argv.length && expected.every((token, index) => token === argv[index]),
  );
  if (matchesExact) throw Error("fixture failure");
  const failed = process.env.MATRIX_FAIL === "gpu-async-controls" ? "tests/page-runner/gpu-async-controls-runner.ts" : "tests/" + process.env.MATRIX_FAIL + "-browser-runner.ts";
  if (command[1] === failed) throw Error("GPU control failed");
}
`,
    )
    const entry = startOwned([process.execPath, "scripts/matrix-entry.ts"].concat(extraArgs), {
      cwd: root,
      output: "pipe",
      env: {
        ...process.env,
        STORAGE_TEST_PORT: undefined,
        WAFFLE_BROWSER_GROUP: group,
        MATRIX_FAIL: failingRunner ?? "",
        ...extraEnv,
        MATRIX_STALL_AFTER_REPORT: stallAfterReportMs === undefined ? undefined : "1",
      },
      timeoutMs: stallAfterReportMs ?? MATRIX_LIMIT_MS,
      // A stall's short deadline starts at its report, so a slow start cannot expire it first.
      timeoutStartsAfter:
        stallAfterReportMs === undefined ? undefined : reportWritten(root, MATRIX_LIMIT_MS),
    })
    const result = await entry.result.catch((error: unknown) => {
      if (error instanceof CommandCleanupError) cleanupError = error
      throw error
    })
    // A run stopped at its deadline may already have written the report a failing run writes, so
    // a timeout is never read as the command's own failure.
    if (result.timedOut) {
      const report = Bun.file(join(root, "failures.json"))
      throw new DiscoveryTimeout(
        stallAfterReportMs ?? MATRIX_LIMIT_MS,
        (await report.exists()) ? await report.json() : undefined,
      )
    }
    const log = Bun.file(join(root, "commands.jsonl"))
    const commands = (await log.exists()) ? (await log.text()).trimEnd().split("\n") : []
    const portsLog = Bun.file(join(root, "storage-ports.jsonl"))
    const storagePorts: { command: string[]; port: string | null }[] = (await portsLog.exists())
      ? (await portsLog.text())
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line))
      : []
    const peakFile = Bun.file(join(root, "peak-concurrency.txt"))
    const peakConcurrency = (await peakFile.exists()) ? Number(await peakFile.text()) : 0
    const failures: unknown = JSON.parse(await readFile(join(root, "failures.json"), "utf8"))
    return {
      commands,
      failures,
      failed: result.exitCode !== 0,
      peakConcurrency,
      storagePorts,
    }
  } finally {
    if (cleanupError) console.error(`Retained native discovery scratch: ${root}`, cleanupError)
    else await rm(root, { recursive: true, force: true })
  }
}

async function verifyMatrixBlocking(failing: readonly string[]): Promise<void> {
  const expectedArgvs = failing.map(expectedCommandArgv)
  const result = await discoveryLimit(() =>
    discoverCommands(undefined, undefined, {
      MATRIX_FAIL_COMMANDS: JSON.stringify(expectedArgvs),
    }),
  )
  expect(result.failed).toBe(true)
  expect(result.commands.toSorted()).toEqual(expectedFullCommands)
  for (const argv of expectedArgvs) {
    expect(result.commands).toContain(JSON.stringify(argv))
  }
  expect((result.failures as string[]).toSorted()).toEqual(
    failing.map(expectedFailureMessage).toSorted(),
  )
}

async function nativeDiscovery(
  group: "parallel" | "serial",
  failingRunner?: string,
): Promise<void> {
  const result = await discoverCommands(group, failingRunner)
  expect(result.failed).toBe(failingRunner !== undefined)
  const commands: string[][] = result.commands.map((line) => JSON.parse(line))
  expect(
    commands.filter((command) => command[0] === "tests/threads-runtime-browser-runner.ts"),
  ).toEqual([
    group === "parallel"
      ? ["tests/threads-runtime-browser-runner.ts", "chromium", "firefox"]
      : ["tests/threads-runtime-browser-runner.ts", "webkit"],
  ])
  expect(commands.filter((command) => command[0] === "tests/gpu-native-browser-runner.ts")).toEqual(
    group === "parallel" ? [["tests/gpu-native-browser-runner.ts", "chromium"]] : [],
  )
  expect(commands.filter((command) => command[0] === "tests/gpu-async-browser-runner.ts")).toEqual(
    group === "parallel"
      ? [["tests/gpu-async-browser-runner.ts", "chromium", "firefox"]]
      : [["tests/gpu-async-browser-runner.ts", "webkit"]],
  )
  expect(
    commands.filter((command) => command[0] === "tests/page-runner/gpu-async-controls-runner.ts"),
  ).toEqual(
    group === "serial"
      ? [["tests/page-runner/gpu-async-controls-runner.ts", "--ci", "chromium", "webkit"]]
      : [],
  )
  expect(
    commands.filter((command) => command[0] === "tests/notification-browser-runner.ts"),
  ).toEqual(group === "serial" ? [["tests/notification-browser-runner.ts"]] : [])
  expect(
    commands.filter((command) => command[0] === "tests/asset-load-recovery-browser-runner.ts"),
  ).toEqual(group === "serial" ? [["tests/asset-load-recovery-browser-runner.ts"]] : [])
  expect(
    commands.filter((command) => command[0] === "tests/notification-fairness-browser-runner.ts"),
  ).toEqual(group === "serial" ? [["tests/notification-fairness-browser-runner.ts"]] : [])
  const failed =
    failingRunner === "gpu-async-controls"
      ? "tests/page-runner/gpu-async-controls-runner.ts"
      : `tests/${failingRunner}-browser-runner.ts`
  const matching = failingRunner ? commands.filter((command) => command[0] === failed) : []
  expect(result.failures).toEqual(matching.map((command) => `${command.join(" ")} failed`))
}

test.concurrent("CI shards dispatch each command in the full browser matrix exactly once within pool limits", async () => {
  const [full, runtime, reporter, parallel, serial] = await Promise.all([
    discoveryLimit(() => discoverCommands(undefined)),
    discoveryLimit(() => discoverCommands("runtime")),
    discoveryLimit(() => discoverCommands("reporter")),
    discoveryLimit(() => discoverCommands("parallel")),
    discoveryLimit(() => discoverCommands("serial")),
  ])
  for (const run of [full, runtime, reporter, parallel, serial]) {
    expect(run.failed).toBe(false)
    expect(run.commands.length).toBeGreaterThan(0)
    expect(new Set(run.commands).size).toBe(run.commands.length)
  }
  expect(full.commands).toHaveLength(68)
  const operationRunner = "tests/operation-diagnostics-browser-runner.ts"
  const operationCommands = (commands: readonly string[]) =>
    commands.filter((command) => command.includes(operationRunner)).toSorted()
  expect(operationCommands(parallel.commands)).toEqual([
    JSON.stringify([operationRunner, "chromium"]),
    JSON.stringify([operationRunner, "firefox"]),
  ])
  expect(operationCommands(serial.commands)).toEqual([JSON.stringify([operationRunner, "webkit"])])
  const processGroupsRunner = "tests/process-groups-browser-runner.ts"
  expect(full.commands.filter((command) => command.includes(processGroupsRunner))).toEqual([
    JSON.stringify([processGroupsRunner, "chromium", "firefox"]),
    JSON.stringify([processGroupsRunner, "webkit"]),
  ])
  const ttyRunner = "tests/tty-browser-runner.ts"
  expect(full.commands.filter((command) => command.includes(ttyRunner))).toEqual([
    JSON.stringify([ttyRunner, "chromium", "firefox"]),
    JSON.stringify([ttyRunner, "webkit"]),
  ])
  const deleteRunner = "tests/workspace-delete-browser-runner.ts"
  expect(full.commands.filter((command) => command.includes(deleteRunner))).toEqual([
    JSON.stringify([deleteRunner, "chromium", "firefox"]),
    JSON.stringify([deleteRunner, "webkit"]),
  ])
  const listenerRunner = "tests/network-listener-browser-runner.ts"
  expect(full.commands.filter((command) => command.includes(listenerRunner))).toEqual([
    JSON.stringify([listenerRunner, "chromium", "firefox"]),
    JSON.stringify([listenerRunner, "webkit"]),
  ])
  const n1RuntimeNetRunner = "tests/n1-runtime-net-browser-runner.ts"
  expect(full.commands.filter((command) => command.includes(n1RuntimeNetRunner))).toEqual([
    JSON.stringify([n1RuntimeNetRunner, "chromium", "firefox"]),
    JSON.stringify([n1RuntimeNetRunner, "webkit"]),
  ])
  expect(runtime.commands.concat(reporter.commands).toSorted()).toEqual(full.commands.toSorted())
  expect(parallel.commands.concat(serial.commands).toSorted()).toEqual(full.commands.toSorted())
  expect(parallel.peakConcurrency).toBeGreaterThan(1)
  expect(parallel.peakConcurrency).toBeLessThanOrEqual(6)
  expect(serial.peakConcurrency).toBeGreaterThan(1)
  expect(serial.peakConcurrency).toBeLessThanOrEqual(4)
  expect(reporter.peakConcurrency).toBe(3)
})

test.concurrent("a configured STORAGE_TEST_PORT keeps storage Chromium and Firefox paired and stays scoped to storage", async () => {
  const fixedPort = await discoveryLimit(() =>
    discoverCommands(undefined, undefined, { STORAGE_TEST_PORT: "41234" }),
  )
  expect(fixedPort.failed).toBe(false)
  const commands: string[][] = fixedPort.commands.map((line) => JSON.parse(line))
  expect(commands.filter((command) => command[0] === "testing/storage-browser-runner.ts")).toEqual([
    ["testing/storage-browser-runner.ts", "chromium", "firefox"],
    ["testing/storage-browser-runner.ts", "webkit"],
  ])
  const storageEntries = fixedPort.storagePorts.filter(
    (entry) => entry.command[0] === "testing/storage-browser-runner.ts",
  )
  const nonStorageEntries = fixedPort.storagePorts.filter(
    (entry) => entry.command[0] !== "testing/storage-browser-runner.ts",
  )
  expect(storageEntries.every((entry) => entry.port === "41234")).toBe(true)
  expect(nonStorageEntries.length).toBeGreaterThan(0)
  expect(nonStorageEntries.every((entry) => entry.port === null)).toBe(true)
})

test.concurrent("the runtime shard preserves batch order after an early failure", async () => {
  const [parallel, serial, reporter, runtime] = await Promise.all([
    discoveryLimit(() => discoverCommands("parallel")),
    discoveryLimit(() => discoverCommands("serial")),
    discoveryLimit(() => discoverCommands("reporter")),
    discoveryLimit(() => discoverCommands("runtime", "gpu-native")),
  ])
  const reporterCommands = new Set(reporter.commands)
  expect(serial.commands.filter((command) => reporterCommands.has(command))).toEqual(
    reporter.commands,
  )
  expect(runtime.failed).toBe(true)
  expect(runtime.failures).toEqual(["tests/gpu-native-browser-runner.ts chromium failed"])
  expect(runtime.commands).toEqual(
    parallel.commands.concat(serial.commands.filter((command) => !reporterCommands.has(command))),
  )
})

test.concurrent("an unknown CI shard fails before dispatch", async () => {
  const result = await discoveryLimit(() => discoverCommands("unknown"))
  expect(result.failed).toBe(true)
  expect(result.commands).toEqual([])
  expect(result.failures).toEqual(["Error: Unknown WAFFLE_BROWSER_GROUP: unknown"])
})

/**
 * The deliberate deadline for a stand-in entry that never exits, counted from its report; it
 * bounds a hang, not a speed. The entry's start is held back longer than this, so a deadline
 * counted from spawn would expire before the report and fail the test.
 */
const STALL_AFTER_REPORT_MS = 2_000
const STALLED_START_DELAY_MS = 3_000

test.concurrent("discovery rejects an entry that hangs after writing the expected failure report", async () => {
  const stalled = discoverCommands(
    "unknown",
    undefined,
    { MATRIX_START_DELAY_MS: String(STALLED_START_DELAY_MS) },
    STALL_AFTER_REPORT_MS,
  )
  const error = await stalled.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(DiscoveryTimeout)
  // The timeout proves the fix only once the entry wrote the report a failing run writes.
  expect((error as DiscoveryTimeout).report).toEqual([
    "Error: Unknown WAFFLE_BROWSER_GROUP: unknown",
  ])
})

for (const group of ["parallel", "serial"] as const)
  test.concurrent(`native GPU executable discovery in CI ${group} group`, () =>
    discoveryLimit(() => nativeDiscovery(group, undefined)))

for (const group of ["parallel", "serial"] as const)
  test.concurrent(`Runtime threads run their default full inventory once and block the ${group} CI group`, () =>
    discoveryLimit(() => nativeDiscovery(group, "threads-runtime")))

test.concurrent("native GPU error exits the designated CI group nonzero", () =>
  discoveryLimit(() => nativeDiscovery("parallel", "gpu-native")))

test.concurrent("process page controls fail separately after reporter controls without repeating the original desktop campaign", async () => {
  await verifyMatrixBlocking([`${processControls}:--page-controls,chromium`])
})

test.concurrent("both process modes retain their independent failures in normal discovery order", async () => {
  await matrix(["process-recycling:chromium", `${processControls}:--page-controls,chromium`])
})

for (const engines of ["chromium,firefox", "webkit"])
  test.concurrent(`compiled async ${engines} failure blocks without overlapping native controls`, () =>
    verifyMatrixBlocking([`${asyncGpu}:${engines}`]))

for (const group of ["parallel", "serial"] as const)
  test.concurrent(`compiled async error exits the ${group} CI group nonzero`, () =>
    discoveryLimit(() => nativeDiscovery(group, "gpu-async")))

test.concurrent("page-owned GPU async controls are a separate blocking supervised CI command", async () => {
  await verifyMatrixBlocking([`${gpuAsyncControls}:--ci,chromium,webkit`])
})

test.concurrent("stock and page-owned GPU async failures remain independently blocking", async () => {
  await matrix([`${asyncGpu}:chromium,firefox`, `${gpuAsyncControls}:--ci,chromium,webkit`])
})

test.concurrent("page-owned GPU async controls fail the serial CI group", () =>
  discoveryLimit(() => nativeDiscovery("serial", "gpu-async-controls")))

test.concurrent("notification stock command failure remains blocking after the other commands", async () => {
  await verifyMatrixBlocking([`${notification}:`])
})

test.concurrent("notification failure exits only its designated serial CI group nonzero", () =>
  discoveryLimit(() => nativeDiscovery("serial", "notification")))

test.concurrent("asset recovery failure remains blocking in its single serial invocation", async () => {
  await verifyMatrixBlocking([`${assetRecovery}:`])
})

test.concurrent("asset recovery failure exits its designated serial CI group nonzero", () =>
  discoveryLimit(() => nativeDiscovery("serial", "asset-load-recovery")))

test.concurrent("notification fairness failure remains blocking in its single serial invocation", async () => {
  await verifyMatrixBlocking([`${notificationFairness}:`])
})

test.concurrent("notification fairness failure exits its designated serial CI group nonzero", () =>
  discoveryLimit(() => nativeDiscovery("serial", "notification-fairness")))

test.concurrent("network controls fail independently without repeating the complete positive matrix", async () => {
  await verifyMatrixBlocking([`${networkControls}:--page-controls,chromium,webkit`])
})

test("test-browser CLI filters narrow engines and preserve runner flags", async () => {
  const result = await discoverCommands(undefined, undefined, undefined, undefined, [
    "--engine",
    "chromium",
    "--filter",
    "gpu-async-controls",
    "--filter=network-browser-runner",
  ])
  expect(result.failed).toBe(false)
  expect(result.commands.map((line) => JSON.parse(line))).toEqual([
    ["tests/network-browser-runner.ts", "chromium"],
    ["tests/network-browser-runner.ts", "--page-controls", "chromium"],
    ["tests/page-runner/gpu-async-controls-runner.ts", "--ci", "chromium"],
  ])
})

test("test-browser CLI filters keep implicit-Chromium empty-argv tasks on chromium only", async () => {
  const chromiumResult = await discoverCommands(undefined, undefined, undefined, undefined, [
    "--engine",
    "chromium",
    "--filter",
    "notification",
  ])
  expect(chromiumResult.failed).toBe(false)
  expect(chromiumResult.commands.map((line) => JSON.parse(line))).toEqual([
    ["tests/notification-browser-runner.ts"],
    ["tests/notification-fairness-browser-runner.ts"],
  ])

  const firefoxResult = await discoverCommands(undefined, undefined, undefined, undefined, [
    "--engine",
    "firefox",
    "--filter",
    "notification",
  ])
  expect(firefoxResult.failed).toBe(true)
  expect(firefoxResult.commands).toEqual([])
  expect(String(firefoxResult.failures)).toContain("No browser tasks matched")
})

test("test-browser CLI injects reporter --prepare once before matched reporter engine tasks", async () => {
  const result = await discoverCommands(undefined, undefined, undefined, undefined, [
    "--engine",
    "chromium",
    "--engine=webkit",
    "--filter",
    "browser-controls-runner",
  ])
  expect(result.failed).toBe(false)
  const parsed = result.commands.map((line) => JSON.parse(line) as string[])
  expect(parsed[0]).toEqual(["tests/page-runner/browser-controls-runner.ts", "--prepare"])
  expect(parsed.slice(1).toSorted((a, b) => a.join(" ").localeCompare(b.join(" ")))).toEqual([
    ["tests/page-runner/browser-controls-runner.ts", "chromium", "--prepared"],
    ["tests/page-runner/browser-controls-runner.ts", "webkit", "--prepared"],
  ])
})

test("test-browser CLI rejects invalid engine values upfront and fails closed on zero matches", async () => {
  const invalidEngine = await discoverCommands(undefined, undefined, undefined, undefined, [
    "--engine",
    "chromium",
    "--engine",
    "safari",
  ])
  expect(invalidEngine.failed).toBe(true)
  expect(invalidEngine.commands).toEqual([])
  expect(String(invalidEngine.failures)).toContain("Unknown browser engine: safari")

  const zeroMatches = await discoverCommands(undefined, undefined, undefined, undefined, [
    "--filter",
    "does-not-exist-runner",
  ])
  expect(zeroMatches.failed).toBe(true)
  expect(zeroMatches.commands).toEqual([])
  expect(String(zeroMatches.failures)).toContain("No browser tasks matched")
})
