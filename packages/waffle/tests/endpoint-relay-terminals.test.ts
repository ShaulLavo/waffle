import { expect, test } from "bun:test"
import { ENOTSUP } from "../core/control/errno.js"
import type { Readiness, Stream } from "../core/descriptors.js"
import { RIGHTS_TTY } from "../core/rights.js"
import {
  DeviceEndpoint,
  HostStreamUnit,
  deviceEndpointId,
  runtimeTerminalUnit,
} from "../core/slot-kind.js"
import type { TerminalOutputWriter } from "../browser/terminal-output.js"
import { hostOutputWriter, initialStdio } from "../browser/worker/stdio.js"
import { describeSlot } from "../vfs/transport/slot-description.js"
import { RelayLaneOp, type ProcessAttempt } from "./fixtures/relay-lane-ops.js"
import {
  eventually,
  TEST_CAP_MS,
  writeText,
  withRelayLanes,
  type ReadResult,
  type RelayLanes,
  type WriteResult,
} from "./fixtures/relay-lanes.js"

// Lane A installs the root's stdio as the default launcher does; lane B, in another realm, reaches
// the same page destinations through a terminal output buffer of its own.

const STDIO = [0, 1, 2] as const
const WRITER = { checkActive() {}, interrupted: () => false, doorbell() {} }

/** Replace A's stdio with the default launcher's: the root's page destinations. */
function launcherStdio({ a, terminal }: RelayLanes): TerminalOutputWriter {
  const output = hostOutputWriter(terminal.open().connection, WRITER)!
  const { stdio } = initialStdio(null, undefined, () => {}, output)
  for (const fd of STDIO) {
    expect(a.call("fd_close", fd)).toBe(0)
    a.wasi.descriptors.openAt(fd, stdio![fd]!, RIGHTS_TTY, RIGHTS_TTY)
  }
  return output
}

test(
  "B writes the root's stdout and stderr A installed, through its own terminal output buffer",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, b, terminal } = lanes
      launcherStdio(lanes)
      for (const fd of STDIO) {
        expect(describeSlot(a.fs.client, fd)).toMatchObject({
          endpointId: deviceEndpointId(DeviceEndpoint.HOST_STREAM, runtimeTerminalUnit(fd, false)),
          relay: true,
        })
      }
      // The write waits for the page to grant the buffer credit, as any image's first write does.
      const out = b.run<WriteResult>(RelayLaneOp.WRITE, 1, { text: "from B" })
      await eventually(() => terminal.service().stdout, "from B")
      expect(await out).toEqual({ errno: 0, written: 6 })
      const err = b.run<WriteResult>(RelayLaneOp.WRITE, 2, { text: "oops" })
      await eventually(() => terminal.service().stderr, "oops")
      expect(await err).toEqual({ errno: 0, written: 4 })
    })
  },
  TEST_CAP_MS,
)

test(
  "B's stdin from the default launcher is end of file, as A's is",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { b } = lanes
      launcherStdio(lanes)
      expect(await b.run<ReadResult>(RelayLaneOp.READ, 0, { count: 8 })).toEqual({
        errno: 0,
        text: "",
      })
      expect(await b.run<Readiness>(RelayLaneOp.READINESS, 0)).toMatchObject({
        readable: true,
        hangup: true,
      })
    })
  },
  TEST_CAP_MS,
)

test(
  "an embedder's stdio stream and Wasi's callback terminal stay NOTSUP from B",
  async () => {
    await withRelayLanes(async ({ a, b }) => {
      // A's own stdio here are Wasi's callback terminals: their callbacks live in A's realm.
      expect(describeSlot(a.fs.client, 1).endpointId).toBe(
        deviceEndpointId(DeviceEndpoint.HOST_STREAM, HostStreamUnit.OPAQUE),
      )
      expect(await b.run<WriteResult>(RelayLaneOp.WRITE, 1, { text: "x" })).toEqual({
        errno: ENOTSUP,
        written: 0,
      })
      expect(await b.run<ReadResult>(RelayLaneOp.READ, 0, { count: 1 })).toEqual({
        errno: ENOTSUP,
        text: "",
      })
      const embedder: Stream = {
        kind: "terminal",
        read: () => 0,
        write: (chunks) => chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
        readiness: () => ({ readable: true, writable: true, hangup: false }),
      }
      const fd = a.wasi.descriptors.open(embedder, RIGHTS_TTY, 0n)
      expect(await b.run<WriteResult>(RelayLaneOp.WRITE, fd, { text: "x" })).toEqual({
        errno: ENOTSUP,
        written: 0,
      })
      for (const op of [RelayLaneOp.SPAWN, RelayLaneOp.EXEC])
        expect(await b.run<ProcessAttempt>(op, fd, { legacy: true })).toEqual({
          errno: ENOTSUP,
          posted: 0,
        })
    })
  },
  TEST_CAP_MS,
)

test(
  "B's exact spawn and exec carry A's named page destinations",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { b } = lanes
      launcherStdio(lanes)
      await b.run(RelayLaneOp.READINESS, 1)
      const spawn = await b.run<ProcessAttempt>(RelayLaneOp.SPAWN, 1)
      const exec = await b.run<ProcessAttempt>(RelayLaneOp.EXEC, 1)
      expect(spawn.errno).toBe(0)
      expect(exec).toMatchObject({ errno: 0, posted: 1 })
      expect(exec.resources?.filter((kind) => kind === "web-terminal")).toHaveLength(STDIO.length)
    })
  },
  TEST_CAP_MS,
)

test(
  "a write in A that happened before B's comes out first, though B's buffer is the older",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, b, terminal } = lanes
      const output = launcherStdio(lanes)
      // Both writers ask for credit, and one pass grants it to both, so neither write below
      // waits for the page: both records are buffered when it next delivers.
      expect(output.writable()).toBe(false)
      const ready = b.run<WriteResult>(RelayLaneOp.WRITE, 1, { text: "ready\n" })
      await eventually(() => terminal.wanting(), 2)
      await eventually(() => terminal.service().stdout, "ready\n")
      expect(await ready).toEqual({ errno: 0, written: 6 })
      // A thread prints "done"; the main thread, which joined it, prints "all done".
      expect(writeText(a, 1, "done\n")).toBe(0)
      expect(await b.run<WriteResult>(RelayLaneOp.WRITE, 1, { text: "all done\n" })).toEqual({
        errno: 0,
        written: 9,
      })
      expect(terminal.service().stdout).toBe("ready\ndone\nall done\n")
    })
  },
  TEST_CAP_MS,
)
