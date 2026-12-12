import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "bun:test"
import {
  parkLaneWaitCells,
  readWaitRegistration,
} from "../../packages/waffle/core/control/park-lane.ts"
import { inspectThreadSource } from "../../packages/waffle/memory/declarations.ts"
import { THREAD_MAX_MEMORY_PAGES } from "../../packages/waffle/memory/platform.ts"
import { PAGE_BYTES } from "../../packages/waffle/memory/wasm-pages.ts"
import type { SharedGuestSnapshot } from "../../packages/waffle/memory/reservations.ts"
import { MAX_PROCESS_THREADS } from "../../packages/waffle/proc/directory/admission.ts"
import { Signal } from "../../packages/waffle/proc/types.ts"
import type { Runtime } from "../../packages/waffle/runtime.ts"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { useGlobalWorkerRestore } from "../../packages/waffle/tests/helpers/test-worker.ts"
import { ThreadImageWorkers } from "../../packages/waffle/tests/threads-runtime-images.ts"
import { until } from "../../packages/waffle/tests/threads-runtime-regression-controls.ts"
import { WASI_THREADS_TARGET } from "../wasi-libc-install.ts"
import { commandToolchain, verifyLink } from "./build.ts"
import { withCommand } from "./command.ts"
import { stageLibrary } from "./library.ts"

useGlobalWorkerRestore(afterEach)

const command = "/bin/threads"
const options = { cwd: "/work", deadlineMs: 60_000 }
const decoder = new TextDecoder()
const Case = {
  Joins: "joins",
  Stacks: "stacks",
  Recovery: "recovery",
  Wait: "wait",
  Trap: "trap",
} as const
type Case = (typeof Case)[keyof typeof Case]
const siblings = {
  [Case.Joins]: 3,
  [Case.Stacks]: MAX_PROCESS_THREADS,
  [Case.Recovery]: 2,
  [Case.Wait]: 1,
  [Case.Trap]: 1,
}

async function interruptWait(runtime: Runtime, images: ThreadImageWorkers) {
  const running = runtime.spawn(command, [Case.Wait], options)
  try {
    await until(() => {
      const lanes = Array.from(images.parkLanes.values())
      return (
        lanes.length === 2 && lanes.every((lane) => readWaitRegistration(parkLaneWaitCells(lane)))
      )
    }, "main joining a parked Rust thread")
  } finally {
    await running.kill()
  }
  const result = await running.result
  expect(result.stopRequested).toBe("kill")
  expect(result.exit).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
  expect(decoder.decode(result.stderr.bytes)).toBe("")
  expect(images.finished.size).toBe(2)
}

async function runJoined(
  runtime: Runtime,
  mode: typeof Case.Joins | typeof Case.Stacks | typeof Case.Recovery,
  images: ThreadImageWorkers,
  backing: () => SharedGuestSnapshot | undefined,
) {
  const input = new TransformStream<Uint8Array>()
  const running = runtime.spawn(command, [mode], { ...options, stdin: input.readable })
  const mainEnded = () => Array.from(images.finished).some((worker) => !images.tids.has(worker))
  const released = () =>
    images.returned.size === siblings[mode] && backing()?.aliases.transferred === 1
  try {
    await until(() => mainEnded() || released(), `${mode} still owns thread mappings after join`)
    const joined = released()
    if (joined) {
      expect(backing()?.aliases).toEqual({ reserved: 0, transferred: 1, retained: 0 })
      await input.writable.close()
    }
    const result = await running.result
    expect(decoder.decode(result.stderr.bytes)).toBe("")
    expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
    expect(decoder.decode(result.stdout.bytes)).toBe(`waffle threads ${mode} ok\n`)
    expect(joined).toBe(true)
  } finally {
    await running.kill()
  }
}

async function exercise(runtime: Runtime, mode: Case, images: ThreadImageWorkers) {
  const ledger = runtime.sharedMemory
  const prior = new Set(ledger.snapshot().sharedGuests.map(({ id }) => id))
  const added = () => ledger.snapshot().sharedGuests.filter(({ id }) => !prior.has(id))
  const count = siblings[mode]
  if (mode === Case.Wait) await interruptWait(runtime, images)
  else if (mode === Case.Trap) {
    const result = await runtime.run(command, [mode], options)
    expect(result.exit).toMatchObject({ kind: "exited", code: 1 })
    expect(decoder.decode(result.stderr.bytes)).toContain("RuntimeError")
    expect(result.stdout.bytes).toHaveLength(0)
  } else {
    await runJoined(runtime, mode, images, () => added()[0])
  }
  expect(added()).toHaveLength(1)
  expect(added()[0]).toMatchObject({
    actualMaximumPages: THREAD_MAX_MEMORY_PAGES,
    chargedBytes: THREAD_MAX_MEMORY_PAGES * PAGE_BYTES,
  })
  expect(images.memories.size).toBe(1)
  expect(images.threadImages).toBe(count)
  expect(images.started.size).toBe(count)
  expect(images.images.size).toBe(1 + count)
}

async function runCase(bytes: Uint8Array<ArrayBuffer>, mode: Case) {
  const images = new ThreadImageWorkers()
  const restore = images.install()
  try {
    await withCommand(command, bytes, (runtime) => exercise(runtime, mode, images))
    for (const image of images.images) expect(images.stopped.has(image)).toBe(true)
  } finally {
    restore()
  }
}

async function checkSharedStd(directory: string) {
  const sdk = await stageLibrary(directory)
  const toolchain = await commandToolchain(
    directory,
    WASI_THREADS_TARGET,
    process.env.WAFFLE_DEV_THREADS_SYSROOT,
  )
  const build = [
    sdk.cargo,
    "-Zjson-target-spec",
    "-Zbuild-std=std,panic_abort",
    "-Zbuild-std-features=",
    "--config",
    `patch.crates-io.libc.path=${JSON.stringify(sdk.libc)}`,
    "build",
    "--locked",
    "--target",
    toolchain.spec,
  ]
  const project = {
    cwd: join(import.meta.dir, "threads"),
    env: { ...toolchain.env, RUSTC: sdk.rustc },
  }
  for (const profile of ["debug", "release"]) {
    await runOwned(profile === "debug" ? build : build.concat("--release"), project)
    const symbols = await verifyLink(toolchain.map, toolchain.lib)
    assert.ok(symbols.includes(":(__pthread_tsd_run_dtors)"))
    const path = join(directory, "target", toolchain.stem, profile, "waffle-threads.wasm")
    const bytes = new Uint8Array(await readFile(path))
    expect(inspectThreadSource(bytes)?.sourceMaximumPages).toBe(THREAD_MAX_MEMORY_PAGES)
    for (const mode of Object.values(Case)) await runCase(bytes, mode)
  }
}

test("shared Unix std joins pthreads, recovers from refusal and retires interrupted Workers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "waffle-threads-"))
  try {
    await checkSharedStd(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 1_200_000)
