import { checkMovedNote, cwdHandshake } from "./threads-runtime-cwd.js"
import { generatedRuntimeThreadModule } from "./threads-runtime-modules.js"
import { createThreadRuntime } from "./threads-runtime-host.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import type { SharedGuestSnapshot } from "../memory/reservations.js"
import { Signal, type ProcessExit } from "../proc/types.js"
import type { RunningCommand, SpawnCommandOptions } from "../proc/start-command.js"
import {
  expectedRuntimeExit,
  expectedRuntimeOutput,
  isRuntimeThreadRegression,
  stockThreadCase,
  THREADS_FIXTURE_ROUTE,
  type BrowserRuntimeThreadCase,
} from "./threads-runtime-cases.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"
import { descriptorFile } from "./threads-runtime-regression-modules.js"
import { describeValue } from "./support/describe-value.js"
import {
  awaitKillPoint,
  check,
  checkFatalRetirement,
  checkReceivingGrowth,
  deadline,
  releaseFatalThread,
  runOverlappingWaits,
  runThreadAdmission,
  runThreadIds,
  until,
} from "./threads-runtime-regression-controls.js"

const EXECUTABLE = "/bin/threads"
/** Every threaded source here declares a 512-page maximum; the backing is charged for all of it. */
const BACKING = { actualMaximumPages: 512, chargedBytes: 33554432 } as const
const STOCK_BACKING = { initialPages: 17, sourceMaximumPages: 16384 } as const
const decoder = new TextDecoder()

function checkExit(
  selected: BrowserRuntimeThreadCase,
  exit: ProcessExit | null,
  output: string,
  stderr: string,
  errors: readonly string[],
): void {
  const expected = expectedRuntimeExit(selected)
  check(
    exit?.kind === expected.kind && exit.code === expected.code,
    `Runtime ${selected} outcome ${JSON.stringify(exit)}, output ${output}, stderr ${stderr}, ` +
      `runtime errors ${JSON.stringify(errors)}`,
  )
  check(
    output === expectedRuntimeOutput(selected),
    `Runtime ${selected} stdout ${JSON.stringify(output)}`,
  )
}

function checkBacking(backing: SharedGuestSnapshot | undefined, stock: boolean): void {
  check(
    backing &&
      backing.phase === "awaiting-collection" &&
      backing.fence === "passed" &&
      backing.actualMaximumPages === BACKING.actualMaximumPages &&
      backing.chargedBytes === BACKING.chargedBytes &&
      backing.aliases.reserved === 0 &&
      backing.aliases.transferred === 0 &&
      backing.aliases.retained === 0,
    `process backing did not retire: ${JSON.stringify(backing)}`,
  )
  if (!stock) return
  check(
    backing.initialPages === STOCK_BACKING.initialPages &&
      backing.sourceMaximumPages === STOCK_BACKING.sourceMaximumPages,
    "stock backing changed its declaration",
  )
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("")
}

async function programSource(selected: BrowserRuntimeThreadCase) {
  if (!stockThreadCase(selected)) return generatedRuntimeThreadModule(selected)
  return new Uint8Array(await (await fetch(THREADS_FIXTURE_ROUTE)).arrayBuffer())
}

/** The page's part of a case while the program runs; its result joins the report. */
async function drive(
  selected: BrowserRuntimeThreadCase,
  images: ThreadImageWorkers,
  command: RunningCommand,
): Promise<object | undefined> {
  if (selected === "cpu" || selected === "wait32" || selected === "wait64") {
    await awaitKillPoint(images)
    await command.signal(Signal.SIGKILL)
    return undefined
  }
  if (selected === "fatal-exit") {
    await releaseFatalThread(images)
    return undefined
  }
  if (selected === "overlapping-waits") return runOverlappingWaits(images)
  if (selected === "admission") return runThreadAdmission(images)
  if (selected === "tid-boundaries") return runThreadIds(images)
  return undefined
}

/** What a regression checks once the process ended and its memory holds its last state. */
async function afterExit(
  selected: BrowserRuntimeThreadCase,
  images: ThreadImageWorkers,
  runtime: ReturnType<typeof createThreadRuntime>,
): Promise<object | undefined> {
  if (selected === "fatal-exit") return checkFatalRetirement(images)
  if (selected === "growth") return checkReceivingGrowth(images)
  if (selected !== "fd-write") return undefined
  const contents = decoder.decode(await runtime.filesystem.readFile(descriptorFile.path))
  check(contents === "ab23456789", `thread write left ${JSON.stringify(contents)}`)
  return { contents }
}

/**
 * Run one threaded program through the default launcher and check it ended as expected, every
 * thread image and Worker stopped, and its one shared backing retired.
 */
export async function runThreadsRuntime(
  selected: BrowserRuntimeThreadCase = "pair",
  local = false,
  expectedFixtureSha256?: string,
  driver: typeof drive = drive,
) {
  const errors: string[] = []
  const images = new ThreadImageWorkers()
  const restore = images.install()
  let checkedBootstrap = false
  const runtime = createThreadRuntime(local, errors, () => {
    if (selected !== "kill-start" || !images.claims.size) return
    checkedBootstrap = true
    if (images.pendingBootstrap) errors.push("filesystem detached before sibling bootstrap settled")
  })
  // The ledger is the page's: in one realm, earlier runs' collected backings may still show.
  const earlier = new Set(runtime.sharedMemory.snapshot().sharedGuests.map((backing) => backing.id))
  const backings = () =>
    runtime.sharedMemory.snapshot().sharedGuests.filter((backing) => !earlier.has(backing.id))
  let failure: unknown
  try {
    const stock = stockThreadCase(selected)
    const source = await programSource(selected)
    const fixtureSha256 = await sha256(source)
    check(
      !stock || fixtureSha256 === expectedFixtureSha256,
      "stock artifact does not match the verified producer receipt",
    )
    await runtime.filesystem.writeFile(descriptorFile.path, descriptorFile.contents)
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "threads",
        programs: [{ path: EXECUTABLE, source: async () => source }],
      }),
    ])
    const installed = { memories: images.memories.size, backings: backings().length }
    check(
      installed.memories === 0 && installed.backings === 0,
      "installing a threaded program created thread resources",
    )
    // A stdin nothing writes: a thread reading it blocks until the process ends.
    const stdin = selected === "fatal-exit" ? new ReadableStream<Uint8Array>() : "closed"
    const options: SpawnCommandOptions =
      selected === "pair" ? await cwdHandshake(runtime.filesystem) : { stdin }
    const command = runtime.spawn(EXECUTABLE, [selected], options)
    if (selected === "kill-start")
      images.onThreadBootstrap = () => void command.signal(Signal.SIGKILL)
    const driving = driver(selected, images, command)
    // A failed drive ends the run; it never outlives it. The kill settles as `command.result`,
    // which the run awaits below, and the run's disposal may reject it first.
    driving.catch(() => command.kill().catch(() => undefined))
    const [result, driven] = await Promise.all([
      deadline(command.result, `Runtime ${selected} deadline`),
      driving,
    ])
    if (selected === "kill-start") {
      check(checkedBootstrap, "no posted sibling at the filesystem fence")
      check(!errors.length, errors.join("\n"))
    }
    let regression = driven
    const output = decoder.decode(result.stdout.bytes)
    checkExit(selected, result.exit, output, decoder.decode(result.stderr.bytes), errors)
    if (selected === "pair") await checkMovedNote(runtime.filesystem)
    regression = (await afterExit(selected, images, runtime)) ?? regression
    await until(
      () => backings()[0]?.phase === "awaiting-collection",
      "process backing retired",
    ).catch((error: unknown) => {
      throw new Error(`${describeValue(error)}: ${JSON.stringify(backings())}`)
    })
    const sharedGuests = backings()
    check(sharedGuests.length === 1, `expected one process backing, saw ${sharedGuests.length}`)
    checkBacking(sharedGuests[0], stock)
    if (selected === "kill-start" && !local)
      check(images.lifetimeReportMs.length === 1, "missing thread lifetime report at kill-start")
    check(images.memories.size === 1, "images mapped different native memories")
    check(
      Array.from(images.tids.keys()).every((worker) => images.stopped.has(worker)),
      "a thread image Worker was not stopped",
    )
    await runtime.filesystem.writeFile("/after-thread", "filesystem survives")
    check(
      decoder.decode(await runtime.filesystem.readFile("/after-thread")) === "filesystem survives",
      "filesystem continued after the threaded process",
    )
    await deadline(runtime.dispose(), "Runtime disposal deadline")
    check(errors.length === 0, errors.join("\n"))
    return {
      selected,
      ...hostInfo(),
      regression: isRuntimeThreadRegression(selected) ? regression : undefined,
      fixtureSha256,
      exit: result.exit,
      output,
      workers: images.created.length,
      stopped: images.created.filter((worker) => images.stopped.has(worker)).length,
      threadImages: images.threadImages,
      lifetimeReportMs: images.lifetimeReportMs,
      started: images.started.size,
      returned: images.returned.size,
      sharedGuests,
    }
  } catch (error) {
    failure = error
    throw error
  } finally {
    await runtime.dispose().catch((cleanup: unknown) => {
      if (!failure) throw cleanup
    })
    for (const worker of images.created) if (!images.stopped.has(worker)) worker.terminate()
    restore()
  }
}

function hostInfo() {
  return {
    userAgent: globalThis.navigator?.userAgent ?? "Bun",
    isolated: globalThis.crossOriginIsolated ?? false,
  }
}
