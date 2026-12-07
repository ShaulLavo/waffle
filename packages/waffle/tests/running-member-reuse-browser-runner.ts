import { resolve } from "node:path";
import type { Page } from "playwright";
import { engines, runIsolatedPages, type IsolatedPageContext } from "./isolated-page-runner.js";
import type { Attack, RunningMemberOptions } from "./running-member-reuse-browser.js";

// Plan group-futex-retirement, gap 1: a member terminated while running guest code must not
// write into pages the owner already handed to a live sibling, and a member terminated while
// parked in futex_wait is reused at once. RUNNING_MEMBER_REPETITIONS sets runs per engine and
// chunk size. WebKit never stops a terminated busy guest that does not poll, and its threads
// outlive their page and context: every busy case runs after all other cases, each in its own
// freshly launched browser closed right after, and WebKit runs fewer of them with a short cap.
const repetitions = Number(process.env.RUNNING_MEMBER_REPETITIONS ?? 6);
const pageSizes = [1, 4];

interface Report {
  readonly runs: number;
  readonly hits: number;
  readonly reusedBeforeProof?: number;
  readonly notQuarantined?: number;
  readonly grewAfterTerminate?: number;
  readonly extraLocks?: number;
  readonly proven?: number;
  readonly reusedAfterProof?: number;
  readonly reusedAtOnce?: number;
  readonly missedAttacks?: number;
  readonly unprovable?: number;
}
type Entry = "runningMemberReuse" | "parkedMemberReuse";

/** Chromium and Firefox must prove every busy exit; WebKit only must not reuse early. */
function failures(name: string, report: Report, expected: number, proofRequired: boolean) {
  const found: string[] = [];
  const proven = report.proven ?? 0;
  if (report.runs !== expected) found.push(`ran ${report.runs} of ${expected}`);
  if (report.reusedBeforeProof) found.push(`${report.reusedBeforeProof} reused before proof`);
  if (report.notQuarantined) found.push(`${report.notQuarantined} not quarantined`);
  if (report.grewAfterTerminate)
    found.push(`${report.grewAfterTerminate} grew shared memory after terminate()`);
  if (report.extraLocks) found.push(`${report.extraLocks} left an extra exit lock`);
  if (report.hits) found.push(`${report.hits} terminated-member writes reached a reused chunk`);
  if (proofRequired && proven !== report.runs)
    found.push(`${report.runs - proven} exits never proven`);
  if (proven !== (report.reusedAfterProof ?? 0))
    found.push(`${proven - (report.reusedAfterProof ?? 0)} proven chunks not reused`);
  if (report.reusedAtOnce !== undefined && report.reusedAtOnce !== report.runs)
    found.push(`${report.runs - report.reusedAtOnce} parked chunks not reused at once`);
  if (report.missedAttacks) found.push(`${report.missedAttacks} attacks found no lock to take`);
  return found.map((failure) => `${name}: ${failure}`);
}

/**
 * A guest stealing both anchors makes every exit unprovable: nothing is ever reused or proven.
 * Every other attack must change nothing a correct run shows.
 */
function attackFailures(
  name: string,
  attack: Attack,
  report: Report,
  expected: number,
  proofRequired: boolean,
) {
  if (attack !== "steal-anchors") return failures(name, report, expected, proofRequired);
  const found = failures(name, report, expected, false);
  if (report.proven) found.push(`${name}: ${report.proven} exits proven without an anchor`);
  if (report.unprovable !== expected)
    found.push(`${name}: ${expected - (report.unprovable ?? 0)} exits not counted unprovable`);
  return found;
}

async function call(page: Page, entry: Entry, options: RunningMemberOptions): Promise<Report> {
  const report = await page.evaluate(
    async ({ entry, options }) => {
      const path = "/tests.js";
      const fixture: typeof import("./running-member-reuse-browser.js") = await import(path);
      return fixture[entry](options);
    },
    { entry, options },
  );
  console.log(JSON.stringify({ engine: engineOf(page), [entry]: report }));
  return report;
}

function engineOf(page: Page): string | undefined {
  return page.context().browser()?.browserType().name();
}

function optionsFor(pages: number): RunningMemberOptions {
  // Chromium proves a busy member's exit about 2 s after terminate(); the cap is a hang cap.
  return { repetitions, pages, scanMs: 5, quietMs: 50, proofCapMs: 10_000 };
}

/** Parked and polling guests stop, so they share the runner's page. */
async function stoppingCases(page: Page, pages: number): Promise<string[]> {
  const options = optionsFor(pages);
  const parked = await call(page, "parkedMemberReuse", options);
  // A guest that polls its checkpoint unwinds and frees its lock on every engine, WebKit too.
  // The page terminates it in the broker's order, only after the worker reported that it left.
  const polling = await call(page, "runningMemberReuse", { ...options, polling: true });
  return failures(`parked ${pages}`, parked, repetitions, false).concat(
    failures(`polling ${pages}`, polling, repetitions, true),
  );
}

function busyOptionsFor(page: Page, pages: number): RunningMemberOptions {
  const options = optionsFor(pages);
  if (engineOf(page) !== "webkit") return options;
  return { ...options, repetitions: 2, proofCapMs: 1_000 };
}

async function busyCase(
  page: Page,
  context: IsolatedPageContext,
  pages: number,
): Promise<string[]> {
  const options = busyOptionsFor(page, pages);
  const busy = await context.inFreshBrowser((fresh) => call(fresh, "runningMemberReuse", options));
  return failures(`busy ${pages}`, busy, options.repetitions, engineOf(page) !== "webkit");
}

/**
 * A same-origin guest takes the busy member's lock names while it runs. The member never polls,
 * so its thread outlives terminate() for about 2 s on Chromium and forever on WebKit: a hint the
 * owner trusted would hand its chunk to the keeper while it still writes there.
 */
async function attackCase(
  page: Page,
  context: IsolatedPageContext,
  attack: Attack,
): Promise<string[]> {
  const options = { ...busyOptionsFor(page, 1), attack };
  const report = await context.inFreshBrowser((fresh) =>
    call(fresh, "runningMemberReuse", options),
  );
  const proofRequired = engineOf(page) !== "webkit";
  return attackFailures(`${attack} 1`, attack, report, options.repetitions, proofRequired);
}

interface BoundedCasesState {
  readonly tasks: readonly (() => Promise<string[]>)[];
  readonly results: string[][];
  readonly signal: AbortSignal;
  next: number;
  failed: boolean;
}

async function runBoundedCaseWorker(state: BoundedCasesState): Promise<void> {
  while (!state.failed && !state.signal.aborted && state.next < state.tasks.length) {
    const index = state.next++;
    try {
      state.results[index] = await state.tasks[index]!();
    } catch (error) {
      state.failed = true;
      throw error;
    }
  }
}

export async function runBoundedCases(
  tasks: readonly (() => Promise<string[]>)[],
  concurrency: number,
  signal: AbortSignal,
): Promise<string[]> {
  const state: BoundedCasesState = {
    tasks,
    results: Array.from({ length: tasks.length }, () => []),
    signal,
    next: 0,
    failed: false,
  };
  const limit = Math.max(1, Math.min(concurrency, tasks.length));
  const workers = Array.from({ length: limit }, () => runBoundedCaseWorker(state));
  for (const worker of workers) {
    worker.catch(() => {});
  }
  await Promise.all(workers);
  return state.results.flat();
}

// Run steal-anchors first (LPT): it waits out the full proof cap per repetition, so overlapping
// it with the shorter busy/attack sessions avoids a 60 s tail on concurrency-2 engines.
const attacks: readonly Attack[] = [
  "steal-anchors",
  "steal-exit",
  "hold-exit",
  "queue-anchors",
  "steal-one-anchor",
];

if (import.meta.main) {
  await runIsolatedPages({
    label: "running-member-reuse-browser",
    scratchRoot: resolve(process.env.STORAGE_SCRATCH_ROOT ?? "/work/tmp"),
    scratchPrefix: "wrunning-member-",
    port: 0,
    sources: {
      "/tests.js": "running-member-reuse-browser.ts",
      "/worker.js": "fixtures/running-member-worker.ts",
      "/attacker.js": "fixtures/lock-attacker-worker.ts",
    },
    names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
    async evaluate(page, context) {
      page.on("crash", () =>
        console.error(JSON.stringify({ engine: engineOf(page), crash: true })),
      );
      let found: string[] = [];
      for (const pages of pageSizes) found = found.concat(await stoppingCases(page, pages));
      const nestedConcurrency = context.engine === "webkit" ? 1 : 2;
      const nestedTasks: (() => Promise<string[]>)[] = attacks
        .map((attack) => () => attackCase(page, context, attack))
        .concat(pageSizes.map((pages) => () => busyCase(page, context, pages)));
      found = found.concat(await runBoundedCases(nestedTasks, nestedConcurrency, context.signal));
      if (found.length) throw new Error(found.join("; "));
      return pageSizes.map((pages) => ({ pages, repetitions }));
    },
  });
}
