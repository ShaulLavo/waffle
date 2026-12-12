import { YAML } from "bun"
import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

// Every cache save in .github must run only after its job has passed. A saved cache is served
// to later runs, so a save that a failed, cancelled or tolerated-failure job can reach
// publishes bytes no gate accepted.

const root = fileURLToPath(new URL("../", import.meta.url))
const restoreAction = "./.github/actions/release-downloads"
const saveAction = "./.github/actions/save-release-downloads"
const canonicalFiles = new Set([
  ".github/actions/release-downloads/action.yml",
  ".github/actions/save-release-downloads/action.yml",
])
const releaseCacheName = /github-release-assets|\bCI_RELEASE_CACHE\b/
// Save conditions are matched against these exact forms instead of being evaluated, so any
// operator that could let a save run after failure (||, !, always(), failure(), cancelled())
// is rejected.
const releaseSaveCondition = "success() && env.CI_RELEASE_CACHE_INITIAL != ''"
const inventorySaveCondition = "steps.inventory.outputs.changed == 'true'"
const comparison = /^[A-Za-z_][\w.-]* (?:==|!=) '[^']*'$/

type Step = Record<string, unknown>
type Source = { path: string; document: unknown }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function stepsOf(value: unknown): Step[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function uses(step: Step): string {
  return typeof step.uses === "string" ? step.uses : ""
}

function isSave(step: Step): boolean {
  return uses(step).startsWith("actions/cache/save@") || uses(step) === saveAction
}

function saveIdentity(step: Step): string {
  if (uses(step) === saveAction) return "release-downloads"
  const inputs = isRecord(step.with) ? step.with : {}
  return String(inputs.path)
}

function condition(step: Step): string {
  return typeof step.if === "string" ? step.if.trim() : ""
}

/** `success()` alone, or `success()` followed only by `&&`-joined plain comparisons. */
function isSuccessGated(step: Step): boolean {
  const text = condition(step)
  if (uses(step) === saveAction) return text === releaseSaveCondition
  const [first, ...rest] = text.split(" && ")
  return first === "success()" && rest.every((part) => comparison.test(part))
}

function envFindings(path: string, where: string, env: unknown): string[] {
  if (canonicalFiles.has(path) || !releaseCacheName.test(JSON.stringify(env ?? {}))) return []
  return [`${where} env: only the release-downloads actions may name the release cache`]
}

function stepText(step: Step): string {
  return JSON.stringify([step.run ?? "", step.env ?? {}, step.with ?? {}])
}

function releaseCacheFindings(path: string, where: string, list: Step[]): string[] {
  if (canonicalFiles.has(path)) return []
  return list.flatMap((step, index) =>
    releaseCacheName.test(stepText(step))
      ? [
          `${where} step ${index + 1}: only the release-downloads actions may touch the release cache`,
        ]
      : [],
  )
}

function canonicalFindings(path: string, list: Step[]): string[] {
  const writers = list.filter((step) => /^actions\/cache(?:\/save)?@/.test(uses(step)))
  if (path !== ".github/actions/save-release-downloads/action.yml")
    return writers.length === 0 ? [] : [`${path}: the restore action may not write a cache`]
  const [only, ...extra] = writers
  if (!only || extra.length > 0) return [`${path}: must save the release cache exactly once`]
  if (uses(only).startsWith("actions/cache/save@") && condition(only) === inventorySaveCondition)
    return []
  return [`${path}: its save must be actions/cache/save gated on ${inventorySaveCondition}`]
}

function compositeFindings(path: string, list: Step[]): string[] {
  if (canonicalFiles.has(path)) return canonicalFindings(path, list)
  return list.flatMap((step, index) => {
    if (isSave(step)) return [`${path} step ${index + 1}: composite actions may not save a cache`]
    if (step.with && isRecord(step.with) && step.with["save-always"])
      return [`${path} step ${index + 1}: save-always saves after failure`]
    return []
  })
}

function jobFindings(where: string, list: Step[]): string[] {
  const findings: string[] = []
  const first = list.findIndex(isSave)
  const seen = new Set<string>()
  list.forEach((step, index) => {
    const at = `${where} step ${index + 1}`
    if (isRecord(step.with) && step.with["save-always"])
      findings.push(`${at}: save-always saves after failure`)
    if (!isSave(step)) {
      if (first >= 0 && index > first) findings.push(`${at}: runs after a cache save`)
      return
    }
    if (!isSuccessGated(step)) findings.push(`${at}: cache save is not gated on success()`)
    const identity = saveIdentity(step)
    if (seen.has(identity)) findings.push(`${at}: saves ${identity} a second time`)
    seen.add(identity)
  })
  const restores = list.some((step) => uses(step) === restoreAction)
  if (restores && !seen.has("release-downloads"))
    findings.push(`${where}: restores the release cache without saving it`)
  return findings
}

/** Findings for every workflow job and composite action under .github. */
function cacheSaveFindings(sources: readonly Source[]): string[] {
  return sources.flatMap(({ path, document }) => {
    if (!isRecord(document)) return []
    if (isRecord(document.runs)) {
      const list = stepsOf(document.runs.steps)
      return compositeFindings(path, list).concat(releaseCacheFindings(path, path, list))
    }
    const jobs = isRecord(document.jobs) ? document.jobs : {}
    const workflowEnv = envFindings(path, path, document.env)
    return workflowEnv.concat(
      Object.entries(jobs).flatMap(([name, job]) => {
        const where = `${path} job ${name}`
        const body = isRecord(job) ? job : {}
        const list = stepsOf(body.steps)
        return envFindings(path, where, body.env)
          .concat(jobFindings(where, list))
          .concat(releaseCacheFindings(path, where, list))
      }),
    )
  })
}

function yamlFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return yamlFiles(path)
    return /\.ya?ml$/.test(entry.name) ? [path] : []
  })
}

function repositorySources(): Source[] {
  return yamlFiles(join(root, ".github")).map((path) => ({
    path: relative(root, path),
    document: YAML.parse(readFileSync(path, "utf8")),
  }))
}

const gate = { name: "Gate", run: "bun run gate" }
const releaseSave = {
  uses: saveAction,
  if: "success() && env.CI_RELEASE_CACHE_INITIAL != ''",
}
const toolSave = {
  uses: "actions/cache/save@v4",
  if: "success() && steps.tool.outputs.cache-hit != 'true'",
  with: { path: "tool", key: "tool" },
}

function workflow(steps: Step[]): Source[] {
  return [
    {
      path: ".github/workflows/fixture.yml",
      document: { jobs: { job: { steps } } },
    },
  ]
}

test("every cache save in .github runs last and only after the job passed", () => {
  expect(cacheSaveFindings(repositorySources())).toEqual([])
})

function localeCachePaths(step: Step): string[] {
  if (!uses(step).startsWith("actions/cache") || !isRecord(step.with)) return []
  const paths = step.with.path
  if (typeof paths !== "string") return []
  return paths
    .trim()
    .split("\n")
    .filter((path) => path.includes("program-locales"))
}

function programSteps(): Step[] {
  const ci = repositorySources().find((file) => file.path === ".github/workflows/ci.yml")?.document
  if (!isRecord(ci) || !isRecord(ci.jobs) || !isRecord(ci.jobs.programs))
    throw new Error("Missing Programs job")

  return stepsOf(ci.jobs.programs.steps)
}

test("Programs publishes large intermediates only on main, under the restore's primary key", () => {
  const steps = programSteps()
  for (const id of [
    "shared-rust-cache",
    "programs-target",
    "checksum-cache",
    "sed-cache",
    "xargs-echo-cache",
    "utilities-cache",
  ]) {
    const restore = steps.find((step) => step.id === id)
    expect(restore?.uses, id).toBe("actions/cache/restore@v4")
    if (!isRecord(restore?.with)) throw new Error(`missing inputs for ${id}`)
    const { path, key } = restore.with
    expect(path, id).toBeTruthy()
    expect(key, id).toBeTruthy()
    expect(restore.with["restore-keys"], id).toBeTruthy()
    const saves = steps.filter((step) => isSave(step) && saveIdentity(step) === path)
    expect(saves, id).toHaveLength(1)
    expect(saves[0]?.with, id).toEqual({
      path,
      key: "${{ steps." + id + ".outputs.cache-primary-key }}",
    })
    expect(saves[0]?.if, id).toBe(
      "success() && github.event_name == 'push' && github.ref == 'refs/heads/main' && " +
        `steps.${id}.outputs.cache-primary-key != '' && steps.${id}.outputs.cache-hit != 'true'`,
    )
  }
})

test("the Rust object cache follows the Cargo inputs across commits", () => {
  const action = "./.github/actions/rust-build-cache"
  const steps = programSteps()
  const target = steps.find((step) => step.id === "programs-target")
  const objects = steps.find((step) => step.uses === action)
  if (!isRecord(target?.with)) throw new Error("missing Cargo target inputs")
  if (!objects) throw new Error("missing Rust object action")
  expect(steps.indexOf(objects)).toBeGreaterThan(steps.indexOf(target))
  expect(objects.if).toBe(target.if)
  expect(objects.with).toEqual({
    "target-key": "${{ steps.programs-target.outputs.cache-primary-key }}",
  })
  const key = String(target.with.key)
  for (const input of ["Cargo.toml", "packages/**/Cargo.toml", "packages/**/*.rs", ".cargo/**"])
    expect(key).toContain(`'${input}'`)
  const file = repositorySources().find((entry) => entry.path === action.slice(2) + "/action.yml")
  if (!isRecord(file?.document) || !isRecord(file.document.runs))
    throw new Error("missing Rust action")
  const cache = stepsOf(file.document.runs.steps).find((step) => step.id === "objects")
  if (!isRecord(cache?.with)) throw new Error("missing Rust object inputs")
  expect(cache.uses).toBe("actions/cache@v4")
  expect(cache.with.key).toBe(
    "rust-objects-v1-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-${{ hashFiles('**/Cargo.lock', 'rust-toolchain.toml') }}-${{ inputs.target-key }}",
  )
})

test("Programs shares locale build inputs but caches each Cargo target once", () => {
  const steps = programSteps()
  const entries = steps.flatMap<[unknown, string[]]>((step) => {
    if (isSave(step)) return []
    const paths = localeCachePaths(step)
    return paths.length > 0 ? [[step.id, paths]] : []
  })
  const saved = steps.filter(isSave).map(localeCachePaths).filter((paths) => paths.length > 0)
  expect(saved).toEqual(entries.map(([, paths]) => paths))
  const inputs = [".build/program-locales/*/*.inputs", ".build/program-locales/*/sources"]
  const cargo = ".build/program-locales/cargo/*"
  expect(entries).toEqual([
    ["checksum-cache", inputs.concat(`${cargo}/coreutils-checksums`)],
    ["sed-cache", inputs.concat(`${cargo}/sed`)],
    ["xargs-echo-cache", inputs.concat(`${cargo}/findutils`, `${cargo}/coreutils`)],
    ["utilities-cache", inputs.concat(`${cargo}/coreutils-utilities`)],
  ])
})

test("a job that saves its caches last on success passes", () => {
  expect(
    cacheSaveFindings(workflow([{ uses: restoreAction }, gate, toolSave, releaseSave])),
  ).toEqual([])
})

test("a save before a later gate is rejected", () => {
  expect(
    cacheSaveFindings(
      workflow([
        { uses: restoreAction },
        { ...toolSave, if: "steps.select.outputs.tool == 'true'" },
        gate,
        releaseSave,
      ]),
    ),
  ).toEqual([
    ".github/workflows/fixture.yml job job step 2: cache save is not gated on success()",
    ".github/workflows/fixture.yml job job step 3: runs after a cache save",
  ])
})

test("a save that also runs after failure is rejected", () => {
  expect(
    cacheSaveFindings(
      workflow([{ uses: restoreAction }, gate, { ...releaseSave, if: "always()" }]),
    ),
  ).toEqual([".github/workflows/fixture.yml job job step 3: cache save is not gated on success()"])
})

test("an earlier second save of the same cache is rejected", () => {
  expect(
    cacheSaveFindings(workflow([{ uses: restoreAction }, releaseSave, gate, releaseSave])),
  ).toEqual([
    ".github/workflows/fixture.yml job job step 3: runs after a cache save",
    ".github/workflows/fixture.yml job job step 4: saves release-downloads a second time",
  ])
})

test("a cache save inside a composite action is rejected", () => {
  const composite = { runs: { using: "composite", steps: [toolSave] } }
  const nested = { runs: { using: "composite", steps: [releaseSave] } }
  expect(
    cacheSaveFindings([
      { path: ".github/actions/tool/action.yml", document: composite },
      { path: ".github/actions/nested/action.yml", document: nested },
    ]),
  ).toEqual([
    ".github/actions/tool/action.yml step 1: composite actions may not save a cache",
    ".github/actions/nested/action.yml step 1: composite actions may not save a cache",
  ])
})

test("save-always is rejected in workflows and composite actions", () => {
  const always = {
    uses: "actions/cache@v4",
    with: { path: "x", key: "x", "save-always": true },
  }
  expect(
    cacheSaveFindings(
      workflow([always]).concat({
        path: ".github/actions/x/action.yml",
        document: { runs: { using: "composite", steps: [always] } },
      }),
    ),
  ).toEqual([
    ".github/workflows/fixture.yml job job step 1: save-always saves after failure",
    ".github/actions/x/action.yml step 1: save-always saves after failure",
  ])
})

test("writers of the release cache outside its two actions are rejected", () => {
  const direct = {
    uses: "actions/cache@v4",
    with: { path: "${{ runner.temp }}/github-release-assets", key: "k" },
  }
  const shell = { run: 'cp tool "$CI_RELEASE_CACHE/"' }
  expect(cacheSaveFindings(workflow([direct, shell, releaseSave]))).toEqual([
    ".github/workflows/fixture.yml job job step 1: only the release-downloads actions may touch the release cache",
    ".github/workflows/fixture.yml job job step 2: only the release-downloads actions may touch the release cache",
  ])
})

test("only the release transport and cache inventory read the release cache directory", () => {
  const output = Bun.spawnSync(
    ["git", "grep", "-l", "-E", "CI_RELEASE_CACHE\\b|github-release-assets", "--", "*.ts"],
    {
      cwd: root,
    },
  )
  const files = output.stdout
    .toString()
    .split("\n")
    .filter((file) => file && !file.endsWith(".test.ts"))
  expect(files.toSorted()).toEqual(["tools/ci-release-cache.ts", "tools/ci-release-download.ts"])
})

test("a save condition that can also hold after failure is rejected", () => {
  const conditions = [
    "success() || failure()",
    "!cancelled()",
    "success() && steps.tool.outputs.cache-hit != 'true' || always()",
    "success() && !failure()",
  ]
  for (const condition of conditions)
    expect(cacheSaveFindings(workflow([gate, { ...toolSave, if: condition }])), condition).toEqual([
      ".github/workflows/fixture.yml job job step 2: cache save is not gated on success()",
    ])
  expect(
    cacheSaveFindings(
      workflow([
        { uses: restoreAction },
        gate,
        { ...releaseSave, if: `${releaseSave.if} || failure()` },
      ]),
    ),
  ).toEqual([".github/workflows/fixture.yml job job step 3: cache save is not gated on success()"])
})

test("the release-downloads actions save the cache exactly once, after the inventory check", () => {
  const save = (condition: string) => ({
    uses: "actions/cache/save@v4",
    if: condition,
    with: { path: "${{ runner.temp }}/github-release-assets" },
  })
  const composite = (path: string, steps: Step[]) => ({
    path: `.github/actions/${path}/action.yml`,
    document: { runs: { using: "composite", steps } },
  })
  const inventory = "steps.inventory.outputs.changed == 'true'"
  expect(
    cacheSaveFindings([
      composite("save-release-downloads", [save(inventory)]),
      composite("release-downloads", [{ uses: "actions/cache/restore@v4" }]),
    ]),
  ).toEqual([])
  expect(
    cacheSaveFindings([
      composite("save-release-downloads", [save(inventory), save(inventory)]),
      composite("release-downloads", [save(inventory)]),
    ]),
  ).toEqual([
    ".github/actions/save-release-downloads/action.yml: must save the release cache exactly once",
    ".github/actions/release-downloads/action.yml: the restore action may not write a cache",
  ])
  expect(
    cacheSaveFindings([composite("save-release-downloads", [save(`always() || ${inventory}`)])]),
  ).toEqual([
    `.github/actions/save-release-downloads/action.yml: its save must be actions/cache/save gated on ${inventory}`,
  ])
})

test("workflow and job env may not name the release cache", () => {
  expect(
    cacheSaveFindings([
      {
        path: ".github/workflows/fixture.yml",
        document: {
          env: { CACHE: "${{ runner.temp }}/github-release-assets" },
          jobs: { job: { env: { CI_RELEASE_CACHE: "/tmp/assets" }, steps: [gate] } },
        },
      },
    ]),
  ).toEqual([
    ".github/workflows/fixture.yml env: only the release-downloads actions may name the release cache",
    ".github/workflows/fixture.yml job job env: only the release-downloads actions may name the release cache",
  ])
})
