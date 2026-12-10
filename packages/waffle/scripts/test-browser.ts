import { runBrowserSuite } from "./browser-command.ts";
import { storageRepeat, storageSupervisorBudget } from "../testing/storage-run-budget.ts";

const stopped = new AbortController();
const stop = () => stopped.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

type BrowserEngine = "chromium" | "firefox" | "webkit";
const validEngines = new Set<string>(["chromium", "firefox", "webkit"]);

function isBrowserEngine(value: string): value is BrowserEngine {
  return validEngines.has(value);
}

type SuiteTask = {
  readonly runner: string;
  readonly engines: readonly string[];
  readonly targetEngines: readonly BrowserEngine[];
  readonly prerequisite?: SuiteTask;
  readonly isPrerequisite?: boolean;
};
type SuiteBatch = { readonly concurrency: number; readonly tasks: readonly SuiteTask[] };

const gpuRunner = "tests/gpu-browser-runner.ts";
const asyncGpuRunner = "tests/gpu-async-browser-runner.ts";
const reporterControls = "tests/page-runner/browser-controls-runner.ts";
const storageRunner = "testing/storage-browser-runner.ts";
/** Takes one engine per run. */
const operationDiagnosticsRunner = "tests/operation-diagnostics-browser-runner.ts";
const runners = [
  "tests/process-recycling-browser-runner.ts",
  storageRunner,
  "tests/running-member-reuse-browser-runner.ts",
  "tests/workspace-delete-browser-runner.ts",
  "tests/browser-navigation-browser-runner.ts",
  "tests/network-browser-runner.ts",
  "tests/network-listener-browser-runner.ts",
  "tests/n1-runtime-net-browser-runner.ts",
  "tests/threads-runtime-browser-runner.ts",
  "tests/link-browser-runner.ts",
  "tests/guest-watch-browser-runner.ts",
  "tests/stop-order-browser-runner.ts",
  "tests/wait-async-browser-runner.ts",
  "tests/process-start-browser-runner.ts",
  "tests/fast-exit-browser-runner.ts",
  "tests/kernel-relay-browser-runner.ts",
  "tests/attachment-delivery-browser-runner.ts",
  "tests/vfs-silent-exit-browser-runner.ts",
  "tests/interrupt-symbols-browser-runner.ts",
  "tests/process-groups-browser-runner.ts",
  "tests/tty-browser-runner.ts",
  operationDiagnosticsRunner,
  gpuRunner,
];
const splitEngines = new Set([
  "tests/process-recycling-browser-runner.ts",
  storageRunner,
  "tests/running-member-reuse-browser-runner.ts",
  operationDiagnosticsRunner,
  gpuRunner,
]);
const fixedStoragePort = Number(process.env.STORAGE_TEST_PORT ?? 0) !== 0;
function parallelTasks(runner: string): SuiteTask[] {
  if (splitEngines.has(runner) && !(runner === storageRunner && fixedStoragePort))
    return [
      { runner, engines: ["chromium"], targetEngines: ["chromium"] },
      { runner, engines: ["firefox"], targetEngines: ["firefox"] },
    ];
  return [{ runner, engines: ["chromium", "firefox"], targetEngines: ["chromium", "firefox"] }];
}
const parallel: SuiteBatch[] = [
  {
    concurrency: 6,
    tasks: runners.filter((runner) => runner !== gpuRunner).flatMap(parallelTasks),
  },
  {
    concurrency: 2,
    tasks: parallelTasks(gpuRunner),
  },
  {
    concurrency: 3,
    tasks: [
      {
        runner: "tests/gpu-native-browser-runner.ts",
        engines: ["chromium"],
        targetEngines: ["chromium"],
      },
      {
        runner: asyncGpuRunner,
        engines: ["chromium", "firefox"],
        targetEngines: ["chromium", "firefox"],
      },
    ],
  },
];
const webkitTasks: SuiteTask[] = runners
  .map((runner): SuiteTask => ({ runner, engines: ["webkit"], targetEngines: ["webkit"] }))
  .concat(
    [
      {
        runner: "tests/bootstrap-arrival-browser-runner.ts",
        engines: ["webkit"],
        targetEngines: ["webkit"],
      },
    ],
    [{ runner: asyncGpuRunner, engines: ["webkit"], targetEngines: ["webkit"] }],
  );
const isolatedTasks: SuiteTask[] = [
  {
    runner: "tests/network-browser-runner.ts",
    engines: ["--page-controls", "chromium", "webkit"],
    targetEngines: ["chromium", "webkit"],
  },
  {
    runner: "tests/memory-group-browser-runner.ts",
    engines: ["chromium"],
    targetEngines: ["chromium"],
  },
  {
    runner: "tests/process-recycling-browser-runner.ts",
    engines: ["--page-controls", "chromium"],
    targetEngines: ["chromium"],
  },
  {
    runner: "tests/page-runner/gpu-async-controls-runner.ts",
    engines: ["--ci", "chromium", "webkit"],
    targetEngines: ["chromium", "webkit"],
  },
  {
    runner: "tests/notification-browser-runner.ts",
    engines: [],
    targetEngines: ["chromium"],
  },
];
const timingSensitiveIsolatedTasks: SuiteTask[] = [
  {
    runner: "tests/asset-load-recovery-browser-runner.ts",
    engines: [],
    targetEngines: ["chromium"],
  },
  {
    runner: "tests/notification-fairness-browser-runner.ts",
    engines: [],
    targetEngines: ["chromium"],
  },
];
const serialRuntime: SuiteBatch[] = [
  { concurrency: 3, tasks: webkitTasks },
  { concurrency: 4, tasks: isolatedTasks },
  { concurrency: 1, tasks: timingSensitiveIsolatedTasks },
];
const reporterPrepareTask: SuiteTask = {
  runner: reporterControls,
  engines: ["--prepare"],
  targetEngines: ["chromium", "firefox", "webkit"],
  isPrerequisite: true,
};
const reporter: SuiteBatch[] = [
  { concurrency: 1, tasks: [reporterPrepareTask] },
  {
    concurrency: 3,
    tasks: [
      {
        runner: reporterControls,
        engines: ["chromium", "--prepared"],
        targetEngines: ["chromium"],
        prerequisite: reporterPrepareTask,
      },
      {
        runner: reporterControls,
        engines: ["firefox", "--prepared"],
        targetEngines: ["firefox"],
        prerequisite: reporterPrepareTask,
      },
      {
        runner: reporterControls,
        engines: ["webkit", "--prepared"],
        targetEngines: ["webkit"],
        prerequisite: reporterPrepareTask,
      },
    ],
  },
];
function selectBatches(group: string | undefined): SuiteBatch[] {
  switch (group) {
    case undefined:
      return parallel.concat(serialRuntime, reporter);
    case "parallel":
      return parallel;
    case "serial":
      return serialRuntime.concat(reporter);
    case "runtime":
      return parallel.concat(serialRuntime);
    case "reporter":
      return reporter;
    default:
      throw new Error(`Unknown WAFFLE_BROWSER_GROUP: ${group}`);
  }
}

interface BrowserSelection {
  readonly engines: readonly BrowserEngine[];
  readonly filters: readonly string[];
}

function parseFlagValue(argv: readonly string[], index: number, flag: string): [string, number] {
  const arg = argv[index]!;
  if (arg.startsWith(`${flag}=`)) {
    const value = arg.slice(flag.length + 1);
    if (!value) throw new Error(`Missing value for ${flag}`);
    return [value, index];
  }
  const next = argv[index + 1];
  if (!next || next.startsWith("--")) throw new Error(`Missing value for ${flag}`);
  return [next, index + 1];
}

function parseBrowserEngine(value: string): BrowserEngine {
  if (!isBrowserEngine(value)) {
    throw new Error(`Unknown browser engine: ${value} (expected chromium, firefox, or webkit)`);
  }
  return value;
}

function parseBrowserArgs(argv: readonly string[]): BrowserSelection {
  const engines: BrowserEngine[] = [];
  const filters: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--engine" || arg.startsWith("--engine=")) {
      const [value, nextIndex] = parseFlagValue(argv, index, "--engine");
      index = nextIndex;
      const engine = parseBrowserEngine(value);
      if (!engines.includes(engine)) engines.push(engine);
      continue;
    }
    if (arg === "--filter" || arg.startsWith("--filter=")) {
      const [value, nextIndex] = parseFlagValue(argv, index, "--filter");
      index = nextIndex;
      filters.push(value);
      continue;
    }
    throw new Error(`Unknown argument for test:browser: ${arg}`);
  }
  return { engines, filters };
}

function filterTask(
  task: SuiteTask,
  engineSet: ReadonlySet<BrowserEngine>,
  filters: readonly string[],
): SuiteTask | undefined {
  if (task.isPrerequisite) return undefined;
  if (filters.length > 0 && !filters.some((pattern) => task.runner.includes(pattern)))
    return undefined;
  if (engineSet.size === 0) return task;
  const matchedEngines = task.targetEngines.filter((engine) => engineSet.has(engine));
  if (matchedEngines.length === 0) return undefined;
  if (task.engines.length === 0) return task;
  const narrowedArgs = task.engines.filter((arg) => !isBrowserEngine(arg) || engineSet.has(arg));
  return { ...task, engines: narrowedArgs, targetEngines: matchedEngines };
}

function collectBatchPrerequisites(
  tasks: readonly SuiteTask[],
  scheduledPrerequisites: Set<SuiteTask>,
): SuiteTask[] {
  const batchPrerequisites: SuiteTask[] = [];
  for (const task of tasks) {
    if (!task.prerequisite || scheduledPrerequisites.has(task.prerequisite)) continue;
    scheduledPrerequisites.add(task.prerequisite);
    batchPrerequisites.push(task.prerequisite);
  }
  return batchPrerequisites;
}

function applySelection(
  baseBatches: readonly SuiteBatch[],
  selection: BrowserSelection,
): SuiteBatch[] {
  if (selection.engines.length === 0 && selection.filters.length === 0)
    return Array.from(baseBatches);
  const engineSet = new Set<BrowserEngine>(selection.engines);
  const scheduledPrerequisites = new Set<SuiteTask>();
  const planned: SuiteBatch[] = [];
  let matchedExecutable = 0;
  for (const batch of baseBatches) {
    const matchedTasks: SuiteTask[] = [];
    for (const task of batch.tasks) {
      const matched = filterTask(task, engineSet, selection.filters);
      if (!matched) continue;
      matchedExecutable++;
      matchedTasks.push(matched);
    }
    const batchPrerequisites = collectBatchPrerequisites(matchedTasks, scheduledPrerequisites);
    if (batchPrerequisites.length > 0) planned.push({ concurrency: 1, tasks: batchPrerequisites });
    if (matchedTasks.length > 0)
      planned.push({ concurrency: batch.concurrency, tasks: matchedTasks });
  }
  if (matchedExecutable === 0) {
    const summary = [
      selection.engines.length ? `--engine ${selection.engines.join(",")}` : "",
      selection.filters.length ? `--filter ${selection.filters.join(",")}` : "",
    ]
      .filter(Boolean)
      .join(" ");
    throw new Error(`No browser tasks matched ${summary}`);
  }
  return planned;
}

const group = process.env.WAFFLE_BROWSER_GROUP;
const selection = parseBrowserArgs(process.argv.slice(2));
const batches = applySelection(selectBatches(group), selection);

function taskLabel(task: SuiteTask): string {
  return task.engines.length ? `${task.runner} ${task.engines.join(" ")}` : task.runner;
}

function taskEnv(runner: string): NodeJS.ProcessEnv {
  if (runner === storageRunner || !fixedStoragePort) return process.env;
  const env = { ...process.env };
  delete env.STORAGE_TEST_PORT;
  return env;
}

async function runSuiteTask(task: SuiteTask, failures: Error[]): Promise<void> {
  try {
    await runBrowserSuite([process.execPath, task.runner].concat(task.engines), {
      cwd: import.meta.dir + "/..",
      env: taskEnv(task.runner),
      signal: stopped.signal,
      timeoutMs:
        task.runner === storageRunner
          ? storageSupervisorBudget(
              task.targetEngines.length,
              process.env.STORAGE_TEST_FILTER,
              storageRepeat(process.env.STORAGE_TEST_REPEAT),
            )
          : undefined,
    });
  } catch (reason) {
    failures.push(new Error(`${taskLabel(task)} failed`, { cause: reason }));
  }
}

async function runBatch(batch: SuiteBatch): Promise<Error[]> {
  const failures: Error[] = [];
  const limit = Math.min(batch.concurrency, batch.tasks.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < batch.tasks.length) {
      const task = batch.tasks[nextIndex++];
      if (!task) return;
      await runSuiteTask(task, failures);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return failures;
}

let failures: Error[] = [];
try {
  for (const batch of batches) failures = failures.concat(await runBatch(batch));
  if (failures.length) throw new AggregateError(failures, "Browser matrix failed");
} finally {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
}
