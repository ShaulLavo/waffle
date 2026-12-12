import { Glob, YAML } from "bun"
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { NODE_HOST_CASES, NODE_HOST_LIBC_FIXTURES } from "../tests/node-host/cases.ts"
import "../scripts/wafflify-ci.test.ts"
import { workerOracleFixtureArgs } from "./test-wasi-libc.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("expected a workflow mapping")
  return value
}

const workflow = record(
  YAML.parse(readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8")),
)
const jobs = record(workflow.jobs)
const core = record(jobs.core)
const programsJob = record(jobs.programs)
const browserParallelJob = record(jobs["browser-parallel"])
const browserWebkitJob = record(jobs["browser-webkit"])
const gate = record(jobs.gate)
const publishReport = record(jobs["publish-report"])
const relayServer = record(jobs["relay-server"])
const wafflifyJob = record(jobs.wafflify)
const sharedArtifacts = record(jobs.artifacts)
const packageTestsStepName = "Run package tests"
if (!Array.isArray(sharedArtifacts.steps)) throw new Error("expected artifacts steps")
if (!Array.isArray(core.steps)) throw new Error("expected core steps")
if (!Array.isArray(programsJob.steps)) throw new Error("expected programs steps")
if (!Array.isArray(browserParallelJob.steps)) throw new Error("expected browser-parallel steps")
if (!Array.isArray(browserWebkitJob.steps)) throw new Error("expected browser-webkit steps")
if (!Array.isArray(relayServer.steps)) throw new Error("expected relay-server steps")
if (!Array.isArray(wafflifyJob.steps)) throw new Error("expected wafflify steps")
if (!Array.isArray(gate.steps)) throw new Error("expected gate steps")
if (!Array.isArray(publishReport.steps)) throw new Error("expected publish-report steps")
const artifactSteps = sharedArtifacts.steps.map(record)
const coreSteps = core.steps.map(record)
const programsSteps = programsJob.steps.map(record)
const browserParallelSteps = browserParallelJob.steps.map(record)
const browserWebkitSteps = browserWebkitJob.steps.map(record)
const serverSteps = relayServer.steps.map(record)
const wafflifySteps = wafflifyJob.steps.map(record)
const gateSteps = gate.steps.map(record)
const publishReportSteps = publishReport.steps.map(record)
const paths = artifactSteps.find((step) => step.id === "paths")
const select = artifactSteps.find((step) => step.id === "select")
const filters = record(YAML.parse(String(record(paths?.with).filters)))

/** A filter's patterns; paths-filter flattens the lists a filter includes by YAML alias. */
function filterPatterns(name: string): string[] {
  const patterns: unknown = filters[name]
  if (!Array.isArray(patterns)) throw new Error(`expected ${name} path patterns`)
  const flat: unknown[] = patterns.flat()
  if (!flat.every((pattern) => typeof pattern === "string"))
    throw new Error(`expected ${name} path patterns`)
  return flat as string[]
}

function selected(name: string, path: string): boolean {
  return filterPatterns(name).some((pattern) => new Glob(pattern).match(path))
}

/** A workflow field's string value; an absent or non-string field reads as empty. */
function stringField(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function artifactStep(steps: readonly Record<string, unknown>[], path: string) {
  const step = steps.find(
    (step) => step.uses === "actions/upload-artifact@v4" && record(step.with).path === path,
  )
  if (!step) throw new Error(`expected artifact upload for ${path}`)
  return step
}

test("CI runs core, programs, browser shards, relay-server and wafflify in parallel after shared artifacts, behind one Complete CI gate", () => {
  expect(Object.keys(jobs)).toEqual([
    "artifacts",
    "core",
    "programs",
    "browser-parallel",
    "browser-webkit",
    "relay-server",
    "wafflify",
    "gate",
    "publish-report",
  ])
  for (const job of [
    sharedArtifacts,
    core,
    programsJob,
    browserParallelJob,
    browserWebkitJob,
    relayServer,
    wafflifyJob,
    gate,
    publishReport,
  ])
    expect(job["runs-on"]).toBe("ubuntu-24.04")
  expect(sharedArtifacts.needs).toBeUndefined()
  expect(core.needs).toBe("artifacts")
  expect(programsJob.needs).toBe("artifacts")
  expect(browserParallelJob.needs).toBe("artifacts")
  expect(browserWebkitJob.needs).toBe("artifacts")
  expect(relayServer.needs).toBe("artifacts")
  expect(wafflifyJob.needs).toBe("artifacts")
  expect(gate.name).toBe("Complete CI gate")
  expect(gate.needs).toEqual([
    "artifacts",
    "core",
    "programs",
    "browser-parallel",
    "browser-webkit",
    "relay-server",
    "wafflify",
  ])
  expect(gate.if).toBe("always()")
  const readyGuard = "github.event_name != 'pull_request' || !github.event.pull_request.draft"
  expect(sharedArtifacts.if).toBe(readyGuard)
  expect(core.if).toBe(readyGuard)
  expect(programsJob.if).toBe(`(${readyGuard}) && needs.artifacts.outputs.any_program == 'true'`)
  expect(browserParallelJob.if).toBe(
    `(${readyGuard}) && needs.artifacts.outputs.browser_or_git == 'true'`,
  )
  expect(browserWebkitJob.if).toBe(
    `(${readyGuard}) && (needs.artifacts.outputs.libc_or_browser == 'true' || needs.artifacts.outputs.python_browser == 'true')`,
  )
  expect(relayServer.if).toBe(`(${readyGuard}) && needs.artifacts.outputs.relay_server == 'true'`)
  expect(wafflifyJob.if).toBe(`(${readyGuard}) && needs.artifacts.outputs.wafflify == 'true'`)
  expect(gateSteps[0]?.name).toBe("Require a ready PR")
  expect(gateSteps[0]?.if).toBe(
    "github.event_name == 'pull_request' && github.event.pull_request.draft",
  )
  const gateCheck = gateSteps.find((step) => step.name === "Require complete CI gates")
  expect(gateCheck).toBeDefined()
  const gateCommand = ["bash", "-eo", "pipefail", "-c", String(gateCheck?.run)]
  const allFalseFlags: Record<string, string> = {
    NETWORK_BUILT: "false",
    RELAY: "false",
    RELAY_SERVER_SELECTED: "false",
    WAFFLIFY_SELECTED: "false",
    NETWORK: "false",
    BROWSER_SELECTED: "false",
    LIBC: "false",
    NODE_HOST: "false",
    GIT_BROWSER: "false",
    LIBC_OR_BROWSER: "false",
    BROWSER_OR_GIT: "false",
    NEED_BROWSER_WASI_SDK: "false",
    PROGRAMS_SELECTED: "false",
    COREUTILS: "false",
    CHECKSUMS: "false",
    SED: "false",
    FINDUTILS: "false",
    SEARCH: "false",
    FAMILY_ACCEPTANCE: "false",
    XARGS_OR_ECHO: "false",
    DIFFUTILS: "false",
    GH: "false",
    JQ: "false",
    CURL: "false",
    AWK: "false",
    TAR: "false",
    GIT_WASI: "false",
    PROCPS: "false",
    PYTHON_BROWSER: "false",
    ANY_PROGRAM: "false",
    NEED_WASI_SDK: "false",
    NEED_OPTIMIZER: "false",
    NEED_RUST_WASIP1: "false",
    NEED_WASI_LIBC: "false",
    SITE_SELECTED: "false",
  }
  const allTrueFlags = Object.fromEntries(Object.keys(allFalseFlags).map((key) => [key, "true"]))
  const runGate = (overrides: Record<string, string>, baseFlags = allTrueFlags) =>
    Bun.spawnSync(gateCommand, {
      env: {
        ...process.env,
        ARTIFACTS: "success",
        PATHS_OUTCOME: "success",
        SELECTION_VALID: "true",
        CORE: "success",
        PROGRAMS: "success",
        BROWSER_PARALLEL: "success",
        BROWSER_WEBKIT: "success",
        RELAY_SERVER: "success",
        WAFFLIFY: "success",
        ...baseFlags,
        ...overrides,
      },
    }).exitCode
  const allSkippedJobs = {
    PROGRAMS: "skipped",
    BROWSER_PARALLEL: "skipped",
    BROWSER_WEBKIT: "skipped",
    RELAY_SERVER: "skipped",
    WAFFLIFY: "skipped",
  }
  // Valid routes: full run, docs-only, gh-only, Git-only, libc-only, Python-only, relay-only, wafflify-only.
  expect(runGate({})).toBe(0)
  expect(runGate(allSkippedJobs, allFalseFlags)).toBe(0)
  expect(
    runGate(
      { ...allSkippedJobs, PROGRAMS: "success", GH: "true", ANY_PROGRAM: "true" },
      allFalseFlags,
    ),
  ).toBe(0)
  expect(
    runGate(
      {
        ...allSkippedJobs,
        BROWSER_PARALLEL: "success",
        GIT_BROWSER: "true",
        BROWSER_OR_GIT: "true",
      },
      allFalseFlags,
    ),
  ).toBe(0)
  expect(
    runGate(
      {
        ...allSkippedJobs,
        BROWSER_WEBKIT: "success",
        LIBC: "true",
        LIBC_OR_BROWSER: "true",
        NEED_BROWSER_WASI_SDK: "true",
      },
      allFalseFlags,
    ),
  ).toBe(0)
  expect(
    runGate(
      { ...allSkippedJobs, BROWSER_WEBKIT: "success", PYTHON_BROWSER: "true" },
      allFalseFlags,
    ),
  ).toBe(0)
  // Python-only changes select browser-webkit, so skipping it fails the gate.
  expect(runGate({ ...allSkippedJobs, PYTHON_BROWSER: "true" }, allFalseFlags)).toBe(1)
  expect(
    runGate(
      {
        ...allSkippedJobs,
        RELAY_SERVER: "success",
        RELAY: "true",
        RELAY_SERVER_SELECTED: "true",
      },
      allFalseFlags,
    ),
  ).toBe(0)
  expect(
    runGate({ ...allSkippedJobs, WAFFLIFY: "success", WAFFLIFY_SELECTED: "true" }, allFalseFlags),
  ).toBe(0)
  // Always-required invariants fail closed.
  for (const field of ["ARTIFACTS", "PATHS_OUTCOME", "CORE"])
    for (const bad of ["failure", "skipped", "cancelled", ""])
      expect(runGate({ [field]: bad }), `${field}=${bad}`).toBe(1)
  for (const bad of ["false", "", "maybe"])
    expect(runGate({ SELECTION_VALID: bad }), `SELECTION_VALID=${bad}`).toBe(1)
  // Missing or malformed leaf outputs fail closed (including the gh-only route).
  for (const leaf of [
    "GH",
    "COREUTILS",
    "LIBC",
    "NETWORK",
    "RELAY",
    "NEED_WASI_SDK",
    "SITE_SELECTED",
  ])
    for (const bad of ["", "maybe"]) expect(runGate({ [leaf]: bad }), `${leaf}=${bad}`).toBe(1)
  expect(
    runGate({ ...allSkippedJobs, PROGRAMS: "success", GH: "", ANY_PROGRAM: "true" }, allFalseFlags),
  ).toBe(1)
  // Derived flags must match the leaf flags received across the job boundary.
  expect(
    runGate({ ...allSkippedJobs, PROGRAMS: "success", ANY_PROGRAM: "true" }, allFalseFlags),
  ).toBe(1)
  expect(runGate({ ...allSkippedJobs, GH: "true" }, allFalseFlags)).toBe(1)
  // The base family integration selects every base family.
  expect(runGate({ SED: "false", NEED_WASI_SDK: "true" })).toBe(1)
  // Conditional jobs must succeed when selected, skip when unselected, and reject invalid flags.
  for (const [resultField, flagField] of [
    ["PROGRAMS", "ANY_PROGRAM"],
    ["BROWSER_PARALLEL", "BROWSER_OR_GIT"],
    ["BROWSER_WEBKIT", "LIBC_OR_BROWSER"],
    ["RELAY_SERVER", "RELAY_SERVER_SELECTED"],
    ["WAFFLIFY", "WAFFLIFY_SELECTED"],
  ] as const) {
    for (const bad of ["failure", "skipped", "cancelled", ""])
      expect(runGate({ [resultField]: bad }), `${flagField}=true ${resultField}=${bad}`).toBe(1)
    for (const bad of ["success", "failure", "cancelled", ""])
      expect(
        runGate({ ...allSkippedJobs, [resultField]: bad }, allFalseFlags),
        `${flagField}=false ${resultField}=${bad}`,
      ).toBe(1)
    for (const badFlag of ["", "maybe"])
      expect(runGate({ [flagField]: badFlag }), `${flagField}=${badFlag}`).toBe(1)
  }
  // Single-owner selection lives only in artifacts.
  expect(artifactSteps.filter((step) => step.uses === "dorny/paths-filter@v3")).toHaveLength(1)
  for (const [label, steps] of [
    ["core", coreSteps],
    ["programs", programsSteps],
    ["browser-parallel", browserParallelSteps],
    ["browser-webkit", browserWebkitSteps],
    ["relay-server", serverSteps],
    ["wafflify", wafflifySteps],
    ["gate", gateSteps],
    ["publish-report", publishReportSteps],
  ] as const) {
    expect(
      steps.filter((step) => step.uses === "dorny/paths-filter@v3"),
      label,
    ).toHaveLength(0)
  }
  expect(coreSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(programsSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(browserParallelSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(browserWebkitSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(serverSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(wafflifySteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(1)
  expect(gateSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(0)
  expect(publishReportSteps.filter((step) => step.uses === "actions/checkout@v4")).toHaveLength(0)
  expect(paths?.["continue-on-error"]).toBe(true)
  expect(artifactSteps.indexOf(record(paths))).toBeLessThan(artifactSteps.indexOf(record(select)))
  expect(Array.isArray(filters.git_browser)).toBe(true)
  // Every artifacts output maps to its matching producer expression, is emitted, and is checked by gate.
  const rawWorkflow = readFileSync(
    new URL("../../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  )
  const artifactOutputs = record(sharedArtifacts.outputs)
  const declaredOutputs = new Set(Object.keys(artifactOutputs))
  const explicitOutputs: Record<string, string> = {
    paths_outcome: "${{ steps.paths.outcome }}",
    network_built: "${{ steps.network-artifact.outputs.cache-hit != 'true' }}",
  }
  for (const [name, expr] of Object.entries(artifactOutputs)) {
    expect(expr, name).toBe(explicitOutputs[name] ?? `\${{ steps.select.outputs.${name} }}`)
  }
  const referencedOutputs = new Set(
    Array.from(rawWorkflow.matchAll(/needs\.artifacts\.outputs\.([a-z0-9_]+)/g), (m) => m[1]!),
  )
  expect(Array.from(referencedOutputs).filter((name) => !declaredOutputs.has(name))).toEqual([])
  expect(Array.from(declaredOutputs).filter((name) => !referencedOutputs.has(name))).toEqual([])
  const gateEnvOutputs = new Set(
    Object.values(record(gateCheck?.env))
      .map((value) => String(value).match(/needs\.artifacts\.outputs\.([a-z0-9_]+)/)?.[1])
      .filter((name): name is string => Boolean(name)),
  )
  expect(Array.from(declaredOutputs).filter((name) => !gateEnvOutputs.has(name))).toEqual([])
  const emittedOutputs = new Set(
    Array.from(String(select?.run).matchAll(/echo "([a-z0-9_]+)=/g), (m) => m[1]!),
  )
  expect(
    Array.from(declaredOutputs).filter(
      (name) => name !== "paths_outcome" && name !== "network_built" && !emittedOutputs.has(name),
    ),
  ).toEqual([])
  for (const value of Object.values(record(select?.env))) {
    const match = String(value).match(/steps\.paths\.outputs\.([a-z0-9_]+)/)
    if (match) expect(filters[match[1]!], match[1]!).toBeDefined()
  }
})

test("Git's Chromium backend-loading check runs in browser-parallel only for Git or runtime changes", () => {
  const patterns = filters.git_browser as string[]
  const gitSelected = (path: string) => patterns.some((pattern) => new Glob(pattern).match(path))
  for (const path of [
    "packages/git/src/git.ts",
    "packages/git/scripts/test-git-six-browser.ts",
    "packages/git/tests/browser/api.ts",
    "packages/git/package.json",
  ])
    expect(gitSelected(path), path).toBe(true)
  expect(gitSelected("packages/git/docs/git-local.md")).toBe(false)
  expect(gitSelected("packages/grep/src/index.ts")).toBe(false)
  // Playwright and shared runtime preparation run unconditionally inside each gated browser shard.
  for (const [label, steps] of [
    ["browser-parallel", browserParallelSteps],
    ["browser-webkit", browserWebkitSteps],
  ] as const) {
    const named = (name: string) => steps.find((step) => step.name === name)
    const playwrightSteps = [record(named("Resolve the Playwright browser cache key"))].concat(
      steps.filter((step) => isRecord(step.with) && step.with.path === "~/.cache/ms-playwright"),
      steps.filter((step) => step.uses === "./.github/actions/playwright-browsers"),
    )
    expect(playwrightSteps, label).toHaveLength(3)
    for (const step of playwrightSteps)
      expect(step.if, `${label}: ${String(step.name ?? step.uses)}`).toBeUndefined()
    expect(steps.map((step) => step.run).filter(Boolean), label).toContain(
      "bun run prepare:package",
    )
  }
  // Git-only changes run only browser-parallel and never select the SDK, Wasmtime or compiled fixtures.
  const libcOrBrowser = "needs.artifacts.outputs.libc_or_browser == 'true'"
  const browserSdk = "needs.artifacts.outputs.need_browser_wasi_sdk == 'true'"
  const pythonMiss =
    "needs.artifacts.outputs.python_browser == 'true' && steps.python-assets.outputs.cache-hit != 'true'"
  const fixturePredicates: Record<string, string> = {
    // A Python-only run restores the SDK only to compile CPython on an asset cache miss.
    sdk: `${browserSdk} || (${pythonMiss})`,
    "Install pinned wasi-sdk 34": `(${browserSdk} || (${pythonMiss})) && steps.sdk.outputs.cache-hit != 'true'`,
    wasmtime: libcOrBrowser,
    "Add cached Wasmtime to PATH": libcOrBrowser,
    "group-fixture": libcOrBrowser,
    "gpu-fixture": libcOrBrowser,
    "Test the wasm32 source sentinel with the pinned SDK": libcOrBrowser,
    "Build the memory group fixture once": `${libcOrBrowser} && steps.group-fixture.outputs.cache-hit != 'true'`,
    "Verify the memory group fixture": libcOrBrowser,
    "Build the compiled GPU guest once": `${libcOrBrowser} && steps.gpu-fixture.outputs.cache-hit != 'true'`,
    "Verify the compiled GPU guest": libcOrBrowser,
    "Test the compiled GPU fixture without rebuilding it": libcOrBrowser,
  }
  for (const [key, predicate] of Object.entries(fixturePredicates)) {
    const matches = browserWebkitSteps.filter((step) => step.name === key || step.id === key)
    expect(matches, key).toHaveLength(1)
    expect(matches[0]?.if, key).toBe(predicate)
  }
  expect(
    browserWebkitSteps.find((step) => step.uses === "./.github/actions/setup-wasmtime")?.if,
  ).toBe(`${libcOrBrowser} && steps.wasmtime.outputs.cache-hit != 'true'`)
  const parallelNamed = (name: string) => browserParallelSteps.find((step) => step.name === name)
  const install = browserParallelSteps.indexOf(
    record(parallelNamed("Install Playwright browsers and system dependencies")),
  )
  const check = browserParallelSteps.indexOf(
    record(parallelNamed("Check Git's lazy backend loading in Chromium")),
  )
  expect(check).toBeGreaterThan(install)
  expect(browserParallelSteps[check]?.if).toBe("needs.artifacts.outputs.git_browser == 'true'")
  expect(
    browserWebkitSteps.find((step) => step.name === "Check Git's lazy backend loading in Chromium"),
  ).toBeUndefined()
  // Building the bundles is enough; release notices are not part of this check.
  expect(String(browserParallelSteps[check]?.run).trim().split("\n")).toEqual([
    "bun run --cwd packages/git build",
    "bun run --cwd packages/git test:browser:api",
  ])
})

function runCentralSelect(env: Record<string, string>): Record<string, string> {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-ci-select-"))
  const out = join(scratch, "output")
  try {
    const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", String(select?.run)], {
      env: {
        ...process.env,
        GITHUB_OUTPUT: out,
        EVENT_NAME: "pull_request",
        PATHS_OUTCOME: "success",
        P_RELAY: "false",
        P_RELAY_SERVER: "false",
        P_WAFFLIFY: "false",
        P_NETWORK: "false",
        P_BROWSER: "false",
        P_LIBC: "false",
        P_NODE_HOST: "false",
        P_GIT_BROWSER: "false",
        P_PROGRAMS: "false",
        P_COREUTILS: "false",
        P_CHECKSUMS: "false",
        P_SED: "false",
        P_FINDUTILS: "false",
        P_SEARCH: "false",
        P_FAMILY_ACCEPTANCE: "false",
        P_DIFFUTILS: "false",
        P_GH: "false",
        P_JQ: "false",
        P_CURL: "false",
        P_AWK: "false",
        P_TAR: "false",
        P_GIT_WASI: "false",
        P_PROCPS: "false",
        P_PYTHON_BROWSER: "false",
        P_SITE: "false",
        ...env,
      },
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return Object.fromEntries(
      readFileSync(out, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

test("browser shard selection runs browser-webkit for libc-only, browser-parallel for Git-only, and both for browser changes", () => {
  const docsOnly = runCentralSelect({})
  expect({
    browser: docsOnly.browser,
    git_browser: docsOnly.git_browser,
    libc: docsOnly.libc,
    libc_or_browser: docsOnly.libc_or_browser,
    browser_or_git: docsOnly.browser_or_git,
    need_browser_wasi_sdk: docsOnly.need_browser_wasi_sdk,
  }).toEqual({
    browser: "false",
    git_browser: "false",
    libc: "false",
    libc_or_browser: "false",
    browser_or_git: "false",
    need_browser_wasi_sdk: "false",
  })
  // The libc gate runs its fixture in all three engines, so browser-webkit runs and browser-parallel skips.
  const libcOnly = runCentralSelect({ P_LIBC: "true" })
  expect({
    browser: libcOnly.browser,
    git_browser: libcOnly.git_browser,
    libc: libcOnly.libc,
    libc_or_browser: libcOnly.libc_or_browser,
    browser_or_git: libcOnly.browser_or_git,
    need_browser_wasi_sdk: libcOnly.need_browser_wasi_sdk,
  }).toEqual({
    browser: "false",
    git_browser: "false",
    libc: "true",
    libc_or_browser: "true",
    browser_or_git: "false",
    need_browser_wasi_sdk: "true",
  })
  const gitOnly = runCentralSelect({ P_GIT_BROWSER: "true" })
  expect({
    browser: gitOnly.browser,
    git_browser: gitOnly.git_browser,
    libc: gitOnly.libc,
    libc_or_browser: gitOnly.libc_or_browser,
    browser_or_git: gitOnly.browser_or_git,
    need_browser_wasi_sdk: gitOnly.need_browser_wasi_sdk,
  }).toEqual({
    browser: "false",
    git_browser: "true",
    libc: "false",
    libc_or_browser: "false",
    browser_or_git: "true",
    need_browser_wasi_sdk: "false",
  })
  const browserOnly = runCentralSelect({ P_BROWSER: "true" })
  expect(browserOnly.git_browser).toBe("true")
  expect(browserOnly.browser_or_git).toBe("true")
  expect(browserOnly.libc_or_browser).toBe("true")
})

test("selection step resolves path filters, workflow dispatch and filter-failure fallbacks", () => {
  const docsOnly = runCentralSelect({})
  expect(docsOnly.selection_valid).toBe("true")
  expect(docsOnly.relay).toBe("false")
  expect(docsOnly.relay_server).toBe("false")
  expect(docsOnly.any_program).toBe("false")
  expect(docsOnly.browser).toBe("false")
  expect(docsOnly.libc_or_browser).toBe("false")
  expect(docsOnly.browser_or_git).toBe("false")
  expect(docsOnly.need_wasi_sdk).toBe("false")
  expect(docsOnly.need_rust_wasip1).toBe("false")

  const echoOnly = runCentralSelect({ P_COREUTILS: "true" })
  expect(echoOnly.any_program).toBe("true")
  expect(echoOnly.coreutils).toBe("true")
  expect(echoOnly.findutils).toBe("false")
  expect(echoOnly.xargs_or_echo).toBe("true")
  expect(echoOnly.need_wasi_sdk).toBe("true")
  expect(echoOnly.need_rust_wasip1).toBe("true")
  expect(echoOnly.browser).toBe("false")
  expect(echoOnly.browser_or_git).toBe("false")
  expect(echoOnly.relay_server).toBe("false")

  const searchOnly = runCentralSelect({ P_SEARCH: "true" })
  expect(searchOnly.any_program).toBe("true")
  expect(searchOnly.search).toBe("true")
  expect(searchOnly.need_wasi_sdk).toBe("true")
  expect(searchOnly.need_wasi_libc).toBe("true")
  expect(searchOnly.need_rust_wasip1).toBe("true")
  expect(searchOnly.need_optimizer).toBe("true")

  const sedOnly = runCentralSelect({ P_SED: "true" })
  expect(sedOnly.any_program).toBe("true")
  expect(sedOnly.sed).toBe("true")
  expect(sedOnly.need_wasi_sdk).toBe("true")
  expect(sedOnly.need_wasi_libc).toBe("true")
  expect(sedOnly.need_rust_wasip1).toBe("true")
  expect(sedOnly.need_optimizer).toBe("true")

  const jqOnly = runCentralSelect({ P_JQ: "true" })
  expect(jqOnly.any_program).toBe("true")
  expect(jqOnly.jq).toBe("true")
  expect(jqOnly.need_wasi_sdk).toBe("true")
  expect(jqOnly.need_wasi_libc).toBe("true")
  expect(jqOnly.need_optimizer).toBe("true")
  expect(jqOnly.need_rust_wasip1).toBe("false")

  const programsOnly = runCentralSelect({ P_PROGRAMS: "true" })
  expect(programsOnly.any_program).toBe("true")
  expect(programsOnly.programs).toBe("true")
  expect(programsOnly.need_wasi_sdk).toBe("true")
  expect(programsOnly.need_optimizer).toBe("true")
  expect(programsOnly.need_rust_wasip1).toBe("true")

  // Python's gates and the CPython compile they need run in browser-webkit only.
  const pythonBrowserOnly = runCentralSelect({ P_PYTHON_BROWSER: "true" })
  expect(pythonBrowserOnly.python_browser).toBe("true")
  expect(pythonBrowserOnly.any_program).toBe("false")
  expect(pythonBrowserOnly.need_wasi_sdk).toBe("false")
  expect(pythonBrowserOnly.need_wasi_libc).toBe("false")
  expect(pythonBrowserOnly.libc_or_browser).toBe("false")
  expect(pythonBrowserOnly.browser_or_git).toBe("false")
  expect(pythonBrowserOnly.need_browser_wasi_sdk).toBe("false")
  expect(runCentralSelect({ P_PYTHON_BROWSER: "" }).python_browser).toBe("true")

  const ghOnly = runCentralSelect({ P_GH: "true" })
  expect(ghOnly.any_program).toBe("true")
  expect(ghOnly.need_wasi_sdk).toBe("false")
  expect(ghOnly.need_optimizer).toBe("false")
  expect(ghOnly.need_rust_wasip1).toBe("false")
  expect(ghOnly.browser_or_git).toBe("false")
  expect(ghOnly.relay_server).toBe("false")

  const browserOnly = runCentralSelect({ P_BROWSER: "true" })
  expect(browserOnly.browser).toBe("true")
  expect(browserOnly.libc).toBe("false")
  expect(browserOnly.libc_or_browser).toBe("true")
  expect(browserOnly.browser_or_git).toBe("true")
  expect(browserOnly.any_program).toBe("false")
  expect(browserOnly.need_wasi_sdk).toBe("false")
  expect(browserOnly.need_browser_wasi_sdk).toBe("true")

  const relayOnly = runCentralSelect({ P_RELAY: "true", P_RELAY_SERVER: "true" })
  expect(relayOnly.relay).toBe("true")
  expect(relayOnly.relay_server).toBe("true")
  expect(relayOnly.any_program).toBe("false")
  expect(relayOnly.browser_or_git).toBe("false")

  const wafflifyOnly = runCentralSelect({ P_WAFFLIFY: "true" })
  expect(wafflifyOnly.wafflify).toBe("true")
  expect(wafflifyOnly.any_program).toBe("false")
  expect(wafflifyOnly.relay_server).toBe("false")
  expect(docsOnly.wafflify).toBe("false")

  const siteOnly = runCentralSelect({ P_SITE: "true" })
  expect(siteOnly.site).toBe("true")
  expect(siteOnly.browser_or_git).toBe("false")
  expect(siteOnly.any_program).toBe("false")
  expect(docsOnly.site).toBe("false")
  expect(browserOnly.site).toBe("false")

  // Missing or empty filter outputs fail closed instead of silently skipping checks.
  expect(runCentralSelect({ P_COREUTILS: "" }).any_program).toBe("true")
  expect(runCentralSelect({ P_RELAY_SERVER: "" }).relay_server).toBe("true")
  expect(runCentralSelect({ P_WAFFLIFY: "" }).wafflify).toBe("true")
  expect(runCentralSelect({ P_GIT_BROWSER: "" }).browser_or_git).toBe("true")
  expect(runCentralSelect({ P_SITE: "" }).site).toBe("true")

  const fallbacks: readonly Record<string, string>[] = [
    { EVENT_NAME: "workflow_dispatch" },
    { PATHS_OUTCOME: "failure" },
  ]
  for (const fallbackEnv of fallbacks) {
    const all = runCentralSelect(fallbackEnv)
    for (const key of [
      "selection_valid",
      "relay",
      "relay_server",
      "wafflify",
      "network",
      "browser",
      "libc",
      "git_browser",
      "libc_or_browser",
      "browser_or_git",
      "need_browser_wasi_sdk",
      "any_program",
      "programs",
      "coreutils",
      "checksums",
      "sed",
      "findutils",
      "search",
      "family_acceptance",
      "xargs_or_echo",
      "diffutils",
      "gh",
      "jq",
      "curl",
      "awk",
      "tar",
      "git_wasi",
      "procps",
      "python_browser",
      "site",
    ])
      expect(all[key], `${JSON.stringify(fallbackEnv)}: ${key}`).toBe("true")
  }
})

test("the native WASI command harness and shared command-cwd startup inputs select libc qualification", () => {
  expect(selected("libc", "tools/rust-sdk/mixed/src/main.rs")).toBe(true)
  expect(selected("libc", "tools/rust-sdk/target.ts")).toBe(true)
  expect(selected("libc", "tools/program-wasi-command.ts")).toBe(true)
  expect(selected("libc", "tools/program-build-tools.ts")).toBe(true)
  expect(selected("libc", "tools/tar-gz.ts")).toBe(true)
  expect(selected("libc", "tools/wasi-libc-install.ts")).toBe(true)
  expect(selected("libc", "tools/program-fork-verifier.ts")).toBe(true)
  expect(selected("libc", "tools/program-fork-wasm.ts")).toBe(true)
  expect(selected("libc", "tools/program-optimize.ts")).toBe(true)
  expect(selected("libc", ".github/actions/program-optimizer/action.yml")).toBe(true)
  expect(selected("libc", "tools/wasi-command-startup-inventory.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tooling/test-wasi-libc.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tooling/libc/proc-threads.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tooling/libc/socket-fixtures.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/scripts/build-rust-sysroot-fixtures.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/scripts/fixture-sysroot.ts")).toBe(true)
  // The Rust bundle in the libc fixture cache is keyed on its thread source and toolchain pins.
  for (const path of [
    "packages/waffle/tests/fixtures/threads.rs",
    "rust-toolchain.toml",
    "packages/waffle/rust-toolchain.toml",
  ])
    expect(selected("libc", path), path).toBe(true)
  expect(selected("libc", "packages/waffle/tooling/vfs-guest.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/scripts/wasi-libc.json")).toBe(true)
  expect(selected("libc", "packages/waffle/scripts/build-wasi-libc.sh")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/signal-guest.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/signal-libc.test.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/signal-libc-runtime.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/signal-libc-tooling.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/signal-libc-browser-runner.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/wasi-command-guest.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/command-cwd-guest.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/command-cwd-rust.rs")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-sjlj.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fork-libc.test.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fork-libc-tooling.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fork-libc-browser-runner.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-fork-s2q.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-fork-wrapper.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-fork-start-command.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/sockets-libc.test.ts")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-sockets.c")).toBe(true)
  expect(selected("libc", "packages/waffle/tests/fixtures/libc-sockets-stock.c")).toBe(true)
  for (const group of [
    "libc",
    "checksums",
    "coreutils",
    "sed",
    "findutils",
    "search",
    "diffutils",
    "jq",
    "awk",
    "tar",
    "git_wasi",
    "programs",
    "python_browser",
  ]) {
    expect(selected(group, "packages/waffle/scripts/wasi-libc.json"), group).toBe(true)
    expect(selected(group, "tools/tar-gz.ts"), group).toBe(true)
    expect(selected(group, "tools/wasi-libc-install.ts"), group).toBe(true)
    expect(selected(group, "tools/ci-release-download.ts"), group).toBe(true)
  }
  for (const unrelated of ["relay_server", "network", "curl", "git_browser"]) {
    expect(selected(unrelated, "packages/waffle/scripts/wasi-libc.json"), unrelated).toBe(false)
  }
  const sharedProgramToolTests = programsSteps.find(
    (step) => step.name === "Run shared program tool tests",
  )
  expect(record(sharedProgramToolTests?.env).WASI_SDK_PATH).toBe(
    "${{ runner.temp }}/wasi-sdk-34.0-x86_64-linux",
  )
  const fixturesCache = browserWebkitSteps.find((step) => step.id === "fixtures")
  const fixturesKey = String(record(fixturesCache?.with).key)
  // Every byte-producing input must reach the key, directly or through a fixture source glob.
  const keyInputs = Array.from(
    fixturesKey.match(/hashFiles\((.*)\)/)?.[1]?.matchAll(/'([^']+)'/g) ?? [],
    (match) => match[1]!,
  )
  for (const input of [
    "packages/waffle/tests/fixtures/libc-process.c",
    "packages/waffle/tests/fixtures/libc-proc-threads.c",
    "packages/waffle/tooling/libc/proc-threads.ts",
    "packages/waffle/tooling/libc/socket-fixtures.ts",
    "packages/waffle/tests/fixtures/libc-cloexec-stock.c",
    "packages/waffle/tests/fixtures/libc-posix-wiring.c",
    "packages/waffle/tests/fixtures/libc-sjlj.c",
    "packages/waffle/tests/fixtures/libc-fixture.h",
    "packages/waffle/tests/fixtures/signal-guest.c",
    "packages/waffle/tests/fixtures/abort-guest.c",
    "packages/waffle/tests/signal-libc-runtime.ts",
    "packages/waffle/tests/signal-libc-tooling.ts",
    ".github/actions/program-optimizer/action.yml",
    "packages/waffle/tests/fixtures/libc-udp.c",
    "packages/waffle/tests/fixtures/tty-libc-guest.c",
    "tools/program-fork-verifier.ts",
    "tools/program-fork-wasm.ts",
    "packages/waffle/tests/fixtures/libc-fork-s2q.c",
    "packages/waffle/tests/fixtures/libc-fork-wrapper.c",
    "packages/waffle/tests/fixtures/libc-fork-start-command.c",
    "packages/waffle/tests/fork-libc-tooling.ts",
    "packages/waffle/tests/fixtures/libc-sockets.c",
    "packages/waffle/tests/fixtures/libc-sockets-stock.c",
    "packages/waffle/scripts/build-rust-sysroot-fixtures.ts",
    "packages/waffle/scripts/fixture-sysroot.ts",
    "packages/waffle/tests/fixtures/command-cwd-rust.rs",
    "packages/waffle/tests/fixtures/threads.rs",
    "rust-toolchain.toml",
    "packages/waffle/rust-toolchain.toml",
  ]) {
    expect(
      keyInputs.some((pattern) => new Glob(pattern).match(input)),
      input,
    ).toBe(true)
  }
  expect(fixturesKey).toContain("-rust1.98.1-")
})

for (const name of ["browser", "libc"]) {
  test(`${name} selects runtime, dependency and workflow inputs`, () => {
    for (const path of [
      "packages/waffle/core/wasi.ts",
      "packages/waffle/core/memory-views.ts",
      "packages/waffle/vfs/engine.ts",
      "packages/waffle/proc/abi.ts",
      "packages/waffle/interrupt/rewriter.ts",
      "packages/waffle/browser/net/host.ts",
      "packages/waffle/index.ts",
      "packages/waffle/runtime.ts",
      "packages/waffle/runtime/capabilities.ts",
      "package.json",
      "bun.lock",
      ".github/workflows/ci.yml",
    ])
      expect(selected(name, path), path).toBe(true)
  })

  test(`${name} does not run for docs, site or quality-only inputs`, () => {
    for (const path of [
      "README.md",
      "docs/host-abi.md",
      "plans/browser-runtime.md",
      "site/src/pages/index.astro",
      "site/package.json",
      "site/bun.lock",
      "tooling/ci-paths.test.ts",
      "standards.json",
    ])
      expect(selected(name, path), path).toBe(false)
  })
}

test("relay consumers download one executable fixture before their gates", () => {
  for (const path of [
    "packages/waffle/tests/network-relay-browser-runner.ts",
    "packages/waffle/tests/network-relay-worker.ts",
    "packages/waffle/tests/fixtures/preview1-relay.wat",
    "packages/waffle-relay/src/tcp-client.ts",
    "packages/waffle-relay/package.json",
    "packages/waffle-relay/server/src/main.rs",
    "packages/waffle-relay/conformance/launcher.ts",
    "packages/waffle-relay/scripts/build-server.ts",
  ])
    expect(selected("browser", path), path).toBe(true)
  // The relay libc tests (DNS and UDP) and both halves of the relay routes they go through.
  for (const path of [
    "packages/waffle/tests/dns-relay-libc.test.ts",
    "packages/waffle/tests/udp-relay-libc.test.ts",
    "packages/waffle/tests/udp-relay-browser-runner.ts",
    "packages/waffle/tests/public-loopback.ts",
    "packages/waffle-relay/src/udp-websocket.ts",
    "packages/waffle-relay/server/src/udp/association.rs",
    "packages/waffle-relay/src/dns-exchange.ts",
    "packages/waffle-relay/src/tcp-client.ts",
    "packages/waffle-relay/src/node-fetch.ts",
    "packages/waffle-relay/src/token.ts",
    "packages/waffle-relay/server/src/dns/mod.rs",
    "packages/waffle-relay/server/src/dns/scope.rs",
    "packages/waffle-relay/server/src/resolver.rs",
    "packages/waffle-relay/server/src/chain.rs",
    "packages/waffle-relay/server/src/server.rs",
    "packages/waffle-relay/server/src/address.rs",
    "packages/waffle-relay/server/Cargo.lock",
    "packages/waffle-relay/src/tcp-async.ts",
    "packages/waffle-relay/conformance/launcher.ts",
    "packages/waffle-relay/conformance/launchers/native.ts",
  ])
    expect(selected("libc", path), path).toBe(true)
  // The WebKit job installs the staged binary for every libc or browser run instead of leaving
  // test:libc to build it again. Python-only runs need no relay, which artifacts may not stage.
  expect(browserWebkitJob.if).toContain("needs.artifacts.outputs.libc_or_browser == 'true'")
  for (const name of ["Install native relay fixture", "Make the relay fixture executable"])
    expect(browserWebkitSteps.find((step) => step.name === name)?.if, name).toBe(
      "needs.artifacts.outputs.libc_or_browser == 'true'",
    )
  for (const [job, steps, command] of [
    [core, coreSteps, "bun run relay:check"],
    [browserParallelJob, browserParallelSteps, "bun run test:browser"],
    [browserWebkitJob, browserWebkitSteps, "bun run test:browser"],
    // tests/dns-relay-libc.test.ts and tests/udp-relay-libc.test.ts go through the native relay.
    [browserWebkitJob, browserWebkitSteps, "bun run test:libc"],
  ] as const) {
    expect(job.needs).toBe("artifacts")
    const downloaded = steps.findIndex((step) => step.name === "Install native relay fixture")
    const executable = steps.findIndex((step) => step.name === "Make the relay fixture executable")
    const gate = steps.findIndex((step) => stringField(step.run).startsWith(command))
    expect(downloaded).toBeGreaterThanOrEqual(0)
    expect(record(steps[downloaded]?.with).name).toBe("waffle-relay-x86_64-linux-musl")
    expect(executable).toBeGreaterThan(downloaded)
    expect(String(steps[executable]?.run)).toContain("WAFFLE_RELAY_SERVER_BIN=$binary")
    expect(gate).toBeGreaterThan(executable)
  }
})

const consumerFilters = [
  "network",
  "coreutils",
  "sed",
  "findutils",
  "search",
  "family_acceptance",
  "programs",
  "diffutils",
  "gh",
  "jq",
  "curl",
  "awk",
  "tar",
  "git_wasi",
  "procps",
  "browser",
  "libc",
] as const

test("relay image inputs stay out of unrelated consumer gates", () => {
  for (const path of [
    ".github/workflows/relay-image.yml",
    "packages/waffle-relay/server/Dockerfile",
    "packages/waffle-relay/scripts/stage-server.ts",
  ])
    for (const name of consumerFilters) expect(selected(name, path), `${name}: ${path}`).toBe(false)
})

test("shared workflow inputs select the gates that consume them", () => {
  for (const name of consumerFilters) {
    expect(selected(name, ".github/workflows/ci.yml"), name).toBe(true)
    for (const path of [
      ".github/actions/release-downloads/action.yml",
      ".github/actions/save-release-downloads/action.yml",
      ".github/actions/setup-tools/action.yml",
      "tools/ci-release-download.ts",
      "tools/ci-bootstrap-tools.ts",
    ])
      expect(selected(name, path), `${name}: ${path}`).toBe(true)
  }
  for (const name of ["libc"])
    expect(selected(name, ".github/actions/setup-wasmtime/action.yml"), name).toBe(true)
  for (const name of [
    "network",
    "coreutils",
    "findutils",
    "programs",
    "diffutils",
    "awk",
    "gh",
    "jq",
    "curl",
    "tar",
    "git_wasi",
    "procps",
    "browser",
  ])
    expect(selected(name, ".github/actions/setup-wasmtime/action.yml"), name).toBe(false)
  for (const name of ["awk", "diffutils", "git_wasi"])
    expect(selected(name, "tools/program-wasi-command.ts"), name).toBe(true)
  expect(selected("programs", ".github/actions/rust-build-cache/action.yml")).toBe(true)
  expect(selected("browser", ".github/actions/rust-build-cache/action.yml")).toBe(false)
  expect(selected("network", ".github/actions/rust-build-cache/action.yml")).toBe(false)
})

const release = record(
  YAML.parse(
    readFileSync(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8"),
  ),
)
const qualifyJob = record(record(release.jobs).qualify)
const releaseJob = record(record(release.jobs).release)

test("release workflow qualifies and publishes the same main push commit", () => {
  expect(release.on).toEqual({ push: { branches: ["main"] } })
  expect(release.permissions).toEqual({ contents: "read" })
  expect(qualifyJob.permissions).toEqual({ actions: "read", contents: "read" })
  expect(qualifyJob.if).toBe("github.repository == 'waffle-computer/kernel'")
  expect(releaseJob.permissions).toEqual({ contents: "write", "id-token": "write" })
  expect(releaseJob.needs).toBe("qualify")
  expect(releaseJob.if).toBe(
    "needs.qualify.result == 'success' && needs.qualify.outputs.version_changed == 'true'",
  )
  for (const job of [qualifyJob, releaseJob]) {
    if (!Array.isArray(job.steps)) throw new Error("expected release steps")
    const checkout = job.steps.map(record).find((step) => step.uses === "actions/checkout@v4")
    expect(record(checkout?.with).ref).toBe("${{ github.sha }}")
  }
})

test("release restores the network artifact under the producer's exact key and paths", () => {
  const producer = artifactSteps.find((step) => step.id === "network-artifact")
  const restores = Object.values(record(release.jobs)).flatMap((job) => {
    const steps = record(job).steps
    if (!Array.isArray(steps)) throw new Error("expected release steps")
    return steps
      .map(record)
      .filter((step) => String(record(step.with ?? {}).path).includes("network.wasm"))
  })
  expect(restores).toHaveLength(1)
  expect(restores[0]?.uses).toBe("actions/cache/restore@v4")
  expect(record(restores[0]?.with).key).toBe(record(producer?.with).key)
  expect(record(restores[0]?.with).path).toBe(record(producer?.with).path)
})

test("release waits for successful CI on its exact main push", () => {
  if (!Array.isArray(qualifyJob.steps)) throw new Error("expected qualification steps")
  const wait = qualifyJob.steps.map(record).find((step) => step.id === "ci")
  expect(wait?.if).toBe("steps.version.outputs.changed == 'true'")
  const command = `
    gh() {
      [[ "$*" == "api --method GET repos/$GH_REPO/actions/workflows/ci.yml/runs -f branch=main -f event=push -f head_sha=$GITHUB_SHA -F per_page=1 --jq "* ]] || return 1
      [[ "$CI_CONCLUSION" != api-error ]] || return 1
      if [[ -n "\${CI_READY:-}" ]]; then
        printf '%s\\thttps://github.com/%s/actions/runs/1\\n' "$CI_CONCLUSION" "$GH_REPO"
      fi
    }
    sleep() {
      echo 'Waiting for pending CI'
      export CI_READY=1
    }
    ${String(wait?.run)}
  `
  for (const conclusion of ["success", "failure", "cancelled", "skipped", "api-error"]) {
    const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", command], {
      env: {
        ...process.env,
        GH_REPO: "waffle-computer/kernel",
        GITHUB_SHA: "532667dad7657283f6bf6150b9fbbd707a70944c",
        CI_CONCLUSION: conclusion,
        CI_READY: "",
      },
      timeout: 5_000,
    })
    expect(result.exitCode, conclusion).toBe(conclusion === "success" ? 0 : 1)
    if (conclusion === "api-error") continue
    expect(result.stdout.toString()).toContain("Waiting for pending CI")
    expect(result.stdout.toString()).toContain(
      "https://github.com/waffle-computer/kernel/actions/runs/1",
    )
  }
})

test("release workflow publishes to npm with Changesets and OIDC provenance", () => {
  if (!Array.isArray(releaseJob.steps)) throw new Error("expected release steps")
  const releaseSteps = releaseJob.steps.map(record)
  const authStep = releaseSteps.find((entry) => entry.name === "Configure npm authentication")
  expect(String(authStep?.run)).toContain('if [ -n "${NPM_TOKEN:-}" ]')
  const publishStep = releaseSteps.find(
    (entry) => entry.name === "Publish to npm and create GitHub releases",
  )
  expect(publishStep?.uses).toBe("changesets/action/publish@v2")
  const inputs = record(publishStep?.with)
  expect(inputs).toEqual({
    script: "bun run release:publish --workflow-dir .build/runtime-npm",
    "create-github-releases": true,
  })
  const rootManifest = record(
    JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")),
  )
  const rootScripts = record(rootManifest.scripts)
  expect(rootScripts["release:version"]).toBe("bun scripts/version-runtime.ts")
  expect(rootScripts["release:publish"]).toBe("bun scripts/publish-runtime.ts")
  expect(record(publishStep?.env).NPM_CONFIG_PROVENANCE).toBe("true")
})

test("browser selects runners, shared controls and guest fixtures", () => {
  for (const path of [
    "packages/waffle/scripts/test-browser.ts",
    "packages/waffle/scripts/browser-command.ts",
    "packages/waffle/scripts/browser-supervisor.ts",
    "packages/waffle/scripts/owned-command.ts",
    "packages/waffle/scripts/build-memory-group-fixture.ts",
    "packages/waffle/tooling/build-gpu-fixture.ts",
    "packages/waffle/tests/gpu-browser-runner.ts",
    "packages/waffle/tests/gpu-native-browser-runner.ts",
    "packages/waffle/tests/gpu-async-browser-runner.ts",
    "packages/waffle/tests/page-runner/browser-controls-runner.ts",
    "packages/waffle/tests/page-runner/browser-controls-suite.ts",
    "packages/waffle/tests/page-runner/gpu-async-controls-runner.ts",
    "packages/waffle/tests/threads-runtime-browser-runner.ts",
    "packages/waffle/tests/operation-diagnostics-browser-runner.ts",
    "packages/waffle/tests/fixtures/operation-page.ts",
    "packages/waffle/tests/fixtures/operation-observer-worker.ts",
    "packages/waffle/tests/fixtures/threads.rs",
    "packages/waffle/tests/fixtures/command-cwd-rust.rs",
    "packages/waffle/scripts/build-rust-sysroot-fixtures.ts",
    "packages/waffle/scripts/build-c-thread-fixture.ts",
    "packages/waffle/scripts/fixture-sysroot.ts",
    "packages/waffle/scripts/wasi-libc.json",
    "tools/wasi-libc-install.ts",
    "tools/tar-gz.ts",
    "tools/ci-release-download.ts",
    "packages/waffle/browser/process-broker/threads/launch.ts",
    "packages/waffle/memory/reservations.ts",
    "packages/waffle/group/state.ts",
    "packages/waffle/link/code.ts",
    "packages/waffle/tests/fixtures/memory-group-member.c",
    "packages/waffle/rust-toolchain.toml",
    "rust-toolchain.toml",
  ])
    expect(selected("browser", path), path).toBe(true)
})

test("both browser shards run the thread runner on one Rust sysroot bundle, cached by its inputs", () => {
  const browser = "needs.artifacts.outputs.browser == 'true'"
  const bundle = "${{ runner.temp }}/rust-sysroot-fixtures"
  const [producer, consumer] = [browserWebkitSteps, browserParallelSteps].map((steps) =>
    record(steps.find((step) => step.id === "rust-sysroot-fixtures")),
  )
  // WebKit owns the cache entry; Chromium and Firefox only restore it.
  expect(producer?.uses).toBe("actions/cache@v4")
  expect(consumer?.uses).toBe("actions/cache/restore@v4")
  for (const step of [producer, consumer]) {
    expect(step?.if).toBe(browser)
    expect(record(step?.with).path).toBe(bundle)
    expect(record(step?.with).key).toBe(record(producer?.with).key)
  }
  const key = String(record(producer?.with).key)
  for (const input of [
    "packages/waffle/scripts/build-rust-sysroot-fixtures.ts",
    "packages/waffle/scripts/fixture-sysroot.ts",
    "packages/waffle/scripts/wasi-libc.json",
    "packages/waffle/tests/fixtures/threads.rs",
    "packages/waffle/tests/fixtures/command-cwd-rust.rs",
    "packages/waffle/rust-toolchain.toml",
    "rust-toolchain.toml",
  ])
    expect(key, input).toContain(`'${input}'`)
  for (const steps of [browserWebkitSteps, browserParallelSteps]) {
    const runs = steps.filter((step) =>
      stringField(step.run).includes("scripts/build-rust-sysroot-fixtures.ts"),
    )
    expect(runs.map((step) => step.if)).toEqual([
      `${browser} && steps.rust-sysroot-fixtures.outputs.cache-hit != 'true'`,
      browser,
    ])
    expect(stringField(runs[1]?.run)).toContain('"$RUNNER_TEMP/rust-sysroot-fixtures" --verify')
    const matrix = steps.find((step) => step.id === "browser-tests")
    expect(record(matrix?.env).THREAD_FIXTURE_DIR).toBe(bundle)
    expect(steps.indexOf(runs[1]!)).toBeLessThan(steps.indexOf(record(matrix)))
  }
})

const parallelProtocolPath = "${{ runner.temp }}/waffle-browser-parallel-protocol.log"
const webkitProtocolPath = "${{ runner.temp }}/waffle-browser-webkit-protocol.log"

test("browser shards partition the complete matrix into parallel and serial groups and retain distinct evidence", () => {
  const parallelTest = browserParallelSteps.find(
    (step) =>
      step.run ===
      'bun run test:browser 2>&1 | tee "$RUNNER_TEMP/waffle-browser-parallel-protocol.log"',
  )
  expect(parallelTest?.id).toBe("browser-tests")
  expect(parallelTest?.if).toBe("needs.artifacts.outputs.browser == 'true'")
  expect(parallelTest?.shell).toBe("bash")
  expect(parallelTest?.["continue-on-error"]).toBeUndefined()
  expect(record(parallelTest?.env).DEBUG).toBeUndefined()
  expect(record(parallelTest?.env).WAFFLE_BROWSER_GROUP).toBe("parallel")
  expect(record(parallelTest?.env).GPU_FIXTURE_DIR).toBe("${{ runner.temp }}/gpu-fixture")
  expect(record(parallelTest?.env).MEMORY_GROUP_FIXTURE_DIR).toBe(
    "${{ runner.temp }}/memory-group-fixture",
  )
  expect(record(parallelTest?.env).THREAD_FIXTURE_DIR).toBe(
    "${{ runner.temp }}/rust-sysroot-fixtures",
  )
  const parallelUpload = artifactStep(browserParallelSteps, parallelProtocolPath)
  expect(parallelUpload.if).toBe("failure() && needs.artifacts.outputs.browser == 'true'")
  expect(record(parallelUpload.with).name).toBe(
    "browser-protocol-parallel-${{ github.run_id }}-${{ github.run_attempt }}",
  )

  const webkitTest = browserWebkitSteps.find(
    (step) =>
      step.run ===
      'bun run test:browser 2>&1 | tee "$RUNNER_TEMP/waffle-browser-webkit-protocol.log"',
  )
  expect(webkitTest?.id).toBe("browser-tests")
  expect(webkitTest?.if).toBe("needs.artifacts.outputs.browser == 'true'")
  expect(webkitTest?.shell).toBe("bash")
  expect(webkitTest?.["continue-on-error"]).toBeUndefined()
  expect(record(webkitTest?.env).DEBUG).toBeUndefined()
  expect(record(webkitTest?.env).WAFFLE_BROWSER_GROUP).toBe("serial")
  expect(record(webkitTest?.env).GPU_FIXTURE_DIR).toBe("${{ runner.temp }}/gpu-fixture")
  expect(record(webkitTest?.env).MEMORY_GROUP_FIXTURE_DIR).toBe(
    "${{ runner.temp }}/memory-group-fixture",
  )
  expect(record(webkitTest?.env).THREAD_FIXTURE_DIR).toBe(
    "${{ runner.temp }}/rust-sysroot-fixtures",
  )
  const result = "${{ runner.temp }}/browser-controls-results.json"
  expect(record(webkitTest?.env).BROWSER_CONTROLS_RESULT).toBe(result)

  const controlsUpload = artifactStep(browserWebkitSteps, `${result}*`)
  const protocolUpload = artifactStep(browserWebkitSteps, webkitProtocolPath)
  expect(controlsUpload.if).toBe("always() && needs.artifacts.outputs.browser == 'true'")
  expect(record(controlsUpload.with)["if-no-files-found"]).toBe("warn")
  expect(protocolUpload.if).toBe("failure() && needs.artifacts.outputs.browser == 'true'")
  expect(record(protocolUpload.with).name).toBe(
    "browser-protocol-webkit-${{ github.run_id }}-${{ github.run_attempt }}",
  )
  expect(browserWebkitSteps.indexOf(controlsUpload)).toBeLessThan(
    browserWebkitSteps.indexOf(protocolUpload),
  )
})

test("site runs independently before network preparation and blocks Complete CI gate on failure", () => {
  const site = coreSteps.filter(
    (step) => step["working-directory"] === "site" && step.id !== "site-smoke",
  )
  expect(site.map((step) => step.run)).toEqual([
    "bun install --frozen-lockfile",
    "bun run build",
    "bun run typecheck",
    "bun run test",
  ])
  const [install, build, typecheck, siteTest] = site
  expect(install?.if).toBeUndefined()
  expect(build?.if).toBe("steps.site-install.outcome == 'success'")
  expect(typecheck?.if).toBe("steps.site-install.outcome == 'success'")
  expect(siteTest?.if).toBe("steps.site-install.outcome == 'success'")
  const networkCache = coreSteps.findIndex((step) => step.id === "network-artifact")
  for (const step of site) {
    expect(step["continue-on-error"]).toBe(true)
    expect(coreSteps.indexOf(step)).toBeLessThan(networkCache)
  }
  const finalGate = coreSteps.find((step) => step.name === "Require successful site checks")
  expect(finalGate?.if).toBe(
    "${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
  )
  const env = {
    ...process.env,
    SITE_BUILD: "success",
    SITE_TYPECHECK: "success",
    SITE_TEST: "success",
    SITE_SELECTED: "true",
    SITE_SMOKE: "success",
  }
  const command = ["bash", "-eo", "pipefail", "-c", String(finalGate?.run)]
  expect(Bun.spawnSync(command, { env }).exitCode).toBe(0)
  for (const field of ["SITE_BUILD", "SITE_TYPECHECK", "SITE_TEST", "SITE_SMOKE"])
    for (const bad of ["failure", "skipped", "cancelled", ""])
      expect(Bun.spawnSync(command, { env: { ...env, [field]: bad } }).exitCode).toBe(1)
  // A change outside the site skips the smoke check without failing the gate.
  const unselected = { ...env, SITE_SELECTED: "false", SITE_SMOKE: "skipped" }
  expect(Bun.spawnSync(command, { env: unselected }).exitCode).toBe(0)
})

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url))

/** Repository files outside site/ that the site imports, renders or links to on GitHub. */
function siteRepoInputs(): string[] {
  const sources = Array.from(
    new Glob("site/{src,scripts}/**/*.{astro,ts}").scanSync({ cwd: repoRoot }),
  )
  const inputs = new Set<string>()
  for (const source of sources) {
    const text = readFileSync(join(repoRoot, source), "utf8")
    for (const [, path] of text.matchAll(/\$\{DOCS\}\/([\w./-]+)/g)) inputs.add(`docs/${path}`)
    for (const [, path] of text.matchAll(/blob\/main\/([\w/-]+(?:\.[\w-]+)+)/g)) inputs.add(path!)
    for (const [, specifier] of text.matchAll(/(?:from\s+|import\()"(\.\.?\/[^"?]+)/g)) {
      const path = relative(repoRoot, resolve(repoRoot, dirname(source), specifier!))
      if (!path.startsWith("site/")) inputs.add(path)
    }
  }
  return Array.from(inputs).toSorted()
}

test("the site filter lists exactly the repository files the site reads or links", () => {
  const inputs = siteRepoInputs()
  // Spot-check the scan itself so an empty or partial result cannot pass.
  expect(inputs).toContain("docs/getting-started.md")
  expect(inputs).toContain("docs/host-abi.md")
  expect(inputs).toContain("packages/waffle/scripts/owned-command.ts")
  const patterns = filters.site
  if (!Array.isArray(patterns)) throw new Error("expected site path patterns")
  const listed = patterns.filter(
    (pattern) => !String(pattern).startsWith(".github/") && pattern !== "site/**",
  )
  expect(listed.toSorted()).toEqual(inputs)
})

test("root and site lockfiles pin the same Playwright, so CI installs the browser the site drives", () => {
  for (const name of ["playwright", "playwright-core"]) {
    const pinned = (lock: string) =>
      new RegExp(`"${name}": \\["${name}@([^"]+)"`).exec(
        readFileSync(join(repoRoot, lock), "utf8"),
      )?.[1]
    const root = pinned("bun.lock")
    expect(root, name).toBeDefined()
    expect(pinned("site/bun.lock"), name).toBe(root)
  }
})

test("site inputs select the Chromium smoke check against the build core already made", () => {
  for (const path of [
    "docs/host-abi.md",
    "docs/getting-started.md",
    "site/src/pages/404.astro",
    "site/src/home.ts",
    "site/scripts/smoke.ts",
    "site/scripts/smoke-ci.ts",
    "site/package.json",
    "site/bun.lock",
    ".github/workflows/ci.yml",
    ".github/actions/playwright-browsers/action.yml",
  ])
    expect(selected("site", path), path).toBe(true)
  for (const path of [
    "README.md",
    "docs/concepts.md",
    "packages/waffle/runtime.ts",
    "packages/waffle/browser/net/host.ts",
    "package.json",
    "bun.lock",
    "standards.json",
  ])
    expect(selected("site", path), path).toBe(false)

  const id = (name: string) => coreSteps.findIndex((step) => step.id === name)
  const rootInstall = coreSteps.findIndex(
    (step) => step.run === "bun install --frozen-lockfile --ignore-scripts",
  )
  const key = coreSteps[id("site-playwright-cache")]
  const chromium = coreSteps[id("site-chromium")]
  const smoke = coreSteps[id("site-smoke")]
  const restore = coreSteps.find(
    (step) =>
      step.uses === "actions/cache/restore@v4" &&
      record(step.with).key === "${{ steps.site-playwright-cache.outputs.key }}",
  )
  const packageTests = coreSteps.findIndex((step) => step.name === packageTestsStepName)
  const siteGate = coreSteps.findIndex((step) => step.name === "Require successful site checks")
  expect(id("site-build")).toBeLessThan(rootInstall)
  expect(coreSteps[rootInstall]?.id).toBe("root-install")
  // The restored cache also holds WebKit and Firefox without their system packages; package
  // tests that launch any engine present must run before it lands.
  expect(packageTests).toBeGreaterThan(rootInstall)
  expect(packageTests).toBeLessThan(id("site-playwright-cache"))
  expect(id("site-smoke")).toBe(siteGate - 1)
  expect(key?.if).toBe(
    "${{ !cancelled() && needs.artifacts.outputs.site == 'true' && steps.site-build.outcome == 'success' && steps.root-install.outcome == 'success' }}",
  )
  // The same cache key the browser shards use, so the Chromium download is shared.
  const shardKey = browserWebkitSteps.find((step) => step.id === "playwright-cache")
  expect(key?.run).toBe(shardKey?.run)
  expect(restore?.if).toBe(
    "${{ !cancelled() && steps.site-playwright-cache.outcome == 'success' }}",
  )
  expect(record(restore?.with).path).toBe("~/.cache/ms-playwright")
  expect(chromium?.uses).toBe("./.github/actions/playwright-browsers")
  expect(chromium?.if).toBe(
    "${{ !cancelled() && steps.site-playwright-cache.outcome == 'success' }}",
  )
  expect(record(chromium?.with).browsers).toBe("chromium")
  expect(smoke?.if).toBe("${{ !cancelled() && steps.site-chromium.outcome == 'success' }}")
  expect(smoke?.["working-directory"]).toBe("site")
  expect(smoke?.run).toBe("bun run smoke:ci")
  expect(record(smoke?.env).ENGINES).toBe("chromium")
  expect(smoke?.["continue-on-error"]).toBe(true)
  const finalGate = coreSteps.find((step) => step.name === "Require successful site checks")
  expect(record(finalGate?.env).SITE_SELECTED).toBe("${{ needs.artifacts.outputs.site }}")
  expect(record(finalGate?.env).SITE_SMOKE).toBe("${{ steps.site-smoke.outcome }}")
  expect(record(sharedArtifacts.outputs).site).toBe("${{ steps.select.outputs.site }}")
})

test("Bun cache, network verification, workspace install and package checks run once in order", () => {
  const bunCaches = coreSteps.filter(
    (step) => step.uses === "actions/cache@v4" && record(step.with).path === "~/.bun/install/cache",
  )
  expect(bunCaches).toHaveLength(1)
  expect(record(bunCaches[0]?.with).key).toBe(
    "${{ runner.os }}-${{ runner.arch }}-bun-pm-v2-${{ env.BUN_VERSION }}-${{ hashFiles('bun.lock', 'site/bun.lock') }}",
  )

  const networkCache = coreSteps.findIndex((step) => step.id === "network-artifact")
  const verify = coreSteps.findIndex((step) =>
    stringField(step.run).includes(
      "bun run --cwd packages/waffle tooling/build-network.ts --verify",
    ),
  )
  const install = coreSteps.findIndex(
    (step) => step.run === "bun install --frozen-lockfile --ignore-scripts",
  )
  const prepare = coreSteps.findIndex((step) => step.run === "bun run prepare:package")
  const adapter = coreSteps.findIndex(
    (step) => step.run === "bun run --cwd packages/git/node_modules/bun-wasm prepare",
  )
  const quality = coreSteps.findIndex(
    (step) => step.run === "bun run --cwd packages/waffle quality",
  )
  const allocRef = coreSteps.findIndex(
    (step) => step.run === "bun packages/waffle/tooling/prepare-allocation-reference.ts",
  )
  const tests = coreSteps.findIndex((step) => step.name === packageTestsStepName)
  const smoke = coreSteps.find((step) => step.run === "bun run pack:check")

  expect(networkCache).toBeGreaterThan(coreSteps.indexOf(bunCaches[0]!))
  expect(verify).toBeGreaterThan(networkCache)
  expect(install).toBeGreaterThan(verify)
  expect(prepare).toBeGreaterThan(install)
  expect(adapter).toBeGreaterThan(prepare)
  expect(quality).toBeGreaterThan(adapter)
  expect(allocRef).toBeGreaterThan(quality)
  expect(tests).toBeGreaterThan(allocRef)
  expect(record(smoke?.env).TMPDIR).toBe("${{ runner.temp }}")
  expect(coreSteps.filter((step) => step.name === packageTestsStepName)).toHaveLength(1)
  expect(String(coreSteps[tests]?.run)).toContain("args=(./tests --parallel=4)")
  expect(String(coreSteps[tests]?.run)).toContain(
    "bun packages/waffle/tooling/test-stall/reporter.ts",
  )
  expect(String(coreSteps[tests]?.run)).toContain("&& bun run test:ci")
  expect(
    coreSteps.filter((step) =>
      stringField(step.run).includes("bun run --cwd packages/waffle build:network"),
    ),
  ).toHaveLength(0)
  // Programs job restores the Bun cache read-only and bootstraps the workspace independently.
  const programsBunRestore = programsSteps.filter(
    (step) =>
      step.uses === "actions/cache/restore@v4" && record(step.with).path === "~/.bun/install/cache",
  )
  expect(programsBunRestore).toHaveLength(1)
  expect(
    programsSteps.filter(
      (step) =>
        step.uses === "actions/cache@v4" && record(step.with).path === "~/.bun/install/cache",
    ),
  ).toHaveLength(0)
  const programsNetwork = programsSteps.findIndex((step) => step.id === "network-artifact")
  const programsVerify = programsSteps.findIndex((step) =>
    stringField(step.run).includes(
      "bun run --cwd packages/waffle tooling/build-network.ts --verify",
    ),
  )
  const programsInstall = programsSteps.findIndex(
    (step) => step.run === "bun install --frozen-lockfile --ignore-scripts",
  )
  const programsPrepare = programsSteps.findIndex((step) => step.run === "bun run prepare:package")
  const programsAdapter = programsSteps.findIndex(
    (step) => step.run === "bun run --cwd packages/git/node_modules/bun-wasm prepare",
  )
  expect(programsVerify).toBeGreaterThan(programsNetwork)
  expect(programsInstall).toBeGreaterThan(programsVerify)
  expect(programsPrepare).toBeGreaterThan(programsInstall)
  expect(programsAdapter).toBeGreaterThan(programsPrepare)

  const manifest = record(
    JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")),
  )
  expect(record(manifest.scripts).test).toBe("bun scripts/test-unit.ts")
  expect(record(manifest.scripts)["test:ci"]).toBe("bun test ./tooling/ci-paths.test.ts")
  const allocSource = readFileSync(
    new URL("./prepare-allocation-reference.ts", import.meta.url),
    "utf8",
  )
  expect(allocSource).toContain("fd1d23c223acbc854b8113fe1e37a7a183728697")
  expect(allocSource).toContain('"--depth=1"')
  expect(allocSource).not.toMatch(/--unshallow|fetch.*--all/)
})

test("network producer publishes one exact-key artifact that every parallel consumer downloads", () => {
  for (const path of [
    "packages/waffle/Cargo.toml",
    "packages/waffle/Cargo.lock",
    "packages/waffle/rust-toolchain.toml",
    "packages/waffle/network/src/lib.rs",
    "packages/waffle/network/tests/module.rs",
    "packages/waffle/tooling/build-network.ts",
    "packages/waffle/tooling/network-translator.ts",
    "packages/waffle/tooling/network-translator/package.json",
    "packages/waffle/tooling/network-translator/bun.lock",
    "packages/waffle/tooling/network-growth.ts",
    "packages/waffle/tooling/check-network-rust.ts",
    "packages/waffle/build.ts",
    "packages/waffle/prepare.ts",
    "packages/waffle/browser/net/module.ts",
    "packages/waffle/tests/network-module.test.ts",
    "packages/waffle/tests/network-module-host.test.ts",
    "packages/waffle/tests/network-wire.test.ts",
    "packages/waffle/tests/network-lazy.test.ts",
    "packages/waffle/tests/packaging.test.ts",
    "packages/waffle/tests/git-install.test.ts",
    "packages/waffle/tests/node-exports.test.ts",
    "packages/waffle/tests/runtime-size.test.ts",
  ])
    expect(selected("network", path), path).toBe(true)
  for (const path of ["docs/network.md", "site/src/pages/index.astro", "site/bun.lock"])
    expect(selected("network", path), path).toBe(false)

  const artifactSteps = Array.isArray(sharedArtifacts.steps)
    ? sharedArtifacts.steps.map(record)
    : []
  const producer = artifactSteps.find((step) => step.id === "network-artifact")
  expect(producer?.uses).toBe("actions/cache@v4")
  expect(record(producer?.with)["restore-keys"]).toBeUndefined()
  const key = String(record(producer?.with).key)
  expect(key).toContain("network-wasm-v2-")
  expect(key).toContain("tooling/network-translator/**")
  expect(key).toContain("tooling/network-growth.ts")
  for (const artifact of [
    "network.sha256",
    "network.buffer.js",
    "network.buffer.sha256",
    "network.growth.json",
  ])
    expect(String(record(producer?.with).path)).toContain(artifact)
  expect(
    artifactSteps.filter((step) =>
      stringField(step.run).includes("bun run --cwd packages/waffle build:network"),
    ),
  ).toHaveLength(1)
  const networkUpload = artifactSteps.find(
    (step) =>
      step.uses === "actions/upload-artifact@v4" &&
      record(step.with).name === "waffle-network-artifact",
  )
  expect(networkUpload).toBeDefined()
  expect(record(networkUpload?.with).path).toBe(record(producer?.with).path)
  // Parallel consumers download the shared network artifact and never compile build:network.
  for (const [label, steps] of [
    ["core", coreSteps],
    ["programs", programsSteps],
    ["browser-parallel", browserParallelSteps],
    ["browser-webkit", browserWebkitSteps],
    ["relay-server", serverSteps],
  ] as const) {
    const installed = steps.find((step) => step.id === "network-artifact")
    expect(installed?.uses, label).toBe("actions/download-artifact@v4")
    expect(record(installed?.with), label).toEqual({
      name: "waffle-network-artifact",
      path: "packages/waffle/browser/net",
    })
    expect(
      steps.filter((step) =>
        stringField(step.run).includes("bun run --cwd packages/waffle build:network"),
      ),
      label,
    ).toHaveLength(0)
  }

  const rustTest = coreSteps.find(
    (step) => step.name === "Rust native, state and actual WASM tests",
  )
  expect(String(rustTest?.run)).toContain("bun tooling/check-network-rust.ts")
  expect(String(rustTest?.run)).toContain(
    "cargo test --release -p waffle-tcp --features module-tests --locked",
  )
  expect(record(rustTest?.env).WAFFLE_TCP_MODULE).toContain("network.wasm")
  expect(coreSteps.some((step) => stringField(step.run).includes("network-source-smoke.ts"))).toBe(
    true,
  )
})

test("a preparation-only change selects exactly the same families as the native step", () => {
  const preparation = "tools/program-preparation.ts"
  const native = "tools/program-wafflify.ts"
  const families = [
    "coreutils",
    "checksums",
    "sed",
    "findutils",
    "search",
    "diffutils",
    "jq",
    "awk",
    "tar",
    "git_wasi",
    "python_browser",
  ]
  for (const family of families) {
    expect(selected(family, native), family).toBe(true)
    expect(selected(family, preparation), family).toBe(true)
  }
  // The import reader also belongs to both drivers. Do not select unrelated jobs.
  for (const filter of Object.keys(filters))
    expect(selected(filter, preparation), filter).toBe(
      selected(filter, "tools/wasm-function-imports.ts"),
    )
})

test("wafflify checks both targets and compares the shared module with the native CLI", () => {
  for (const path of [
    "crates/wafflify/src/lib.rs",
    "crates/wafflify/tests/admit.rs",
    "crates/wafflify-cli/src/main.rs",
    "crates/wafflify-wasm/src/lib.rs",
    "crates/wafflify-wasm/Cargo.toml",
    ".github/actions/wafflify-wasm/action.yml",
    ".github/workflows/release.yml",
    "packages/waffle/prepare.ts",
    "packages/waffle/tests/wafflify.test.ts",
    "tools/wafflify-wasm.test.ts",
    "tools/program-wafflify.ts",
    "crates/Cargo.toml",
    "crates/Cargo.lock",
    "rust-toolchain.toml",
    // The CLI's prepared test runs the runtime's prepared load path.
    "packages/waffle/tests/fixtures/prepared-check.ts",
    "packages/waffle/memory/declarations.ts",
  ])
    expect(selected("wafflify", path), path).toBe(true)
  const producer = importClosure(["packages/waffle/scripts/build-wafflify.ts"])
  for (const path of producer) expect(selected("wafflify", path), path).toBe(true)
  const parity = importClosure(["tools/wafflify-wasm.test.ts"])
  for (const path of parity.filter((path) => path.startsWith("packages/waffle/tests/")))
    expect(selected("wafflify", path), path).toBe(true)
  // The corresponding-source archive carries every member of the preparation workspace.
  for (const filter of Object.keys(filters)) {
    if (!selected(filter, "crates/wafflify-cli/src/main.rs")) continue
    expect(selected(filter, "crates/wafflify-wasm/src/lib.rs"), filter).toBe(true)
  }
  // The differential test runs the TypeScript rewriter the interrupt pass ports: the oracle and
  // every module it imports, directly or not.
  const oracle = importClosure(["packages/waffle/tests/fixtures/interrupt-oracle.ts"])
  expect(oracle).toContain("packages/waffle/interrupt/rewriter-internal.ts")
  for (const path of oracle) expect(selected("wafflify", path), path).toBe(true)
  // The prepared check's loader, receipt, function map and symbol code. The memory ledger and
  // errno plumbing it also imports are covered by the runtime's own prepared tests.
  const prepared = importClosure(["packages/waffle/tests/fixtures/prepared-check.ts"])
  const interrupt = prepared.filter((path) => path.startsWith("packages/waffle/interrupt/"))
  expect(interrupt.length).toBeGreaterThan(4)
  for (const path of interrupt) expect(selected("wafflify", path), path).toBe(true)
  // The tool is its own Cargo workspace, so the program workspace's manifests don't select it.
  for (const path of [
    "docs/concepts.md",
    "packages/waffle/proc/index.ts",
    "Cargo.toml",
    "Cargo.lock",
  ])
    expect(selected("wafflify", path), path).toBe(false)
  const toolchain = wafflifySteps.find((step) => step.uses === "dtolnay/rust-toolchain@stable")
  expect(record(toolchain?.with).targets).toBe("wasm32-unknown-unknown")
  const bun = wafflifySteps.find((step) => step.uses === "./.github/actions/setup-tools")
  expect(wafflifySteps.indexOf(record(bun))).toBeLessThan(
    wafflifySteps.findIndex((step) => stringField(step.run).includes("cargo test")),
  )
  const cargoStep = wafflifySteps.find((step) => stringField(step.run).includes("cargo test"))
  expect(cargoStep?.["working-directory"]).toBe("crates")
  const commands = wafflifySteps.map((step) => stringField(step.run)).join("\n")
  for (const command of [
    "cargo fmt --all -- --check",
    "cargo clippy --locked -p wafflify -p wafflify-cli --all-targets -- -D warnings",
    "cargo test --locked -p wafflify -p wafflify-cli",
    "cargo clippy --locked -p wafflify -p wafflify-wasm --target wasm32-unknown-unknown -- -D warnings",
  ])
    expect(commands).toContain(command)
  expect(commands).not.toMatch(/cargo (?:rustc|build)\b/)
  const parityCommand =
    'WAFFLIFY_EXECUTABLE="$PWD/crates/target/debug/wafflify" bun test tools/wafflify-wasm.test.ts'
  expect(commands.indexOf(parityCommand)).toBeGreaterThan(commands.indexOf("cargo test"))
  // The runtime consumers do not build Wafflify Wasm.
  for (const [label, steps] of [
    ["core", coreSteps],
    ["programs", programsSteps],
    ["browser-parallel", browserParallelSteps],
    ["browser-webkit", browserWebkitSteps],
    ["relay-server", serverSteps],
  ] as const)
    for (const step of steps) expect(stringField(step.run), label).not.toContain("-p wafflify")
})

test("programs, program leaves and oracles preserve path selection and ordering", async () => {
  for (const path of [
    "package.json",
    "bun.lock",
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    "tools/source-contract-test.ts",
    "tools/test-family-build-routes.ts",
    "tools/program-family-manifest.test.ts",
    "tools/family-acceptance.ts",
    "tools/program-package.ts",
    "tools/prepare-program-source-archive-tests.ts",
    ".github/actions/program-source-archive-fixtures/action.yml",
    "packages/diffutils/sources.lock.json",
    "scripts/program-release.ts",
    "scripts/program-release.test.ts",
    "scripts/program-rebind.test.ts",
    "scripts/program-registry.ts",
    "scripts/program-registry-consumer.ts",
    "scripts/program-registry.test.ts",
    "scripts/publish-program-registry.ts",
    "scripts/tsconfig.json",
    "packages/waffle/programs/index.ts",
    "packages/coreutils/package-artifacts.json",
    "packages/python/src/launcher.ts",
  ])
    expect(selected("programs", path), path).toBe(true)
  for (const path of ["docs/development.md", "site/src/pages/index.astro", "site/bun.lock"])
    expect(selected("programs", path), path).toBe(false)

  const optimizer = programsSteps.findIndex(
    (step) => step.uses === "./.github/actions/program-optimizer",
  )
  const sdk = programsSteps.findIndex((step) => step.id === "sdk")
  const archiveFixtures = programsSteps.findIndex(
    (step) => step.uses === "./.github/actions/program-source-archive-fixtures",
  )
  const archiveTests = programsSteps.findIndex((step) =>
    String(step.run).includes("bun run programs:tools"),
  )
  expect(programsSteps[archiveFixtures]?.if).toBe("needs.artifacts.outputs.programs == 'true'")
  expect(archiveTests).toBeGreaterThan(archiveFixtures)
  const fetchCargo = programsSteps.findIndex(
    (step) =>
      typeof step.run === "string" && step.run.split(/\r?\n/).includes("cargo fetch --locked"),
  )
  expect(optimizer).toBeGreaterThanOrEqual(0)
  expect(sdk).toBeGreaterThanOrEqual(0)
  expect(fetchCargo).toBeGreaterThan(optimizer)
  for (const command of [
    "bun run programs:tools",
    "bun run --cwd packages/awk prepare:package",
    "bun run --cwd packages/diffutils prepare:package",
    "bun run --cwd packages/jq prepare:package",
    "bun run --cwd packages/findutils build:find",
    "bun run --cwd packages/findutils build:xargs",
    "bun run --cwd packages/coreutils build:echo",
    "bun run --cwd packages/coreutils build:utilities",
    "bun run --cwd packages/coreutils build:clear",
    "bun run --cwd packages/coreutils build:checksums",
    "bun run --cwd packages/coreutils build:remaining",
  ]) {
    const index = programsSteps.findIndex((step) => stringField(step.run).includes(command))
    expect(index, command).toBeGreaterThan(optimizer)
  }
  for (const filter of [
    "programs",
    "coreutils",
    "sed",
    "findutils",
    "jq",
    "diffutils",
    "awk",
    "tar",
    "git_wasi",
    "checksums",
  ]) {
    expect(selected(filter, "tools/program-optimize.ts"), filter).toBe(true)
    expect(selected(filter, "tools/program-derivation.ts"), filter).toBe(true)
    expect(selected(filter, ".github/actions/program-optimizer/action.yml"), filter).toBe(true)
  }

  // Verify specific leaf contracts: diffutils, jq, awk, tar, gh, procps, curl, checksums
  const diffutilsOracle = programsSteps.findIndex(
    (step) => step.run === "bun run --cwd packages/diffutils native-oracle",
  )
  const diffutilsBuild = programsSteps.findIndex((step) => step.name === "Build and test diffutils")
  expect(diffutilsOracle).toBeGreaterThan(0)
  expect(diffutilsBuild).toBeGreaterThan(diffutilsOracle)
  expect(record(programsSteps[diffutilsBuild]?.env).GNU_DIFF).toBe(
    "${{ github.workspace }}/.build/diffutils-native-oracle/diff",
  )

  const jqStep = programsSteps.find(
    (step) => step.name === "Verify pinned jq native oracle and run jq checks",
  )
  expect(String(jqStep?.run)).toContain('test "$(command -v jq)" = "$JQ_NATIVE_DIR/jq"')
  expect(String(jqStep?.run)).toContain('test "$(jq --version)" = "jq-1.8.2"')
  expect(String(jqStep?.run)).toContain("bun run --cwd packages/jq test:upstream")
  expect(String(jqStep?.run)).toContain("bun run --cwd packages/jq pack")
  expect(String(jqStep?.run)).not.toContain("apt-get")

  const awkStep = programsSteps.find((step) => step.name === "Build and qualify only awk")
  expect(record(awkStep?.env).AWK_SCRATCH_ROOT).toBe("${{ runner.temp }}")
  expect(String(awkStep?.run)).toContain("bun run --cwd packages/awk test:oracle")
  expect(String(awkStep?.run)).toContain("bun run --cwd packages/awk test:wasi")

  const tarScratch = programsSteps.findIndex(
    (step) => step.name === "Set run-owned tar scratch root",
  )
  const tarBuild = programsSteps.findIndex((step) => step.name === "Build and verify tar")
  expect(tarScratch).toBeGreaterThan(0)
  expect(tarBuild).toBeGreaterThan(tarScratch)
  expect(String(programsSteps[tarScratch]?.run)).toContain("TAR_SCRATCH_ROOT=%s")

  const procpsLint = programsSteps.find((step) => step.name === "Lint procps")
  const procpsFmt = programsSteps.find((step) => step.name === "Check procps formatting")
  expect(procpsLint?.["working-directory"]).toBe("packages/procps")
  expect(procpsFmt?.["working-directory"]).toBe("packages/procps")

  const curlProvision = programsSteps.findIndex(
    (step) => step.run === "bun packages/curl/scripts/native-oracle.ts provision",
  )
  const curlRun = programsSteps.findIndex((step) => step.run === "bun run programs:curl")
  expect(curlProvision).toBeGreaterThan(0)
  expect(curlRun).toBeGreaterThan(curlProvision)

  const findSuite = programsSteps.find((step) => step.name === "Run find WASI suite")
  const xargsSuite = programsSteps.find((step) => step.name === "Run findutils xargs WASI suite")
  expect(String(findSuite?.run)).toContain("bun run --cwd packages/findutils test:find:wasi")
  for (const suite of [findSuite, xargsSuite]) {
    expect(suite?.if).toBe("needs.artifacts.outputs.findutils == 'true'")
    expect(record(suite?.env).WASI_SDK_PATH).toBe("${{ runner.temp }}/wasi-sdk-34.0-x86_64-linux")
    expect(record(suite?.env).WASI_LIBC_SCRATCH_ROOT).toBe("${{ runner.temp }}")
  }

  const rustCache = programsSteps.find((step) => step.id === "shared-rust-cache")
  expect(String(record(rustCache?.with).key)).toContain("p1-true-thr-false-v1-")
  const browserRustCache = browserWebkitSteps.find((step) => step.id === "browser-rust-cache")
  expect(String(record(browserRustCache?.with).key)).toContain("p1-false-thr-true-v1-")
  const parallelRustCache = browserParallelSteps.find((step) => step.id === "browser-rust-cache")
  expect(parallelRustCache?.uses).toBe("actions/cache/restore@v4")
  expect(record(parallelRustCache?.with).key).toBe(record(browserRustCache?.with).key)

  const echoArtifact = artifactStep(programsSteps, ".build/echo-artifact")
  expect(echoArtifact.if).toBe("needs.artifacts.outputs.coreutils == 'true'")
  expect(record(echoArtifact.with).name).toBe(
    "echo-process-${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}",
  )
  expect(record(echoArtifact.with)["if-no-files-found"]).toBe("error")

  const checksumOracle = programsSteps.findIndex(
    (step) =>
      step.run === "node packages/coreutils/scripts/build-native-checksum-oracle.ts --verify-only",
  )
  const checksumBuild = programsSteps.findIndex(
    (step) => step.run === "bun run --cwd packages/coreutils build:checksums",
  )
  const checksumReadback = programsSteps.findIndex(
    (step) => step.name === "Read back the exact admitted checksum guests",
  )
  const checksumTest = programsSteps.findIndex(
    (step) => step.run === "bun run --cwd packages/coreutils test:checksums:wasi",
  )
  expect(checksumBuild).toBeGreaterThan(fetchCargo)
  expect(checksumBuild).toBeGreaterThan(checksumOracle)
  expect(checksumReadback).toBeGreaterThan(checksumBuild)
  expect(checksumTest).toBeGreaterThan(checksumReadback)

  const matrix = await Bun.file(new URL("../scripts/test-browser.ts", import.meta.url)).text()
  expect(matrix.match(/"tests\/network-browser-runner.ts"/g)).toHaveLength(2)
  expect(matrix).toContain('engines: ["--page-controls", "chromium"]')
})

test("Programs restores only Bun timing data and keeps all shared tool tests selected", () => {
  const timingFile = ".build/program-tool-timings.json"
  const cache = programsSteps.findIndex((step) => step.id === "program-tool-timings")
  const tests = programsSteps.findIndex((step) => step.name === "Run shared program tool tests")
  expect(cache).toBeGreaterThan(0)
  expect(cache).toBeLessThan(tests)
  expect(programsSteps[cache]?.uses).toBe("actions/cache@v4")
  expect(programsSteps[cache]?.if).toBe("needs.artifacts.outputs.programs == 'true'")
  expect(programsSteps[tests]?.if).toBe(programsSteps[cache]?.if)
  expect(record(programsSteps[cache]?.with).path).toBe(timingFile)
  expect(programsSteps[tests]?.run).toBe(
    `bun run programs:tools -- --timings=${timingFile} --update-timings scripts/program-release.test.ts scripts/program-registry.test.ts scripts/program-rebind.test.ts scripts/host-interface.test.ts scripts/publish-programs-npm.test.ts scripts/npm-release-archive.test.ts`,
  )
})

test("git-wasi selects WASI SDK, patched libc, optimizer, and runs artifact-checked native oracle in PR CI", () => {
  const gitWasiScratch = programsSteps.findIndex(
    (step) => step.name === "Set run-owned git-wasi scratch root",
  )
  const gitWasiVerify = programsSteps.findIndex((step) => step.name === "Build and verify git-wasi")
  expect(gitWasiScratch).toBeGreaterThan(0)
  expect(gitWasiVerify).toBeGreaterThan(gitWasiScratch)
  expect(String(programsSteps[gitWasiScratch]?.run)).toContain("GIT_WASI_SCRATCH_ROOT=%s")
  expect(String(programsSteps[gitWasiVerify]?.run)).toContain(
    "GIT_WASI_CHECK_ARTIFACTS=1 node --test packages/git-wasi/tests/source.test.ts",
  )
  expect(String(programsSteps[gitWasiVerify]?.run)).toContain(
    "node tools/program-package.ts pack packages/git-wasi",
  )
  const gitTests = ["tests/git-foreground-wasi.test.ts", "tests/git-local-wasi.test.ts"]
  const gitTestPaths = gitTests.map((file) => `packages/git-wasi/${file}`)
  for (const path of gitTestPaths) expect(existsSync(join(repoRoot, path)), path).toBe(true)
  expect(String(programsSteps[gitWasiVerify]?.run).trim().split("\n").at(-1)).toBe(
    `GIT_WASI_CHECK_ARTIFACTS=1 bun test --parallel=2 ${gitTestPaths.join(" ")}`,
  )
  const gitPackage = JSON.parse(
    readFileSync(join(repoRoot, "packages/git-wasi/package.json"), "utf8"),
  )
  expect(gitPackage.scripts["test:wasi"]).toBe(`bun test --parallel=2 ${gitTests.join(" ")}`)
  const gitWasiPaths = gitTestPaths.concat([
    "packages/git-wasi/src/index.ts",
    "packages/git-wasi/scripts/build-git-wasi.ts",
    "packages/git-wasi/tests/harness.ts",
    "packages/git-wasi/tests/fixtures/hook.c",
  ])
  for (const path of gitWasiPaths) {
    const filterEnv: Record<string, string> = {}
    for (const key of Object.keys(filters)) {
      filterEnv[`P_${key.toUpperCase()}`] = String(selected(key, path))
    }
    const resolved = runCentralSelect(filterEnv)
    expect(resolved.any_program, path).toBe("true")
    expect(resolved.git_wasi, path).toBe("true")
    expect(resolved.need_wasi_sdk, path).toBe("true")
    expect(resolved.need_wasi_libc, path).toBe("true")
    expect(resolved.need_optimizer, path).toBe("true")
    expect(resolved.programs, path).toBe("false")
    expect(resolved.need_rust_wasip1, path).toBe("false")
  }
  for (const path of [
    "packages/waffle/proc/abi.ts",
    "tools/program-fork-verifier.ts",
    "tools/wasi-command-startup-inventory.ts",
  ]) {
    expect(selected("git_wasi", path), path).toBe(true)
  }
  expect(selected("git_wasi", "packages/tar/src/index.ts")).toBe(false)
  const rootScripts = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).scripts
  expect(rootScripts["programs:source"]).not.toContain("packages/git-wasi")
  expect(rootScripts["programs:git-wasi"]).toEndWith(
    "GIT_WASI_CHECK_ARTIFACTS=1 bun run --cwd packages/git-wasi test:wasi",
  )
})

test("leaf filters stay isolated from unrelated packages", () => {
  expect(selected("gh", "packages/gh/src/program.ts")).toBe(true)
  for (const name of ["programs", "coreutils", "findutils", "network", "browser", "libc"])
    expect(selected(name, "packages/gh/src/program.ts"), name).toBe(false)
  expect(selected("procps", "packages/procps/src/index.ts")).toBe(true)
  // procps lint and formatting read the root standards.json.
  expect(selected("procps", "standards.json")).toBe(true)
  for (const name of [
    "programs",
    "coreutils",
    "findutils",
    "network",
    "browser",
    "libc",
    "jq",
    "diffutils",
  ])
    expect(selected(name, "packages/procps/src/index.ts"), name).toBe(false)
  expect(selected("curl", "packages/curl/src/index.ts")).toBe(true)
  // curl's tests compile against runtime internals, so a runtime source change typechecks them.
  expect(selected("curl", "packages/waffle/proc/worker-client.ts")).toBe(true)
  // It resolves the runtime through its manifest, and its pack step checks the host interface.
  expect(selected("curl", "packages/waffle/package.json")).toBe(true)
  expect(selected("curl", "tools/waffle-family-metadata.ts")).toBe(true)
  expect(selected("awk", "packages/awk/scripts/build-awk.ts")).toBe(true)
  expect(selected("awk", "packages/jq/src/index.ts")).toBe(false)
  expect(selected("jq", "packages/jq/scripts/build-jq.ts")).toBe(true)
  expect(selected("jq", "tools/program-wasi-command.ts")).toBe(true)
  expect(selected("jq", "tools/wasi-command-startup-inventory.ts")).toBe(true)
  expect(selected("jq", "rust-toolchain.toml")).toBe(false)
  expect(selected("jq", "packages/coreutils/src/lib.rs")).toBe(false)
  expect(selected("diffutils", "packages/diffutils/src/index.ts")).toBe(true)
  expect(selected("diffutils", "packages/grep/src/index.ts")).toBe(false)
  // The pack check reads the shared wasi-libc notice, so every family that packs selects it.
  for (const group of [
    "coreutils",
    "sed",
    "findutils",
    "search",
    "diffutils",
    "jq",
    "awk",
    "tar",
    "git_wasi",
  ])
    for (const path of ["tools/program-notices.ts", "tools/licenses/wasi-libc/LICENSE.txt"])
      expect(selected(group, path), `${group} ${path}`).toBe(true)
  // JavaScript-only families read the packer code but never the wasi-libc notice data.
  for (const group of ["gh", "curl"]) {
    expect(selected(group, "tools/program-package.ts"), group).toBe(true)
    expect(selected(group, "tools/licenses/wasi-libc/LICENSE.txt"), group).toBe(false)
  }
  expect(selected("checksums", "packages/coreutils/crates/checksums/src/bin/sha256sum.rs")).toBe(
    true,
  )
  expect(selected("checksums", "packages/coreutils/crates/date/src/main.rs")).toBe(false)
  for (const path of [
    "browser/worker.ts",
    "browser/worker/memory.ts",
    "browser/worker/stdio.ts",
    "browser/worker/process-bindings.ts",
  ])
    expect(selected("checksums", `packages/waffle/${path}`), path).toBe(true)
})

test("staged family indexes and prepared receipts are checked whenever their inputs change", () => {
  // Both tests load @waffle-os/base, which imports the five families the base filters stage, so
  // they run with the family acceptance, which builds all four.
  const indexTests = programsSteps.find(
    (step) => step.name === "Run the base family index tests against the staged families",
  )
  expect(indexTests?.if).toBe("needs.artifacts.outputs.family_acceptance == 'true'")
  const inputs = [
    "tools/program-family-manifest.test.ts",
    "tools/family-metadata.test.ts",
    "packages/base/package.json",
  ].concat(
    ["coreutils", "findutils", "grep", "ripgrep", "sed"].map(
      (name) => `packages/${name}/src/index.ts`,
    ),
  )
  for (const path of inputs) expect(selected("family_acceptance", path), path).toBe(true)

  // Every filter that stages a family in this job checks that family's generated receipts.
  const receipts = programsSteps.find(
    (step) => step.name === "Check the generated prepared receipts against the runtime type",
  )
  const staging = [
    "coreutils",
    "checksums",
    "findutils",
    "search",
    "sed",
    "awk",
    "diffutils",
    "jq",
    "tar",
    "git_wasi",
    "xargs_or_echo",
  ]
  expect(receipts?.if).toBe(
    staging.map((name) => `needs.artifacts.outputs.${name} == 'true'`).join(" || "),
  )
  expect(String(receipts?.run)).toBe("bun run programs:check-prepared")
  const python = browserWebkitSteps.find(
    (step) => step.name === "Run Python's unit and metadata tests against its assets",
  )
  expect(String(python?.run)).toContain("bun run programs:check-prepared")
  for (const path of ["tools/tsconfig.programs.json", "tools/tsconfig.prepared.json"])
    expect(selected("python_browser", path), path).toBe(true)
})

/** Package scripts that start BrowserRunnerLifecycle runners, keyed by package directory. */
const lifecycleSuites: Readonly<Record<string, readonly string[]>> = {
  ".": ["test:browser", "programs:browser"],
  "packages/waffle": ["test:browser"],
}
const pthreadRunner = "packages/waffle/tests/pthread-conformance/runner.ts"

/**
 * Directly launched runners that take their scratch from a variable of their own. Every other
 * runner needs STORAGE_SCRATCH_ROOT. An import closure cannot decide this: shared helpers such as
 * tests/isolated-page-runner.ts import the lifecycle and pass it their own root, so nearly every
 * runner's closure reaches it.
 */
const ownScratchRoots: Readonly<Record<string, string>> = {
  [pthreadRunner]: "PROCESS_SCRATCH_ROOT",
  "packages/waffle/tests/c-threads-runtime-browser-runner.ts": "PROCESS_SCRATCH_ROOT",
  "packages/waffle/tests/dns-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
  "packages/waffle/tests/fork-libc-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
  "packages/waffle/tests/libc-fixture-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
  "packages/waffle/tests/signal-libc-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
  "packages/waffle/tests/udp-egress-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
  "packages/waffle/tests/udp-relay-browser-runner.ts": "WASI_LIBC_SCRATCH_ROOT",
}
const RUNNER_ENTRY = /(?:-browser-runner|\/family-browser)\.ts$/

/** One `bun` invocation in a step: the directory it runs in and the script or file it starts. */
interface BunLaunch {
  readonly cwd: string
  readonly script?: string
  readonly file?: string
}

/** A directory relative to the repository root, without a trailing separator. */
function directoryUnder(base: string, path: string): string {
  return join(base, path).replace(/(?<=.)\/+$/, "")
}

/**
 * The first operand after any `--cwd` and `run` is the file or package script `bun` starts.
 * Bun's own subcommands (`install`, `test`, `x`) read as scripts no suite is named after.
 */
function bunLaunch(args: readonly string[], workingDirectory: string): BunLaunch {
  let cwd = workingDirectory
  let run = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--cwd") cwd = directoryUnder(workingDirectory, args[++index] ?? "")
    else if (arg.startsWith("--cwd="))
      cwd = directoryUnder(workingDirectory, arg.slice("--cwd=".length))
    else if (arg === "run" && !run) run = true
    else if (!arg.startsWith("-") && arg.endsWith(".ts")) return { cwd, file: arg }
    else if (!arg.startsWith("-")) return { cwd, script: arg }
  }
  return { cwd }
}

/**
 * Every `bun` invocation in a step's script, one per command, with its working directory.
 * Backslash line continuations are joined first. A command held in a shell variable, or
 * started by a script the step calls, is not followed.
 */
function bunLaunches(step: Readonly<Record<string, unknown>>): BunLaunch[] {
  const workingDirectory = directoryUnder(".", stringField(step["working-directory"]))
  const run = stringField(step.run).replaceAll(/\\\n/g, " ")
  return Array.from(run.matchAll(/\bbun((?:[ \t]+[^\s|;&]+)+)/g), (match) =>
    bunLaunch(match[1]!.trim().split(/[ \t]+/), workingDirectory),
  )
}

/** The variable a launch's browser scratch comes from, or undefined when it starts no runner. */
function scratchVariable(launch: BunLaunch): string | undefined {
  if (launch.file !== undefined) {
    const path = join(launch.cwd, launch.file)
    if (Object.hasOwn(ownScratchRoots, path)) return ownScratchRoots[path]
    return RUNNER_ENTRY.test(`/${path}`) ? "STORAGE_SCRATCH_ROOT" : undefined
  }
  const suites = lifecycleSuites[launch.cwd] ?? []
  return launch.script !== undefined && suites.includes(launch.script)
    ? "STORAGE_SCRATCH_ROOT"
    : undefined
}

/** The scratch variables a step's browser runners read. */
function scratchVariables(step: Readonly<Record<string, unknown>>): string[] {
  return bunLaunches(step).flatMap((launch) => scratchVariable(launch) ?? [])
}

function workflowSteps() {
  return Object.values(jobs).flatMap((job) => {
    const jobSteps = record(job).steps
    return Array.isArray(jobSteps) ? jobSteps.map(record) : []
  })
}

test("the pthread matrix selects the browser job for the native and Wasm fixture inputs", () => {
  const sources = [
    "packages/waffle/tests/pthread-conformance/fixture.h",
    "packages/waffle/tests/pthread-conformance/sync.c",
    "packages/waffle/tests/pthread-conformance/io.c",
    "packages/waffle/tests/pthread-conformance/process.c",
    "packages/waffle/tests/fixtures/libc-fixture.h",
    "packages/waffle/scripts/build-wasi-libc.sh",
    "packages/waffle/scripts/wasi-libc.json",
  ]
  const imports = importClosure([pthreadRunner], { dynamic: false })
  expect(imports).toContain("packages/waffle/tests/pthread-conformance/page.ts")
  expect(imports).toContain("packages/waffle/scripts/fixture-sysroot.ts")
  for (const path of sources.concat(imports)) expect(selected("browser", path), path).toBe(true)
})

test("the pthread matrix runs once in browser-webkit with its installed SDK and engines", () => {
  const runs = workflowSteps().filter((step) =>
    bunLaunches(step).some(({ cwd, file }) => file && join(cwd, file) === pthreadRunner),
  )
  expect(runs).toHaveLength(1)
  const step = runs[0]!
  expect(step.run).toBe(`bun ${pthreadRunner}`)
  expect(step.if).toBe("needs.artifacts.outputs.browser == 'true'")
  expect(scratchVariables(step)).toEqual(["PROCESS_SCRATCH_ROOT"])
  const index = browserWebkitSteps.indexOf(step)
  expect(index).toBeGreaterThan(0)
  const before = browserWebkitSteps.slice(0, index)
  const sdk = before.find((item) => item.id === "sdk")
  expect(record(sdk?.with).path).toBe("${{ runner.temp }}/wasi-sdk-34.0-x86_64-linux")
  expect(record(step.env).WASI_SDK_PATH).toBe(record(sdk?.with).path)
  expect(before.some((item) => item.name === "Install pinned wasi-sdk 34")).toBe(true)
  const install = before.find((item) => item.uses === "./.github/actions/playwright-browsers")
  expect(record(install?.with).browsers).toBe("chromium firefox webkit")
})

test("browser suite steps keep their scratch under the runner's temp directory", () => {
  // String-based: the suites spawn their runners by path, so no import graph names them.
  for (const [directory, scripts] of Object.entries(lifecycleSuites)) {
    const manifest = JSON.parse(readFileSync(join(repoRoot, directory, "package.json"), "utf8"))
    for (const script of scripts)
      expect(record(record(manifest).scripts)[script], `${directory} ${script}`).toBeDefined()
  }
  for (const path of Object.keys(ownScratchRoots))
    expect(existsSync(join(repoRoot, path)), path).toBe(true)
  const steps = workflowSteps()
  const storage = steps.filter((step) => scratchVariables(step).includes("STORAGE_SCRATCH_ROOT"))
  expect(storage.length).toBeGreaterThanOrEqual(3)
  for (const step of steps)
    for (const variable of scratchVariables(step))
      expect(record(step.env)[variable], `${String(step.name)} ${variable}`).toBe(
        "${{ runner.temp }}",
      )
  const reads = (run: string, workingDirectory?: string) =>
    scratchVariables({ run, "working-directory": workingDirectory })
  for (const run of [
    "bun run test:browser 2>&1 | tee protocol.log",
    "bun run --cwd packages/waffle test:browser",
    "bun run --cwd=packages/waffle test:browser",
    "bun --cwd packages/waffle run test:browser",
    "bun run programs:browser",
    "bun tools/family-browser.ts",
    "bun packages/waffle/tests/notification-fairness-browser-runner.ts chromium",
    "bun packages/waffle/tests/gpu-async-browser-runner.ts chromium",
  ])
    expect(reads(run), run).toEqual(["STORAGE_SCRATCH_ROOT"])
  expect(reads("bun run test:browser", "packages/waffle")).toEqual(["STORAGE_SCRATCH_ROOT"])
  expect(reads("bun tests/tty-browser-runner.ts", "packages/waffle")).toEqual([
    "STORAGE_SCRATCH_ROOT",
  ])
  expect(reads("bun packages/waffle/tests/c-threads-runtime-browser-runner.ts")).toEqual([
    "PROCESS_SCRATCH_ROOT",
  ])
  expect(reads("bun packages/waffle/tests/dns-browser-runner.ts chromium")).toEqual([
    "WASI_LIBC_SCRATCH_ROOT",
  ])
  // Trailing separators, line continuations and Bun's script shorthand.
  expect(reads("bun run --cwd packages/waffle/ test:browser")).toEqual(["STORAGE_SCRATCH_ROOT"])
  expect(reads("bun run test:browser", "packages/waffle/")).toEqual(["STORAGE_SCRATCH_ROOT"])
  expect(reads("bun run \\\n  test:browser")).toEqual(["STORAGE_SCRATCH_ROOT"])
  expect(reads("bun test:browser")).toEqual(["STORAGE_SCRATCH_ROOT"])
  // Python's browser gates run their own Playwright pages.
  expect(reads("bun run --cwd packages/python test:browser -- chromium")).toEqual([])
  expect(reads("bun run test:browser -- chromium", "packages/python")).toEqual([])
  expect(reads("bun install --frozen-lockfile && bun test tests/vfs.test.ts")).toEqual([])
})

test("family acceptance and the packed workload run in Chromium after the packed run", () => {
  // The family acceptance check below locks its gate and its files' selection.
  const resolved = "steps.family-playwright-cache.outcome == 'success'"
  const packIndex = programsSteps.findIndex((step) => step.name === "Pack and qualify coreutils")
  const keyIndex = programsSteps.findIndex((step) => step.id === "family-playwright-cache")
  const restoreIndex = programsSteps.findIndex(
    (step) =>
      step.uses === "actions/cache/restore@v4" &&
      record(step.with).path === "~/.cache/ms-playwright",
  )
  const installIndex = programsSteps.findIndex(
    (step) => step.uses === "./.github/actions/playwright-browsers",
  )
  const runIndex = programsSteps.findIndex((step) => step.run === "bun run programs:browser")

  // The restored browser cache lands after every package test in the job, the packed run included.
  const packedIndex = programsSteps.findIndex(
    (step) => step.name === "Run the family acceptance against the packed tarballs",
  )
  expect(keyIndex).toBeGreaterThan(packIndex)
  expect(keyIndex).toBeGreaterThan(packedIndex)
  expect(packIndex).toBeGreaterThan(0)
  expect(programsSteps[keyIndex]?.if).toBe("needs.artifacts.outputs.family_acceptance == 'true'")
  expect(restoreIndex).toBeGreaterThan(keyIndex)
  // The browser jobs' cache key, so the Chromium download is shared.
  // Every copy of the cache-key script matches, so each restore finds the browser jobs' cache.
  const keyScripts = [
    browserParallelSteps.find((step) => step.id === "playwright-cache"),
    browserWebkitSteps.find((step) => step.id === "playwright-cache"),
    coreSteps.find((step) => step.id === "site-playwright-cache"),
  ]
  for (const step of keyScripts) expect(programsSteps[keyIndex]?.run).toBe(step?.run)
  expect(record(programsSteps[restoreIndex]?.with).key).toBe(
    "${{ steps.family-playwright-cache.outputs.key }}",
  )
  expect(installIndex).toBeGreaterThan(restoreIndex)
  expect(record(programsSteps[installIndex]?.with).browsers).toBe("chromium")
  expect(runIndex).toBeGreaterThan(installIndex)
  // The packed workload runs the installed tarballs on a page, in the same Chromium.
  const workloadIndex = programsSteps.findIndex(
    (step) => step.run === "bun run programs:packed --workload chromium",
  )
  expect(workloadIndex).toBeGreaterThan(installIndex)
  expect(record(programsSteps[workloadIndex]?.env)).toEqual({
    STORAGE_SCRATCH_ROOT: "${{ runner.temp }}",
    PROGRAM_CONSUMER_SCRATCH: "${{ runner.temp }}",
  })
  for (const index of [restoreIndex, installIndex, runIndex, workloadIndex])
    expect(programsSteps[index]?.if, String(programsSteps[index]?.name)).toBe(resolved)
  // One job runs them; the browser jobs do not build the program families.
  for (const steps of [coreSteps, browserParallelSteps, browserWebkitSteps])
    for (const script of ["programs:browser", "programs:packed"])
      expect(
        steps.some((step) => stringField(step.run).includes(script)),
        script,
      ).toBe(false)
})

const baseFamilies = ["coreutils", "findutils", "search", "sed"] as const
/**
 * Entry points of the CI steps gated on family_acceptance. The filter must select each one's
 * import closure, including the release tooling the packed driver's browser mode loads with
 * `import()`, and every workspace package it reaches. The packed and Chromium drivers bundle their
 * app entries, and the packed browser mode starts its workload runner by path.
 */
const familyAcceptanceEntries = [
  "tools/family-integration.test.ts",
  "tools/program-family-manifest.test.ts",
  "tools/family-metadata.test.ts",
  "tools/family-packed.ts",
  "tools/family-packed-app.ts",
  "tools/search-packed-programs.ts",
  "tools/family-browser.ts",
  "tools/family-browser-app.ts",
  "tools/family-workload.ts",
  "tools/family-workload-browser.ts",
]

test("the family acceptance steps run whenever any base family or their own input changes", () => {
  // The integration's filter covers every base family's inputs, so a change to one family alone
  // still runs it.
  const integration = filterPatterns("family_acceptance")
  for (const family of baseFamilies)
    for (const pattern of filterPatterns(family))
      expect(integration, `${family}: ${pattern}`).toContain(pattern)
  for (const path of [
    "packages/coreutils/crates/utilities/Cargo.toml",
    "packages/sed/src/main.rs",
    "packages/grep/src/index.ts",
    "packages/findutils/provenance/bash/tests/helpers/find-cases.ts",
    "packages/base/src/index.ts",
    "tools/test-assert.ts",
    // The Chromium step installs its browser with this action.
    ".github/actions/playwright-browsers/action.yml",
  ])
    expect(selected("family_acceptance", path), path).toBe(true)
  expect(selected("family_acceptance", "packages/jq/src/index.ts")).toBe(false)

  // It selects every file the steps import, and every workspace package those files reach.
  const closure = importClosure(familyAcceptanceEntries)
  expect(closure).toContain("tools/test-assert.ts")
  expect(closure).toContain("scripts/program-release.ts")
  expect(closure).toContain("tools/family-browser-runner.ts")
  expect(closure).toContain("packages/coreutils/fixtures/cut-tr.json")
  for (const path of closure) expect(selected("family_acceptance", path), path).toBe(true)
  const packages = workspacePackageClosure(closure)
  expect(packages).toContain("packages/base")
  for (const directory of packages) expect(integration, directory).toContain(`${directory}/**`)

  // Selecting it selects all four families, so each is built or restored for the step.
  const integrationRun = runCentralSelect({ P_FAMILY_ACCEPTANCE: "true" })
  expect(integrationRun.family_acceptance).toBe("true")
  for (const family of baseFamilies) expect(integrationRun[family], family).toBe("true")
  const coreutilsOnly = runCentralSelect({ P_COREUTILS: "true" })
  expect(coreutilsOnly.family_acceptance).toBe("false")
  expect(coreutilsOnly.sed).toBe("false")
  // The checksum acceptance loads the coreutils index, so checksums alone stages all of coreutils.
  const checksumsOnly = runCentralSelect({ P_CHECKSUMS: "true" })
  expect(checksumsOnly.coreutils).toBe("true")
  expect(checksumsOnly.family_acceptance).toBe("false")

  // The integration and packed steps run on family_acceptance alone, after coreutils (the last
  // family the job produces) and before any snapshot is saved, so a failure saves none. The
  // Chromium steps' gate is locked above.
  const gate = "needs.artifacts.outputs.family_acceptance == 'true'"
  const coreutils = programsSteps.findIndex((item) => item.name === "Pack and qualify coreutils")
  const firstSave = programsSteps.findIndex((item) =>
    stringField(item.name).startsWith("Save validated"),
  )
  expect(coreutils).toBeGreaterThan(-1)
  const steps = {
    "Run base family integration": ["bun test tools/family-integration.test.ts"],
    "Run the family acceptance against the packed tarballs": [
      "bun run programs:pack",
      "bun run programs:packed",
    ],
  }
  for (const [name, commands] of Object.entries(steps)) {
    const index = programsSteps.findIndex((step) => step.name === name)
    const step = programsSteps[index]
    expect(step?.if, name).toBe(gate)
    for (const command of commands) expect(String(step?.run), name).toContain(command)
    expect(index, name).toBeGreaterThan(coreutils)
    expect(index, name).toBeLessThan(firstSave)
  }
})

test("every path filter is read by the CI selection", () => {
  // A filter is read when an env var carries its output and the script uses that var.
  const script = String(select?.run)
  const read = new Set(
    Object.entries(record(select?.env))
      .filter(([name]) => new RegExp(`\\$${name}\\b`).test(script))
      .flatMap(([, value]) =>
        Array.from(
          String(value).matchAll(/steps\.paths\.outputs\.([a-z0-9_]+)/g),
          (match) => match[1]!,
        ),
      ),
  )
  expect(Object.keys(filters).filter((name) => !read.has(name))).toEqual([])
})

test("grep, ripgrep, sed and findutils run real WASI and packed cwd checks in PR CI", () => {
  for (const path of [
    "packages/grep/src/index.ts",
    "packages/ripgrep/src/index.ts",
    "rust-toolchain.toml",
    "tools/family-acceptance.ts",
    "tools/program-wasi-command.ts",
    "tools/search-wasi.test.ts",
    "tools/waffle-family-metadata.ts",
  ]) {
    expect(selected("search", path), path).toBe(true)
  }
  expect(selected("sed", "packages/sed/src/main.rs")).toBe(true)
  expect(selected("sed", "tools/program-wasi-command.ts")).toBe(true)
  expect(selected("sed", "tools/program-notices.ts")).toBe(true)
  expect(selected("findutils", "tools/program-wasi-command.ts")).toBe(true)
  expect(selected("findutils", "tools/special-files-guest.ts")).toBe(true)
  expect(selected("coreutils", "tools/special-files-guest.ts")).toBe(true)
  expect(selected("findutils", "tools/program-package.ts")).toBe(true)
  expect(selected("findutils", "tools/program-notices.ts")).toBe(true)

  const step = programsSteps.find((item) => item.name === "Build and qualify grep and ripgrep")
  expect(step?.if).toBe("needs.artifacts.outputs.search == 'true'")
  expect(String(step?.run).trim().split("\n")).toEqual([
    "bun run programs:grep",
    "node packages/ripgrep/scripts/build-rg.ts --notices",
    "bun run --cwd packages/ripgrep test:wasi",
    "pack_output=$(bun run --cwd packages/ripgrep pack)",
    "printf '%s\\n' \"$pack_output\"",
    'RIPGREP_PACKAGE_ARCHIVE=$(tail -n 1 <<< "$pack_output") bun test packages/ripgrep/tests/rg-wasi.test.ts',
    "bun test tools/search-wasi.test.ts",
  ])
  const ripgrepBuild = programsSteps.find((item) => item.name === "Build ripgrep")
  expect(ripgrepBuild?.if).toBe(
    "needs.artifacts.outputs.search == 'true' && steps.ripgrep-staged.outputs.cache-hit != 'true'",
  )
  expect(String(ripgrepBuild?.run)).toContain("bun run --cwd packages/ripgrep build")

  const sedStep = programsSteps.find((item) => item.name === "Build and qualify sed")
  expect(sedStep?.if).toBe("needs.artifacts.outputs.sed == 'true'")
  expect(String(sedStep?.run).trim().split("\n")).toEqual([
    "bun run --cwd packages/sed notices",
    "pack_output=$(bun run --cwd packages/sed pack)",
    "printf '%s\\n' \"$pack_output\"",
    'SED_PACKAGE_ARCHIVE=$(tail -n 1 <<< "$pack_output") bun run --cwd packages/sed test:wasi',
  ])
  const sedBuild = programsSteps.find((item) => item.name === "Build sed")
  expect(sedBuild?.if).toBe(
    "needs.artifacts.outputs.sed == 'true' && steps.sed-staged.outputs.cache-hit != 'true'",
  )
  expect(String(sedBuild?.run)).toContain("bun run --cwd packages/sed build")

  const findutilsPackedStep = programsSteps.find(
    (item) => item.name === "Stage, pack and test packed findutils",
  )
  expect(findutilsPackedStep?.if).toBe("needs.artifacts.outputs.findutils == 'true'")
  expect(String(findutilsPackedStep?.run).trim().split("\n")).toEqual([
    "bun run --cwd packages/findutils notices",
    "pack_output=$(bun run --cwd packages/findutils pack)",
    "printf '%s\\n' \"$pack_output\"",
    'FINDUTILS_PACKAGE_ARCHIVE=$(tail -n 1 <<< "$pack_output") bun test packages/findutils/tests/findutils-packed-cwd.test.ts packages/findutils/tests/findutils-packed-file-types.test.ts',
  ])
  for (const [family, flag] of [
    ["ripgrep", "search"],
    ["sed", "sed"],
    ["awk", "awk"],
    ["diffutils", "diffutils"],
    ["jq", "jq"],
    ["tar", "tar"],
    ["git-wasi", "git_wasi"],
    ["findutils", "findutils"],
  ] as const) {
    const restore = programsSteps.find((item) => item.id === `${family}-staged`)
    expect(restore?.uses, family).toBe("actions/cache/restore@v4")
    expect(record(restore?.with)["restore-keys"], family).toBeUndefined()
    const save = programsSteps.find(
      (item) =>
        item.uses === "actions/cache/save@v4" &&
        record(item.with).path === `\${{ runner.temp }}/program-staged/${family}`,
    )
    expect(save?.if, family).toBe(
      `success() && needs.artifacts.outputs.${flag} == 'true' && steps.${family}-staged.outputs.cache-hit != 'true'`,
    )
  }
})

test("coreutils builds remaining guests once, packs once, and qualifies packed worker cwd in PR CI", () => {
  for (const path of [
    "packages/coreutils/src/bin/env.rs",
    "packages/coreutils/src/bin/which.rs",
    "packages/coreutils/src/bin/cp.rs",
    "packages/coreutils/src/bin/ls.rs",
    "packages/coreutils/crates/date/src/main.rs",
    "packages/coreutils/tests/coreutils-cwd-wasi.test.ts",
    "tools/program-package.ts",
    "tools/program-notices.ts",
    "tools/program-wasi-command.ts",
    "tools/wasi-command-startup-inventory.ts",
    "tools/waffle-family-metadata.ts",
  ]) {
    expect(selected("coreutils", path), path).toBe(true)
  }

  const stagedKey = programsSteps.find((step) => step.id === "coreutils-staged-key")
  expect(stagedKey?.if).toBe("needs.artifacts.outputs.coreutils == 'true'")
  expect(record(stagedKey?.env).WASI_SDK_PATH).toBe("${{ runner.temp }}/wasi-sdk-34.0-x86_64-linux")
  expect(stringField(stagedKey?.run)).toContain(
    "bun packages/coreutils/scripts/staged-cache-key.ts",
  )
  expect(stringField(stagedKey?.run)).not.toContain(
    "b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4",
  )
  expect(selected("coreutils", ".cargo/config.toml")).toBe(true)
  expect(selected("checksums", ".cargo/config.toml")).toBe(true)
  expect(selected("programs", ".cargo/config.toml")).toBe(true)

  const stagedRestore = programsSteps.find((step) => step.id === "coreutils-staged")
  expect(stagedRestore?.uses).toBe("actions/cache/restore@v4")
  expect(stagedRestore?.if).toBe("needs.artifacts.outputs.coreutils == 'true'")
  expect(record(stagedRestore?.with).path).toBe("${{ runner.temp }}/coreutils-staged")
  expect(record(stagedRestore?.with)["restore-keys"]).toBeUndefined()
  expect(record(stagedRestore?.with).key).toBe("${{ steps.coreutils-staged-key.outputs.key }}")
  const stagedSave = programsSteps.find(
    (step) =>
      step.uses === "actions/cache/save@v4" &&
      record(step.with).path === "${{ runner.temp }}/coreutils-staged",
  )
  expect(stagedSave?.if).toBe(
    "success() && needs.artifacts.outputs.coreutils == 'true' && steps.coreutils-staged.outputs.cache-hit != 'true'",
  )
  expect(record(stagedSave?.with).key).toBe(record(stagedRestore?.with).key)

  const checksumCache = programsSteps.find((step) => step.id === "checksum-cache")
  expect(checksumCache?.if).toBe(
    "(needs.artifacts.outputs.checksums == 'true' || needs.artifacts.outputs.coreutils == 'true') && steps.coreutils-staged.outputs.cache-hit != 'true'",
  )
  const checksumDiscard = programsSteps.findIndex(
    (step) => step.name === "Discard a generated source restored from a different checksum recipe",
  )
  const checksumFetch = programsSteps.findIndex(
    (step) => step.name === "Fetch locked Cargo sources for coreutils checksums",
  )
  const sharedChecks = programsSteps.findIndex((step) => step.name === "Run shared program checks")
  expect(checksumDiscard).toBeGreaterThan(programsSteps.indexOf(checksumCache!))
  expect(checksumFetch).toBeGreaterThan(checksumDiscard)
  expect(sharedChecks).toBeGreaterThan(checksumFetch)
  expect(programsSteps[checksumFetch]?.if).toBe(
    "needs.artifacts.outputs.programs == 'true' || needs.artifacts.outputs.checksums == 'true' || needs.artifacts.outputs.coreutils == 'true'",
  )
  expect(
    programsSteps.filter((step) =>
      stringField(step.run).includes("packages/coreutils/scripts/prepare-checksum-source.ts"),
    ),
  ).toHaveLength(1)

  const restoreIndex = programsSteps.findIndex((step) =>
    stringField(step.run).includes("packages/coreutils/scripts/staged-cache.ts restore"),
  )
  const echoIndex = programsSteps.findIndex((step) =>
    stringField(step.run).includes("bun run --cwd packages/coreutils build:echo"),
  )
  const utilitiesIndex = programsSteps.findIndex((step) =>
    stringField(step.run).includes("bun run --cwd packages/coreutils build:utilities"),
  )
  const clearIndex = programsSteps.findIndex((step) =>
    stringField(step.run).includes("bun run --cwd packages/coreutils build:clear"),
  )
  const checksumsIndex = programsSteps.findIndex((step) =>
    stringField(step.run).includes("bun run --cwd packages/coreutils build:checksums"),
  )
  const remainingIndex = programsSteps.findIndex((step) =>
    stringField(step.run).includes("bun run --cwd packages/coreutils build:remaining"),
  )
  const packIndex = programsSteps.findIndex((step) => step.name === "Pack and qualify coreutils")
  const populateIndex = programsSteps.findIndex((step) =>
    stringField(step.run).includes("packages/coreutils/scripts/staged-cache.ts populate"),
  )
  const packStep = programsSteps[packIndex]

  expect(restoreIndex).toBeGreaterThan(0)
  expect(programsSteps[restoreIndex]?.if).toBe(
    "needs.artifacts.outputs.coreutils == 'true' && steps.coreutils-staged.outputs.cache-hit == 'true'",
  )
  expect(echoIndex).toBeGreaterThan(restoreIndex)
  expect(remainingIndex).toBeGreaterThan(echoIndex)
  expect(remainingIndex).toBeGreaterThan(utilitiesIndex)
  expect(remainingIndex).toBeGreaterThan(clearIndex)
  expect(remainingIndex).toBeGreaterThan(checksumsIndex)
  expect(packIndex).toBeGreaterThan(remainingIndex)
  expect(populateIndex).toBeGreaterThan(packIndex)
  expect(programsSteps[remainingIndex]?.if).toBe(
    "needs.artifacts.outputs.coreutils == 'true' && steps.coreutils-staged.outputs.cache-hit != 'true'",
  )
  expect(programsSteps[populateIndex]?.if).toBe(
    "needs.artifacts.outputs.coreutils == 'true' && steps.coreutils-staged.outputs.cache-hit != 'true'",
  )
  expect(packStep?.if).toBe("needs.artifacts.outputs.coreutils == 'true'")
  expect(record(packStep?.env).CLEAR_SCRATCH_ROOT).toBe("${{ runner.temp }}")
  expect(record(packStep?.env).PROGRAM_CONSUMER_SCRATCH).toBe("${{ runner.temp }}")
  expect(String(packStep?.run).trim().split("\n")).toEqual([
    "bun run --cwd packages/coreutils notices",
    "pack_output=$(bun run --cwd packages/coreutils pack)",
    "printf '%s\\n' \"$pack_output\"",
    'archive=$(tail -n 1 <<< "$pack_output")',
    "bun run --cwd packages/coreutils test:date:wasi",
    "bun run --cwd packages/coreutils test:nl:wasi",
    "bun run --cwd packages/coreutils test:ls:wasi",
    'CLEAR_PACKAGE_ARCHIVE="$archive" bun run --cwd packages/coreutils test:clear:wasi',
    'COREUTILS_PACKAGE_ARCHIVE="$archive" bun run --cwd packages/coreutils test:cwd:wasi',
  ])
  expect(
    programsSteps.filter((step) =>
      stringField(step.run).includes("bun run --cwd packages/coreutils notices"),
    ),
  ).toHaveLength(1)
  expect(
    programsSteps.filter((step) =>
      stringField(step.run).includes("bun run --cwd packages/coreutils test:clear:wasi"),
    ),
  ).toHaveLength(1)
})

test("all eight non-Coreutils WASI program families use exact-input staged caches with post-gate saves", () => {
  const families = [
    {
      family: "ripgrep",
      restoreGate: "search",
      saveGate: "search",
      noticeNeedle: "packages/ripgrep/scripts/build-rg.ts --notices",
    },
    {
      family: "sed",
      restoreGate: "sed",
      saveGate: "sed",
      noticeNeedle: "bun run --cwd packages/sed notices",
    },
    {
      family: "diffutils",
      restoreGate: "diffutils",
      saveGate: "diffutils",
      noticeNeedle: "bun run --cwd packages/diffutils notices",
    },
    {
      family: "jq",
      restoreGate: "jq",
      saveGate: "jq",
      noticeNeedle: "packages/jq/scripts/notices.ts",
    },
    {
      family: "awk",
      restoreGate: "awk",
      saveGate: "awk",
      noticeNeedle: "packages/awk/scripts/notices.ts",
    },
    {
      family: "tar",
      restoreGate: "tar",
      saveGate: "tar",
      noticeNeedle: "packages/tar/scripts/notices.ts",
    },
    {
      family: "git-wasi",
      restoreGate: "git_wasi",
      saveGate: "git_wasi",
      noticeNeedle: "packages/git-wasi/scripts/notices.ts",
    },
    {
      family: "findutils",
      restoreGate: "xargs_or_echo",
      saveGate: "findutils",
      noticeNeedle: "bun run --cwd packages/findutils notices",
    },
  ] as const

  const awkBisonIndex = programsSteps.findIndex((step) => step.name === "Install awk build tools")
  expect(awkBisonIndex).toBeGreaterThan(0)
  expect(programsSteps[awkBisonIndex]?.if).toBe(
    "needs.artifacts.outputs.awk == 'true' || needs.artifacts.outputs.diffutils == 'true' || needs.artifacts.outputs.jq == 'true' || needs.artifacts.outputs.tar == 'true' || needs.artifacts.outputs.git_wasi == 'true'",
  )

  for (const { family, restoreGate, saveGate, noticeNeedle } of families) {
    const keyIndex = programsSteps.findIndex((step) => step.id === `${family}-staged-key`)
    const cacheIndex = programsSteps.findIndex((step) => step.id === `${family}-staged`)
    const restoreIndex = programsSteps.findIndex((step) =>
      stringField(step.run).includes(`tools/program-staged-cache.ts restore ${family}`),
    )
    const populateIndex = programsSteps.findIndex((step) =>
      stringField(step.run).includes(`tools/program-staged-cache.ts populate ${family}`),
    )
    const noticeIndex = programsSteps.findIndex((step) =>
      stringField(step.run).includes(noticeNeedle),
    )
    const saveIndex = programsSteps.findIndex(
      (step) =>
        step.uses === "actions/cache/save@v4" &&
        record(step.with).path === `\${{ runner.temp }}/program-staged/${family}`,
    )

    expect(keyIndex, `${family} key`).toBeGreaterThan(0)
    if (["awk", "diffutils", "jq", "tar", "git-wasi"].includes(family)) {
      expect(awkBisonIndex, `${family} build tools before key`).toBeLessThan(keyIndex)
    }
    expect(cacheIndex, `${family} cache`).toBeGreaterThan(keyIndex)
    expect(restoreIndex, `${family} restore`).toBeGreaterThan(cacheIndex)
    expect(populateIndex, `${family} populate`).toBeGreaterThan(restoreIndex)
    expect(noticeIndex, `${family} notice`).toBeGreaterThan(populateIndex)
    expect(saveIndex, `${family} save`).toBeGreaterThan(noticeIndex)

    const cacheStep = programsSteps[cacheIndex]
    const cacheWith = record(cacheStep?.with)
    expect(cacheStep?.uses).toBe("actions/cache/restore@v4")
    expect(cacheWith.path).toBe(`\${{ runner.temp }}/program-staged/${family}`)
    expect(cacheWith.key).toBe(`\${{ steps.${family}-staged-key.outputs.key }}`)
    expect(cacheWith["restore-keys"]).toBeUndefined()

    expect(programsSteps[restoreIndex]?.if).toBe(
      `needs.artifacts.outputs.${restoreGate} == 'true' && steps.${family}-staged.outputs.cache-hit == 'true'`,
    )
    expect(programsSteps[populateIndex]?.if).toBe(
      `needs.artifacts.outputs.${saveGate} == 'true' && steps.${family}-staged.outputs.cache-hit != 'true'`,
    )
    expect(programsSteps[noticeIndex]?.if).toBe(`needs.artifacts.outputs.${saveGate} == 'true'`)
    expect(programsSteps[saveIndex]?.if).toBe(
      `success() && needs.artifacts.outputs.${saveGate} == 'true' && steps.${family}-staged.outputs.cache-hit != 'true'`,
    )
  }

  for (const { family, gate, prepareCmd } of [
    { family: "jq", gate: "jq", prepareCmd: "node packages/jq/scripts/build-jq.ts --prepare" },
    { family: "tar", gate: "tar", prepareCmd: "node packages/tar/scripts/build-tar.ts --prepare" },
    {
      family: "git-wasi",
      gate: "git_wasi",
      prepareCmd: "node packages/git-wasi/scripts/build-git-wasi.ts --prepare",
    },
  ]) {
    const sourceCache = programsSteps.find((step) => step.id === `${family}-cache`)
    const restoreStep = programsSteps.find((step) =>
      stringField(step.run).includes(`tools/program-staged-cache.ts restore ${family}`),
    )
    expect(sourceCache?.if, `${family}-cache`).toBe(`needs.artifacts.outputs.${gate} == 'true'`)
    expect(record(sourceCache?.with).path, `${family}-cache path`).toBe(
      `packages/${family}/.sources`,
    )
    expect(stringField(restoreStep?.run), `${family} warm prepare`).toContain(prepareCmd)
  }
})

import "../../../tools/ci-release-coverage.test.ts"
import "../../../tools/ci-family-staging.test.ts"
import "../../../tools/ci-release-download.test.ts"
import "../../../tools/ci-cache-save.test.ts"
import "../../../tools/ci-changeset-check.test.ts"

test("relay-server checks, builds the candidate image once and runs the rows on it, only when its inputs change", () => {
  expect(relayServer["runs-on"]).toBe("ubuntu-24.04")
  expect(relayServer.if).toBe(
    "(github.event_name != 'pull_request' || !github.event.pull_request.draft) && needs.artifacts.outputs.relay_server == 'true'",
  )
  const patterns = filters.relay_server
  if (!Array.isArray(patterns)) throw new Error("expected relay_server patterns")
  const matches = (path: string) =>
    patterns.some((pattern) => new Glob(String(pattern)).match(path))
  for (const path of [
    ".github/workflows/relay-image.yml",
    ".github/workflows/release.yml",
    ".github/actions/relay-cargo-cache/action.yml",
    "tools/ci-relay-oci.ts",
    "packages/waffle-relay/server/Dockerfile",
    "packages/waffle-relay/server/about.toml",
    "packages/waffle-relay/scripts/stage-server.ts",
    "packages/waffle-relay/server/src/policy.rs",
    "packages/waffle-relay/server/Cargo.lock",
    "packages/waffle-relay/server/rust-toolchain.toml",
    "packages/waffle-relay/scripts/build-server.ts",
    "packages/waffle-relay/scripts/build-server.test.ts",
    "packages/waffle-relay/conformance/vectors/tokens.json",
    "packages/waffle-relay/conformance/rows/wire-websocket.test.ts",
    "packages/waffle-relay/src/tcp-protocol.ts",
    "packages/waffle/browser/net/host.ts",
    "packages/waffle/network/src/lib.rs",
    "packages/waffle/Cargo.lock",
    "packages/waffle/tooling/build-network.ts",
    "packages/waffle/tooling/network-translator/package.json",
  ])
    expect(matches(path), path).toBe(true)
  for (const path of ["packages/waffle-relay/docs/reference.md", "packages/waffle/core/wasi.ts"])
    expect(matches(path), path).toBe(false)

  expect(runCentralSelect({ P_RELAY_SERVER: "false" }).relay_server).toBe("false")
  expect(runCentralSelect({ P_RELAY_SERVER: "true" }).relay_server).toBe("true")
  expect(runCentralSelect({ PATHS_OUTCOME: "failure", P_RELAY_SERVER: "" }).relay_server).toBe(
    "true",
  )
  expect(
    runCentralSelect({
      EVENT_NAME: "workflow_dispatch",
      PATHS_OUTCOME: "success",
      P_RELAY_SERVER: "false",
    }).relay_server,
  ).toBe("true")

  const checks = serverSteps.find((step) => step.name === "Format, lint and test the relay server")
  expect(checks?.["working-directory"]).toBe("packages/waffle-relay/server")
  expect(String(checks?.run)).toContain("cargo clippy --all-targets --locked -- -D warnings")
  const producer = serverSteps.find((step) =>
    stringField(step.run).includes("bun test ./packages/waffle-relay/scripts/build-server.test.ts"),
  )
  expect(producer?.if).toBeUndefined()
  const builds = serverSteps.filter((step) =>
    /cargo build|build-server\.ts|stage-server\.ts|ci-relay-oci\.ts build/.test(
      stringField(step.run),
    ),
  )
  // relay-server never compiles the release binary; it images the one relay-binary staged.
  expect(builds.map((step) => step.id)).toEqual(["image"])
  expect(builds[0]?.if).toBeUndefined()
  expect(String(builds[0]?.run)).toContain("steps.relay-binary.outputs.dir")
  const installed = serverSteps.find((step) => step.name === "Install the staged relay binary")
  expect(installed?.uses).toBe("actions/download-artifact@v4")
  expect(record(installed?.with).name).toBe("waffle-relay-x86_64-linux-musl")
  const staged = serverSteps.find((step) => step.id === "relay-binary")
  expect(serverSteps.indexOf(staged!)).toBeGreaterThan(serverSteps.indexOf(installed!))
  expect(serverSteps.indexOf(staged!)).toBeLessThan(serverSteps.indexOf(builds[0]!))
  const rows = serverSteps.find((step) => step.name === "Conformance rows on the candidate image")
  expect(rows?.if).toBeUndefined()
  // All parallel consumers download the verified shared network artifact from `artifacts`.
  const restored = serverSteps.find((step) => step.id === "network-artifact")
  expect(restored?.uses).toBe("actions/download-artifact@v4")
  expect(record(restored?.with)).toEqual({
    name: "waffle-network-artifact",
    path: "packages/waffle/browser/net",
  })
  const verify = serverSteps.findIndex((step) =>
    stringField(step.run).includes("tooling/build-network.ts --verify"),
  )
  expect(verify).toBeGreaterThan(serverSteps.indexOf(restored!))
  expect(verify).toBeLessThan(serverSteps.indexOf(rows!))
  expect(record(rows?.env).WAFFLE_RELAY_SERVER_IMAGE).toBe("${{ steps.image.outputs.reference }}")
  expect(String(rows?.run)).toContain("conformance/rows")
  const roundTrip = serverSteps.find(
    (step) => step.name === "Prove candidate image digest round trip",
  )
  expect(serverSteps.indexOf(roundTrip!)).toBeGreaterThan(serverSteps.indexOf(rows!))
  expect(roundTrip?.if).toBeUndefined()
  expect(record(roundTrip?.env).DIGEST).toBe("${{ steps.image.outputs.digest }}")
  expect(String(roundTrip?.run)).toContain('"$REGISTRY/waffle-relay-published@$DIGEST"')
  expect(String(roundTrip?.run)).toContain(
    'bun tools/ci-relay-oci.ts readback "$STAGE" "$reference"',
  )
  const uploads = serverSteps.filter((step) => step.uses === "actions/upload-artifact@v4")
  expect(uploads.map((step) => record(step.with).name)).toEqual(["waffle-relay-candidate-image"])
})

const binaryCache = artifactSteps.find((step) => step.id === "binary-cache")
const artifactRelayPatterns = filters.relay
/** The `hashFiles` patterns that key the staged relay binary. */
const binaryInputs = Array.from(
  String(record(binaryCache?.with).key).matchAll(/'([^']+)'/g),
  (match) => match[1]!,
)
const compiles = (path: string) => binaryInputs.some((pattern) => new Glob(pattern).match(path))
const selectsRelay = (path: string) =>
  Array.isArray(artifactRelayPatterns) &&
  artifactRelayPatterns.some((pattern) => new Glob(String(pattern)).match(path))

test("artifacts stages one relay binary for every consumer when relay inputs change", () => {
  expect(sharedArtifacts.if).toBe(
    "github.event_name != 'pull_request' || !github.event.pull_request.draft",
  )
  expect(paths?.["continue-on-error"]).toBe(true)
  expect(record(sharedArtifacts.outputs)).toMatchObject({
    paths_outcome: "${{ steps.paths.outcome }}",
    selection_valid: "${{ steps.select.outputs.selection_valid }}",
    relay: "${{ steps.select.outputs.relay }}",
    relay_server: "${{ steps.select.outputs.relay_server }}",
    any_program: "${{ steps.select.outputs.any_program }}",
    browser_or_git: "${{ steps.select.outputs.browser_or_git }}",
    libc_or_browser: "${{ steps.select.outputs.libc_or_browser }}",
    network_built: "${{ steps.network-artifact.outputs.cache-hit != 'true' }}",
  })
  expect(binaryCache?.uses).toBe("actions/cache@v4")
  expect(binaryCache?.if).toBe("steps.select.outputs.relay == 'true'")
  expect(String(record(binaryCache?.with).path)).toBe(
    "${{ runner.temp }}/relay-stage/x86_64-unknown-linux-musl",
  )
  const relayMiss =
    "steps.select.outputs.relay == 'true' && steps.binary-cache.outputs.cache-hit != 'true'"
  const build = artifactSteps.find((step) => step.id === "build")
  expect(build?.if).toBe(relayMiss)
  expect(String(build?.run)).toContain(
    'bun packages/waffle-relay/scripts/stage-server.ts "$out" x86_64-unknown-linux-musl',
  )
  const cargo = artifactSteps.find((step) => step.uses === "./.github/actions/relay-cargo-cache")
  expect(cargo?.if).toBe(relayMiss)
  expect(record(cargo?.with).targets).toBe("x86_64-musl-release")
  const muslToolchain = artifactSteps.find(
    (step) =>
      step.uses === "dtolnay/rust-toolchain@stable" &&
      record(step.with).targets === "x86_64-unknown-linux-musl",
  )
  expect(muslToolchain?.if).toBe(relayMiss)
  const upload = artifactSteps.find(
    (step) =>
      step.uses === "actions/upload-artifact@v4" &&
      record(step.with).name === "waffle-relay-x86_64-linux-musl",
  )
  expect(upload?.if).toBe("steps.select.outputs.relay == 'true'")
  expect(record(upload?.with)).toMatchObject({
    name: "waffle-relay-x86_64-linux-musl",
    path: record(binaryCache?.with).path,
    "if-no-files-found": "error",
  })
  // Every pattern that triggers browser, libc or relay-server must also select the relay artifact.
  expect(selectsRelay("packages/waffle/tooling/libc/proc-threads.ts")).toBe(true)
  expect(selectsRelay("packages/waffle/tooling/libc/socket-fixtures.ts")).toBe(true)
  const serverPatterns = filters.relay_server
  const browserPatterns = filters.browser
  const libcPatterns = filters.libc
  if (
    !Array.isArray(serverPatterns) ||
    !Array.isArray(browserPatterns) ||
    !Array.isArray(libcPatterns)
  )
    throw new Error("expected browser, libc and relay_server patterns")
  const sampleFromPattern = (pattern: string) =>
    pattern.replace(/\/\*\*$/, "/sample.ts").replace(/\*/g, "sample")
  for (const pattern of browserPatterns.concat(serverPatterns, libcPatterns)) {
    const sample = sampleFromPattern(String(pattern))
    expect(selectsRelay(sample), `${pattern} -> ${sample}`).toBe(true)
  }
  for (const path of [
    "packages/waffle-relay/server/src/main.rs",
    "packages/waffle-relay/server/Cargo.lock",
    "packages/waffle-relay/server/vendor/web-transport-proto/src/lib.rs",
    "packages/waffle-relay/server/rust-toolchain.toml",
    "packages/waffle-relay/server/about.toml",
    "packages/waffle-relay/LICENSE",
    "packages/waffle-relay/scripts/build-server.ts",
    "packages/waffle-relay/scripts/stage-server.ts",
  ])
    expect(compiles(path), path).toBe(true)
})

test("a docs-only change skips the relay binary, programs, browser and relay-server jobs", () => {
  const docs = [
    "README.md",
    "docs/architecture.md",
    "packages/waffle-relay/docs/hosting.md",
    "packages/waffle-relay/docs/waffle-relay.service",
    "packages/waffle-relay/README.md",
    "plans/ci-flakes.md",
  ]
  for (const path of docs) {
    expect(compiles(path), path).toBe(false)
    expect(selectsRelay(path), path).toBe(false)
  }
  expect(runCentralSelect({ P_RELAY: "false" }).relay).toBe("false")
  expect(runCentralSelect({ P_RELAY: "true" }).relay).toBe("true")
  expect(runCentralSelect({ PATHS_OUTCOME: "failure", P_RELAY: "" }).relay).toBe("true")
  expect(
    runCentralSelect({
      EVENT_NAME: "workflow_dispatch",
      PATHS_OUTCOME: "success",
      P_RELAY: "false",
    }).relay,
  ).toBe("true")

  // With relay=false, every relay cache, toolchain, build and upload step stays off even when the
  // cache is empty or evicted (binary-cache cache-hit != 'true').
  const evalCondition = (
    expr: unknown,
    state: { relay: boolean; binaryHit: boolean; networkHit: boolean; wafflifyHit?: boolean },
  ): boolean => {
    if (expr === undefined) return true
    if (typeof expr !== "string") throw new Error(`unexpected artifacts condition: ${typeof expr}`)
    const text = expr.trim()
    const vars: Record<string, boolean> = {
      "steps.select.outputs.relay == 'true'": state.relay,
      "steps.binary-cache.outputs.cache-hit != 'true'": !state.binaryHit,
      "steps.network-artifact.outputs.cache-hit != 'true'": !state.networkHit,
      "steps.wafflify-artifact.outputs.cache-hit != 'true'": state.wafflifyHit === false,
      "steps.network-artifact.outputs.cache-hit != 'true' || steps.wafflify-artifact.outputs.cache-hit != 'true'":
        !state.networkHit || state.wafflifyHit === false,
      "success() && env.CI_RELEASE_CACHE_INITIAL != ''": false,
    }
    if (text in vars) return vars[text]!
    if (
      text ===
      "steps.select.outputs.relay == 'true' && steps.binary-cache.outputs.cache-hit != 'true'"
    )
      return state.relay && !state.binaryHit
    if (
      text ===
      "steps.network-artifact.outputs.cache-hit != 'true' || (steps.select.outputs.relay == 'true' && steps.binary-cache.outputs.cache-hit != 'true')"
    )
      return !state.networkHit || (state.relay && !state.binaryHit)
    throw new Error(`unexpected artifacts condition: ${text}`)
  }
  for (const networkHit of [true, false]) {
    const active = artifactSteps.filter((step) =>
      evalCondition(step.if, { relay: false, binaryHit: true, networkHit, wafflifyHit: false }),
    )
    expect(active.filter((step) => step.uses === "dtolnay/rust-toolchain@stable")).toHaveLength(1)
    expect(
      active.filter((step) => step.name === "Build Wafflify Wasm on a cache miss"),
    ).toHaveLength(1)
    expect(active.some((step) => step.uses === "./.github/actions/setup-tools")).toBe(!networkHit)
  }
  for (const networkHit of [true, false])
    for (const binaryHit of [true, false]) {
      const active = artifactSteps
        .filter((step) => evalCondition(step.if, { relay: false, binaryHit, networkHit }))
        .map((step) => step.id ?? step.name ?? step.uses)
      expect(active, `networkHit=${networkHit}, binaryHit=${binaryHit}`).not.toContain(
        "binary-cache",
      )
      expect(active, `networkHit=${networkHit}, binaryHit=${binaryHit}`).not.toContain("build")
      expect(active, `networkHit=${networkHit}, binaryHit=${binaryHit}`).not.toContain(
        "Upload the native relay fixture",
      )
      if (networkHit) {
        expect(active, `binaryHit=${binaryHit}`).toEqual([
          "actions/checkout@v4",
          "paths",
          "select",
          "network-artifact",
          "wafflify-key",
          "wafflify-artifact",
          "Verify Wafflify Wasm before upload",
          "Upload Wafflify Wasm",
          "Upload the shared network artifact",
        ])
      } else {
        expect(active, `binaryHit=${binaryHit}`).toContain(
          "Build exact-input network artifact once",
        )
        expect(active, `binaryHit=${binaryHit}`).toContain("Upload the shared network artifact")
      }
    }
  // And when relay=true, a warm binary cache skips compiling while a cold cache builds once.
  const warmRelay = artifactSteps
    .filter((step) => evalCondition(step.if, { relay: true, binaryHit: true, networkHit: true }))
    .map((step) => step.id ?? step.name ?? step.uses)
  expect(warmRelay).not.toContain("build")
  expect(warmRelay).toContain("Upload the native relay fixture")
  const coldRelay = artifactSteps
    .filter((step) => evalCondition(step.if, { relay: true, binaryHit: false, networkHit: true }))
    .map((step) => step.id ?? step.name ?? step.uses)
  expect(coldRelay).toContain("build")
  expect(coldRelay).toContain("Upload the native relay fixture")

  // Core downloads the relay fixture only when artifacts selected it, runs conformance/meta
  // without compiling, and skips only the two relay-binary test files when relay is off.
  expect(coreSteps.find((step) => step.name === "Install native relay fixture")?.if).toBe(
    "needs.artifacts.outputs.relay == 'true'",
  )
  expect(coreSteps.find((step) => step.name === "Make the relay fixture executable")?.if).toBe(
    "needs.artifacts.outputs.relay == 'true'",
  )
  const metaStep = coreSteps.find((step) => step.name === "Check the relay ledger and harness")
  expect(String(metaStep?.run)).toContain("bun conformance/run.ts --no-build --")
  const testStep = coreSteps.find((step) => step.name === packageTestsStepName)
  expect(record(testStep?.env).RELAY_SELECTED).toBe("${{ needs.artifacts.outputs.relay }}")
  expect(String(testStep?.run)).toContain(
    "--path-ignore-patterns '**/network-relay-runner.test.ts'",
  )
  expect(String(testStep?.run)).toContain(
    "--path-ignore-patterns '**/network-safari-websocket.test.ts'",
  )

  // Docs-only matches none of programs, browser, libc, git_browser or relay_server, so those jobs
  // are skipped at the job level (0 runners started).
  for (const path of docs) {
    for (const filter of ["programs", "browser", "libc", "git_browser", "relay_server"])
      expect(selected(filter, path), `${filter}: ${path}`).toBe(false)
  }
  const docsSelection = runCentralSelect({})
  expect(docsSelection.any_program).toBe("false")
  expect(docsSelection.browser_or_git).toBe("false")
  expect(docsSelection.libc_or_browser).toBe("false")
  expect(docsSelection.relay_server).toBe("false")
})

test("CI keeps reporting advisory, scopes report artifacts per attempt, and keeps PR code out of publish-report", () => {
  expect(record(core.permissions)).toEqual({ contents: "read" })
  expect(record(core.permissions)["pull-requests"]).toBeUndefined()

  const recordSite = coreSteps.find((step) => step.name === "Record site typecheck in CI report")
  expect(recordSite?.["continue-on-error"]).toBe(true)
  expect(recordSite?.["timeout-minutes"]).toBe(2)
  expect(String(recordSite?.run)).toContain('|| echo "::warning::')

  const qualityStep = coreSteps.find((step) => step.run === "bun run --cwd packages/waffle quality")
  const actionlintStep = coreSteps.find((step) => step.name === "Check GitHub workflows")
  expect(qualityStep?.["continue-on-error"]).toBeUndefined()
  expect(actionlintStep?.["continue-on-error"]).toBeUndefined()

  const codequalityStep = coreSteps.find((step) => step.id === "codequality")
  const codequalityUpload = coreSteps.find((step) => step.name === "Upload code quality report")
  expect(codequalityStep?.["continue-on-error"]).toBe(true)
  expect(codequalityStep?.["timeout-minutes"]).toBe(5)
  expect(codequalityUpload?.if).toBe("always() && steps.codequality.outcome == 'success'")
  expect(codequalityUpload?.["continue-on-error"]).toBe(true)
  expect(codequalityUpload?.["timeout-minutes"]).toBe(5)

  const reportUpload = coreSteps.find((step) => step.name === "Upload standards report records")
  expect(reportUpload?.id).toBe("standards-report-upload")
  expect(reportUpload?.uses).toBe("actions/upload-artifact@v4")
  expect(reportUpload?.if).toBe("always()")
  expect(reportUpload?.["continue-on-error"]).toBe(true)
  expect(reportUpload?.["timeout-minutes"]).toBe(2)
  expect(record(reportUpload?.with)).toMatchObject({
    name: "standards-report-${{ github.run_attempt }}",
    path: "${{ runner.temp }}/standards-report/",
    "if-no-files-found": "ignore",
    "retention-days": 1,
  })
  expect(record(core.outputs).report_artifact).toBe(
    "${{ steps.standards-report-upload.outcome == 'success' && steps.standards-report-upload.outputs.artifact-id != '' && format('standards-report-{0}', github.run_attempt) || '' }}",
  )
  expect(coreSteps.find((step) => step.name === "Publish CI report")).toBeUndefined()

  expect(Array.isArray(gate.needs) ? gate.needs : []).not.toContain("publish-report")
  expect(publishReport.needs).toEqual([
    "artifacts",
    "core",
    "programs",
    "browser-parallel",
    "browser-webkit",
    "relay-server",
    "wafflify",
    "gate",
  ])
  expect(workflow.concurrency).toEqual({
    group: "${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}",
    "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
  })
  expect(publishReport.if).toBe("${{ !cancelled() || github.event_name != 'pull_request' }}")
  expect(publishReport["continue-on-error"]).toBe(true)
  expect(publishReport["timeout-minutes"]).toBe(5)
  expect(record(publishReport.permissions)).toEqual({
    "pull-requests": "write",
    "id-token": "write",
  })
  for (const [id, rawJob] of Object.entries(jobs)) {
    if (id === "publish-report") continue
    const perms = isRecord(rawJob) && isRecord(rawJob.permissions) ? rawJob.permissions : undefined
    expect(perms?.["id-token"], id).toBeUndefined()
  }

  // publish-report never checks out PR code, runs local actions, reads PR caches, or runs bun install.
  for (const step of publishReportSteps) {
    const uses = typeof step.uses === "string" ? step.uses : ""
    const run = typeof step.run === "string" ? step.run : ""
    expect(uses).not.toStartWith("actions/checkout@")
    expect(uses).not.toStartWith("./.github/actions/")
    expect(uses).not.toStartWith("actions/cache")
    expect(run).not.toContain("bun install")
  }
})

test("publish-report pins publisher integrity and wires standalone CLI steps", () => {
  const installStandards = record(
    publishReportSteps.find((step) => step.name === "Install verified standards publisher"),
  )
  expect(installStandards.id).toBe("install-standards")
  expect(installStandards["continue-on-error"]).toBe(true)
  expect(installStandards["timeout-minutes"]).toBe(2)
  const installEnv = record(installStandards.env)
  expect(installEnv.GITHUB_TOKEN).toBe("")
  const rootManifest = JSON.parse(
    readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
  ) as { readonly devDependencies: Readonly<Record<string, string>> }
  const rootLock = Bun.JSONC.parse(
    readFileSync(new URL("../../../bun.lock", import.meta.url), "utf8"),
  ) as { readonly packages: Readonly<Record<string, readonly unknown[]>> }
  const expectedVersion = rootManifest.devDependencies["@shaulavo/standards"]
  expect(expectedVersion).toBeDefined()
  expect(installEnv.STANDARDS_VERSION).toBe(expectedVersion)
  const standardsLockEntry = rootLock.packages["@shaulavo/standards"]
  expect(standardsLockEntry?.[0]).toBe(`@shaulavo/standards@${expectedVersion}`)
  expect(installEnv.STANDARDS_INTEGRITY).toBe(standardsLockEntry?.[3])

  const reportDownload = record(
    publishReportSteps.find((step) => step.name === "Download standards report records"),
  )
  expect(reportDownload.if).toBe(
    "steps.install-standards.outcome == 'success' && needs.core.outputs.report_artifact != ''",
  )
  expect(reportDownload.uses).toBe("actions/download-artifact@v4")
  expect(reportDownload["continue-on-error"]).toBe(true)
  expect(record(reportDownload.env).GITHUB_TOKEN).toBe("")
  expect(record(reportDownload.with).name).toBe("${{ needs.core.outputs.report_artifact }}")

  const recordJobs = record(
    publishReportSteps.find((step) => step.name === "Record top-level job outcomes"),
  )
  expect(recordJobs.if).toBe("steps.install-standards.outcome == 'success'")
  expect(recordJobs["continue-on-error"]).toBe(true)
  expect(record(recordJobs.env).GITHUB_TOKEN).toBe("")
  expect(record(recordJobs.env).STANDARDS_CLI).toBe(
    "${{ runner.temp }}/standards-cli/package/dist/cli.js",
  )
  expect(String(recordJobs.run)).toContain(
    'timeout 15 env -u GITHUB_JOB -u GITHUB_RUN_ATTEMPT node "$STANDARDS_CLI" report record',
  )
  expect(String(recordJobs.run)).toContain('--producer-job "$gate"')
  expect(String(recordJobs.run)).toContain('|| echo "::warning::')
  for (const jobName of [
    "artifacts",
    "core",
    "programs",
    "browser-parallel",
    "browser-webkit",
    "relay-server",
  ]) {
    expect(String(recordJobs.run), jobName).toContain(`record_job "${jobName}"`)
  }

  const publishStep = record(publishReportSteps.find((step) => step.name === "Publish CI report"))
  expect(publishStep.if).toBe("steps.install-standards.outcome == 'success'")
  expect(publishStep["continue-on-error"]).toBe(true)
  expect(publishStep["timeout-minutes"]).toBe(5)
  expect(record(publishStep.env).STANDARDS_CLI).toBe(
    "${{ runner.temp }}/standards-cli/package/dist/cli.js",
  )
  expect(record(publishStep.env).GATE_RESULT).toBe("${{ needs.gate.result }}")
  expect(record(publishStep.env).STANDARDS_INGEST_URL).toBe("${{ vars.STANDARDS_INGEST_URL }}")
  expect(record(publishStep.env).STANDARDS_REPORT_SOURCE).toBe("workflow-rollup")
  expect(String(publishStep.run)).toContain('timeout 240 node "$STANDARDS_CLI"')
})

test("publish-report install step rejects tampered tarballs and runs the verified standalone CLI", () => {
  const installStandards = record(
    publishReportSteps.find((step) => step.name === "Install verified standards publisher"),
  )
  const installEnv = record(installStandards.env)
  const recordJobs = record(
    publishReportSteps.find((step) => step.name === "Record top-level job outcomes"),
  )
  const publishStep = record(publishReportSteps.find((step) => step.name === "Publish CI report"))

  const scratch = mkdtempSync(join(tmpdir(), "waffle-publish-report-"))
  try {
    // Verify install-standards rejects tampered tarballs and extracts verified packages cleanly.
    const fixtureRoot = join(scratch, "fixture")
    const fixturePkg = join(fixtureRoot, "package")
    const realStandardsDir = new URL("../../../node_modules/@shaulavo/standards/", import.meta.url)
    mkdirSync(join(fixturePkg, "dist"), { recursive: true })
    writeFileSync(
      join(fixturePkg, "package.json"),
      readFileSync(new URL("package.json", realStandardsDir)),
    )
    writeFileSync(
      join(fixturePkg, "dist", "cli.js"),
      readFileSync(new URL("dist/cli.js", realStandardsDir)),
    )
    const validTgz = join(scratch, "valid-standards.tgz")
    const tarCreate = Bun.spawnSync(["tar", "-czf", validTgz, "-C", fixtureRoot, "package"])
    expect(tarCreate.exitCode, tarCreate.stderr.toString()).toBe(0)
    const validIntegrity = `sha512-${createHash("sha512").update(readFileSync(validTgz)).digest("base64")}`
    const tamperedTgz = join(scratch, "tampered-standards.tgz")
    writeFileSync(tamperedTgz, "not-a-valid-tarball")

    const stubBinDir = join(scratch, "stub-bin")
    mkdirSync(stubBinDir, { recursive: true })
    const fakeCurl = join(stubBinDir, "curl")
    writeFileSync(
      fakeCurl,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'out=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi',
        "  shift",
        "done",
        'cp "$STUB_CURL_SOURCE" "$out"',
        "",
      ].join("\n"),
      "utf8",
    )
    chmodSync(fakeCurl, 0o755)

    const installTempBad = join(scratch, "runner-temp-bad")
    mkdirSync(installTempBad, { recursive: true })
    const badInstall = Bun.spawnSync(
      ["bash", "-eo", "pipefail", "-c", String(installStandards.run)],
      {
        cwd: scratch,
        env: {
          ...process.env,
          PATH: `${stubBinDir}:${process.env.PATH ?? ""}`,
          RUNNER_TEMP: installTempBad,
          STUB_CURL_SOURCE: tamperedTgz,
          STANDARDS_VERSION: String(installEnv.STANDARDS_VERSION),
          STANDARDS_INTEGRITY: validIntegrity,
        },
      },
    )
    expect(badInstall.exitCode).not.toBe(0)
    expect(badInstall.stdout.toString()).toContain("standards publisher integrity mismatch")
    expect(existsSync(join(installTempBad, "standards-cli", "package", "dist", "cli.js"))).toBe(
      false,
    )

    const installTempGood = join(scratch, "runner-temp-good")
    mkdirSync(installTempGood, { recursive: true })
    const goodInstall = Bun.spawnSync(
      ["bash", "-eo", "pipefail", "-c", String(installStandards.run)],
      {
        cwd: scratch,
        env: {
          ...process.env,
          PATH: `${stubBinDir}:${process.env.PATH ?? ""}`,
          RUNNER_TEMP: installTempGood,
          STUB_CURL_SOURCE: validTgz,
          STANDARDS_VERSION: String(installEnv.STANDARDS_VERSION),
          STANDARDS_INTEGRITY: validIntegrity,
        },
      },
    )
    expect(goodInstall.exitCode, goodInstall.stderr.toString()).toBe(0)
    const extractedCli = join(installTempGood, "standards-cli", "package", "dist", "cli.js")
    expect(existsSync(extractedCli)).toBe(true)

    // Run Record top-level job outcomes and Publish CI report against the extracted real CLI.
    const realReportDir = join(scratch, "real-report")
    const realSummaryFile = join(scratch, "real-summary.md")
    const recordRun = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", String(recordJobs.run)], {
      cwd: scratch,
      env: {
        ...process.env,
        GITHUB_JOB: "publish-report",
        GITHUB_RUN_ATTEMPT: "3",
        STANDARDS_CLI: extractedCli,
        STANDARDS_REPORT_DIR: realReportDir,
        ARTIFACTS_RESULT: "success",
        CORE_RESULT: "failure",
        PROGRAMS_RESULT: "skipped",
        BROWSER_PARALLEL_RESULT: "skipped",
        BROWSER_WEBKIT_RESULT: "skipped",
        RELAY_SERVER_RESULT: "skipped",
        WAFFLIFY_RESULT: "skipped",
      },
    })
    expect(recordRun.exitCode, recordRun.stderr.toString()).toBe(0)
    const writtenRecords = new Map(
      readdirSync(realReportDir)
        .filter((name) => name.endsWith(".json"))
        .map((name) => {
          const parsed = record(JSON.parse(readFileSync(join(realReportDir, name), "utf8")))
          return [String(parsed.gate), parsed] as const
        }),
    )
    expect(writtenRecords.get("artifacts")?.producerJob).toBe("artifacts")
    expect(writtenRecords.get("artifacts")?.producerAttempt).toBeUndefined()
    expect(writtenRecords.get("core")?.producerJob).toBe("core")
    expect(writtenRecords.get("core")?.producerAttempt).toBeUndefined()
    const realPublish = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", String(publishStep.run)], {
      cwd: scratch,
      env: {
        ...process.env,
        STANDARDS_CLI: extractedCli,
        STANDARDS_REPORT_DIR: realReportDir,
        GITHUB_STEP_SUMMARY: realSummaryFile,
        GATE_RESULT: "failure",
        ARTIFACTS_RESULT: "success",
        CORE_RESULT: "failure",
        PROGRAMS_RESULT: "skipped",
        BROWSER_PARALLEL_RESULT: "skipped",
        BROWSER_WEBKIT_RESULT: "skipped",
        RELAY_SERVER_RESULT: "skipped",
        WAFFLIFY_RESULT: "skipped",
        PR_DRAFT: "true",
        IS_FORK: "false",
      },
    })
    expect(realPublish.exitCode, realPublish.stderr.toString()).toBe(0)
    const renderedSummary = readFileSync(realSummaryFile, "utf8")
    expect(renderedSummary).toContain("CI Failed")
    expect(renderedSummary).toContain("**core**")
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("publish-report derives verdict from Complete CI gate and guards PR commenting", () => {
  const publishStep = publishReportSteps.find((step) => step.name === "Publish CI report")
  const scratch = mkdtempSync(join(tmpdir(), "waffle-publish-verdict-"))
  try {
    const stubCli = join(scratch, "stub-standards.mjs")
    const outFile = join(scratch, "args.txt")
    writeFileSync(
      stubCli,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(outFile)}, process.argv.slice(2).join("\\n") + "\\n");\n`,
      "utf8",
    )

    const runPublish = (overrides: Record<string, string>) => {
      const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", String(publishStep?.run)], {
        cwd: scratch,
        env: {
          ...process.env,
          STANDARDS_CLI: stubCli,
          GATE_RESULT: "success",
          ARTIFACTS_RESULT: "success",
          CORE_RESULT: "success",
          PROGRAMS_RESULT: "success",
          BROWSER_PARALLEL_RESULT: "success",
          BROWSER_WEBKIT_RESULT: "success",
          RELAY_SERVER_RESULT: "success",
          WAFFLIFY_RESULT: "success",
          PR_DRAFT: "false",
          IS_FORK: "false",
          STANDARDS_REPORT_DIR: join(scratch, "report"),
          ...overrides,
        },
      })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      return readFileSync(outFile, "utf8").trim().split("\n")
    }

    expect(runPublish({})).toEqual(["report", "--status", "success", "--comment"])
    expect(runPublish({ GATE_RESULT: "failure" })).toEqual([
      "report",
      "--status",
      "failure",
      "--comment",
    ])
    expect(runPublish({ GATE_RESULT: "skipped" })).toEqual([
      "report",
      "--status",
      "failure",
      "--comment",
    ])
    expect(runPublish({ GATE_RESULT: "cancelled" })).toEqual(["report", "--status", "cancelled"])
    expect(runPublish({ GATE_RESULT: "success", PROGRAMS_RESULT: "cancelled" })).toEqual([
      "report",
      "--status",
      "cancelled",
    ])
    expect(runPublish({ IS_FORK: "true" })).toEqual(["report", "--status", "success"])
    expect(runPublish({ GATE_RESULT: "failure", PR_DRAFT: "true" })).toEqual([
      "report",
      "--status",
      "failure",
    ])
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("the Core job runs the Node host conformance cases against its packed archive when runtime inputs change", () => {
  expect(NODE_HOST_CASES).toEqual([
    "worker-scope",
    "first-spawn-loads-process-code",
    "program-output",
    "process-groups",
    "tty",
    "independent-runtimes",
    "missing-worker-source",
    "worker-release",
  ])
  // One archive path, produced by the pack step outside dist/ (later packs rebuild dist/), and
  // read by both the upload and the conformance run. An unmatched glob fails the pack step.
  const pack = coreSteps.findIndex((step) => step.id === "pack")
  const packRun = stringField(coreSteps[pack]?.run)
  expect(pack).toBeGreaterThanOrEqual(0)
  expect(packRun).toContain("shopt -s failglob")
  expect(packRun).toContain('archives=("$PWD"/packages/waffle/.build/pack/*.tgz)')
  const packageScripts = record(
    record(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).scripts,
  )
  expect(String(packageScripts.pack)).toContain("--destination .build/pack")
  const archive = "${{ steps.pack.outputs.archive }}"
  const upload = coreSteps.findIndex(
    (step) => isRecord(step.with) && String(step.with.name).startsWith("waffle-runtime-tarball-"),
  )
  expect(record(coreSteps[upload]?.with).path).toBe(archive)
  const node = coreSteps.findIndex((step) => step.uses === "./.github/actions/setup-tools")
  const packCheck = coreSteps.findIndex((step) => step.run === "bun run pack:check")
  const conformance = coreSteps.findIndex((step) =>
    stringField(step.run).includes(
      'bun run --cwd packages/waffle test:node-host --archive "$RUNTIME_ARCHIVE"',
    ),
  )
  expect(node).toBeGreaterThanOrEqual(0)
  expect(record(coreSteps[node]?.with)["node-version"]).toBe("${{ env.NODE_VERSION }}")
  expect(record(workflow.env).NODE_VERSION).toBe("26.12.1")
  expect(upload).toBeGreaterThan(pack)
  expect(packCheck).toBeGreaterThan(pack)
  expect(conformance).toBeGreaterThan(packCheck)
  expect(record(coreSteps[conformance]?.env).RUNTIME_ARCHIVE).toBe(archive)
  expect(coreSteps[conformance]?.if).toBe("needs.artifacts.outputs.node_host == 'true'")
  for (const path of [
    "packages/waffle/adapter/node-workers.ts",
    "packages/waffle/support.ts",
    "packages/waffle/core/worker-post.ts",
    "packages/waffle/browser/fs-worker.ts",
    "packages/waffle/proc/owner/service.ts",
    "packages/waffle/vfs/worker/kernel-worker.ts",
    "packages/waffle/tests/node-host/runner.ts",
    "packages/waffle/tests/fixtures/tty-e2e.ts",
    "packages/waffle/tests/fixtures/process-groups-guests.ts",
    "packages/waffle/package.json",
    "packages/waffle/build.ts",
  ])
    expect(selected("node_host", path), path).toBe(true)
  for (const path of ["README.md", "docs/architecture.md", "packages/waffle/tests/vfs.test.ts"])
    expect(selected("node_host", path), path).toBe(false)
  expect(runCentralSelect({ P_NODE_HOST: "false" }).node_host).toBe("false")
  expect(runCentralSelect({ P_NODE_HOST: "true" }).node_host).toBe("true")
  expect(runCentralSelect({ PATHS_OUTCOME: "failure", P_NODE_HOST: "" }).node_host).toBe("true")
})

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url))

/**
 * Real paths, relative to the repository root, of the `entries` and every file they import
 * transitively. Path filters and hashFiles see a symlink's target, never the link, so the closure
 * resolves each one and, as Node does, resolves its imports from the target's directory. An
 * import that resolves to nothing fails instead of being skipped. As loadStockLocks's resolve hook
 * (tools/program-wasi-locks.ts) does, a relative `.js` missing under Waffle's runtime source
 * resolves to its `.ts` sibling. With `dynamic: false` it follows only static imports, for a
 * driver whose `import()` loads code only on a path CI does not run.
 */
function importClosure(entries: readonly string[], { dynamic = true } = {}): string[] {
  const transpiler = new Bun.Transpiler({ loader: "ts" })
  const seen = new Set<string>()
  const pending = entries.map((entry) => join(repositoryRoot, entry))
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    const real = realpathSync(file)
    if (seen.has(real)) continue
    seen.add(real)
    // Data files such as JSON fixtures are inputs, not modules with imports of their own.
    if (!/\.[cm]?[jt]s$/.test(real)) continue
    const imports = transpiler
      .scanImports(readFileSync(real, "utf8"))
      .filter((entry) => entry.path.startsWith("."))
      .filter((entry) => dynamic || entry.kind !== "dynamic-import")
    for (const { path } of imports) {
      const target = resolveImport(real, path)
      if (target === undefined)
        throw new Error(`${relative(repositoryRoot, real)}: unresolved ${path}`)
      pending.push(target)
    }
  }
  return Array.from(seen, (path) => relative(repositoryRoot, path)).toSorted()
}

const runtimeSource = join(repositoryRoot, "packages/waffle/")

/** Directories of the workspace packages under packages/, by package name. */
function workspacePackages(): Map<string, string> {
  const packages = new Map<string, string>()
  for (const entry of readdirSync(join(repositoryRoot, "packages"))) {
    const manifest = join(repositoryRoot, "packages", entry, "package.json")
    if (!existsSync(manifest)) continue
    const name: unknown = JSON.parse(readFileSync(manifest, "utf8")).name
    if (typeof name === "string") packages.set(name, `packages/${entry}`)
  }
  return packages
}

/**
 * Directories of the workspace packages `files` import by name, and of those packages' own
 * runtime dependencies, transitively.
 */
function workspacePackageClosure(files: readonly string[]): string[] {
  const packages = workspacePackages()
  const transpiler = new Bun.Transpiler({ loader: "ts" })
  const directoryOf = (specifier: string) =>
    packages.get(
      specifier
        .split("/")
        .slice(0, specifier.startsWith("@") ? 2 : 1)
        .join("/"),
    )
  const pending = files
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) => transpiler.scanImports(readFileSync(join(repositoryRoot, file), "utf8")))
    .map((entry) => directoryOf(entry.path))
  const seen = new Set<string>()
  while (pending.length > 0) {
    const directory = pending.pop()
    if (directory === undefined || seen.has(directory)) continue
    seen.add(directory)
    const manifest = JSON.parse(
      readFileSync(join(repositoryRoot, directory, "package.json"), "utf8"),
    )
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies }))
      pending.push(packages.get(name))
  }
  return Array.from(seen).toSorted()
}

function resolveImport(importer: string, path: string): string | undefined {
  const target = resolve(dirname(importer), path)
  if (existsSync(target)) return target
  if (!importer.startsWith(runtimeSource) || !path.endsWith(".js")) return undefined
  const source = `${target.slice(0, -".js".length)}.ts`
  return existsSync(source) ? source : undefined
}

/** Pins set once in the workflow env and read by the CPython asset key and its build steps. */
const workflowPins = [
  "NODE_VERSION",
  "WASI_SDK_SHA256",
  "PYTHON_DRIVER_URL",
  "PYTHON_DRIVER_SHA256",
] as const

test("Python's browser gates run in browser-webkit on every CPython build or network input", () => {
  // Every path the retired link-only filter covered still compiles CPython and runs the gates.
  for (const path of [
    ".github/workflows/ci.yml",
    "package.json",
    "packages/python/package.json",
    "bun.lock",
    ".github/actions/release-downloads/action.yml",
    ".github/actions/save-release-downloads/action.yml",
    ".github/actions/setup-tools/action.yml",
    "tools/ci-release-download.ts",
    "tools/program-build-tools.ts",
    "tools/program-optimize.ts",
    "tools/tar-gz.ts",
    "tools/wasi-libc-install.ts",
    "tools/wasi-command-startup-inventory.ts",
    "tools/program-wasi-command.ts",
    "packages/waffle/scripts/wasi-libc.json",
    "packages/waffle/scripts/build-wasi-libc.sh",
    "packages/python/scripts/build-python.ts",
    "packages/python/scripts/python-source.ts",
    "packages/python/third-party/cpython/provenance.json",
    // tools/wasm-format.ts is a symlink; the filter sees its target.
    "packages/waffle/memory/wasm-format.ts",
    // The command harness's own runtime imports.
    "packages/waffle/proc/control.ts",
    "packages/waffle/core/control/errno.ts",
    ".github/actions/wasi-libc-cache/action.yml",
  ])
    expect(selected("python_browser", path), path).toBe(true)
  // The package, its gates, and the network module and host behind CPython's runtime_net imports.
  for (const path of [
    "packages/python/src/index.ts",
    "packages/python/test/network-browser.ts",
    "packages/python/test/browser-page.ts",
    "packages/python/scripts/build-test-assets.ts",
    "packages/waffle/network/src/lib.rs",
    "packages/waffle/browser/net/host.ts",
    "packages/waffle/tooling/build-network.ts",
    ".github/actions/playwright-browsers/action.yml",
  ])
    expect(selected("python_browser", path), path).toBe(true)
  for (const path of [
    "README.md",
    "docs/host-abi.md",
    "site/src/pages/index.astro",
    "packages/git/src/git.ts",
    "packages/coreutils/package.json",
    "packages/waffle/proc/abi.ts",
    "packages/waffle/tests/sockets-libc.test.ts",
    "packages/waffle-relay/src/tcp-client.ts",
  ])
    expect(selected("python_browser", path), path).toBe(false)

  // The compile's cache key hashes exactly the real paths of the asset script's and command
  // harness's import closures plus the CPython and libc sources, and the filter selects each one.
  const restore = browserWebkitSteps.find((step) => step.id === "python-assets")
  const key = String(record(restore?.with).key)
  const keyInputs = Array.from(
    key.match(/hashFiles\((.*)\)/)?.[1]?.matchAll(/'([^']+)'/g) ?? [],
    (match) => match[1]!,
  )
  const closure = importClosure([
    "packages/python/scripts/build-test-assets.ts",
    "tools/program-wasi-command.ts",
  ])
  expect(closure).toContain("packages/python/scripts/build-python.ts")
  expect(closure).toContain("tools/program-preparation.ts")
  expect(closure).toContain("packages/waffle/memory/wasm-format.ts")
  expect(closure).toContain("packages/waffle/proc/control.ts")
  expect(closure).not.toContain("tools/wasm-format.ts")
  expect(keyInputs.toSorted()).toEqual(
    closure
      .concat([
        "packages/python/third-party/cpython/**",
        "packages/waffle/scripts/wasi-libc.json",
        "packages/waffle/scripts/build-wasi-libc.sh",
      ])
      .toSorted(),
  )
  for (const pattern of keyInputs)
    expect(selected("python_browser", pattern.replace("/**", "/provenance.json")), pattern).toBe(
      true,
    )
  expect(() => importClosure(["packages/python/test/missing-entry.ts"])).toThrow()
  // Pins live once in the workflow env; the key and the steps read them from there.
  const env = record(workflow.env)
  for (const name of workflowPins) expect(typeof env[name], name).toBe("string")
  expect(key).toStartWith(
    "python-test-assets-v2-${{ runner.os }}-${{ runner.arch }}-sdk-${{ env.WASI_SDK_SHA256 }}-node-${{ env.NODE_VERSION }}-driver-${{ env.PYTHON_DRIVER_SHA256 }}-${{ hashFiles(",
  )
  const rawCi = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8")
  for (const name of workflowPins) expect(rawCi.split(String(env[name])).length - 1, name).toBe(1)
  expect(
    record(browserWebkitSteps.find((step) => step.uses === "./.github/actions/setup-tools")?.with)[
      "node-version"
    ],
  ).toBe("${{ env.NODE_VERSION }}")

  // Restore, compile only on a miss, run both gates in all three engines after the job's one
  // Playwright install, and save the assets once the job passed. browser-parallel runs neither.
  const python = "needs.artifacts.outputs.python_browser == 'true'"
  const miss = `${python} && steps.python-assets.outputs.cache-hit != 'true'`
  const named = (name: string) => browserWebkitSteps.findIndex((step) => step.name === name)
  const build = named("Build CPython test assets on a cache miss")
  const save = named("Save verified CPython test assets after the job passes")
  const install = named("Install Playwright browsers and system dependencies")
  const gates = named("Run Python's browser and network gates in all three engines")
  const sdk = browserWebkitSteps.findIndex((step) => step.id === "sdk")
  expect(restore?.uses).toBe("actions/cache/restore@v4")
  expect(restore?.if).toBe(python)
  expect(record(restore?.with).path).toBe("packages/python/assets")
  expect(browserWebkitSteps.indexOf(record(restore))).toBeLessThan(sdk)
  expect(String(browserWebkitSteps[sdk]?.if)).toContain(`(${miss})`)
  expect(browserWebkitSteps[build]?.if).toBe(miss)
  const buildRun = String(browserWebkitSteps[build]?.run)
  expect(buildRun).toContain(
    'node packages/python/scripts/build-test-assets.ts packages/python/assets "$RUNNER_TEMP/python-build"',
  )
  expect(buildRun).toContain('node tools/ci-release-download.ts "$PYTHON_DRIVER_URL" "$archive"')
  expect(buildRun).toContain(`printf '%s  %s\\n' "$PYTHON_DRIVER_SHA256" "$archive"`)
  const libcCache = browserWebkitSteps.find(
    (step) => step.name === "Cache singular patched libc for the CPython compile",
  )
  expect(libcCache?.uses).toBe("./.github/actions/wasi-libc-cache")
  expect(libcCache?.if).toBe(miss)
  expect(save).toBeGreaterThan(gates)
  expect(browserWebkitSteps[save]?.if).toBe(`success() && ${miss}`)
  expect(record(browserWebkitSteps[save]?.with)).toEqual({
    path: "packages/python/assets",
    key: "${{ steps.python-assets.outputs.cache-primary-key }}",
  })
  expect(gates).toBeGreaterThan(install)
  // After the libc and WebKit gates, so a Python failure does not hide their results.
  const libcGate = browserWebkitSteps.findIndex((step) => step.run === "bun run test:libc")
  const webkitMatrix = browserWebkitSteps.findIndex((step) => step.id === "browser-tests")
  expect(libcGate).toBeGreaterThan(0)
  expect(webkitMatrix).toBeGreaterThan(0)
  expect(gates).toBeGreaterThan(Math.max(libcGate, webkitMatrix))
  expect(browserWebkitSteps[gates]?.if).toBe(python)
  expect(String(browserWebkitSteps[gates]?.run).trim().split("\n")).toEqual([
    "bun run --cwd packages/python test:browser -- chromium firefox webkit",
    "bun run --cwd packages/python test:network:browser -- chromium firefox webkit",
  ])
  const runs = (steps: readonly Record<string, unknown>[]) =>
    steps.map((step) => stringField(step.run)).join("\n")
  for (const steps of [browserParallelSteps, programsSteps, coreSteps]) {
    expect(runs(steps)).not.toContain("build-test-assets.ts")
    expect(runs(steps)).not.toContain("test:network:browser")
    expect(runs(steps)).not.toContain("--cwd packages/python test:browser")
  }
})

test("the Python browser filter selects every file the gates' scripts and pages import", () => {
  // Each gate step runs a package script that is `bun <file>`; that file names the page it
  // bundles with runBrowserPage. The filter selects the import closure of all of them.
  const gate = browserWebkitSteps.find((step) =>
    stringField(step.run).includes("--cwd packages/python test:browser"),
  )
  const packageScripts = record(
    record(JSON.parse(readFileSync(join(repositoryRoot, "packages/python/package.json"), "utf8")))
      .scripts,
  )
  const entries = Array.from(
    String(gate?.run).matchAll(/bun run --cwd packages\/python (\S+)/g),
    (match) => {
      const script = String(packageScripts[match[1]!]).match(/^bun (test\/\S+\.ts)$/)?.[1]
      if (!script) throw new Error(`${match[1]} runs no test file`)
      return `packages/python/${script}`
    },
  )
  expect(entries).toEqual([
    "packages/python/test/browser.ts",
    "packages/python/test/network-browser.ts",
  ])
  const pages = entries.flatMap((entry) =>
    Array.from(
      readFileSync(join(repositoryRoot, entry), "utf8").matchAll(
        /runBrowserPage\(\s*\w+,\s*"([^"]+)"/g,
      ),
      (match) => `packages/python/test/${match[1]!}`,
    ),
  )
  expect(pages).toEqual([
    "packages/python/test/browser-main.ts",
    "packages/python/test/network-browser-main.ts",
  ])
  const closure = importClosure(entries.concat(pages))
  expect(closure).toContain("packages/waffle/tests/dns-world.ts")
  expect(closure).toContain("packages/waffle/testing/browser-session-bus.ts")
  for (const path of closure) expect(selected("python_browser", path), path).toBe(true)
})

/** The path filters behind a selection output, following its `any` and `pick` derivation. */
function filtersBehind(output: string): string[] {
  const script = String(select?.run)
  const combined = script.match(new RegExp(`^ *${output}=\\$\\(any (.*)\\)$`, "m"))
  if (combined)
    return Array.from(combined[1]!.matchAll(/"\$([a-z0-9_]+)"/g), (match) =>
      filtersBehind(match[1]!),
    ).flat()
  const picked = script.match(new RegExp(`^ *${output}=\\$\\(pick "\\$(P_[A-Z0-9_]+)"\\)$`, "m"))
  if (!picked) throw new Error(`no selection derivation for ${output}`)
  const source = String(record(select?.env)[picked[1]!]).match(
    /steps\.paths\.outputs\.([a-z0-9_]+)/,
  )
  if (!source) throw new Error(`${picked[1]} reads no path filter`)
  return [source[1]!]
}

test("one composite action owns the patched libc cache for every job that restores it", () => {
  const libcCache = programsSteps.find(
    (step) => step.name === "Cache singular patched libc for guest programs",
  )
  expect(libcCache?.uses).toBe("./.github/actions/wasi-libc-cache")
  expect(libcCache?.if).toBe("needs.artifacts.outputs.need_wasi_libc == 'true'")
  const libcAction = readFileSync(
    new URL("../../../.github/actions/wasi-libc-cache/action.yml", import.meta.url),
    "utf8",
  )
  expect(libcAction).toContain("key: wasi-libc-34.0-runner-temp-v1-")
  // Every filter that selects the programs job's libc restore, and the CPython compile's, selects
  // the action that defines it.
  const consumers = filtersBehind("need_wasi_libc")
  expect(consumers).toContain("findutils")
  expect(consumers).toContain("coreutils")
  expect(consumers.length).toBeGreaterThanOrEqual(10)
  for (const name of consumers.concat(["python_browser"]))
    expect(selected(name, ".github/actions/wasi-libc-cache/action.yml"), name).toBe(true)
})

test("test:libc runs the pinned libc oracle fixtures under Node after the browser engines", () => {
  expect(NODE_HOST_LIBC_FIXTURES).toEqual([
    "libc-process",
    "libc-posix-spawn-exec",
    "libc-posix-wiring",
    "libc-proc",
    "libc-pipe-fstat",
    "libc-descriptor-io",
    "libc-socket-poll",
    "libc-socket-unconnected",
    "libc-socket-refused-connect",
    "libc-poll-fd-state",
    "libc-sjlj",
    "s1b-signal-dispatch",
    "s2a-sigchld-waitid",
    "s2b-sigpipe",
    "s3-timers-sleep",
  ])
  // The job that runs test:libc installs the pinned Node line the Node leg requires.
  const node = browserWebkitSteps.findIndex((step) => step.uses === "./.github/actions/setup-tools")
  const libc = browserWebkitSteps.findIndex((step) => step.run === "bun run test:libc")
  expect(node).toBeGreaterThanOrEqual(0)
  expect(record(browserWebkitSteps[node]?.with)["node-version"]).toBe("${{ env.NODE_VERSION }}")
  expect(libc).toBeGreaterThan(node)
  // The Node leg's inputs select the libc gate, so a Node host change reruns it.
  for (const path of [
    "packages/waffle/adapter/node-workers.ts",
    "packages/waffle/build.ts",
    "packages/waffle/tests/node-host/runner.ts",
    "packages/waffle/tests/node-host/cases.ts",
    "packages/waffle/tests/fixtures/libc-pipe-fstat.c",
    "packages/waffle/tests/fixtures/libc-pipe-fstat.expected",
  ])
    expect(selected("libc", path), path).toBe(true)
  // test:libc passes the browser engines and Node the same list, and the Node run refuses any other.
  expect(workerOracleFixtureArgs()).toEqual(
    NODE_HOST_LIBC_FIXTURES.flatMap((name) => ["--fixture", name]),
  )
})
