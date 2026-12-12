import assert from "node:assert/strict"
import { createRuntime, type OperationImage, type Runtime } from "@waffle-os/runtime"

const MAIN_THREAD_ID = 1
const RECORDING = "recording"
const EMPTY = "empty"
const WAIT_CAP_MS = 30_000
const POLL_MS = 10

export function programThreadRuntime() {
  return createRuntime({
    workers: {
      fs: new URL("../packages/waffle/browser/fs-worker.ts", import.meta.url),
      preview1: new URL("../packages/waffle/browser/preview1-worker.ts", import.meta.url),
      notification: new URL("../packages/waffle/browser/notification-worker.ts", import.meta.url),
    },
    filesystem: { storage: "memory" },
    observeOperations: true,
  })
}

/** Capture ids increase across commands, even when the bounded departed history wraps. */
function images(runtime: Runtime) {
  const snapshot = runtime.operationDiagnostics()
  if (snapshot.status === EMPTY) return { owned: [], departed: [] }
  assert.equal(snapshot.status, RECORDING, "operation diagnostics are not recording")
  assert.equal(snapshot.skippedImages, 0, "incomplete thread history")
  return snapshot
}

export function threadBaseline(runtime: Runtime): number {
  const { owned, departed } = images(runtime)
  assert.equal(owned.length, 0, "a previous command is still running")
  return Math.max(0, ...departed.map((image) => image.captureId))
}

function siblings(records: readonly OperationImage[], baseline: number) {
  const current = records.filter((image) => image.captureId > baseline)
  const main = current.find((image) => image.tid === MAIN_THREAD_ID)
  if (!main) {
    assert.equal(current.length, 0, "missing main image")
    return []
  }
  const tids = current.map((image) => {
    assert.equal(image.pid, main.pid)
    assert.equal(image.generation, main.generation)
    return image.tid
  })
  assert.equal(new Set(tids).size, tids.length, "a thread id was recorded twice")
  const secondary = tids.filter((tid) => tid !== MAIN_THREAD_ID)
  secondary.sort((a, b) => a - b)
  return secondary
}

export function departedThreads(runtime: Runtime, baseline: number) {
  const { owned, departed } = images(runtime)
  assert.equal(owned.length, 0, "a thread outlived its process")
  return siblings(departed, baseline)
}

/** The caller withholds stdin until both dd threads are live. */
export async function ownedThreads(runtime: Runtime, baseline: number, count: number) {
  const deadline = Date.now() + WAIT_CAP_MS
  for (;;) {
    const { owned, departed } = images(runtime)
    const tids = siblings(owned, baseline)
    if (tids.length >= count) return tids
    assert.ok(!departed.some((image) => image.captureId > baseline), "dd exited before input")
    assert.ok(Date.now() < deadline, `saw ${tids.length} of ${count} threads start`)
    await new Promise((settle) => setTimeout(settle, POLL_MS))
  }
}
