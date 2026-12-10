import { join } from "node:path";
import {
  runPageSuite,
  ownedDatabase,
  type HostCase,
  type SuiteAdapter,
} from "@waffle-os/runtime/testing/page-runner";
import { PlaywrightDriver } from "@waffle-os/runtime/testing/page-runner/playwright";
import { record } from "../../testing/page-runner/protocol.js";
const ownedPrefix = "host-storage";

export const hostStorageControlModes = [
  "pass",
  "ordinary",
  "delayed",
  "recovered",
  "exhausted",
  "late",
  "policy",
  "live",
  "blocked",
  "slot",
];
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
async function noConstruction(host: HostCase): Promise<void> {
  const actual = await host.script(
    "const s=window.__storageControl; return {constructors:s.constructors,workers:s.workers,opens:s.opens};",
  );
  check(
    record(actual) &&
      actual.constructors === 0 &&
      actual.workers === 0 &&
      Array.isArray(actual.opens) &&
      actual.opens.length === 0,
    "Constructor or worker-side open before allocation returned",
  );
}
async function rejectedReceiver(host: HostCase, source: string): Promise<void> {
  const result = await host.script(
    `try { ${source}; return false; } catch (error) { return String(error).includes('Duplicate or out-of-phase task'); }`,
  );
  check(result === true, "Receiver admitted overlapping or duplicate operation");
}
function observePending(operation: Promise<unknown>): () => boolean {
  let pending = true;
  const settle = () => {
    pending = false;
  };
  void operation.then(settle, settle);
  return () => pending;
}
type HeldSettlement =
  | { status: "fulfilled" }
  | { status: "rejected"; reason: string; expired: boolean };
type ControlEvidence = { heldSettlement?: HeldSettlement };
async function expireHeldOperation<T>(
  host: HostCase,
  operation: Promise<T>,
  evidence: ControlEvidence,
): Promise<T> {
  void operation.then(
    () => {
      evidence.heldSettlement = { status: "fulfilled" };
    },
    (error: unknown) => {
      evidence.heldSettlement = {
        status: "rejected",
        reason: String(error),
        expired: host.signal.aborted && error === host.signal.reason,
      };
    },
  );
  try {
    host.setTimeout(1);
  } catch (error) {
    if (!host.signal.aborted || error !== host.signal.reason) throw error;
  }
  return operation;
}
async function waitingAllocation(
  host: HostCase,
  mode: string,
  evidence: ControlEvidence,
): Promise<string> {
  // Capture the real registered operation, not a fabricated completion or report.
  await host.script(`const receiver=window.__hostCase, allocate=receiver.allocateDatabase.bind(receiver), task=receiver.task.bind(receiver);
receiver.allocateDatabase=(operation,name)=>{allocate(operation,name); window.__storageControl.operation=operation;};
receiver.task=(operation,source)=>{task(operation,source); window.__storageControl.operation=operation;};`);
  const allocation = host.allocateDatabase(ownedPrefix);
  const isPending = observePending(allocation);
  while (!(await host.script("return window.__storageControl.allocationSeen;")))
    await host.sleep(10);
  await noConstruction(host);
  check(isPending(), "Host returned before actual allocation ACK");
  if (mode === "late") return expireHeldOperation(host, allocation, evidence);
  if (mode === "slot") {
    await rejectedReceiver(
      host,
      "window.__hostCase.task('overlap-task', 'throw new Error(\"MUST_NOT_RUN\")')",
    );
    await rejectedReceiver(
      host,
      "window.__hostCase.allocateDatabase('overlap-allocation', 'waffle-workspace')",
    );
  }
  await host.script("window.__storageControl.releaseAllocation();");
  const name = await allocation;
  await rejectedReceiver(
    host,
    "window.__hostCase.allocateDatabase(window.__storageControl.operation, 'waffle-workspace')",
  );
  await rejectedReceiver(
    host,
    "window.__hostCase.task(window.__storageControl.operation, 'throw new Error(\"MUST_NOT_RUN\")')",
  );
  return name;
}
async function ordinaryTask(
  host: HostCase,
  mode: "slot" | "live",
  evidence: ControlEvidence,
): Promise<void> {
  const task = host.task(
    "await new Promise(resolve => { window.__storageControl.releaseTask = resolve; });",
  );
  const isPending = observePending(task);
  while (!(await host.script("return typeof window.__storageControl.releaseTask === 'function';")))
    await host.sleep(10);
  check(isPending(), "Host returned before the ordinary task completed");
  if (mode === "live") return expireHeldOperation(host, task, evidence);
  await rejectedReceiver(
    host,
    "window.__hostCase.allocateDatabase('ordinary-overlap', 'waffle-workspace')",
  );
  await host.script("window.__storageControl.releaseTask();");
  await task;
  await rejectedReceiver(
    host,
    "window.__hostCase.allocateDatabase(window.__storageControl.operation, 'waffle-workspace')",
  );
}
async function drive(host: HostCase, mode: string, evidence: ControlEvidence): Promise<unknown> {
  const name = ["delayed", "slot", "late"].includes(mode)
    ? await waitingAllocation(host, mode, evidence)
    : await host.allocateDatabase(ownedPrefix);
  await host.script(
    "window.__storageControl.returned = true; window.__storageControl.returnedAt=performance.timeOrigin+performance.now();",
  );
  if (mode === "slot" || mode === "live") await ordinaryTask(host, mode, evidence);
  await host.task(`await window.__storageControl.exercise(${JSON.stringify(name)});`);
  const reused = await host.allocateDatabase(ownedPrefix);
  check(reused === name, "Allocation changed exact name");
  await host.task(`await window.__storageControl.exercise(${JSON.stringify(reused)});`);
  const databaseName = `waffle-diskfs-${name}`;
  const actual = await host.script(
    "const s=window.__storageControl; return {constructors:s.constructors,workers:s.workers,opens:s.opens,attempts:s.attempts};",
  );
  check(
    record(actual) && actual.constructors === 2 && actual.workers === 2,
    "IndexedDB runtime constructors missing",
  );
  check(
    record(actual) &&
      Array.isArray(actual.opens) &&
      actual.opens.length >= 2 &&
      actual.opens.every((entry) => entry === databaseName),
    "Actual worker open not observed",
  );
  if (mode === "recovered")
    check(actual.attempts === 3, "Lost allocation ACK did not retry identically");
  if (mode === "ordinary") throw new Error("ORIGINAL_STORAGE_ASSERTION");
  return actual;
}
class StorageDriver extends PlaywrightDriver {
  // The storage assertions span page navigations within one context.
  protected override readonly contextPersistence = "ephemeral";
  observation: unknown;
  admissionRejected = false;
  terminalRejected = false;
  override async script(source: string, signal: AbortSignal, until?: number): Promise<unknown> {
    if (!this.admissionRejected && source.includes("Host receiver admission repeated")) {
      const rejected = await super.script(
        "if (window.__suiteConfiguration.caseId !== 'storage') return null; try { window.__hostCase.allocateDatabase('before-admission', 'waffle-workspace'); return false; } catch(error) { return String(error).includes('Duplicate or out-of-phase task'); }",
        signal,
      );
      if (rejected !== null) {
        check(rejected === true, "Receiver allocated before host admission");
        this.admissionRejected = true;
      }
    }
    if (source.includes("r.retired = true")) {
      const rejected = await super.script(
        "if (window.__suiteConfiguration.caseId !== 'storage') return null; try { window.__hostCase.allocateDatabase('after-case', 'waffle-workspace'); return false; } catch(error) { return String(error).includes('Duplicate or out-of-phase task'); }",
        signal,
      );
      if (rejected !== null) {
        check(rejected === true, "Receiver allocated after case revocation");
        this.terminalRejected = true;
      }
    }
    return super.script(source, signal, until);
  }
  private stoppingStorage: ReturnType<PlaywrightDriver["stop"]> | undefined;
  override stop(signal?: AbortSignal): ReturnType<PlaywrightDriver["stop"]> {
    return (this.stoppingStorage ??= this.observeAndStop(signal));
  }
  private async observeAndStop(
    signal: AbortSignal | undefined,
  ): ReturnType<PlaywrightDriver["stop"]> {
    try {
      this.observation = await this.script(
        "return window.__storageControl.snapshot();",
        AbortSignal.timeout(3000),
      );
    } catch (error) {
      this.observation = { error: String(error) };
    }
    return super.stop(signal);
  }
}
export async function hostStorageControl(
  engine: "chromium" | "firefox" | "webkit",
  mode: string,
  root: string,
): Promise<void> {
  const built = await Bun.build({
    entrypoints: [
      join(import.meta.dir, "host-storage-control-page.ts"),
      join(import.meta.dir, "host-storage-control-worker.ts"),
    ],
    target: "browser",
    define: { HOST_STORAGE_CONTROL: JSON.stringify(mode) },
  });
  if (!built.success) throw new AggregateError(built.logs, "Storage host control bundle");
  const page = built.outputs.find((output) => output.path.endsWith("host-storage-control-page.js"));
  const worker = built.outputs.find((output) =>
    output.path.endsWith("host-storage-control-worker.js"),
  );
  if (!page || !worker) throw new Error("Missing storage host bundles");
  const infra = ["exhausted", "late", "policy", "live", "blocked"].includes(mode);
  const evidence: ControlEvidence = {};
  const adapter: SuiteAdapter<{ mode: string }> = {
    suite: "host-storage-control",
    inventory: () => [
      {
        id: "seed",
        label: "seed sentinels",
        request: () => ({ mode: "seed" }),
        drive: async (host) => {
          await host.task("await window.__storageControl.seedSentinels();");
          return true;
        },
      },
      {
        id: "storage",
        label: "storage",
        request: () => ({ mode }),
        drive: (host) => drive(host, mode, evidence),
      },
    ],
    policy: {
      listIds: () => ["seed", "storage"],
      requireResult: true,
      allocation: ownedDatabase(mode === "policy" ? "not-host-storage" : ownedPrefix),
      check() {},
    },
    assets: async () => ({ "/page.js": page, "/storage-worker.js": worker }),
    budgets: () => ({
      hello: 4000,
      heartbeat: 2000,
      case: 15_000,
      teardown: 2000,
      caseDocument: 25_000,
      group: 5000,
      run: 45_000,
    }),
  };
  let driver: StorageDriver | undefined;
  const result = await runPageSuite(
    adapter,
    (scratch) => (driver = new StorageDriver(engine, scratch)),
    {
      resultPath: join(root, `host-storage-${mode}.json`),
      scratchRoot: process.env.STORAGE_SCRATCH_ROOT ?? "/work/tmp",
    },
  );
  checkStorageResult(result, driver, mode, infra);
  if (mode === "late" || mode === "live")
    checkHeldOperationTimeout(result.results.storage, mode, evidence.heldSettlement);
}
function checkHeldOperationTimeout(
  outcome: unknown,
  mode: "late" | "live",
  settlement: HeldSettlement | undefined,
): void {
  check(
    settlement?.status === "rejected" &&
      settlement.expired &&
      settlement.reason === "Error: Host setup/body timed out",
    `Expected the held ${mode} operation promise to reject on expiry: ${JSON.stringify(settlement)}`,
  );
  check(
    record(outcome) &&
      record(outcome.body) &&
      outcome.body.status === "fail" &&
      outcome.body.error === "Error: Host setup/body timed out",
    `Expected the held ${mode} operation to time out: ${JSON.stringify(outcome)}`,
  );
  if (mode === "late")
    check(
      record(outcome.teardown) &&
        outcome.teardown.status === "pass" &&
        record(outcome.teardown.result) &&
        typeof outcome.teardown.result.lateOperation === "string",
      `Late allocation never reported completion: ${JSON.stringify(outcome.teardown)}`,
    );
}
function checkStorageResult(
  result: Awaited<ReturnType<typeof runPageSuite>>,
  driver: StorageDriver | undefined,
  mode: string,
  infra: boolean,
): void {
  let expectedExit = 0;
  if (infra) expectedExit = 2;
  else if (mode === "ordinary") expectedExit = 1;
  check(result.exit === expectedExit, `Storage ${mode} wrong exit: ${JSON.stringify(result)}`);
  check(
    result.outcomes.seed?.status === "pass",
    `Sentinel setup failed: ${JSON.stringify(result.failures)}`,
  );
  check(
    result.ledger.length === (mode === "policy" ? 0 : 1),
    `Incorrect accepted ledger: ${JSON.stringify(result.failures)}`,
  );
  check(driver?.admissionRejected, "Actual pre-admission receiver guard was not exercised");
  if (!infra) check(driver.terminalRejected, "Actual terminal receiver guard was not exercised");
  const observed = driver.observation;
  check(
    record(observed) && observed.sentinelsChecked === 2,
    `Sentinel contents were not verified: ${JSON.stringify(observed)}`,
  );
  if (["exhausted", "late", "policy", "live"].includes(mode)) {
    check(
      observed.constructors === 0 &&
        observed.workers === 0 &&
        Array.isArray(observed.opens) &&
        observed.opens.length === 0,
      "Failed allocation or live task permitted construction/open",
    );
    if (mode !== "late") check(!result.runComplete, "Still-live operation reached finish");
  }
  if (mode === "exhausted" || mode === "policy") {
    check(
      observed.taskEnds === 0 &&
        record(observed.reporter) &&
        (!!observed.reporter.failure ||
          (mode === "policy" &&
            typeof observed.reporter.pending === "number" &&
            observed.reporter.pending > 0)),
      "Allocation reported task completion with a poisoned reporter",
    );
  }
  if (["late", "live", "exhausted", "policy"].includes(mode))
    check(
      result.failures.some((failure) => failure.category === "page-task-unconfirmed"),
      "Lost sticky pending-task failure",
    );
  if (!infra) {
    check(result.runComplete && result.failures.length === 0, "Exact cleanup failed");
    check(
      result.storageRemaining?.length === 0 && result.cleanup.storage.status === "confirmed",
      "Exact owned database deletion was not verified",
    );
  }
  if (mode === "ordinary")
    check(
      JSON.stringify(result.results).includes("ORIGINAL_STORAGE_ASSERTION"),
      "Primary failure erased",
    );
  if (mode === "blocked") {
    check(
      JSON.stringify(result.storageRemaining) === JSON.stringify(result.ledger),
      `Blocked deletion lost the exact remaining entry: ${JSON.stringify(result.failures)}`,
    );
    check(
      result.failures.some((failure) => failure.category === "storage-cleanup"),
      "Blocked deletion did not fail",
    );
  }
  for (const key of ["session", "launcher", "server", "scratch"] as const)
    check(
      result.cleanup[key].status === "confirmed",
      `Control cleanup unconfirmed: ${JSON.stringify(result.cleanup)}`,
    );
}
