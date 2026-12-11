import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { artifactSizeReport } from "../tooling/artifact-sizes.ts"

const TIMEOUT_MS = 60_000
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=test", "-c", "user.email=test@example.com"]
  const result = Bun.spawnSync(["git"].concat(identity, args), { cwd })
  if (!result.success) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

/** A stand-in package whose "measurement" is the number in its size.txt. */
const REPORTER = `
const [command, root] = process.argv.slice(2)
if (command === "measure")
  console.log(JSON.stringify({ procGzip: Number(await Bun.file(root + "/size.txt").text()) }))
`

async function commit(workspace: string, size: string, dependencies: Record<string, string>) {
  const files = {
    "package.json": JSON.stringify({ name: "fixture", dependencies }),
    "packages/waffle/size.txt": size,
    "packages/waffle/tooling/artifact-sizes.ts": REPORTER,
    "packages/waffle/tooling/build-network.ts": "",
  }
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(workspace, path)), { recursive: true })
    await writeFile(join(workspace, path), content)
  }
  git(workspace, "add", "-A")
  git(workspace, "commit", "-qm", size)
  return git(workspace, "rev-parse", "HEAD")
}

const UNINSTALLABLE = { gone: "file:./no-such-package" }

/** A base commit, a PR head on it, and the merge commit CI checks out (here, one commit later). */
async function fixture(
  base: Record<string, string>,
  head: Record<string, string> = {},
  baseSize = "100",
) {
  const root = await mkdtemp(join(tmpdir(), "waffle-size-report-"))
  roots.push(root)
  const workspace = join(root, "workspace")
  const temp = join(root, "temp")
  await mkdir(workspace)
  await mkdir(temp)
  git(workspace, "init", "-q")
  const baseSha = await commit(workspace, baseSize, base)
  const prHead = await commit(workspace, "120", head)
  await commit(workspace, "130", {})
  return { workspace, temp, base: baseSha, prHead }
}

const baselineFile = (temp: string) => join(temp, "waffle-artifact-size-base.json")

test(
  "an installable base is reported with a delta",
  async () => {
    const options = await fixture({})
    const report = await artifactSizeReport(options)
    expect(report).toContain(`Merge base: ${options.base}. PR head: ${options.prHead}.`)
    expect(report).toContain("| procGzip | 100 | 120 | +20 |")
  },
  TIMEOUT_MS,
)

test(
  "an uninstallable base reports the head's sizes alone, with the install error",
  async () => {
    const options = await fixture(UNINSTALLABLE)
    const report = await artifactSizeReport(options)
    expect(report).toContain(`Size baseline unavailable: merge base ${options.base}`)
    expect(report).toContain("$ bun install --frozen-lockfile --ignore-scripts")
    expect(report).toContain("no-such-package")
    expect(report).toContain("| Artifact | Bytes |\n| --- | ---: |\n| procGzip | 120 |")
    expect(report).not.toContain("Delta")
    // Nothing for the baseline cache to save, and no worktree left behind.
    expect(existsSync(baselineFile(options.temp))).toBe(false)
    expect((await readdir(options.temp)).filter((name) => name.startsWith("waffle-size."))).toEqual(
      [],
    )
    expect(git(options.workspace, "worktree", "list").split("\n")).toHaveLength(1)
  },
  TIMEOUT_MS,
)

test(
  "a push whose baseline cannot be built still lists its sizes",
  async () => {
    const options = { ...(await fixture(UNINSTALLABLE)), prHead: undefined }
    const report = await artifactSizeReport(options)
    expect(report).toContain("Size baseline unavailable")
    expect(report).toContain("| procGzip | 130 |")
  },
  TIMEOUT_MS,
)

test(
  "a base that measures to something other than sizes is unavailable and not cached",
  async () => {
    const options = await fixture({}, {}, "not a number")
    const report = await artifactSizeReport(options)
    expect(report).toContain("Size baseline unavailable")
    expect(report).toContain("Invalid size for procGzip")
    expect(report).toContain("| procGzip | 120 |")
    expect(existsSync(baselineFile(options.temp))).toBe(false)
  },
  TIMEOUT_MS,
)

test(
  "a cached baseline is used without installing the base",
  async () => {
    const options = await fixture(UNINSTALLABLE)
    await writeFile(baselineFile(options.temp), JSON.stringify({ procGzip: 90 }))
    expect(await artifactSizeReport(options)).toContain("| procGzip | 90 | 120 | +30 |")
  },
  TIMEOUT_MS,
)

test(
  "a push measures its own commit once and leaves it as the baseline to cache",
  async () => {
    const options = await fixture({})
    const head = git(options.workspace, "rev-parse", "HEAD")
    const report = await artifactSizeReport({ ...options, base: head, prHead: undefined })
    expect(report).toContain("| procGzip | 130 |")
    expect(await Bun.file(baselineFile(options.temp)).json()).toEqual({ procGzip: 130 })
  },
  TIMEOUT_MS,
)

test(
  "an uninstallable PR head fails",
  async () => {
    const options = await fixture({}, UNINSTALLABLE)
    await expect(artifactSizeReport(options)).rejects.toThrow("no-such-package")
  },
  TIMEOUT_MS,
)

test(
  "a checkout that cannot be measured fails",
  async () => {
    const options = await fixture({})
    await rm(join(options.workspace, "packages/waffle/size.txt"))
    await expect(artifactSizeReport(options)).rejects.toThrow("measure")
  },
  TIMEOUT_MS,
)
