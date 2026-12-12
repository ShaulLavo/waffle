import { expect, test } from "bun:test"
import { bytes } from "../memory/reservations.js"
import { installSharedControlAllocator } from "../memory/control.js"
import {
  HEADER_BYTES,
  JOB_WORDS,
  PROCESS_ARBITER,
  PROCESS_CONTEXT,
  PROCESS_CTTY,
  PROCESS_MEMORY_PAGES,
  PROCESS_ID,
  PROCESS_RUN_STATE,
  PROCESS_WORDS,
} from "../proc/directory/admission.js"
import { createDirectory } from "../proc/directory/state.js"
import { testReservations } from "./fixtures/shared-memory-platform.js"

/** The default directory capacity a runtime root gets. */
const ROOT_CAPACITY = 1024

test("the process row includes run state, image context, linear memory and controlling terminal", () => {
  expect(PROCESS_RUN_STATE).toBe(PROCESS_ARBITER + 1)
  expect(PROCESS_CONTEXT).toBe(PROCESS_ARBITER + 2)
  expect(PROCESS_MEMORY_PAGES).toBe(PROCESS_CONTEXT + 1)
  expect(PROCESS_CTTY).toBe(PROCESS_MEMORY_PAGES + 1)
  expect(PROCESS_WORDS).toBe(PROCESS_CTTY + 1)
  expect(PROCESS_WORDS - PROCESS_ID).toBe(17)
})

test("a root's directory is declared and charged at the width the row layout gives it", () => {
  const reservations = testReservations()
  const restore = installSharedControlAllocator((length) =>
    reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
  )
  try {
    const directory = createDirectory(ROOT_CAPACITY)
    const declared = HEADER_BYTES + ROOT_CAPACITY * (PROCESS_WORDS + JOB_WORDS) * 8
    // One more tagged word adds 8 KiB to the previous 9,256,992 bytes.
    expect(declared).toBe(9_265_184)
    expect(directory.byteLength).toBe(declared)
    const charged = reservations
      .snapshot()
      .holders.filter((holder) => holder.label === "control")
      .reduce((sum, holder) => sum + holder.declaredBytes, 0)
    expect(charged).toBe(declared)
  } finally {
    restore()
    reservations.dispose()
  }
})
