import { afterAll, beforeAll } from "bun:test"
import { MaintenanceMode } from "./harness.ts"
import { testGitScenarios } from "./local-suite.ts"

testGitScenarios(MaintenanceMode.FOREGROUND, beforeAll, afterAll)
