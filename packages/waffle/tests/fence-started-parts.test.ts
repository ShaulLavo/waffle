import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  buildProcessFence,
  wrapExternalLaunchHandle,
} from "../browser/process-broker/broker-helpers.js"
import type { NativeStopHandle } from "../browser/process-broker/native-consumers.js"
import { joinStarted } from "../proc/supervisor/join-started.js"

// A fence that throws partway joins every part it began before the throw: the throw is the
// fence's rejection, and an earlier part's own rejection is still observed, never unhandled.

const unhandled: unknown[] = []
const onUnhandled = (reason: unknown) => unhandled.push(reason)

beforeEach(() => {
  unhandled.length = 0
  process.on("unhandledRejection", onUnhandled)
})

afterEach(() => {
  process.off("unhandledRejection", onUnhandled)
})

/** Unhandled rejections are reported after the macrotask that dropped them. */
async function afterUnhandledCheck(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

/** A part that rejects after the synchronous throw that follows it. */
function laterRejection(failure: Error): Promise<void> {
  return new Promise<void>((_resolve, reject) => setTimeout(() => reject(failure), 1))
}

test("joinStarted joins parts begun before a synchronous throw", async () => {
  const thrown = new Error("thrown")
  const begun = new Error("begun part failed")
  const joined = joinStarted((pending) => {
    pending.push(laterRejection(begun))
    throw thrown
  })
  await expect(joined).rejects.toBe(thrown)
  await Bun.sleep(5)
  await afterUnhandledCheck()
  expect(unhandled).toEqual([])
})

test("joinStarted begins nothing and returns undefined when no part began", () => {
  expect(joinStarted((pending) => pending.push(undefined))).toBeUndefined()
})

test("a process fence observes its adapter fence when a filesystem fence throws", async () => {
  const thrown = new Error("filesystem fence threw")
  const adapter = new Error("adapter fence failed")
  let joined = 0
  const fence = buildProcessFence({
    revokeController() {},
    adapterQuiesce: () => laterRejection(adapter),
    controllerFilesystemFence() {
      throw thrown
    },
    imageFilesystemFence: () => undefined,
    joinCommandExec: () => {
      joined++
    },
  })
  await expect(fence).rejects.toBe(thrown)
  await Bun.sleep(5)
  await afterUnhandledCheck()
  expect(unhandled).toEqual([])
  expect(joined).toBe(0)
})

// A threaded process takes the ordinary fence: its images' parts are the image filesystem fence.
test("a process fence observes every part it began when its image filesystem fence throws", async () => {
  const thrown = new Error("image filesystem fence threw")
  const adapter = new Error("adapter fence failed")
  const controller = new Error("controller filesystem fence failed")
  let joined = 0
  const fence = buildProcessFence({
    revokeController() {},
    adapterQuiesce: () => laterRejection(adapter),
    controllerFilesystemFence: () => laterRejection(controller),
    imageFilesystemFence() {
      throw thrown
    },
    joinCommandExec: () => {
      joined++
    },
  })
  await expect(fence).rejects.toBe(thrown)
  await Bun.sleep(5)
  await afterUnhandledCheck()
  expect(unhandled).toEqual([])
  expect(joined).toBe(0)
})

test("a fence that begins nothing joins its command exec synchronously", () => {
  let joined = 0
  const fence = buildProcessFence({
    revokeController() {},
    adapterQuiesce: () => undefined,
    controllerFilesystemFence: () => undefined,
    imageFilesystemFence: () => undefined,
    joinCommandExec: () => {
      joined++
    },
  })
  expect(fence).toBeUndefined()
  expect(joined).toBe(1)
})

test("a launch handle whose controller stop throws observes the owned stop it began", async () => {
  const thrown = new Error("controller stop threw")
  const owned = new Error("owned stop failed")
  let settled = 0
  const handle = wrapExternalLaunchHandle({
    pid: 2,
    ownedHandle: { terminate: () => laterRejection(owned) } as unknown as NativeStopHandle,
    controllerStop() {
      throw thrown
    },
    onComplete() {},
    onSettled: () => {
      settled++
    },
    trackStopping() {},
    deleteStopping() {},
  })
  expect(() => handle.terminate()).toThrow(thrown)
  expect(settled).toBe(1)
  await Bun.sleep(5)
  await afterUnhandledCheck()
  expect(unhandled).toEqual([])
})
