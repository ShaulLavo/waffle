import { describe, expect, test, type afterAll, type beforeAll } from "bun:test"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { gitWasiPackageRoot, nativeGitBinary } from "../scripts/build-git-wasi.ts"
import { buildTestFixtures, type BuiltFixtures } from "./fixtures.ts"
import {
  MaintenanceMode,
  type MaintenanceModeValue,
  verifyScenarioAgainstOracle,
} from "./harness.ts"
import { ADDED_SCENARIOS, LOCAL_SCENARIOS } from "./scenarios.ts"

const stagedGitWasm = resolve(gitWasiPackageRoot, "dist/git.wasm")
const artifactsReady = existsSync(stagedGitWasm) && existsSync(nativeGitBinary)
const requireArtifacts = Boolean(process.env.GIT_WASI_CHECK_ARTIFACTS)

if (requireArtifacts && !artifactsReady) {
  throw new Error(
    `GIT_WASI_CHECK_ARTIFACTS is set but git-wasi artifacts are missing (staged=${existsSync(stagedGitWasm)}, native=${existsSync(nativeGitBinary)})`,
  )
}

const SCENARIO_TIMEOUT_MS = 120_000

function checkInventory(): void {
  expect(LOCAL_SCENARIOS).toHaveLength(50)
  expect(new Set(LOCAL_SCENARIOS.map((s) => s.name)).size).toBe(50)
  expect(ADDED_SCENARIOS).toHaveLength(4)
  expect(new Set(ADDED_SCENARIOS.map((s) => s.name)).size).toBe(4)
}

export function testGitScenarios(
  mode: MaintenanceModeValue,
  before: typeof beforeAll,
  after: typeof afterAll,
): void {
  const foreground = mode === MaintenanceMode.FOREGROUND
  const maintenance = foreground ? "foreground auto-maintenance" : "maintenance.auto=false"
  const localMaintenance = foreground ? `${maintenance} with trace2 verification` : maintenance
  let fixtures: BuiltFixtures

  function localScenarios() {
    let totalMaintenanceLaunches = 0
    test.each(LOCAL_SCENARIOS)(
      "$name",
      async (scenario) => {
        const result = await verifyScenarioAgainstOracle(scenario, fixtures, mode)
        totalMaintenanceLaunches += result.maintenanceLaunches
      },
      SCENARIO_TIMEOUT_MS,
    )

    if (!foreground) return
    test("foreground auto-maintenance verified completed maintenance child processes across the suite", () => {
      expect(totalMaintenanceLaunches).toBeGreaterThan(0)
    })
  }

  function addedScenarios() {
    test.each(ADDED_SCENARIOS)(
      "$name",
      async (scenario) => {
        await verifyScenarioAgainstOracle(scenario, fixtures, mode)
      },
      SCENARIO_TIMEOUT_MS,
    )
  }

  describe.skipIf(!artifactsReady)("unmodified Git 2.56.0 local S3 verification", () => {
    before(() => {
      fixtures = buildTestFixtures()
    })

    after(() => {
      fixtures?.cleanup()
    })

    if (foreground) {
      test(
        "scenario inventory contains the exact 50 named local scenarios and 4 added scenarios",
        checkInventory,
      )
    }

    describe(`50 named local scenarios (${localMaintenance})`, localScenarios)
    describe(`4 added S3 scenarios (${maintenance})`, addedScenarios)
  })
}
