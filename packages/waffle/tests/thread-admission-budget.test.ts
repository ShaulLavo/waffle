import { afterEach, expect, test } from "bun:test"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { EAGAIN } from "../core/control/errno.js"
import {
  allocateSharedControl,
  CONTROL_GRANT_BYTES,
  CONTROL_GRANT_STATE_BYTES,
} from "../memory/control.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  pageSharedMemoryLedger,
  type RuntimeReservations,
  type SharedGuestSnapshot,
  type SharedGuestSource,
} from "../memory/reservations.js"
import type { RuntimeOptions } from "../runtime.js"
import { collectGarbage } from "./collect-garbage.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  awaitWord,
  DONE,
  GO,
  keep,
  answer,
  MAIN_READY,
  READY,
  set,
  threaded,
} from "./fixtures/sibling-guests.js"
import { ThreadedProgram } from "./fixtures/threaded-program.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { ThreadImageWorkers } from "./threads-runtime-images.js"

const MiB = 1024 ** 2
const BACKING = 32 * MiB
const GRANT = CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES
const program = new ThreadedProgram()
afterEach(() => program.dispose())
useGlobalWorkerRestore(afterEach)

const bounded = (budget: number) =>
  declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(budget),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })

async function install(main: string, processHost?: RuntimeOptions["processHost"]) {
  await collectGarbage()
  const base = pageSharedMemoryLedger(bounded(GRANT)).snapshot().reservedBytes
  return program.install(await threaded(main, ""), {
    processHost,
    sharedMemory: bounded(base + 256 * MiB),
    filesystem: { storage: "memory" },
  })
}

// A finalizer can remove a retired backing before the command result reaches the test.
// Capture the real ledger entry in the same turn that makes it eligible for collection.
function observeRetirement(
  reservations: RuntimeReservations,
  retired: SharedGuestSnapshot[],
): SharedGuestSource {
  return {
    create(plan) {
      const backing = reservations.sharedGuests.create(plan)
      const retire = () => {
        const result = backing.retire()
        const entry = reservations.snapshot().sharedGuests.find(({ id }) => id === backing.id)
        if (entry) retired.push(entry)
        return result
      }
      return { ...backing, retire }
    },
  }
}

// The page ledger includes earlier tests. Keep a charged buffer alive across the operation,
// after collecting any earlier buffers whose finalizers might otherwise open up headroom.
async function leaveAvailable(headroom: number) {
  await collectGarbage()
  const ledger = program.runtime.sharedMemory
  const pad = allocateSharedControl(ledger.snapshot().availableBytes! - headroom)
  expect(ledger.snapshot().availableBytes).toBe(headroom)
  return pad
}

test(
  "a refused main grant preserves ENOMEM and retires the unposted backing",
  async () => {
    const retired: SharedGuestSnapshot[] = []
    const runtime = await install("", (options) => {
      const sharedGuests = observeRetirement(options.reservations, retired)
      return new BrowserProcessBroker({
        ...options,
        reservations: { ...options.reservations, sharedGuests },
      })
    })
    const pad = await leaveAvailable(BACKING + CONTROL_GRANT_BYTES / 2)
    const command = runtime.spawn("/bin/threaded", [])
    expect((await command.result).exit).toMatchObject({ kind: "start-failed", error: "ENOMEM" })
    await program.settled(command)
    expect(retired).toHaveLength(1)
    expect(retired[0]).toMatchObject({
      chargedBytes: BACKING,
      phase: "awaiting-collection",
      fence: "passed",
      aliases: { reserved: 0, transferred: 0, retained: 0 },
    })
    expect(pad.byteLength).toBeGreaterThan(0)
  },
  TEST_CAP_MS,
)

test(
  "a refused sibling control word returns its grant and aborts the alias",
  async () => {
    const images = new ThreadImageWorkers()
    images.install()
    const runtime = await install(
      [
        set(READY),
        awaitWord(GO),
        keep(0, "(call $thread_spawn (i32.const 0))"),
        set(MAIN_READY),
        awaitWord(DONE),
      ].join("\n"),
    )
    const command = runtime.spawn("/bin/threaded", [])
    await eventually(() => images.memories.size === 1 && images.word(READY) === 1, true)
    // The ticket fits exactly. Its first image word does not.
    const pad = await leaveAvailable(GRANT)
    images.signal(GO)
    await eventually(() => images.word(MAIN_READY), 1)
    const remaining = runtime.sharedMemory.snapshot().availableBytes
    images.signal(DONE)
    expect(images.word(answer(0))).toBe(-EAGAIN)
    expect(remaining).toBeGreaterThanOrEqual(GRANT)
    expect((await program.settled(command)).exit).toMatchObject({ kind: "exited", code: 0 })
    expect(pad.byteLength).toBeGreaterThan(0)
  },
  TEST_CAP_MS,
)
