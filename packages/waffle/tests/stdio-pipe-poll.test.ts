import { expect, test } from "bun:test"
import { Wasi, type WasiOptions } from "../core/wasi.js"
import {
  EVENTTYPE_CLOCK,
  EVENTTYPE_FD_READ,
  EVENTTYPE_FD_STATE,
  EVENTTYPE_FD_WRITE,
  RIGHTS_TTY,
  SUCCESS,
} from "../core/wasi/constants.js"
import { EventRecord, SubscriptionFdReadwrite, SubscriptionRecord } from "../core/wasi/layout.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { pollEventFlags } from "../core/wasi/poll-state.js"
import { PipeController } from "../proc/pipes.js"
import { detachKernelDescriptors } from "./fixtures/kernel-less-filesystem.js"
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js"
import { TestVfs } from "./vfs-test-fs.js"

const { POLLIN, POLLOUT, POLLERR, POLLHUP } = PollEvent
const module = guestModule("wasi_snapshot_preview1", [
  { name: "poll_oneoff", parameters: ["i32", "i32", "i32", "i32"] },
])

function guestPoll(wasi: Wasi) {
  const memory = new WebAssembly.Memory({ initial: 4 })
  const instance = new WebAssembly.Instance(module, wasi.imports(module, { env: { memory } }))
  expect(wasi.start(instance)).toBe(SUCCESS)
  const poll = guestFunction(instance, "poll_oneoff")
  const view = new DataView(memory.buffer)
  const events = 2 * SubscriptionRecord.Bytes
  const count = events + 2 * EventRecord.Bytes
  // A zero-timeout clock bounds even a subscription which should stay quiet.
  view.setUint8(SubscriptionRecord.Type, EVENTTYPE_CLOCK)
  return (fd: number, type: number) => {
    view.setUint8(SubscriptionRecord.Bytes + SubscriptionRecord.Type, type)
    view.setUint32(SubscriptionRecord.Bytes + SubscriptionFdReadwrite.Fd, fd, true)
    expect(poll(0, events, 2, count)).toBe(SUCCESS)
    for (let i = 0; i < view.getUint32(count, true); i++) {
      const at = events + i * EventRecord.Bytes
      if (view.getUint8(at + EventRecord.Type) !== type) continue
      expect(view.getUint16(at + EventRecord.Error, true)).toBe(SUCCESS)
      return {
        flags: view.getUint16(at + EventRecord.Flags, true),
        nbytes: view.getBigUint64(at + EventRecord.Nbytes, true),
      }
    }
    return undefined
  }
}

function withStdio(
  stdio: WasiOptions["stdio"],
  kernel: boolean,
  run: (poll: ReturnType<typeof guestPoll>, wasi: Wasi) => void,
) {
  const fs = new TestVfs()
  if (!kernel) detachKernelDescriptors(fs)
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: {},
    stdio,
    stdout() {},
    stderr() {},
    sleep() {},
  })
  try {
    run(guestPoll(wasi), wasi)
  } finally {
    wasi.descriptors.dispose()
    fs.close()
  }
}

test.each([
  { fd: 1, full: false, kernel: false },
  { fd: 1, full: true, kernel: false },
  { fd: 0, full: false, kernel: false },
  { fd: 2, full: false, kernel: false },
  { fd: 1, full: false, kernel: true },
  { fd: 1, full: true, kernel: true },
])(
  "stdio writer reports a lost reader on fd $fd (full=$full, kernel=$kernel)",
  ({ fd, full, kernel }) => {
    const pipe = new PipeController({ relay: "manual", capacity: 8 })
    const reader = pipe.retain(1, "read")
    const writer = pipe.retain(1, "write")
    try {
      withStdio({ [fd]: writer }, kernel, (poll, wasi) => {
        const rights = wasi.descriptors.get(fd)!.rightsBase
        if (!kernel) expect(rights).toBe(RIGHTS_TTY)
        if (full) expect(writer.tryWrite([new Uint8Array(8)])).toBe(8)
        expect(poll(fd, EVENTTYPE_FD_STATE)).toBeUndefined()
        reader.close()
        const state = full ? POLLERR : POLLOUT | POLLERR
        const expected = { flags: pollEventFlags(true, state), nbytes: 0n }
        expect([poll(fd, EVENTTYPE_FD_WRITE), poll(fd, EVENTTYPE_FD_STATE)]).toEqual([
          expected,
          expected,
        ])
        expect(wasi.descriptors.get(fd)!.rightsBase).toBe(rights)
      })
    } finally {
      pipe.dispose()
    }
  },
)

test("a reader on stdout keeps its queued bytes and hangup, and ordinary stderr stays writable", () => {
  const pipe = new PipeController({ relay: "manual" })
  const reader = pipe.retain(1, "read")
  const writer = pipe.retain(1, "write")
  try {
    withStdio({ 1: reader }, false, (poll) => {
      expect(writer.tryWrite([Uint8Array.of(42)])).toBe(1)
      writer.close()
      expect(poll(1, EVENTTYPE_FD_READ)).toEqual({
        flags: pollEventFlags(true, POLLIN | POLLHUP),
        nbytes: 1n,
      })
      expect(reader.tryRead([new Uint8Array(1)])).toBe(1)
      expect(poll(1, EVENTTYPE_FD_STATE)).toEqual({
        flags: pollEventFlags(true, POLLHUP),
        nbytes: 0n,
      })
      expect(poll(2, EVENTTYPE_FD_WRITE)).toEqual({
        flags: pollEventFlags(false, POLLOUT),
        nbytes: 0n,
      })
      expect(poll(2, EVENTTYPE_FD_STATE)).toBeUndefined()
    })
  } finally {
    pipe.dispose()
  }
})
