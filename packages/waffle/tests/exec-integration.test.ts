import { afterEach, expect, test } from "bun:test"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, relative } from "node:path"
import { pathToFileURL } from "node:url"
import { runExecIntegration, type ExecIntegrationMode } from "./fixtures/exec-integration.js"
import { installExecNodeWorkers } from "./fixtures/exec-node-host.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { CommandCleanupError } from "../scripts/owned-command.ts"
import { SubprocessBudget } from "./owned-subprocess.ts"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts"

useGlobalWorkerRestore(afterEach)

const modes: ExecIntegrationMode[] = [
  "replace",
  "start-section-failure",
  "adapter-setup-failure",
  "runtime-trap",
  "twice",
  "preopen-remap",
  "omit-preopen",
  "capacity-control",
  "capacity-exec",
]
const expectedCode = (mode: ExecIntegrationMode) =>
  mode.endsWith("-failure") || mode === "runtime-trap" ? 126 : 0
for (const mode of modes)
  test(`source consumer exec ${mode} uses real Workers`, async () => {
    const restore = installExecNodeWorkers()
    try {
      const report = await runExecIntegration({
        mode,
        workerUrl: new URL("./fixtures/exec-node-worker.ts", import.meta.url).href,
      })
      console.log(JSON.stringify({ execIntegration: report }))
      expect(report.result).toMatchObject({ kind: "exited", code: expectedCode(mode) })
      // Each image is the same process: every exec successor keeps the start time it began with.
      if (mode === "replace" || mode === "twice") {
        expect(report.execs).toHaveLength(report.images - 1)
        for (const step of report.execs) expect(step.child.started).toBe(step.source.started)
      }
    } finally {
      restore()
    }
  }, 20000)

function assertPreparedExecResult(
  mode: ExecIntegrationMode,
  result: { stdout: string; stderr: string; exitCode: number },
): string {
  expect(result.stderr).toBe("")
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout).result).toMatchObject({
    kind: "exited",
    code: expectedCode(mode),
  })
  return result.stdout.trim()
}

interface PreparedRunState {
  readonly budget: SubprocessBudget
  readonly controlPath: string
  readonly workerHref: string
  readonly results: Map<ExecIntegrationMode, string>
  next: number
  failed: boolean
}

async function runPreparedWorker(state: PreparedRunState): Promise<void> {
  while (!state.failed && state.next < modes.length) {
    const mode = modes[state.next++]!
    try {
      const ran = await state.budget.run(["node", state.controlPath, mode, state.workerHref], {
        limitMs: CHILD_LIMIT_MS,
      })
      state.results.set(mode, assertPreparedExecResult(mode, ran))
    } catch (error) {
      state.failed = true
      throw error
    }
  }
}

async function runPreparedModes(
  budget: SubprocessBudget,
  controlPath: string,
  workerHref: string,
): Promise<Map<ExecIntegrationMode, string>> {
  const state: PreparedRunState = {
    budget,
    controlPath,
    workerHref,
    results: new Map(),
    next: 0,
    failed: false,
  }
  const settled = await Promise.allSettled(
    Array.from({ length: 5 }, () => runPreparedWorker(state)),
  )
  let cleanupError: CommandCleanupError | undefined
  let firstError: unknown
  let rejected = false
  for (const item of settled) {
    if (item.status === "fulfilled") continue
    if (item.reason instanceof CommandCleanupError) cleanupError ??= item.reason
    if (!rejected) {
      rejected = true
      firstError = item.reason
    }
  }
  if (cleanupError) throw cleanupError
  if (rejected) throw firstError
  return state.results
}

test(
  "prepared Node consumers execute the same replacement and capacity controls",
  async () => {
    const scratch = await mkdtemp(
      join(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir(), "waffle-exec-node-"),
    )
    const root = resolve(import.meta.dir, "..")
    const budget = new SubprocessBudget("exec-integration.test.ts", testCap(modes.length))
    try {
      const build = await Bun.build({
        entrypoints: [
          join(import.meta.dir, "fixtures/exec-node-control.ts"),
          join(import.meta.dir, "fixtures/exec-node-worker.ts"),
        ],
        outdir: scratch,
        naming: "[name].mjs",
        target: "node",
        format: "esm",
        plugins: [
          {
            name: "prepared-waffle-imports",
            setup(builder) {
              builder.onResolve(
                { filter: /^\.\.\/\.\.\/(browser|core|fs|memory|proc|link|interrupt)\// },
                (args) => ({
                  path: join(
                    root,
                    "dist",
                    relative(root, resolve(args.resolveDir, args.path)).replace(/\.ts$/, ".js"),
                  ),
                  external: true,
                }),
              )
            },
          },
        ],
      })
      if (!build.success) throw new AggregateError(build.logs, "prepared exec fixture build failed")
      const controlPath = join(scratch, "exec-node-control.mjs")
      const workerHref = pathToFileURL(join(scratch, "exec-node-worker.mjs")).href
      const results = await runPreparedModes(budget, controlPath, workerHref)
      for (const mode of modes) {
        console.log(results.get(mode)!)
      }
    } finally {
      await budget.removeScratch(scratch)
    }
  },
  testCap(modes.length),
)
