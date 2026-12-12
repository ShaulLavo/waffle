import { fileURLToPath } from "node:url"
import { YAML } from "bun"
import { expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS, testCap } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const workflow = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8")
const archiveAction = "./.github/actions/ubuntu-main-archive"
const browsersAction = "./.github/actions/playwright-browsers"
const fullBrowsers = "chromium firefox webkit"
const parallelBrowsers = "chromium firefox"
const browserJobNames = ["browser-parallel", "browser-webkit"] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("expected a workflow mapping")
  return value
}

function browserJob(name: (typeof browserJobNames)[number]) {
  return record(record(record(YAML.parse(workflow)).jobs)[name])
}

function browserSteps(name: (typeof browserJobNames)[number]) {
  const browser = browserJob(name)
  if (!Array.isArray(browser.steps)) throw new Error(`expected ${name} steps`)
  return browser.steps.map(record)
}

/** The action's command, pointed at a fixture apt tree instead of /etc/apt, without sudo. */
function archiveCommand(): string {
  const action = record(
    YAML.parse(
      readFileSync(new URL(`../../.${archiveAction}/action.yml`, import.meta.url), "utf8"),
    ),
  )
  const steps = record(action.runs).steps
  if (!Array.isArray(steps) || steps.length !== 1) throw new Error("expected one action step")
  const command = record(steps[0]).run
  if (typeof command !== "string") throw new Error("expected an apt archive command")
  const adapted = command.replaceAll("sudo ", "").replaceAll("/etc/apt", '"$APT_FIXTURE"')
  expect(adapted).not.toContain("/etc/apt")
  return adapted
}

function withApt(files: Record<string, string>, check: (apt: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "waffle-ci-apt-"))
  try {
    mkdirSync(join(directory, "sources.list.d"))
    for (const [name, contents] of Object.entries(files))
      writeFileSync(join(directory, name), contents)
    check(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function runArchive(apt: string) {
  return spawnSync("bash", ["-eo", "pipefail", "-c", archiveCommand()], {
    encoding: "utf8",
    env: { ...process.env, APT_FIXTURE: apt },
    timeout: CHILD_LIMIT_MS,
  })
}

// actions/runner-images mirror list shape, with the AWS host seen on bash-web run 44383081889.
const mirrors =
  "http://us-east-2.ec2.archive.ubuntu.com/ubuntu/\tpriority:1\n" +
  "http://azure.archive.ubuntu.com/ubuntu/\tpriority:2\n" +
  "https://security.ubuntu.com/ubuntu/\tpriority:3\n"
const sources =
  "URIs: http://azure.archive.ubuntu.com/ubuntu/\nURIs: http://security.ubuntu.com/ubuntu/\n" +
  "URIs: http://ports.ubuntu.com/ubuntu-ports/\n"
const rewritten = {
  "apt-mirrors.txt":
    "https://archive.ubuntu.com/ubuntu/\tpriority:1\n" +
    "https://archive.ubuntu.com/ubuntu/\tpriority:2\n" +
    "https://security.ubuntu.com/ubuntu/\tpriority:3\n",
  "sources.list.d/ubuntu.sources":
    "URIs: https://archive.ubuntu.com/ubuntu/\nURIs: http://security.ubuntu.com/ubuntu/\n" +
    "URIs: http://ports.ubuntu.com/ubuntu-ports/\n",
}

test("apt moves regional archive mirrors to the main archive and keeps security and ports", () => {
  withApt({ "apt-mirrors.txt": mirrors, "sources.list.d/ubuntu.sources": sources }, (apt) => {
    const result = runArchive(apt)
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("apt archive host: https://archive.ubuntu.com/ubuntu\n")
    for (const [name, contents] of Object.entries(rewritten))
      expect(readFileSync(join(apt, name), "utf8")).toBe(contents)
  })
})

test(
  "apt archive rewrite is idempotent",
  () => {
    withApt({ "apt-mirrors.txt": mirrors, "sources.list.d/ubuntu.sources": sources }, (apt) => {
      expect(runArchive(apt).status).toBe(0)
      expect(runArchive(apt).status).toBe(0)
      for (const [name, contents] of Object.entries(rewritten))
        expect(readFileSync(join(apt, name), "utf8")).toBe(contents)
    })
  },
  testCap(2),
)

test("apt archive rewrite reports when no archive host is configured", () => {
  withApt({}, (apt) => {
    const result = runArchive(apt)
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("apt archive host: none found\n")
  })
})

function jobSteps(name: string) {
  const job = record(record(record(YAML.parse(workflow)).jobs)[name])
  return Array.isArray(job.steps) ? job.steps.map(record) : []
}

function browserInstallIndex(steps: readonly Record<string, unknown>[], browsers: string) {
  return steps.findIndex(
    (step) => step.uses === browsersAction && record(step.with ?? {}).browsers === browsers,
  )
}

function browsersActionSteps() {
  const action = record(
    YAML.parse(
      readFileSync(new URL(`../../.${browsersAction}/action.yml`, import.meta.url), "utf8"),
    ),
  )
  const steps = record(action.runs).steps
  if (!Array.isArray(steps)) throw new Error("expected browser action steps")
  return steps.map(record)
}

test("every browser shard installs its engines once through the Playwright browsers action", () => {
  const expected: readonly [(typeof browserJobNames)[number], string][] = [
    ["browser-parallel", parallelBrowsers],
    ["browser-webkit", fullBrowsers],
  ]
  for (const [name, browsers] of expected) {
    const steps = browserSteps(name)
    expect(browserInstallIndex(steps, browsers), name).toBeGreaterThan(0)
    expect(
      steps.filter((step) => step.uses === browsersAction),
      name,
    ).toHaveLength(1)
  }
})

test("no workflow lets Playwright run apt itself", () => {
  const directory = new URL("../../../.github/workflows/", import.meta.url)
  for (const file of readdirSync(directory)) {
    const text = readFileSync(new URL(file, directory), "utf8")
    expect(text, file).not.toMatch(/playwright install[^\n]*--with-deps/)
    expect(text, file).not.toMatch(/playwright install-deps(?! --dry-run)/)
  }
})

test("the Playwright browsers action keeps installed packages and gates on Playwright's check", () => {
  const [archive, install, ...rest] = browsersActionSteps()
  expect(rest).toHaveLength(0)
  expect(archive?.uses).toBe(archiveAction)
  const command = install?.run
  if (typeof command !== "string") throw new Error("expected an install command")
  expect(command).not.toContain("/etc/apt")
  expect(command).toContain('echo \'APT::Get::Upgrade "false";\' > "$probe_config"')
  const lines = command.split("\n").map((line) => line.trim())
  const installs = lines.filter(
    (line) => line.startsWith("sudo") && line.includes("apt-get install"),
  )
  expect(installs).toHaveLength(1)
  expect(installs[0]).toContain("apt-get install -y --no-upgrade --no-install-recommends")
  const probes = lines.filter(
    (line) => !line.startsWith("#") && line.includes("install-deps --dry-run"),
  )
  expect(probes).toHaveLength(2)
  for (const probe of probes) expect(probe).toContain('APT_CONFIG="$probe_config" bunx playwright')
  expect(command.trimEnd().split("\n").at(-1)).toBe(
    'APT_CONFIG="$probe_config" bunx playwright install-deps --dry-run "${browsers[@]}"',
  )
})

test("every workflow apt-get install runs right after the main-archive action", () => {
  const jobs = Object.keys(record(record(YAML.parse(workflow)).jobs))
  let installs = 0
  for (const name of jobs) {
    const steps = jobSteps(name)
    for (const [index, step] of steps.entries()) {
      if (typeof step.run !== "string" || !step.run.includes("apt-get install")) continue
      installs++
      expect(steps[index - 1]?.uses).toBe(archiveAction)
      expect(steps[index - 1]?.if).toBe(step.if)
    }
  }
  expect(installs).toBeGreaterThan(0)
})

const ubuntuOptions =
  "-o Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources -o Dir::Etc::sourceparts=-"
const update = `apt-get update --error-on=any --no-list-cleanup ${ubuntuOptions}\n`
const install = `apt-get install -y --no-install-recommends ${ubuntuOptions}`

function runToolInstall(
  job: string,
  present: readonly string[],
  fail?: "update" | "install" | "missing",
) {
  const steps = jobSteps(job)
  const command = steps[steps.findIndex((step) => step.uses === archiveAction) + 1]?.run
  if (typeof command !== "string") throw new Error(`expected ${job} tool install`)
  const tools = present.map((tool) => `${tool}() { :; }`).join("\n")
  const sudo = `sudo() {
    echo "$*"
    [[ "$2" != "$FAIL" ]] || return 1
    if [[ "$2" == install && "$FAIL" != missing ]]; then STRACE=/bin/bash; fi
  }`
  const script = command.replaceAll("/usr/bin/strace", '"$STRACE"')
  return spawnSync("/bin/bash", ["-e", "-c", [tools, sudo, script].join("\n")], {
    encoding: "utf8",
    env: {
      PATH: "/dev/null",
      FAIL: fail ?? "",
      STRACE: present.includes("strace") ? "/bin/bash" : "/dev/null",
    },
    timeout: CHILD_LIMIT_MS,
  })
}

test("Core fails if apt leaves the collector's /usr/bin/strace missing", () => {
  const result = runToolInstall("core", [], "missing")
  expect(result.status).toBe(1)
  expect(result.stdout).toBe(`${update}${install} strace\n`)
})

for (const [job, present, missing] of [
  ["core", ["strace"], ""],
  ["core", [], "strace"],
  ["programs", ["bison", "ninja"], ""],
  ["programs", ["bison"], "ninja-build"],
  ["programs", ["ninja"], "bison"],
  ["programs", [], "bison ninja-build"],
] as const) {
  test(`${job} installs only missing Ubuntu tools with [${present}] available`, () => {
    const result = runToolInstall(job, present)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe(missing ? `${update}${install} ${missing}\n` : "")
  })
}

for (const [job, packages] of [
  ["core", "strace"],
  ["programs", "bison ninja-build"],
] as const) {
  test(
    `${job} stops on Ubuntu update or install failure`,
    () => {
      const stale = runToolInstall(job, [], "update")
      expect(stale.status).toBe(1)
      expect(stale.stdout).toBe(update)
      const failed = runToolInstall(job, [], "install")
      expect(failed.status).toBe(1)
      expect(failed.stdout).toBe(`${update}${install} ${packages}\n`)
    },
    testCap(2),
  )
}

const cacheKeyName = "Resolve the Playwright browser cache key"
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url))

function cacheKeyCommand(name: (typeof browserJobNames)[number] = "browser-webkit"): string {
  const matches = browserSteps(name).filter((step) => step.name === cacheKeyName)
  expect(matches, name).toHaveLength(1)
  const command = matches[0]?.run
  if (typeof command !== "string") throw new Error("expected a cache key command")
  expect(command).not.toContain("${{")
  expect(command).toContain("bun --no-install -e")
  expect(Array.from(command.matchAll(/\/etc\/os-release/g))).toHaveLength(1)
  return command.replace("/etc/os-release", '"$OS_RELEASE_FIXTURE"')
}

function resolveCacheKey(osRelease: string, cwd = repositoryRoot) {
  const directory = mkdtempSync(join(tmpdir(), "waffle-ci-playwright-"))
  try {
    const release = join(directory, "os-release")
    const output = join(directory, "github-output")
    writeFileSync(release, osRelease)
    writeFileSync(output, "")
    const result = spawnSync("bash", ["-e", "-c", cacheKeyCommand()], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        OS_RELEASE_FIXTURE: release,
        GITHUB_OUTPUT: output,
        RUNNER_OS: "Linux",
        RUNNER_ARCH: "X64",
      },
      timeout: CHILD_LIMIT_MS,
    })
    return { ...result, output: readFileSync(output, "utf8") }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function installedBrowsersHash(): string {
  const playwright = Bun.resolveSync("playwright/package.json", repositoryRoot)
  const core = Bun.resolveSync("playwright-core/package.json", playwright)
  const browsers = readFileSync(join(core, "..", "browsers.json"))
  return new Bun.CryptoHasher("sha256").update(browsers).digest("hex")
}

test("browser shards pin the runner image their cached Playwright browsers were proven on", () => {
  for (const name of browserJobNames) {
    const runsOn = browserJob(name)["runs-on"]
    expect(runsOn, name).toBe("ubuntu-24.04")
    expect(String(runsOn), name).not.toContain("latest")
  }
})

test("Playwright cache key comes from the resolved browser revisions and OS release", () => {
  expect(cacheKeyCommand("browser-parallel")).toBe(cacheKeyCommand("browser-webkit"))
  const expectations: readonly [(typeof browserJobNames)[number], string, string][] = [
    ["browser-parallel", parallelBrowsers, "actions/cache/restore@v4"],
    ["browser-webkit", fullBrowsers, "actions/cache@v4"],
  ]
  for (const [name, browsers, cacheAction] of expectations) {
    const steps = browserSteps(name)
    const resolve = steps.findIndex((step) => step.name === cacheKeyName)
    const cache = steps.findIndex(
      (step) => record(step.with ?? {}).path === "~/.cache/ms-playwright",
    )
    const packages = steps.findIndex(
      (step) => step.run === "bun install --frozen-lockfile --ignore-scripts",
    )
    const install = browserInstallIndex(steps, browsers)
    expect(packages, name).toBeGreaterThanOrEqual(0)
    expect(resolve, name).toBeGreaterThan(packages)
    expect(cache, name).toBe(resolve + 1)
    expect(install, name).toBeGreaterThan(cache)
    expect(steps[resolve]?.id, name).toBe("playwright-cache")
    expect(steps[cache]?.uses, name).toBe(cacheAction)
    expect(record(steps[cache]?.with), name).toEqual({
      path: "~/.cache/ms-playwright",
      key: "${{ steps.playwright-cache.outputs.key }}",
    })
  }
  expect(workflow).not.toContain("hashFiles('node_modules/playwright-core/browsers.json')")
})

test(
  "Playwright cache key separates OS generations for the same browser revisions",
  () => {
    const noble = resolveCacheKey('ID=ubuntu\nVERSION_ID="24.04"\n')
    const resolute = resolveCacheKey('ID=ubuntu\nVERSION_ID="26.04"\n')
    expect(noble.status).toBe(0)
    expect(resolute.status).toBe(0)
    const hash = installedBrowsersHash()
    expect(noble.output).toBe(`key=Linux-X64-ubuntu24.04-playwright-v1-${hash}\n`)
    expect(resolute.output).toBe(`key=Linux-X64-ubuntu26.04-playwright-v1-${hash}\n`)
  },
  testCap(2),
)

test("Playwright cache key fails closed without a resolvable Playwright install", () => {
  const directory = mkdtempSync(join(tmpdir(), "waffle-ci-playwright-empty-"))
  try {
    const result = resolveCacheKey('ID=ubuntu\nVERSION_ID="24.04"\n', directory)
    expect(result.status).not.toBe(0)
    expect(result.output).toBe("")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("Playwright cache key fails closed without an OS release identity", () => {
  const result = resolveCacheKey("NAME=unknown\n")
  expect(result.status).not.toBe(0)
  expect(result.output).toBe("")
})
