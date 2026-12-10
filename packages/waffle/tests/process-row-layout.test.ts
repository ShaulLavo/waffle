import { expect, test } from "bun:test";
import { bytes } from "../memory/reservations.js";
import { installSharedControlAllocator } from "../memory/control.js";
import {
  HEADER_BYTES,
  JOB_WORDS,
  PROCESS_ARBITER,
  PROCESS_CONTEXT,
  PROCESS_ID,
  PROCESS_RUN_STATE,
  PROCESS_WORDS,
} from "../proc/directory/admission.js";
import { createDirectory } from "../proc/directory/state.js";
import { testReservations } from "./fixtures/shared-memory-platform.js";

/** The default directory capacity a runtime root gets. */
const ROOT_CAPACITY = 1024;

test("the run-state and context words close the process row, and the row width counts them", () => {
  expect(PROCESS_RUN_STATE).toBe(PROCESS_ARBITER + 1);
  expect(PROCESS_CONTEXT).toBe(PROCESS_ARBITER + 2);
  expect(PROCESS_WORDS).toBe(PROCESS_CONTEXT + 1);
  expect(PROCESS_WORDS - PROCESS_ID).toBe(15);
});

test("a root's directory is declared and charged at the width the row layout gives it", () => {
  const reservations = testReservations();
  const restore = installSharedControlAllocator((length) =>
    reservations.buffer("control", { kind: "fixed-buffer", length: bytes(length) }),
  );
  try {
    const directory = createDirectory(ROOT_CAPACITY);
    const declared = HEADER_BYTES + ROOT_CAPACITY * (PROCESS_WORDS + JOB_WORDS) * 8;
    // 16 KiB more than the 9,232,416 bytes before the two words: 2 words of 8 bytes per row.
    expect(declared).toBe(9_248_800);
    expect(directory.byteLength).toBe(declared);
    const charged = reservations
      .snapshot()
      .holders.filter((holder) => holder.label === "control")
      .reduce((sum, holder) => sum + holder.declaredBytes, 0);
    expect(charged).toBe(declared);
  } finally {
    restore();
    reservations.dispose();
  }
});
