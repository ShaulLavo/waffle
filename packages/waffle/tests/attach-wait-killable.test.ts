import { expect, test } from "bun:test"
import type { LockWaitControl } from "../core/filesystem.js"
import { Wasi, WasiExit } from "../core/wasi.js"
import { VfsRuntimeClient, createSiblingVfsIdentity } from "../vfs/runtime-bridge.js"
import { WORD_ATTACH_GENERATION, WORD_WAIT_SEQ } from "../vfs/transport/lane-layout.js"
import type { DelayedWordStore } from "./fixtures/delayed-word-store-worker.js"
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js"
import { guestModule } from "./fixtures/publication-wasm.js"
import { connectTestVfsIdentity, createTestVfsIdentity } from "./vfs-test-fs.js"

// A sibling lane's first descriptor lookup waits for the kernel to acknowledge its attach. That
// wait is kernel-internal and killable only, as Linux's TASK_KILLABLE and gVisor's internal waits
// are: a fatal signal unwinds it and a job stop parks it, while any other signal stays pending for
// the guest's next interruption point. No lookup fails with EINTR. The guest's control supervises
// the wait only while `_start` runs; host setup and cleanup wait without it.

const FDSTAT_OUT = 64
/** Lane A's preopen, which lane B adopts on its first use. */
const SHARED_FD = 3
/** When the acknowledgement a test withheld arrives anyway, if the lane failed to end the wait. */
const WITHHELD_ACK_MS = 2000
/** When a withheld acknowledgement lands for a host lookup, which waits without the control. */
const HOST_ACK_MS = 100
/** The supervised wait polls its control once before it parks, so the test acts on that poll. */
const ACT_AT_POLL = 1

const fdstatModule = guestModule("wasi_snapshot_preview1", [
  { name: "fd_fdstat_get", parameters: ["i32", "i32"] },
])

/** A withheld attach acknowledgement on lane B, which the kernel would otherwise have given. */
interface WithheldAck {
  /** Deliver it as the kernel does: the generation, then a wake of the lane's waiters. */
  land(): void
  dispose(): void
}

/**
 * Make lane B look as it does before the kernel acknowledges its attach. Should the lane wait
 * without ending, the acknowledgement lands after `fallbackMs`, and the test fails on what the
 * call returned.
 */
function withholdAck(ctrl: Int32Array, fallbackMs: number): WithheldAck {
  const attached = Atomics.load(ctrl, WORD_ATTACH_GENERATION)
  expect(attached).not.toBe(0)
  Atomics.store(ctrl, WORD_ATTACH_GENERATION, 0)
  const late = new Worker(
    new URL("./fixtures/delayed-word-store-worker.ts", import.meta.url).href,
    {
      type: "module",
    },
  )
  late.postMessage({
    cells: ctrl,
    index: WORD_ATTACH_GENERATION,
    value: attached,
    wakeIndex: WORD_WAIT_SEQ,
    delayMs: fallbackMs,
  } satisfies DelayedWordStore)
  return {
    land() {
      Atomics.store(ctrl, WORD_ATTACH_GENERATION, attached)
      Atomics.add(ctrl, WORD_WAIT_SEQ, 1)
      Atomics.notify(ctrl, WORD_WAIT_SEQ)
    },
    dispose: () => late.terminate(),
  }
}

/** Lane A and its sibling lane B, whose attach the kernel has acknowledged. */
function withSiblings(run: (b: KernelLane, ctrl: Int32Array) => void): void {
  const identity = createTestVfsIdentity()
  const a = createKernelLane(connectTestVfsIdentity(identity), fdstatModule)
  try {
    const b = createKernelLane(
      connectTestVfsIdentity(createSiblingVfsIdentity(identity)),
      fdstatModule,
      { sibling: true },
    )
    try {
      expect(b.fs.client.settleAttachSync()).toBe(true)
      run(b, b.fs.client.view.ctrl)
    } finally {
      b.dispose()
    }
  } finally {
    a.dispose()
  }
}

/**
 * B's first use of the shared descriptor, with `control` supervising its lookups as `Wasi.launch`
 * does while `_start` runs: the call's errno.
 */
function supervisedFdstat(b: KernelLane, control: LockWaitControl): number {
  b.wasi.descriptors.superviseKernelWaits(control)
  try {
    return b.call("fd_fdstat_get", SHARED_FD, FDSTAT_OUT)
  } finally {
    b.wasi.descriptors.superviseKernelWaits(undefined)
  }
}

test("a caught signal leaves the attach wait running, and stays pending for after it", () => {
  withSiblings((b, ctrl) => {
    const ack = withholdAck(ctrl, WITHHELD_ACK_MS)
    let polls = 0
    let probes = 0
    try {
      const errno = supervisedFdstat(b, {
        checkFatal() {
          if (++polls === ACT_AT_POLL) ack.land()
        },
        interruptPending: () => {
          probes++
          return true
        },
      })
      expect(errno).toBe(0)
      expect(polls).toBe(ACT_AT_POLL)
      // Nothing claimed the signal: the guest's next interruption point dispatches it.
      expect(probes).toBe(0)
    } finally {
      ack.dispose()
    }
  })
})

test("a fatal signal unwinds the attach wait", () => {
  withSiblings((b, ctrl) => {
    const ack = withholdAck(ctrl, WITHHELD_ACK_MS)
    let polls = 0
    try {
      const killed = new WasiExit(130)
      const control = {
        checkFatal() {
          if (++polls === ACT_AT_POLL) throw killed
        },
      }
      expect(() => supervisedFdstat(b, control)).toThrow(killed)
      expect(polls).toBe(ACT_AT_POLL)
    } finally {
      ack.dispose()
    }
  })
})

test("a job stop parks the attach wait, which goes on after the continue", () => {
  withSiblings((b, ctrl) => {
    const ack = withholdAck(ctrl, WITHHELD_ACK_MS)
    let stopped = true
    let parks = 0
    try {
      const errno = supervisedFdstat(b, {
        checkFatal() {},
        isJobStopped: () => stopped,
        parkIfJobStopped() {
          parks++
          // The continue arrives while the lane is parked, and the kernel acknowledges meanwhile.
          stopped = false
          ack.land()
        },
        interruptPending: () => true,
      })
      expect(errno).toBe(0)
      expect(parks).toBe(1)
    } finally {
      ack.dispose()
    }
  })
})

/** How a guest entry runs `body` as its guest code: the process's `_start` or a thread's entry. */
type GuestEntry = (wasi: Wasi, memory: WebAssembly.Memory, body: () => void) => number | null
const GUEST_ENTRIES: readonly (readonly [string, GuestEntry])[] = [
  [
    "_start",
    (wasi, memory, body) =>
      wasi.launch({ exports: { memory, _start: body } } as unknown as WebAssembly.Instance),
  ],
  [
    "wasi_thread_start",
    (wasi, memory, body) => {
      wasi.bindMemory(memory)
      const instance = { exports: { memory, wasi_thread_start: body } }
      return wasi.enterThread(instance as unknown as WebAssembly.Instance, 2, 0)
    },
  ],
]

test.each(GUEST_ENTRIES)(
  "the guest's control supervises lookups only while %s runs",
  (_name, enter) => {
    const identity = createTestVfsIdentity()
    const a = createKernelLane(connectTestVfsIdentity(identity), fdstatModule)
    const connection = connectTestVfsIdentity(createSiblingVfsIdentity(identity))
    const fs = new VfsRuntimeClient(connection.client)
    const memory = new WebAssembly.Memory({ initial: 1 })
    let polls = 0
    let onPoll: (() => void) | undefined
    // A signal is pending throughout, from before the guest starts.
    const wasi = new Wasi({
      args: [],
      env: {},
      fs,
      preopens: {},
      stdio: { 0: null, 1: null, 2: null },
      namespaces: { env: { memory } },
      checkFatal() {
        polls++
        onPoll?.()
      },
      interruptPending: () => true,
      stdout() {},
      stderr() {},
      sleep() {},
    })
    const ctrl = fs.client.view.ctrl
    try {
      expect(fs.client.settleAttachSync()).toBe(true)
      // Host setup: the lookup waits for the acknowledgement without the guest's control.
      const setup = withholdAck(ctrl, HOST_ACK_MS)
      try {
        expect(wasi.descriptors.get(SHARED_FD)?.preopen).toBe("/")
      } finally {
        setup.dispose()
      }
      expect(polls).toBe(0)
      const guest = withholdAck(ctrl, WITHHELD_ACK_MS)
      let guestFound: boolean | undefined
      const body = () => {
        const before = polls
        // An unopened descriptor's lookup still settles the attach first.
        guestFound = wasi.descriptors.get(SHARED_FD + 1) !== undefined
        if (polls === before) throw new Error("the guest's lookup waited unsupervised")
      }
      // The control lands the acknowledgement once it polled.
      onPoll = guest.land
      try {
        expect(enter(wasi, memory, body)).toBeNull()
      } finally {
        onPoll = undefined
        guest.dispose()
      }
      expect(guestFound).toBe(false)
      const settled = polls
      // Host cleanup after the entry returned waits without it again.
      const cleanup = withholdAck(ctrl, HOST_ACK_MS)
      try {
        expect(wasi.descriptors.get(SHARED_FD + 2)).toBeUndefined()
      } finally {
        cleanup.dispose()
      }
      expect(polls).toBe(settled)
    } finally {
      try {
        wasi.descriptors.dispose()
      } finally {
        fs.dispose()
        connection.dispose()
        a.dispose()
      }
    }
  },
)
