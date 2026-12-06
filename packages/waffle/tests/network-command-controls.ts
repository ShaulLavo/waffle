import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { runPageSuite, type SuiteAdapter } from "@waffle-os/runtime/testing/page-runner";
import { NetworkDesktopDriver } from "./network-desktop-driver.js";
import { networkInputs } from "./network-page-inputs.js";
import { networkBudgets } from "./network-page-contract.js";
import { networkScratch } from "./network-command.js";
import { signalControl } from "./network-signal-controls.js";
import {
  SentinelGateDriver,
  sentinelGateFailure,
  sentinelGateModes,
  type SentinelEngine,
} from "./network-sentinel-controls.js";

type Inputs = ReturnType<typeof networkInputs>;

function controlAdapter(mode: string, inputs: Inputs): SuiteAdapter<string> {
  return {
    suite: "network-control",
    inventory: () => [{ id: "network-control", label: mode, request: () => mode }],
    policy: { listIds: () => ["network-control"], check() {} },
    budgets: () => ({ ...networkBudgets(), run: 30_000, case: 20_000, group: 25_000 }),
    async assets(context) {
      const assets = await inputs.network(context);
      const build = await Bun.build({
        entrypoints: [fileURLToPath(new URL("./network-control-page.ts", import.meta.url))],
        target: "browser",
      });
      if (!build.success || !build.outputs[0]) throw new AggregateError(build.logs);
      const worker = assets["/sentinel-sw.js"];
      if (typeof worker !== "string") throw new Error("Missing root sentinel input");
      return {
        ...assets,
        "/page.js": build.outputs[0],
        "/sentinel-sw.js":
          mode === "slow-sentinel"
            ? worker +
              ";self.addEventListener('install',e=>e.waitUntil(new Promise(resolve=>setTimeout(resolve,3500))));"
            : worker,
      };
    },
  };
}

function runControl(
  mode: string,
  inputs: Inputs,
  root: string,
  driver: (scratch: string) => NetworkDesktopDriver,
  name = mode,
) {
  return runPageSuite(controlAdapter(mode, inputs), driver, {
    scratchRoot: process.env.NETWORK_SCRATCH_ROOT,
    resultPath: join(root, `${name}.json`),
    port: "ephemeral",
  });
}

async function chromiumControl(mode: string, inputs: Inputs, root: string): Promise<void> {
  const result = await runControl(
    mode,
    inputs,
    root,
    (scratch) => new NetworkDesktopDriver("chromium", scratch),
  );
  if (mode === "slow-sentinel") {
    assert.equal(
      result.exit,
      0,
      `Sentinel setup escaped the normal navigation budget: ${JSON.stringify(result.failures)}`,
    );
    console.log(JSON.stringify({ control: mode, passed: true }));
    return;
  }
  assert.equal(result.exit, 1);
  const outcome = result.outcomes["network-control"];
  assert.ok(outcome?.status === "fail");
  if (mode === "scope-only") assert.match(outcome.detail, /Browser network progress timed out/);
  else
    assert.ok(
      [
        "PRIMARY_ASSERTION",
        "CLEANUP_guest 1",
        "CLEANUP_guest 2",
        "CLEANUP_unregister",
        "CLEANUP_listener",
        "CLEANUP_namespace",
        "CLEANUP_runtime",
      ].every((cause) => outcome.detail.includes(cause)),
      `Missing saved finalizer cause: ${outcome.detail}`,
    );
  assert.ok(
    Object.values(result.cleanup).every(
      (step) => typeof step === "string" || step.status !== "unconfirmed",
    ),
  );
  console.log(JSON.stringify({ control: mode, passed: true, outcome }));
}

async function sentinelControl(
  engine: SentinelEngine,
  mode: (typeof sentinelGateModes)[number],
  inputs: Inputs,
  root: string,
): Promise<void> {
  let driver: SentinelGateDriver | undefined;
  const result = await runControl(
    mode,
    inputs,
    root,
    (scratch) => (driver = new SentinelGateDriver(engine, scratch, mode)),
    `${mode}-${engine}`,
  );
  if (!driver) throw new Error("Sentinel gate driver was not created");
  const failure = sentinelGateFailure(mode, driver, result);
  const evidence = {
    control: mode,
    engine,
    held: driver.held,
    releasedAfterAbort: driver.releasedAfterAbort,
    exit: result.exit,
    failures: result.failures,
    cleanup: result.cleanup,
  };
  if (failure)
    throw new Error(
      `Sentinel ${mode} control on ${engine}: ${failure}: ${JSON.stringify(evidence)}`,
    );
  console.log(JSON.stringify({ ...evidence, passed: true }));
}

/** Runs every network control. Sentinel verification controls run on each named engine. */
export async function networkCommandControls(
  engines: readonly SentinelEngine[] = ["chromium"],
): Promise<void> {
  const root = await mkdtemp(join(await networkScratch(), "c-"));
  const inputs = networkInputs();
  try {
    for (const signal of ["SIGINT", "SIGTERM"] as const) await signalControl(signal);
    for (const mode of ["scope-only", "cleanup-all", "slow-sentinel"])
      await chromiumControl(mode, inputs, root);
    for (const engine of engines)
      for (const mode of sentinelGateModes) await sentinelControl(engine, mode, inputs, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
