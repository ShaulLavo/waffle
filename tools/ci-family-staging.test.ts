// A program family's index imports each program's staged receipt (`#prepared/<name>`), so it loads
// only once the whole family is staged. Every CI step that loads an index, directly or through
// another package such as base, runs after the steps that stage the family's last programs, and
// only when its `if:` condition guarantees those steps ran and succeeded.
//
// The resolver (ci-step-launches.ts and ci-shell-launches.ts) reports every command form it does
// not model as unresolved, and an unresolved command fails this test unless it is listed below with
// a reason.
//
// Threat model: the check catches honest mistakes in our own workflows. Deliberate evasion is a
// non-goal, as are commands put on PATH through $GITHUB_PATH and what a static scan cannot see,
// listed in ci-shell-launches.ts. The scope is ci.yml: the release workflows stage families through
// their own routes, which the check does not model.
import { YAML } from "bun"
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  clauses,
  knownClauses,
  runsAfterFailure,
  selectionImplications,
} from "./ci-step-conditions.ts"
import { scriptLaunch, type Launch, type Unresolved } from "./ci-shell-launches.ts"
import { jobLaunches } from "./ci-step-launches.ts"
import {
  overlayWorkspace,
  packageDirectories,
  record,
  repositoryWorkspace,
  resolveImport,
  text,
  type Workspace,
} from "./ci-workspace.ts"

const root = fileURLToPath(new URL("../", import.meta.url))
const repository = repositoryWorkspace(root)
const workflow = record(YAML.parse(repository.read(".github/workflows/ci.yml")))
const jobs = record(workflow.jobs)
const implications = selectionImplications(jobs)
const transpiler = new Bun.Transpiler({ loader: "ts" })

/**
 * The step that stages every program of a family and, when that step runs only on a staged-cache
 * miss, the step that restores the staged family on a hit.
 */
interface Staging {
  readonly staged: string
  readonly restored?: string
}

const programsStaging: Readonly<Record<string, Staging>> = {
  awk: { staged: "Build awk", restored: "Verify and restore staged awk snapshot" },
  coreutils: {
    staged: "Build remaining coreutils",
    restored: "Verify and restore staged coreutils snapshot",
  },
  diffutils: {
    staged: "Build diffutils",
    restored: "Verify and restore staged diffutils snapshot",
  },
  findutils: {
    staged: "Build and populate staged findutils snapshot",
    restored: "Verify and restore staged findutils snapshot",
  },
  "git-wasi": { staged: "Build git-wasi", restored: "Verify and restore staged git-wasi snapshot" },
  grep: { staged: "Build and qualify grep and ripgrep" },
  jq: { staged: "Build jq", restored: "Verify and restore staged jq snapshot" },
  ripgrep: { staged: "Build ripgrep", restored: "Verify and restore staged ripgrep snapshot" },
  sed: { staged: "Build sed", restored: "Verify and restore staged sed snapshot" },
  tar: { staged: "Build tar", restored: "Verify and restore staged tar snapshot" },
}

/** Per job, how each family it loads is staged. A job not listed loads no family index. */
const stagingSteps: Readonly<Record<string, Readonly<Record<string, Staging>>>> = {
  programs: programsStaging,
  "browser-webkit": {
    python: {
      staged: "Build CPython test assets on a cache miss",
      restored: "Restore CPython test assets",
    },
  },
}

const NATIVE = "a native program, which starts no bun or node"

/**
 * Entries the scan does not follow wherever they appear: dependencies, programs outside the
 * workspace and files the runner provides, each with why it loads no workspace source.
 */
const externalEntries: Readonly<Record<string, string>> = {
  $STANDARDS_CLI:
    "the standards CLI is a published package unpacked into the runner's temp directory and runs no workspace source",
  standards: "the standards CLI dependency runs linters and reports, never workspace source",
  tsc: "TypeScript's compiler checks the files it reads without running them",
  typescript: "TypeScript's compiler checks the files it reads without running them",
  "bun-wasm": "the Bun adapter dependency prepares its own build from its own sources",
  "bunx playwright": "Playwright's CLI installs browsers and their system packages",
  "/etc/os-release": "the OS release file only sets variables",
  ".build/binaryen-version_133/bin/wasm-opt": NATIVE,
  "$RUNNER_TEMP/sccache-bin/sccache": NATIVE,
  "$HOME/downloader/bin/wasmtime": NATIVE,
}

/** Commands, keyed `job: "step": command`, that the scan cannot follow, with why none loads a family. */
const opaqueCommands: Readonly<Record<string, string>> = {
  'programs: "Build or verify only the pinned GNU date native oracle": setsid timeout --kill-after=5s 600s node $here/build-native-date-oracle.ts':
    "provision-native-date.sh runs the oracle builder beside it, which the same step then runs by its workspace path",
}

const CACHE_MISS = /^steps\.([\w-]+)\.outputs\.cache-hit != 'true'$/

function importsPrepared(path: string): boolean {
  const imports = transpiler.scanImports(repository.read(path))
  return imports.some((entry) => entry.path.startsWith("#prepared/"))
}

/** Families whose index imports staged receipts, by the index's path. */
const stagedFamilyIndexes = new Map(
  Array.from(packageDirectories(repository).values()).flatMap((directory): [string, string][] => {
    const index = `${directory}/src/index.ts`
    if (!repository.files.has(index) || !importsPrepared(index)) return []
    return [[index, directory.slice("packages/".length)]]
  }),
)

/** The staged families whose index `files` load, following workspace source imports. */
function familiesLoaded(workspace: Workspace, files: readonly string[]): Set<string> {
  const families = new Set<string>()
  const seen = new Set<string>()
  const pending = Array.from(files)
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file) || file.includes("/dist/")) continue
    seen.add(file)
    const family = stagedFamilyIndexes.get(file)
    if (family) families.add(family)
    for (const { path } of transpiler.scanImports(workspace.read(file))) {
      const target = resolveImport(workspace, file, path)
      if (target) pending.push(target)
    }
  }
  return families
}

/** Clauses that together guarantee the family is staged, or why the staging steps cannot. */
function stagingConditions(
  steps: readonly Record<string, unknown>[],
  staging: Staging,
): string[] | string {
  const staged = steps.find((step) => step.name === staging.staged)!
  const restored = steps.find((step) => step.name === staging.restored)
  const tolerant = [staged, restored].find((step) => mayFail(step))
  if (tolerant !== undefined) return `but "${text(tolerant.name)}" may fail without failing the job`
  const builds = clauses(staged.if)
  const cache = builds.map((clause) => CACHE_MISS.exec(clause)?.[1]).find(Boolean)
  if (cache === undefined) {
    if (staging.restored === undefined) return builds
    return `but "${staging.staged}" does not run on a cache miss only`
  }
  if (restored === undefined) {
    return `but nothing restores a hit when "${staging.staged}" is skipped`
  }
  const hit = `steps.${cache}.outputs.cache-hit == 'true'`
  const restores = clauses(restored.if)
  if (restored.id !== cache && !restores.includes(hit)) {
    return `but "${staging.restored}" does not run on a ${cache} hit`
  }
  const miss = `steps.${cache}.outputs.cache-hit != 'true'`
  return builds.concat(restores).filter((clause) => clause !== hit && clause !== miss)
}

/** Whether a step may fail while the job carries on: any `continue-on-error` but `false`. */
function mayFail(step: Record<string, unknown> | undefined): boolean {
  const value = step?.["continue-on-error"]
  return value !== undefined && value !== false
}

function stepIndex(steps: readonly Record<string, unknown>[], name: string | undefined): number {
  return name === undefined ? -1 : steps.findIndex((step) => step.name === name)
}

/** Why the step at `index`, gated by `conditions`, may load a family `staging` has not staged. */
function familyProblem(
  job: Record<string, unknown>,
  index: number,
  conditions: readonly unknown[],
  staging: Staging | undefined,
): string {
  const steps = Array.isArray(job.steps) ? job.steps.map(record) : []
  if (staging === undefined) return "before it is staged"
  const stagedAt = stepIndex(steps, staging.staged)
  if (stagedAt < 0 || index < stagedAt) return "before it is staged"
  if (index <= stepIndex(steps, staging.restored)) return "before a cache hit restores it"
  if (runsAfterFailure(job, conditions)) {
    return "even after a failed or cancelled step, so staging may not have run"
  }
  const required = stagingConditions(steps, staging)
  if (typeof required === "string") return required
  const known = knownClauses(implications, job, steps, index, conditions)
  const missing = Array.from(new Set(required)).filter((clause) => !known.has(clause))
  if (missing.length === 0) return ""
  return `when its staging steps may not run (${missing.join(" && ")})`
}

interface ProblemOptions {
  readonly workspace?: Workspace
  readonly workflow?: Record<string, unknown>
  readonly opaque?: Readonly<Record<string, string>>
  /** Collects the allowlist entries the job relies on. */
  readonly used?: Set<string>
}

/** Why an unresolved command fails the check, or undefined when an allowlist entry excuses it. */
function unexcused(
  key: string,
  command: Unresolved,
  opaque: Readonly<Record<string, string>>,
  used: Set<string>,
): string | undefined {
  if (command.entry !== undefined && Object.hasOwn(externalEntries, command.entry)) {
    used.add(command.entry)
    return undefined
  }
  const opaqueKey = `${key}: ${command.command}`
  if (Object.hasOwn(opaque, opaqueKey)) {
    used.add(opaqueKey)
    return undefined
  }
  return `${key} runs \`${command.command}\`, which the scan cannot follow: ${command.reason}`
}

/** Each place a job loads a family index it may not have staged, or runs a command the scan cannot follow. */
async function jobProblems(
  jobName: string,
  job: Record<string, unknown>,
  options: ProblemOptions = {},
): Promise<string[]> {
  const workspace = options.workspace ?? repository
  const opaque = options.opaque ?? opaqueCommands
  const used = options.used ?? new Set<string>()
  const staging = stagingSteps[jobName] ?? {}
  const problems = new Set<string>()
  for (const step of await jobLaunches(workspace, options.workflow ?? workflow, job)) {
    const key = `${jobName}: "${step.name}"`
    for (const command of step.launch.unresolved) {
      const problem = unexcused(key, command, opaque, used)
      if (problem !== undefined) problems.add(problem)
    }
    for (const family of familiesLoaded(workspace, step.launch.files)) {
      const problem = familyProblem(job, step.index, step.conditions, staging[family])
      if (problem) problems.add(`${key} loads the ${family} index ${problem}`)
    }
  }
  return Array.from(problems)
}

function launch(script: string, workspace: Workspace = repository): Promise<Launch> {
  return scriptLaunch(workspace, script, ".")
}

async function loads(script: string, workspace: Workspace = repository): Promise<string[]> {
  const result = await launch(script, workspace)
  expect(result.unresolved, script).toEqual([])
  return Array.from(familiesLoaded(workspace, result.files)).toSorted()
}

/** The distinct reasons a script is unresolved; a script may reach one command from many places. */
async function reasons(script: string, workspace: Workspace = repository): Promise<string[]> {
  const found = (await launch(script, workspace)).unresolved.map((entry) => entry.reason)
  return Array.from(new Set(found))
}

const programs = record(jobs.programs)
const programSteps = Array.isArray(programs.steps) ? programs.steps.map(record) : []
const echo = "bun test packages/coreutils/tests/echo"
const tool = "bun tools/ci-bootstrap-tools.ts"
const inCoreutils = "bun run --cwd ../coreutils test:echo:wasi"
const unknownDirectory = "the working directory is unknown"
const optionsReason = "the script sets NODE_OPTIONS or BUN_OPTIONS"
const expansion = "the command name is a shell expansion or pattern"
const grep = 'cd "$GITHUB_WORKSPACE/packages/grep"'

function withSteps(steps: readonly Record<string, unknown>[]): Record<string, unknown> {
  return { ...programs, steps }
}

test("the resolver follows package scripts, test filters, wrappers and imports to the family indexes", async () => {
  expect(await loads("bun run --cwd packages/coreutils test:echo:wasi")).toEqual(["coreutils"])
  expect(await loads(echo)).toEqual(["coreutils"])
  expect(await loads("bun test tools/family-metadata.test.ts")).toEqual(
    ["coreutils", "findutils", "grep", "ripgrep", "sed"].toSorted(),
  )
  expect(await loads("node --test tools/program-family-manifest.test.ts")).toHaveLength(5)
  expect(
    await loads('node "$GITHUB_WORKSPACE/tools/program-family-manifest.test.ts"'),
  ).toHaveLength(5)
  expect(
    await loads(
      `cd "$GITHUB_WORKSPACE/packages/coreutils" && ${echo.replace("packages/coreutils/", "")}`,
    ),
  ).toEqual(["coreutils"])
  expect(await loads(`"bun" test packages/coreutils/tests/echo`)).toEqual(["coreutils"])
  expect(await loads(`timeout 60 env -u CI ${echo}`)).toEqual(["coreutils"])
  expect(await loads(`\\bun test packages/coreutils/tests/echo`)).toEqual(["coreutils"])
  expect(await loads(`b\\un test packages/coreutils/tests/echo`)).toEqual(["coreutils"])
  expect(await loads(`command ${echo}`)).toEqual(["coreutils"])
  expect(await loads("command -v bun")).toEqual([])
  expect(await loads(`x=$(${echo})`)).toEqual(["coreutils"])
  expect(await loads("bun -e 'import \"@waffle-os/coreutils\"'")).toEqual(["coreutils"])
  expect(await loads("bun run programs:gh")).toEqual([])
  const staged = Object.values(stagingSteps).flatMap((families) => Object.keys(families))
  expect(staged.toSorted()).toEqual(Array.from(stagedFamilyIndexes.values()).toSorted())
})

test("a missing entry, test filter or file is unresolved", async () => {
  for (const command of [
    "bun run no-such-script",
    "bun test no-such-test-filter",
    'node "$SOME_TOOL/cli.js"',
    "node --test no-such-file.test.ts",
    "node tools/no-such-tool.ts",
    'bun -e "$CODE"',
  ]) {
    expect(await reasons(command), command).toHaveLength(1)
  }
})

test("a condition with a top-level || is one clause", async () => {
  const either =
    "needs.artifacts.outputs.coreutils == 'true' && github.event_name == 'push' || github.event_name == 'workflow_dispatch'"
  expect(clauses(either)).toEqual([either])
  expect(clauses("(a == 'x' && b == 'y') && c == 'z'")).toEqual([
    "a == 'x'",
    "b == 'y'",
    "c == 'z'",
  ])
  expect(clauses("(a == 'x' || b == 'y') && c == 'z'")).toEqual([
    "a == 'x' || b == 'y'",
    "c == 'z'",
  ])
  expect(clauses("contains(x, ' && ') && c == 'z'")).toEqual(["contains(x, ' && ')", "c == 'z'"])
  const step = { name: "Run echo on push or dispatch", if: either, run: echo }
  expect(await jobProblems("programs", withSteps(programSteps.concat(step)))).toEqual([
    `programs: "${step.name}" loads the coreutils index when its staging steps may not run (needs.artifacts.outputs.coreutils == 'true')`,
  ])
})

test("a directory change, a workspace filter or an invocation with no entry is unresolved", async () => {
  expect(await reasons("cd packages/grep && bun run test")).toEqual([unknownDirectory])
  expect(await reasons("pushd packages/grep; bun run test")).toEqual([unknownDirectory])
  for (const filter of [
    "bun run --filter=@waffle-os/grep test",
    "bun run --filter @waffle-os/grep test",
    "bun --filter '*' test",
    "bun run -F @waffle-os/grep test",
  ]) {
    const found = await reasons(filter)
    expect(found, filter).toHaveLength(1)
    expect(found[0], filter).toMatch(/^the flag (?:--filter|-F)\b/)
  }
  for (const stdin of ["bun < script.ts", "node <<'EOF'\nconsole.log(1)\nEOF", "bun", "node -"]) {
    expect(await reasons(stdin), stdin).toHaveLength(1)
  }
  expect(await reasons("xargs bun < list")).toEqual(["its argument bun names a runner"])
  expect(await reasons("bash <<'EOF'\nbun x\nEOF")).toEqual([
    "the shell reads its script from stdin",
  ])
})

test("job and workflow default working directories apply to run steps", async () => {
  const job = { steps: [{ name: "Run grep tests", run: "bun run test" }] }
  const expected = ['probe: "Run grep tests" loads the grep index before it is staged']
  const inPackage = { ...job, defaults: { run: { "working-directory": "packages/grep" } } }
  expect(await jobProblems("probe", inPackage)).toEqual(expected)
  const defaults = { run: { "working-directory": "packages/grep" } }
  expect(await jobProblems("probe", job, { workflow: { ...workflow, defaults } })).toEqual(expected)
})

test("attached code or preload values and options variables are unresolved", async () => {
  for (const command of [
    "bun --preload=./x.ts tools/family-metadata.test.ts",
    "node --import=./x.ts tools/ci-bootstrap-tools.ts",
    "node --require=./x.ts tools/ci-bootstrap-tools.ts",
    "bun --eval='import \"x\"'",
    "node -e='1'",
    "bun --smol tools/ci-bootstrap-tools.ts",
  ]) {
    expect(await reasons(command), command).toHaveLength(1)
  }
  for (const command of [
    `NODE_OPTIONS=--import=./x.ts ${tool}`,
    `env BUN_OPTIONS=--preload=./x.ts ${tool}`,
    `export NODE_OPTIONS=--import=./x.ts\n${tool}`,
    `declare -x BUN_OPTIONS=--preload=./x.ts\n${tool}`,
    `readonly NODE_OPTIONS\n${tool}`,
  ]) {
    expect(await reasons(command), command).toEqual([optionsReason])
  }
  const run = { name: "Run a tool", run: tool }
  const exported = { name: "Export", run: 'echo "NODE_OPTIONS=--import=./x.ts" >> "$GITHUB_ENV"' }
  const cases: [Record<string, unknown>, Record<string, unknown>][] = [
    [{ steps: [{ ...run, env: { NODE_OPTIONS: "--import=./x.ts" } }] }, workflow],
    [{ env: { BUN_OPTIONS: "--preload=./x.ts" }, steps: [run] }, workflow],
    [{ steps: [exported, run] }, workflow],
    [{ steps: [run] }, { ...workflow, env: { NODE_OPTIONS: "--import=./x.ts" } }],
  ]
  for (const [job, root] of cases) {
    const problems = await jobProblems("probe", job, { workflow: root })
    expect(problems, JSON.stringify(job)).toHaveLength(1)
    expect(problems[0], JSON.stringify(job)).toContain("NODE_OPTIONS or BUN_OPTIONS")
  }
})

test("pre and post scripts, lifecycle scripts and --ignore-scripts follow Bun", async () => {
  const fixture = overlayWorkspace(repository, {
    "packages/probe/package.json": JSON.stringify({
      name: "@probe/scripts",
      scripts: { pretest: "true", test: "true", posttest: inCoreutils, prepare: inCoreutils },
    }),
  })
  expect(await loads("bun run --cwd packages/probe test", fixture)).toEqual(["coreutils"])
  expect(await loads("bun --cwd packages/probe pm pack", fixture)).toEqual(["coreutils"])
  expect(await loads("bun install --frozen-lockfile", fixture)).toContain("coreutils")
  expect(await loads("bun install --frozen-lockfile --ignore-scripts", fixture)).toEqual([])
})

test("other package runners, eval, untracked files and dependencies are unresolved", async () => {
  for (const command of [
    "npx tsx x.ts",
    "npm test",
    "pnpm run x",
    "yarn x",
    "bunx x",
    'eval "$X"',
    "$RUNNER x",
    "./not-tracked.sh",
    "bash scripts/with-build-cache.sh bun x",
    "cd /tmp && bun run test",
    "bun build tools/ci-workspace.ts",
    "bun x playwright",
    "bun exec 'bun run test'",
  ]) {
    expect(await reasons(command), command).toHaveLength(1)
  }
  expect((await launch(". /etc/os-release")).unresolved[0]?.entry).toBe("/etc/os-release")
  expect((await launch("bunx playwright install")).unresolved[0]?.entry).toBe("bunx playwright")
  expect((await launch("bun node_modules/some-package/cli.js")).unresolved).toEqual([
    {
      command: "bun node_modules/some-package/cli.js",
      reason: "it runs a dependency",
      entry: "some-package",
    },
  ])
})

test("local composite actions are followed and other shells are unresolved", async () => {
  const fixture = overlayWorkspace(repository, {
    ".github/actions/probe/action.yml": YAML.stringify({
      name: "Probe",
      runs: {
        using: "composite",
        steps: [
          { name: "Run echo", shell: "bash", run: echo },
          { name: "Run pwsh", shell: "pwsh", run: "Write-Output 1" },
        ],
      },
    }),
  })
  const job = { steps: [{ name: "Probe", uses: "./.github/actions/probe" }] }
  expect(await jobProblems("probe", job, { workspace: fixture })).toEqual([
    'probe: "Probe › Run echo" loads the coreutils index before it is staged',
    'probe: "Probe › Run pwsh" runs `Write-Output 1`, which the scan cannot follow: the pwsh shell is not modelled',
  ])
})

test("a step that may load a family before it is staged fails the check", async () => {
  const early: Record<string, unknown> = { name: "Run echo early", run: echo }
  expect(await jobProblems("programs", withSteps([early].concat(programSteps)))).toEqual([
    'programs: "Run echo early" loads the coreutils index before it is staged',
  ])
  const late = {
    name: "Run echo when only sed is selected",
    if: "needs.artifacts.outputs.sed == 'true'",
    run: echo,
  }
  expect(await jobProblems("programs", withSteps(programSteps.concat(late)))).toEqual([
    `programs: "${late.name}" loads the coreutils index when its staging steps may not run (needs.artifacts.outputs.coreutils == 'true')`,
  ])
  const restore = "Verify and restore staged coreutils snapshot"
  const unrestored = programSteps.map((step) =>
    step.name === restore ? { ...step, if: "needs.artifacts.outputs.coreutils == 'true'" } : step,
  )
  expect(await jobProblems("programs", withSteps(unrestored))).toContain(
    `programs: "Pack and qualify coreutils" loads the coreutils index but "${restore}" does not run on a coreutils-staged hit`,
  )
})

test("a status function does not imply staging", async () => {
  for (const status of ["always()", "failure()", "!cancelled()", "cancelled()"]) {
    const step = {
      name: "Run echo after a failure",
      if: `${status} && needs.artifacts.outputs.coreutils == 'true'`,
      run: echo,
    }
    expect(await jobProblems("programs", withSteps(programSteps.concat(step))), status).toEqual([
      `programs: "${step.name}" loads the coreutils index even after a failed or cancelled step, so staging may not have run`,
    ])
  }
})

test("an unresolved command is reported once and excused only by its own entry", async () => {
  const step = { name: "Mixed", run: "npx a\nnpx a\nnpx b" }
  const opaque = { 'probe: "Mixed": npx a': "fixture" }
  const used = new Set<string>()
  expect(await jobProblems("probe", { steps: [step] }, { opaque, used })).toEqual([
    'probe: "Mixed" runs `npx b`, which the scan cannot follow: npx runs packages the scan does not model',
  ])
  expect(Array.from(used)).toEqual(['probe: "Mixed": npx a'])
})

test("a directory change in a function or a sourced file reaches the caller", async () => {
  expect(await reasons("f() { cd packages/grep; }\nf\nbun run test")).toEqual([unknownDirectory])
  expect(await loads("f() { echo; }\nf\nbun run programs:gh")).toEqual([])
  const fixture = overlayWorkspace(repository, {
    "scripts/probe-relative.sh": "cd packages/grep\n",
    "scripts/probe-absolute.sh": 'cd "$GITHUB_WORKSPACE/packages/grep"\n',
  })
  const relative = await launch(". scripts/probe-relative.sh\nbun run test", fixture)
  expect(relative.unresolved.map((entry) => entry.reason)).toEqual([unknownDirectory])
  expect(await loads("source scripts/probe-absolute.sh\nbun run test", fixture)).toEqual(["grep"])
  expect(await loads("bash scripts/probe-relative.sh\nbun run programs:gh", fixture)).toEqual([])
  expect(await reasons(". /etc/os-release\nbun run test")).toEqual([
    "it runs a file that is not a tracked shell script",
    unknownDirectory,
  ])
})

test("command strings, traps, aliases and runner arguments are unresolved", async () => {
  for (const command of [
    "bash -c 'bun run test'",
    "sh -ec 'bun run test'",
    "bash -lc true",
    "zsh -xc 'bun run test'",
    "fish scripts/x.fish",
    "alias b=bun",
    "env -iS 'bun run test'",
    "env --split-string='bun run test'",
    "env -C packages/grep bun run test",
    "xargs -I{} sh -c 'bun {}'",
    "script -qc 'bun run test' /dev/null",
    "flock /tmp/lock -c 'bun run test'",
    "trap 'bun run test' EXIT",
    "trap -- 'bun run test' EXIT",
    'trap "$ACTION" EXIT',
  ]) {
    expect(await reasons(command), command).toHaveLength(1)
  }
  expect(await loads("trap 'rm -rf -- \"$scratch\"' EXIT\ntrap - EXIT\ntrap -- - EXIT")).toEqual([])
  expect(await loads("cleanup() { rm -f x; }\ntrap cleanup EXIT")).toEqual([])
  expect(await loads("sha256sum bun.lock node_modules/.bin/x")).toEqual([])
})

test("a shell value forwarded to a script or function as a command is unresolved", async () => {
  const forwarded = 'bash scripts/with-build-cache.sh "$BUN" test packages/coreutils/tests/echo'
  expect(await reasons(forwarded)).toEqual([expansion])
  expect(await reasons('f() { "$@"; }\nf "$BUN" x')).toEqual([expansion])
  expect(await loads('f() { echo "$@"; }\nf "$X"')).toEqual([])
})

test("a script run through an unmodelled command is unresolved, and through a forwarding wrapper is followed", async () => {
  const fixture = overlayWorkspace(repository, { "scripts/rv-echo.sh": `${echo}\n` })
  expect(await reasons("xvfb-run -a bash scripts/rv-echo.sh", fixture)).toEqual([
    "its argument bash names a shell",
  ])
  expect(await reasons("sudo -E ./scripts/rv-echo.sh", fixture)).toEqual([
    "its argument ./scripts/rv-echo.sh names a tracked script",
  ])
  expect(await reasons("sudo /usr/local/bin/bun x", fixture)).toEqual([
    "its argument /usr/local/bin/bun names a runner",
  ])
  for (const command of [
    "/usr/bin/time -o t.txt bash scripts/rv-echo.sh",
    "bash scripts/with-build-cache.sh ./scripts/rv-echo.sh",
    "bash scripts/with-build-cache.sh bash scripts/rv-echo.sh",
    `bash scripts/with-build-cache.sh ${echo}`,
    'f() { "$@"; }\nf ./scripts/rv-echo.sh',
    'f() { shift; "$@"; }\nf label bash scripts/rv-echo.sh',
    'set -euo pipefail -- bash scripts/rv-echo.sh\n"$@"',
    `f() { bun test "$@"; }\nf packages/coreutils/tests/echo`,
  ]) {
    expect(await loads(command, fixture), command).toEqual(["coreutils"])
  }
  expect(await reasons('f() { "$1"; }\nf "$X" bun', fixture)).toEqual([expansion])
})

test("--cwd resolves from the current directory or the workspace, and is refused when it leaves", async () => {
  expect(await loads("bun --cwd packages/coreutils/ test tests/echo")).toEqual(["coreutils"])
  const absolute = 'bun --cwd "$GITHUB_WORKSPACE/packages/coreutils" test tests/echo'
  expect(await loads(absolute)).toEqual(["coreutils"])
  expect(await loads(`cd "$SOMEWHERE"\n${absolute}`)).toEqual(["coreutils"])
  expect(await reasons('cd "$SOMEWHERE"\nbun --cwd packages/coreutils test')).toEqual([
    unknownDirectory,
  ])
  expect(await reasons("bun --cwd ../.. run test")).toEqual(["the flag --cwd is not modelled"])
  expect(await reasons('bun --cwd "$DIR" run test')).toEqual(["the flag --cwd is not modelled"])
})

test("a function's directory change is found where it is called, and a conditional one is unknown", async () => {
  expect(await reasons("f() { g; }\ng() { cd packages/grep; }\nf\nbun run test")).toEqual([
    unknownDirectory,
  ])
  expect(await loads(`f() { g; }\ng() { ${grep}; }\nf\nbun run test`)).toEqual(["grep"])
  expect(await reasons("f() { f; }\nf")).toEqual(["the function calls itself"])
  for (const conditional of [
    `if true; then ${grep}; fi`,
    `for d in a; do ${grep}; done`,
    `while false; do ${grep}; done`,
    `case x in x) ${grep} ;; esac`,
    `true && ${grep}`,
    `false || ${grep}`,
  ]) {
    expect(await reasons(`${conditional}\nbun run test`), conditional).toEqual([unknownDirectory])
  }
  expect(await loads(`${grep} || exit 1\nbun run test`)).toEqual(["grep"])
  expect(await loads(`echo x | ${grep}\nbun run programs:gh`)).toEqual([])
  expect(await loads(`(${grep})\nbun run programs:gh`)).toEqual([])
})

test("a bun test directory filter runs its test files, not every file under it", async () => {
  expect(await loads("bun test ./packages/coreutils/tests")).toEqual(["coreutils"])
  expect(await loads("bun test ./packages/coreutils/tests/echo-wasi.test.ts")).toEqual([
    "coreutils",
  ])
})

test("no tracked bunfig.toml preloads a module the scan does not see", () => {
  const configs = Array.from(repository.files).filter((path) => /(?:^|\/)bunfig\.toml$/.test(path))
  for (const config of configs) {
    expect(repository.read(config), config).not.toMatch(/^\s*preload\s*=/m)
  }
})

test("options exported by a package script or written by an action taint what follows", async () => {
  const fixture = overlayWorkspace(repository, {
    "packages/probe/package.json": JSON.stringify({
      name: "@probe/options",
      scripts: { start: `export BUN_OPTIONS=--preload=./x.ts && ${tool}` },
    }),
    ".github/actions/probe/action.yml": YAML.stringify({
      name: "Probe",
      runs: {
        using: "composite",
        steps: [{ shell: "bash", run: 'echo "NODE_OPTIONS=--import=./x.ts" >> "$GITHUB_ENV"' }],
      },
    }),
  })
  const script = await launch("bun run --cwd packages/probe start", fixture)
  expect(script.unresolved.map((entry) => entry.reason)).toEqual([optionsReason])
  const job = {
    steps: [
      { name: "Export", uses: "./.github/actions/probe" },
      { name: "Run a tool", run: tool },
    ],
  }
  expect(await jobProblems("probe", job, { workspace: fixture })).toEqual([
    'probe: "Run a tool" runs `bun tools/ci-bootstrap-tools.ts`, which the scan cannot follow: an earlier step sets NODE_OPTIONS or BUN_OPTIONS',
  ])
})

test("a working directory resolves through the workspace expression or is unresolved", async () => {
  const step = (directory: string) => ({
    steps: [{ name: "Run tests", "working-directory": directory, run: "bun run test" }],
  })
  expect(await jobProblems("probe", step("${{ github.workspace }}/packages/grep"))).toEqual([
    'probe: "Run tests" loads the grep index before it is staged',
  ])
  for (const directory of ["$HOME/grep", "packages/no-such-package"]) {
    expect(await jobProblems("probe", step(directory)), directory).toEqual([
      `probe: "Run tests" runs \`bun run test\`, which the scan cannot follow: ${unknownDirectory}`,
      `probe: "Run tests" runs \`working-directory: ${directory}\`, which the scan cannot follow: the working directory is a shell value or holds no tracked file`,
    ])
  }
})

test("a staging step that may fail without failing the job stages nothing", async () => {
  const staged = "Build remaining coreutils"
  const tolerant = programSteps.map((step) =>
    step.name === staged ? { ...step, "continue-on-error": true } : step,
  )
  expect(await jobProblems("programs", withSteps(tolerant))).toContain(
    `programs: "Pack and qualify coreutils" loads the coreutils index but "${staged}" may fail without failing the job`,
  )
})

test("reusable workflows are unresolved and local actions resolve with a trailing slash", async () => {
  const reusable = { uses: "./.github/workflows/program-release.yml" }
  expect(await jobProblems("probe", reusable)).toEqual([
    'probe: "./.github/workflows/program-release.yml" runs `uses: ./.github/workflows/program-release.yml`, which the scan cannot follow: the job calls a reusable workflow',
  ])
  const fixture = overlayWorkspace(repository, {
    ".github/actions/probe/action.yml": YAML.stringify({
      name: "Probe",
      runs: { using: "composite", steps: [{ name: "Run echo", shell: "bash", run: echo }] },
    }),
  })
  const job = { steps: [{ name: "Probe", uses: "./.github/actions/probe/" }] }
  expect(await jobProblems("probe", job, { workspace: fixture })).toEqual([
    'probe: "Probe › Run echo" loads the coreutils index before it is staged',
  ])
})

test("a composite step's steps context names the action's steps, not the job's", async () => {
  const fixture = overlayWorkspace(repository, {
    ".github/actions/probe/action.yml": YAML.stringify({
      name: "Probe",
      runs: {
        using: "composite",
        steps: [
          {
            name: "Run echo",
            if: "steps.family-playwright-cache.outcome == 'success'",
            shell: "bash",
            run: echo,
          },
        ],
      },
    }),
  })
  const action = { name: "Probe", uses: "./.github/actions/probe" }
  const problems = await jobProblems("programs", withSteps(programSteps.concat(action)), {
    workspace: fixture,
  })
  expect(problems).toHaveLength(1)
  expect(problems[0]).toStartWith(
    'programs: "Probe › Run echo" loads the coreutils index when its staging steps may not run',
  )
})

test("the workspace is what git tracks, and a directory git does not track fails", () => {
  const scratch = mkdtempSync(join(tmpdir(), "ci-staging-workspace-"))
  try {
    expect(() => repositoryWorkspace(scratch)).toThrow(/git ls-files/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("every CI step that loads a family index runs after the family is staged, whenever it runs", async () => {
  for (const [job, families] of Object.entries(stagingSteps)) {
    const steps = record(jobs[job]).steps
    const names = Array.isArray(steps) ? steps.map((step) => text(record(step).name)) : []
    for (const staging of Object.values(families)) {
      expect(names, `${job}: ${staging.staged}`).toContain(staging.staged)
      if (staging.restored !== undefined) {
        expect(names, `${job}: ${staging.restored}`).toContain(staging.restored)
      }
    }
  }
  const used = new Set<string>()
  const problems: string[] = []
  for (const [name, job] of Object.entries(jobs)) {
    problems.push(...(await jobProblems(name, record(job), { used })))
  }
  expect(problems).toEqual([])
  const allowed = Object.keys(externalEntries).concat(Object.keys(opaqueCommands))
  expect(Array.from(used).toSorted()).toEqual(allowed.toSorted())
})
