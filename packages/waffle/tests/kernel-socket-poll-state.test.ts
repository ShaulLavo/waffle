import { expect, test } from "bun:test"
import {
  KernelSocketEndpoint,
  KernelSocketTable,
  NetDomain,
  NetShutdownHow,
  NetType,
} from "../browser/net/endpoints.js"
import { NetNamespace } from "../browser/net/namespace.js"
import type { NetConnect } from "../browser/net/outbound.js"
import { ECONNREFUSED, ECONNRESET } from "../core/control/errno.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { socketPollState } from "../core/wasi/poll-state.js"

// A kernel stream socket's poll state, as Linux's tcp_poll computes it:
// tests/fixtures/libc-socket-poll.expected holds the rows a real Linux prints for the same steps.
const { POLLIN, POLLOUT, POLLERR, POLLHUP } = PollEvent
const LOOPBACK = "127.0.0.1"

async function withSocketTable(run: (table: KernelSocketTable) => Promise<void> | void) {
  const ns = await NetNamespace.create()
  const table = new KernelSocketTable(ns)
  try {
    await run(table)
  } finally {
    table.dispose()
    ns.dispose()
  }
}

function stream(table: KernelSocketTable): KernelSocketEndpoint {
  const endpoint = table.createSocket(NetDomain.INET4, NetType.STREAM, 0)
  if (!(endpoint instanceof KernelSocketEndpoint)) throw new Error(`socket: ${endpoint.error}`)
  return endpoint
}

function state(endpoint: KernelSocketEndpoint): number {
  return socketPollState(endpoint.readiness())
}

/** A listener on an ephemeral loopback port. */
function listener(table: KernelSocketTable): { server: KernelSocketEndpoint; port: number } {
  const server = stream(table)
  expect(table.bindTcp(server, { domain: 1, address: LOOPBACK, port: 0 })).toBe(0)
  expect(table.listen(server, 4)).toBe(0)
  const port = server.localAddr?.domain === 1 ? server.localAddr.port : 0
  return { server, port }
}

/** A loopback client and the server's accepted end. */
function connectedPair(table: KernelSocketTable) {
  const { server, port } = listener(table)
  const client = stream(table)
  expect(table.connectTcp(client, { domain: 1, address: LOOPBACK, port })).toEqual({
    kind: "connected",
  })
  const peer = server.claimNextAccept(1)
  if (!peer) throw new Error("no pending accept")
  expect(server.commitClaimedAccept(1)).toBe(true)
  return { client, peer }
}

test("a connected socket's shutdowns: SHUT_WR stays writable, and both directions shut hang up", async () => {
  await withSocketTable((table) => {
    const finned = connectedPair(table)
    expect(state(finned.client)).toBe(POLLOUT)
    expect(finned.peer.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(state(finned.client)).toBe(POLLIN | POLLOUT)
    expect(finned.client.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(state(finned.client)).toBe(POLLIN | POLLOUT | POLLHUP)

    const writeShut = connectedPair(table)
    expect(writeShut.client.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(state(writeShut.client)).toBe(POLLOUT)

    const readShut = connectedPair(table)
    expect(readShut.client.shutdown(NetShutdownHow.RD)).toBe(0)
    expect(state(readShut.client)).toBe(POLLIN | POLLOUT)
    expect(readShut.client.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(state(readShut.client)).toBe(POLLIN | POLLOUT | POLLHUP)
  })
})

test("a Unix stream peer's close shuts both directions, where its write shutdown shuts one", async () => {
  await withSocketTable((table) => {
    const pair = (): readonly [KernelSocketEndpoint, KernelSocketEndpoint] => {
      const created = table.createSocketPair(NetDomain.UNIX, NetType.STREAM, 0)
      if ("error" in created) throw new Error(`socketpair: ${created.error}`)
      return created
    }
    const [writer, reader] = pair()
    expect(state(reader)).toBe(POLLOUT)
    expect(writer.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(state(writer)).toBe(POLLOUT)
    expect(state(reader)).toBe(POLLIN | POLLOUT)

    const [closing, survivor] = pair()
    table.onLastRef(closing.id)
    expect(state(survivor)).toBe(POLLIN | POLLOUT | POLLHUP)
  })
})

test("a reset shuts both directions with ECONNRESET pending until SO_ERROR is read", async () => {
  await withSocketTable((table) => {
    const { client } = connectedPair(table)
    client.createLoopbackSink().reset?.()
    expect(state(client)).toBe(POLLIN | POLLOUT | POLLERR | POLLHUP)
    expect(client.takeSoError()).toBe(ECONNRESET)
    expect(state(client)).toBe(POLLIN | POLLOUT | POLLHUP)
  })
})

test("a fresh socket is writable and hung up, and a refused connect shuts both directions", async () => {
  await withSocketTable((table) => {
    const { server, port } = listener(table)
    table.onLastRef(server.id)
    const client = stream(table)
    expect(state(client)).toBe(POLLOUT | POLLHUP)
    expect(table.connectTcp(client, { domain: 1, address: LOOPBACK, port })).toEqual({
      kind: "error",
      errno: ECONNREFUSED,
    })
    expect(state(client)).toBe(POLLIN | POLLOUT | POLLHUP)

    // A later connect that succeeds opens both directions again.
    const reopened = listener(table)
    expect(table.connectTcp(client, { domain: 1, address: LOOPBACK, port: reopened.port })).toEqual(
      { kind: "connected" },
    )
    expect(state(client)).toBe(POLLOUT)
  })
})

test("an outbound connect that fails reports its error until SO_ERROR is read", async () => {
  await withSocketTable(async (table) => {
    const refuse: NetConnect = async () => {
      throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" })
    }
    const client = stream(table)
    const pending = table.connectTcp(
      client,
      { domain: 1, address: "93.184.216.34", port: 81 },
      { connect: refuse },
    )
    expect(pending.kind).toBe("pending")
    expect(state(client)).toBe(0)
    const failed = Promise.withResolvers<void>()
    const unsubscribe = client.onStateChange(() => {
      if (client.state !== "connecting") failed.resolve()
    })
    try {
      await failed.promise
    } finally {
      unsubscribe()
    }
    expect(state(client)).toBe(POLLIN | POLLOUT | POLLERR | POLLHUP)
    expect(client.takeSoError()).toBe(ECONNREFUSED)
    expect(state(client)).toBe(POLLIN | POLLOUT | POLLHUP)
  })
})
