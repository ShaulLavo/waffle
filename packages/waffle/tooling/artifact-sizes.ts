import { appendFile, copyFile, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { NETWORK_ASSETS, networkInputHash } from "./build-network.js"
import { gpuSize } from "./gpu-size.js"
import { networkSize } from "./network-size.js"
import { runtimeSize } from "./runtime-size.js"

async function measure(root: string) {
  const [runtime, network, gpu] = await Promise.all([
    runtimeSize(root),
    networkSize(root),
    gpuSize(root),
  ])
  const { kernelWorkerFlowsGzip: flows, ...bundles } = runtime
  return {
    ...bundles,
    "kernel IDB page gzip": flows.idb.pageOnly,
    "kernel IDB first root gzip": flows.idb.firstRoot,
    "kernel IDB first guest gzip": flows.idb.firstGuest,
    "kernel IDB install gzip": flows.idb.installUnion,
    "kernel OPFS page gzip": flows.opfs.pageOnly,
    "kernel OPFS first root gzip": flows.opfs.firstRoot,
    "kernel OPFS first guest gzip": flows.opfs.firstGuest,
    "kernel OPFS install gzip": flows.opfs.installUnion,
    "kernel emitted chunks gzip": flows.totalEmitted,
    "network.wasm raw": network.wasm,
    "network.wasm gzip": network.wasmGzip,
    "network Wasm loader gzip": network.loaderGzip,
    "network.buffer.js raw": network.generatedRaw,
    "network minified chunk raw": network.chunkRaw,
    "network minified chunk gzip": network.chunkGzip,
    "network buffer loader gzip": network.bufferLoaderGzip,
    "GPU display gzip": gpu.display,
    "GPU guest gzip": gpu.guest,
    "GPU service gzip": gpu.service,
  }
}

async function readSizes(path: string): Promise<Map<string, number>> {
  const data: unknown = await Bun.file(path).json()
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error(`Invalid artifact sizes in ${path}`)
  const sizes = new Map<string, number>()
  for (const [name, size] of Object.entries(data)) {
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0)
      throw new Error(`Invalid size for ${name} in ${path}`)
    sizes.set(name, size)
  }
  if (sizes.size === 0) throw new Error(`Missing measurements in ${path}`)
  return sizes
}

/**
 * The summary table. A row only one side measured has no delta: a new row shows "new" next to its
 * size and a removed row shows "removed", so neither reads as growth from or to zero.
 */
export function sizeTable(
  head: ReadonlyMap<string, number>,
  base?: ReadonlyMap<string, number>,
): string {
  const lines = ["### Runtime artifact sizes", ""]
  if (!base) {
    lines.push("| Artifact | Bytes |", "| --- | ---: |")
    for (const [name, size] of head) lines.push(`| ${name} | ${size} |`)
    return lines.join("\n")
  }
  lines.push(
    "| Artifact | Merge base (B) | PR head (B) | Delta (B) |",
    "| --- | ---: | ---: | ---: |",
  )
  for (const label of new Set(Array.from(base.keys()).concat(Array.from(head.keys())))) {
    const before = base.get(label)
    const after = head.get(label)
    lines.push(`| ${label} | ${before ?? "—"} | ${after ?? "—"} | ${delta(before, after)} |`)
  }
  return lines.join("\n")
}

function delta(before: number | undefined, after: number | undefined): string {
  if (before === undefined) return "new"
  if (after === undefined) return "removed"
  const change = after - before
  return `${change > 0 ? "+" : ""}${change}`
}

async function report(headPath: string, basePath?: string) {
  const head = await readSizes(headPath)
  return sizeTable(head, basePath ? await readSizes(basePath) : undefined)
}

async function reuseNetwork(source: string, target: string): Promise<void> {
  if ((await networkInputHash(source)) !== (await networkInputHash(target))) return
  await Promise.all(
    NETWORK_ASSETS.map((name) =>
      copyFile(resolve(source, "browser/net", name), resolve(target, "browser/net", name)),
    ),
  )
}

/**
 * Core CI's size report (`ci`): this change's runtime artifact sizes against its merge base.
 *
 * Failing to build or measure the tree under review fails the step. The merge base is only there
 * for the delta, and it can stop installing through no fault of the change (a dependency's tarball
 * moves under its locked hash), so then the summary says why and lists the sizes alone.
 */
const ERROR_LINES = 20

export interface SizeReportOptions {
  /** The checkout under review, with its dependencies installed and its package prepared. */
  readonly workspace: string
  /** Holds the measurements and the disposable worktree. */
  readonly temp: string
  /** Merge base commit; on a push, the pushed commit itself. */
  readonly base: string
  /** Absent on a push. */
  readonly prHead?: string
}

class CommandError extends Error {}

async function run(command: string[], cwd: string, env = process.env): Promise<string> {
  const child = Bun.spawn(command, { cwd, env, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  process.stderr.write(stderr)
  if (code === 0) return stdout
  const tail = (stderr.trim() || stdout.trim()).split("\n").slice(-ERROR_LINES).join("\n")
  throw new CommandError(`$ ${command.join(" ")} (exit ${code})\n${tail}`)
}

/** Writes `commit`'s sizes to `output`, which is left untouched if anything fails. */
async function measureCommit(options: SizeReportOptions, commit: string, output: string) {
  const { workspace, temp } = options
  const current = currentPath(temp)
  const present = Bun.spawnSync(["git", "cat-file", "-e", `${commit}^{commit}`], { cwd: workspace })
  if (!present.success)
    await run(["git", "fetch", "--no-tags", "--depth=1", "origin", commit], workspace)
  const tree = await run(["git", "rev-parse", `${commit}^{tree}`], workspace)
  if (tree === (await run(["git", "rev-parse", "HEAD^{tree}"], workspace))) {
    await Bun.write(output, Bun.file(current))
    return
  }
  const scratch = await mkdtemp(join(temp, "waffle-size."))
  const checkout = join(scratch, "tree")
  try {
    await run(["git", "worktree", "add", "--detach", checkout, commit], workspace)
    await Bun.write(output, await buildAndMeasure(workspace, checkout))
  } finally {
    if (await Bun.file(join(checkout, ".git")).exists())
      await run(["git", "worktree", "remove", "--force", checkout], workspace)
    await rm(scratch, { recursive: true, force: true })
  }
}

async function buildAndMeasure(workspace: string, checkout: string): Promise<string> {
  const reporter = join(workspace, "packages/waffle/tooling/artifact-sizes.ts")
  const target = join(checkout, "packages/waffle")
  await run(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], checkout)
  await run(
    ["bun", reporter, "reuse-network", join(workspace, "packages/waffle"), target],
    checkout,
  )
  const env = { ...process.env, WAFFLE_NETWORK_PREBUILT: undefined }
  await run(["bun", "tooling/build-network.ts"], target, env)
  // Use the shared measurement recipe for commits before the reporter was introduced.
  const own = join(target, "tooling/artifact-sizes.ts")
  const source = (await Bun.file(own).exists()) ? own : reporter
  return run(["bun", source, "measure", target], workspace)
}

/** Why the merge base could not be measured, or undefined once its sizes are at `output`. */
async function measureBaseline(options: SizeReportOptions, output: string) {
  if (await Bun.file(output).exists()) return undefined
  try {
    await measureCommit(options, options.base, output)
    return undefined
  } catch (error) {
    if (!(error instanceof CommandError)) throw error
    return error.message
  }
}

function currentPath(temp: string): string {
  return join(temp, "waffle-artifact-size-current.json")
}

function unavailableNotice(base: string, reason: string): string {
  return [
    "> [!WARNING]",
    `> Size baseline unavailable: merge base ${base} could not be installed or built, so no delta is shown.`,
    "",
    "````text",
    reason,
    "````",
    "",
    "",
  ].join("\n")
}

/** The job summary's Markdown. */
export async function artifactSizeReport(options: SizeReportOptions): Promise<string> {
  const { workspace, temp, base, prHead } = options
  const current = currentPath(temp)
  const baseline = join(temp, "waffle-artifact-size-base.json")
  const reporter = join(workspace, "packages/waffle/tooling/artifact-sizes.ts")
  await Bun.write(
    current,
    await run(["bun", reporter, "measure", join(workspace, "packages/waffle")], workspace),
  )
  const unavailable = await measureBaseline(options, baseline)
  const notice = unavailable ? unavailableNotice(base, unavailable) : ""
  if (!prHead) return notice + sizeTable(await readSizes(current))
  const head = join(temp, "waffle-artifact-size-head.json")
  await measureCommit(options, prHead, head)
  const sizes = await readSizes(head)
  if (unavailable) return `${notice}PR head: ${prHead}.\n\n${sizeTable(sizes)}`
  return `Merge base: ${base}. PR head: ${prHead}.\n\n${sizeTable(sizes, await readSizes(baseline))}`
}

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

async function ci(): Promise<void> {
  const report = await artifactSizeReport({
    workspace: resolve(required("GITHUB_WORKSPACE")),
    temp: resolve(required("RUNNER_TEMP")),
    base: required("BASE"),
    prHead: process.env.PR_HEAD || undefined,
  })
  await appendFile(required("GITHUB_STEP_SUMMARY"), `${report}\n`)
}

if (import.meta.main) {
  const [command, path, baseline] = process.argv.slice(2)
  if (command === "measure" && path) {
    const root = resolve(path)
    process.chdir(root)
    console.log(JSON.stringify(await measure(root)))
  } else if (command === "report" && path) {
    console.log(await report(path, baseline))
  } else if (command === "reuse-network" && path && baseline) {
    await reuseNetwork(path, baseline)
  } else if (command === "ci") {
    await ci()
  } else {
    throw new Error(
      "Use artifact-sizes.ts measure PACKAGE_ROOT, report HEAD_JSON [BASE_JSON], reuse-network SOURCE_PACKAGE TARGET_PACKAGE, or ci",
    )
  }
}
