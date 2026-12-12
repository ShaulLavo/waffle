import { expect, test } from "bun:test"
import { EAGAIN, EBADF, EINTR, ENOTCAPABLE, EPIPE } from "../core/control/errno.js"
import { RIGHT_FD_READ, RIGHT_POLL_FD_READWRITE } from "../core/rights.js"
import type { Stream } from "../core/descriptors.js"
import { ResourceKind } from "../proc/owner/resource-kind.js"
import {
  RelayControl,
  RelayIo,
  RelayLaneOp,
  type ProcessAttempt,
  type RelayIoName,
  type RelayIoResult,
  type RelaySlotRef,
} from "./fixtures/relay-lane-ops.js"
import {
  blockedWindow,
  eventually,
  readText,
  tryReadA,
  TEST_CAP_MS,
  withRelayLanes,
  writeText,
  type ReadResult,
  type WriteResult,
} from "./fixtures/relay-lanes.js"

// Lane B's relayed pipe ends wait and fail as a local pipe end does, and export by their slot.

/** Wake every waiter on `word`, as a signal or a job-control change does. */
function ring(word: Int32Array, index = 0): void {
  Atomics.add(word, index, 1)
  Atomics.notify(word, index)
}

test(
  "a signal interrupts B's blocked relayed read with EINTR",
  async () => {
    await withRelayLanes(async ({ b, wake, control, pipe }) => {
      const { read } = pipe()
      let answered = false
      const reply = b.run<ReadResult>(RelayLaneOp.READ, read, { count: 16 }).finally(() => {
        answered = true
      })
      await blockedWindow()
      expect(answered).toBe(false)
      Atomics.store(control, RelayControl.INTERRUPT, 1)
      ring(wake)
      expect((await reply).errno).toBe(EINTR)
    })
  },
  TEST_CAP_MS,
)

test(
  "a job stop parks B's relayed read, which reads once the job continues",
  async () => {
    await withRelayLanes(async ({ a, b, wake, control, pipe }) => {
      const { read, write } = pipe()
      let answered = false
      const reply = b.run<ReadResult>(RelayLaneOp.READ, read, { count: 16 }).finally(() => {
        answered = true
      })
      await blockedWindow()
      Atomics.store(control, RelayControl.STOP, 1)
      ring(wake)
      // Stopped: data arriving does not let the read finish.
      expect(writeText(a, write, "go")).toBe(0)
      await blockedWindow()
      expect(answered).toBe(false)
      Atomics.store(control, RelayControl.STOP, 0)
      Atomics.notify(control, RelayControl.STOP)
      expect(await reply).toEqual({ errno: 0, text: "go" })
    })
  },
  TEST_CAP_MS,
)

for (const operation of ["close", "dup2"] as const) {
  test(
    `a blocked read keeps the original pipe across ${operation} until it returns`,
    async () => {
      await withRelayLanes(async ({ a, b, control, pipe }) => {
        const first = pipe()
        const next = pipe()
        expect(writeText(a, next.write, "next")).toBe(0)
        const before = Atomics.load(control, RelayControl.SERVED)
        const reading = b.run<ReadResult>(RelayLaneOp.READ, first.read, { count: 16 })
        // B has already received EAGAIN on the original end. It cannot finish until A writes.
        await eventually(() => Atomics.load(control, RelayControl.SERVED) !== before, true)
        if (operation === "close") expect(a.call("fd_close", first.read)).toBe(0)
        else expect(await a.fs.client.dup2(next.read, first.read)).toBe(first.read)
        expect(writeText(a, first.write, "old")).toBe(0)
        expect(await reading).toEqual({ errno: 0, text: "old" })
        const writer = a.wasi.descriptors.get(first.write)!.resource as Stream
        await eventually(() => writer.tryWrite!([Uint8Array.of(1)]), -EPIPE)
        expect(readText(a, next.read, 4)).toEqual({ errno: 0, text: "next" })
      })
    },
    TEST_CAP_MS,
  )
}

test(
  "the last writer stays alive until its blocked write completes",
  async () => {
    await withRelayLanes(async ({ a, b, control, pipe }) => {
      const { read, write, controller } = pipe()
      const capacity = controller.sharedHandle().capacity
      expect(writeText(a, write, "x".repeat(capacity))).toBe(0)
      const before = Atomics.load(control, RelayControl.SERVED)
      const writing = b.run<WriteResult>(RelayLaneOp.WRITE, write, { text: "end" })
      await eventually(() => Atomics.load(control, RelayControl.SERVED) !== before, true)
      expect(a.call("fd_close", write)).toBe(0)
      expect(readText(a, read, capacity)).toEqual({ errno: 0, text: "x".repeat(capacity) })
      expect(await writing).toEqual({ errno: 0, written: 3 })
      expect(tryReadA(a, read)).toBe("end")
      await eventually(() => tryReadA(a, read), 0)
    })
  },
  TEST_CAP_MS,
)

test(
  "a relayed read that loses the race with the last close fails with EBADF",
  async () => {
    await withRelayLanes(async ({ a, b, pipe }) => {
      const { read } = pipe()
      const slot = await b.run<RelaySlotRef>(RelayLaneOp.SLOT, read)
      expect(a.call("fd_close", read)).toBe(0)
      // The kernel finds the slot gone, whichever lane asks.
      const relayed = await b.run<RelayIoResult>(RelayLaneOp.RELAY, read, {
        io: RelayIo.READ,
        slot,
      })
      expect(relayed.result).toBe(-EBADF)
      expect((await b.run<ReadResult>(RelayLaneOp.READ, read, { count: 16 })).errno).toBe(EBADF)
    })
  },
  TEST_CAP_MS,
)

test(
  "the kernel authorizes a relayed transfer against the caller's slot grant",
  async () => {
    await withRelayLanes(async ({ b, pipe }) => {
      // A read end without the poll right, beside its write end with every pipe right.
      const { read, write } = pipe({ readBase: RIGHT_FD_READ })
      const readSlot = await b.run<RelaySlotRef>(RelayLaneOp.SLOT, read)
      const writeSlot = await b.run<RelaySlotRef>(RelayLaneOp.SLOT, write)
      const relay = (io: RelayIoName, slot: RelaySlotRef) =>
        b.run<RelayIoResult>(RelayLaneOp.RELAY, read, { io, slot, text: "x" })
      // The description is the pipe's, but a read slot's grant cannot write to it.
      expect((await relay(RelayIo.WRITE, readSlot)).result).toBe(-ENOTCAPABLE)
      expect((await relay(RelayIo.POLL, readSlot)).error).toBe(ENOTCAPABLE)
      expect((await relay(RelayIo.READ, readSlot)).result).toBe(-EAGAIN)
      expect((await relay(RelayIo.READ, writeSlot)).result).toBe(-ENOTCAPABLE)
      expect((await relay(RelayIo.POLL, writeSlot)).error).toBe(0)
    })
  },
  TEST_CAP_MS,
)

test(
  "a relayed transfer is authorized by the slot it names, never a dup that holds the right",
  async () => {
    await withRelayLanes(async ({ a, b, pipe }) => {
      const { read, write } = pipe()
      expect(writeText(a, write, "x")).toBe(0)
      const { fd: copy } = await b.run<{ fd: number }>(RelayLaneOp.DUP, read)
      // Another lane takes the read right from the slot B named; B's dup keeps its own grant.
      expect(a.call("fd_fdstat_set_rights", read, RIGHT_POLL_FD_READWRITE, 0n)).toBe(0)
      expect(await b.run<RelayIoResult>(RelayLaneOp.STREAM_READ, read)).toEqual({
        result: -ENOTCAPABLE,
        text: "",
      })
      expect(await b.run<ReadResult>(RelayLaneOp.READ, copy, { count: 16 })).toEqual({
        errno: 0,
        text: "x",
      })
    })
  },
  TEST_CAP_MS,
)

test(
  "B's exact spawn and exec carry a relayed pipe end by its kernel slot",
  async () => {
    await withRelayLanes(async ({ a, b, pipe }) => {
      // A's stdio are host streams B could not export: only the pipe is left.
      for (const fd of [0, 1, 2]) expect(a.call("fd_close", fd)).toBe(0)
      const { read, write } = pipe()
      await b.run(RelayLaneOp.READINESS, read)
      // Both ends travel as endpoint slots, beside the root preopen.
      const endpoints = (attempt: ProcessAttempt) =>
        attempt.resources?.filter((kind) => kind === ResourceKind.ENDPOINT).length
      const spawned = await b.run<ProcessAttempt>(RelayLaneOp.SPAWN, read)
      expect(spawned.errno).toBe(0)
      expect(endpoints(spawned)).toBe(2)
      const execed = await b.run<ProcessAttempt>(RelayLaneOp.EXEC, read)
      expect(execed).toMatchObject({ errno: 0, posted: 1 })
      expect(endpoints(execed)).toBe(2)
      expect(a.call("fd_close", read)).toBe(0)
      expect(a.call("fd_close", write)).toBe(0)
    })
  },
  TEST_CAP_MS,
)
