import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { gitWasiPackageRoot, nativeGitBinary } from "../scripts/build-git-wasi.ts";
import { buildTestFixtures, type BuiltFixtures } from "./fixtures.ts";
import { MaintenanceMode, verifyScenarioAgainstOracle } from "./harness.ts";
import { ADDED_SCENARIOS, LOCAL_SCENARIOS } from "./scenarios.ts";

const stagedGitWasm = resolve(gitWasiPackageRoot, "dist/git.wasm");
const artifactsReady = existsSync(stagedGitWasm) && existsSync(nativeGitBinary);
const requireArtifacts = Boolean(process.env.GIT_WASI_CHECK_ARTIFACTS);

if (requireArtifacts && !artifactsReady) {
  throw new Error(
    `GIT_WASI_CHECK_ARTIFACTS is set but git-wasi artifacts are missing (staged=${existsSync(stagedGitWasm)}, native=${existsSync(nativeGitBinary)})`,
  );
}

const SCENARIO_TIMEOUT_MS = 120_000;

describe.skipIf(!artifactsReady)("unmodified Git 2.56.0 local S3 verification", () => {
  let fixtures: BuiltFixtures;

  beforeAll(() => {
    fixtures = buildTestFixtures();
  });

  afterAll(() => {
    fixtures?.cleanup();
  });

  test("scenario inventory contains the exact 50 named local scenarios and 4 added scenarios", () => {
    expect(LOCAL_SCENARIOS).toHaveLength(50);
    expect(new Set(LOCAL_SCENARIOS.map((s) => s.name)).size).toBe(50);
    expect(ADDED_SCENARIOS).toHaveLength(4);
    expect(new Set(ADDED_SCENARIOS.map((s) => s.name)).size).toBe(4);
  });

  describe("50 named local scenarios (foreground auto-maintenance with trace2 verification)", () => {
    let totalMaintenanceLaunches = 0;

    for (const scenario of LOCAL_SCENARIOS) {
      test(
        scenario.name,
        async () => {
          const result = await verifyScenarioAgainstOracle(
            scenario,
            fixtures,
            MaintenanceMode.FOREGROUND,
          );
          totalMaintenanceLaunches += result.maintenanceLaunches;
        },
        SCENARIO_TIMEOUT_MS,
      );
    }

    test("foreground auto-maintenance verified completed maintenance child processes across the suite", () => {
      expect(totalMaintenanceLaunches).toBeGreaterThan(0);
    });
  });

  describe("50 named local scenarios (maintenance.auto=false)", () => {
    for (const scenario of LOCAL_SCENARIOS) {
      test(
        scenario.name,
        async () => {
          await verifyScenarioAgainstOracle(scenario, fixtures, MaintenanceMode.DISABLED);
        },
        SCENARIO_TIMEOUT_MS,
      );
    }
  });

  describe("4 added S3 scenarios (foreground auto-maintenance)", () => {
    for (const scenario of ADDED_SCENARIOS) {
      test(
        scenario.name,
        async () => {
          await verifyScenarioAgainstOracle(scenario, fixtures, MaintenanceMode.FOREGROUND);
        },
        SCENARIO_TIMEOUT_MS,
      );
    }
  });

  describe("4 added S3 scenarios (maintenance.auto=false)", () => {
    for (const scenario of ADDED_SCENARIOS) {
      test(
        scenario.name,
        async () => {
          await verifyScenarioAgainstOracle(scenario, fixtures, MaintenanceMode.DISABLED);
        },
        SCENARIO_TIMEOUT_MS,
      );
    }
  });
});
