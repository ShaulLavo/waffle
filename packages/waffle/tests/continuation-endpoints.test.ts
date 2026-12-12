import { expect, test } from "bun:test"
import { NET_DOMAIN_UNIX, NET_TYPE_STREAM } from "../browser/net/socket-lane-layout.js"
import { EAGAIN, SUCCESS } from "../core/control/errno.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { attachFork, withForkLane } from "./fixtures/continuation-stage.js"
import { createNetHarness } from "./fixtures/n1-socket-harness.js"
import { closed, written } from "./fixtures/endpoint-export-harness.js"
import {
  openLane,
  PIPE_READ_RIGHTS,
  PIPE_WRITE_RIGHTS,
  RelayLaneOp,
  type OpenResult,
} from "./fixtures/relay-lane-ops.js"
import {
  eventually,
  readRemoteEventually,
  TEST_CAP_MS,
  tryReadA,
  withRelayLanes,
  writeText,
  type RelayLanes,
} from "./fixtures/relay-lanes.js"

test(
  "socket: both directions work after the parent closes the inherited Unix socket",
  async () => {
    const net = await createNetHarness()
    try {
      const parent = await net.spawnWorker()
      const pair = await parent.call<{ errno: number; fds: [number, number] }>({
        op: "socketpair",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: 0,
      })
      expect(pair.errno).toBe(SUCCESS)
      const [local, remote] = pair.fds
      const staged = await attachFork(net.fs, parent.identity)
      const child = await net.spawnWorker({ staged })
      expect(await parent.call({ op: "close", fd: remote })).toEqual({ errno: SUCCESS })
      expect(await child.call({ op: "close", fd: local })).toEqual({ errno: SUCCESS })
      const data = Uint8Array.of(12, 76, 45)
      for (const [sender, fd, receiver, peer] of [
        [child, remote, parent, local],
        [parent, local, child, remote],
      ] as const) {
        const send = await sender.call({ op: "send", fd, data, flags: 0 })
        expect(send).toMatchObject({ errno: SUCCESS, written: data.length })
        const recv = await receiver.call({ op: "recv", fd: peer, len: data.length, flags: 0 })
        expect(recv).toEqual({ errno: SUCCESS, read: data.length, data })
      }
    } finally {
      await net.dispose()
    }
  },
  TEST_CAP_MS,
)

test(
  "fifo: both branches write through the open description until its last close",
  async () => {
    await withRelayLanes(
      async ({ a, b, sharedFs, identity, mkfifo, startLane }) => {
        expect(mkfifo("queue")).toBe(SUCCESS)
        const reader = await b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "queue",
          rights: PIPE_READ_RIGHTS,
          fdflags: FDFLAG_NONBLOCK,
        })
        expect(reader.errno).toBe(SUCCESS)
        const writer = openLane(a, "queue", { rights: PIPE_WRITE_RIGHTS, fdflags: FDFLAG_NONBLOCK })
        expect(writer.errno).toBe(SUCCESS)
        const child = await startLane(sharedFs.connect(await attachFork(sharedFs, identity)))
        expect(writeText(a, writer.fd, "one")).toBe(SUCCESS)
        expect(await readRemoteEventually(b, reader.fd)).toEqual({ errno: SUCCESS, text: "one" })
        expect(a.call("fd_close", writer.fd)).toBe(SUCCESS)
        expect(await written(child, writer.fd, "two")).toEqual({ errno: SUCCESS, written: 3 })
        expect(await readRemoteEventually(b, reader.fd)).toEqual({ errno: SUCCESS, text: "two" })
        expect(await closed(child, writer.fd)).toEqual({ errno: SUCCESS })
        expect(await readRemoteEventually(b, reader.fd)).toEqual({ errno: SUCCESS, text: "" })
      },
      { fifos: true, foreignRoot: true },
    )
  },
  TEST_CAP_MS,
)

test(
  "host-binding: a private child rebinds a pipe and the last duplicate closes it",
  async () => {
    await withRelayLanes(async ({ a, sharedFs, identity, pipe, startLane }) => {
      const { read, write } = pipe()
      const alias = a.wasi.descriptors.dupFrom(write, 12, true)
      const child = await startLane(sharedFs.connect(await attachFork(sharedFs, identity)))
      expect(a.call("fd_close", write)).toBe(SUCCESS)
      expect(a.call("fd_close", alias)).toBe(SUCCESS)
      expect(await closed(child, write)).toEqual({ errno: SUCCESS })
      expect(tryReadA(a, read)).toBe(-EAGAIN)
      expect(await written(child, alias, "fork")).toEqual({ errno: SUCCESS, written: 4 })
      expect(tryReadA(a, read)).toBe("fork")
      expect(await closed(child, alias)).toEqual({ errno: SUCCESS })
      await eventually(() => tryReadA(a, read), 0)
    })
  },
  TEST_CAP_MS,
)

async function abortWriters({ a, sharedFs, identity, pipe }: RelayLanes) {
  const last = pipe()
  const shared = pipe()
  const alias = a.wasi.descriptors.dup(shared.write)
  await withForkLane(sharedFs, identity, async (kernel, request) => {
    await kernel.stageContext(request)
    expect(a.call("fd_close", last.write)).toBe(SUCCESS)
    expect(a.call("fd_close", shared.write)).toBe(SUCCESS)
    expect(tryReadA(a, last.read)).toBe(-EAGAIN)
    await kernel.retireContext({ context: request.childContext })
    expect(tryReadA(a, last.read)).toBe(0)
    expect(tryReadA(a, shared.read)).toBe(-EAGAIN)
    expect(writeText(a, alias, "alive")).toBe(SUCCESS)
    expect(a.call("fd_close", alias)).toBe(SUCCESS)
    await eventually(() => tryReadA(a, shared.read), "alive")
    await eventually(() => tryReadA(a, shared.read), 0)
  })
}

test(
  "aborting a staged writer proves EOF without closing a surviving parent alias",
  () => withRelayLanes(abortWriters),
  TEST_CAP_MS,
)
