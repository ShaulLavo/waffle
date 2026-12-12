import { expect, test } from "bun:test"
import {
  KernelSocketEndpoint,
  type KernelSocketTable,
  NetDomain,
  NetShutdownHow,
  NetType,
} from "../browser/net/endpoints.js"
import { ConnectOutcome, SocketCallResult, SocketState } from "../browser/net/net-constants.js"
import type { NetConnect } from "../browser/net/outbound.js"
import { NET_SOL_SOCKET, NET_SO_ERROR } from "../browser/net/socket-lane-layout.js"
import { ECONNABORTED, ECONNREFUSED, ECONNRESET } from "../core/control/errno.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { socketPollState } from "../core/wasi/poll-state.js"
import { sendTo, udp, v4, withTable } from "./datagram-table.js"

// A kernel socket's poll state, as Linux's tcp_poll, unix_poll and datagram_poll compute it:
// tests/fixtures/libc-socket-poll.expected holds the rows a real Linux prints for the same steps.
const { POLLIN, POLLOUT, POLLERR, POLLHUP } = PollEvent
// A loopback connect the namespace refused: an attempt that already failed, as Linux's connect
// returns before the reset to its SYN arrives.
const REFUSED_ATTEMPT = {
  kind: ConnectOutcome.Pending,
  attempt: { outcome: { kind: ConnectOutcome.Failed, errno: ECONNREFUSED } },
}
const LOOPBACK = "127.0.0.1"
// A TEST-NET-1 address: the injected connector answers, so nothing is sent.
const DOCUMENTATION_ADDRESS = "192.0.2.1"
const enc = new TextEncoder()

function stream(table: KernelSocketTable): KernelSocketEndpoint {
  const endpoint = table.createSocket(NetDomain.INET4, NetType.STREAM, 0)
  if (!(endpoint instanceof KernelSocketEndpoint)) throw new Error(`socket: ${endpoint.error}`)
  return endpoint
}

function unixPair(table: KernelSocketTable): readonly [KernelSocketEndpoint, KernelSocketEndpoint] {
  const created = table.createSocketPair(NetDomain.UNIX, NetType.STREAM, 0)
  if ("error" in created) throw new Error(`socketpair: ${created.error}`)
  return created
}

function state(endpoint: KernelSocketEndpoint): number {
  return socketPollState(endpoint.readiness())
}

function port(endpoint: KernelSocketEndpoint): number {
  return endpoint.localAddr?.domain === NetDomain.INET4 ? endpoint.localAddr.port : 0
}

/** A listener on an ephemeral loopback port. */
function listener(table: KernelSocketTable): { server: KernelSocketEndpoint; port: number } {
  const server = stream(table)
  expect(table.bindTcp(server, v4(LOOPBACK, 0))).toBe(0)
  expect(table.listen(server, 4)).toBe(0)
  return { server, port: port(server) }
}

/** A loopback client and the server's accepted end. */
function connectedPair(table: KernelSocketTable) {
  const { server, port } = listener(table)
  const client = stream(table)
  expect(table.connectTcp(client, v4(LOOPBACK, port))).toEqual({ kind: SocketState.Connected })
  const peer = server.claimNextAccept(1)
  if (!peer) throw new Error("no pending accept")
  expect(server.commitClaimedAccept(1)).toBe(true)
  return { client, peer }
}

/** Writes until the send buffer is full. */
function fill(endpoint: KernelSocketEndpoint): void {
  const chunk = new Uint8Array(64 * 1024)
  while (endpoint.writeBytes(chunk).kind === SocketCallResult.Sent) continue
  expect(endpoint.writeBytes(chunk).kind).toBe(SocketCallResult.Again)
}

test("a connected socket's shutdowns: SHUT_WR stays writable, and both directions shut hang up", async () => {
  await withTable((table) => {
    const finned = connectedPair(table)
    expect(state(finned.client)).toBe(POLLOUT)
    expect(finned.peer.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(state(finned.client)).toBe(POLLIN | POLLOUT)
    expect(finned.client.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(state(finned.client)).toBe(POLLIN | POLLOUT | POLLHUP)

    const writeShut = connectedPair(table)
    expect(writeShut.client.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(state(writeShut.client)).toBe(POLLOUT)

    // tcp_poll reports OUT once sends are shut, even with no room to send.
    const full = connectedPair(table)
    fill(full.client)
    expect(state(full.client)).toBe(0)
    expect(full.client.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(state(full.client)).toBe(POLLOUT)

    const readShut = connectedPair(table)
    expect(readShut.client.shutdown(NetShutdownHow.RD)).toBe(0)
    expect(state(readShut.client)).toBe(POLLIN | POLLOUT)
    expect(readShut.client.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(state(readShut.client)).toBe(POLLIN | POLLOUT | POLLHUP)
  })
})

test("a listening socket is readable only while a connection waits to be accepted", async () => {
  await withTable((table) => {
    const { server, port } = listener(table)
    expect(state(server)).toBe(0)
    const client = stream(table)
    expect(table.connectTcp(client, v4(LOOPBACK, port))).toEqual({ kind: SocketState.Connected })
    expect(state(server)).toBe(POLLIN)
    expect(server.claimNextAccept(1)).toBeDefined()
    expect(server.commitClaimedAccept(1)).toBe(true)
    expect(state(server)).toBe(0)
  })
})

test("a Unix stream peer's close shuts both directions, and resets it when it left bytes unread", async () => {
  await withTable((table) => {
    const [writer, reader] = unixPair(table)
    expect(state(reader)).toBe(POLLOUT)
    expect(writer.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(state(writer)).toBe(POLLOUT)
    expect(state(reader)).toBe(POLLIN | POLLOUT)

    const [closing, survivor] = unixPair(table)
    table.onLastRef(closing.id)
    expect(state(survivor)).toBe(POLLIN | POLLOUT | POLLHUP)
    expect(survivor.takeSoError()).toBe(0)

    const [unread, reset] = unixPair(table)
    expect(reset.writeBytes(enc.encode("x"))).toEqual({ kind: SocketCallResult.Sent, count: 1 })
    expect(unread.queuedBytes).toBe(1)
    table.onLastRef(unread.id)
    expect(state(reset)).toBe(POLLIN | POLLOUT | POLLERR | POLLHUP)
    expect(reset.takeSoError()).toBe(ECONNRESET)
    expect(state(reset)).toBe(POLLIN | POLLOUT | POLLHUP)
  })
})

test("a Unix stream is writable only while its send buffer has room, shut or not", async () => {
  await withTable((table) => {
    const [full] = unixPair(table)
    fill(full)
    expect(state(full)).toBe(0)
    expect(full.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(state(full)).toBe(0)
  })
})

test("a reset shuts both directions with ECONNRESET pending until SO_ERROR is read", async () => {
  await withTable((table) => {
    const { client } = connectedPair(table)
    client.createLoopbackSink().reset?.()
    expect(state(client)).toBe(POLLIN | POLLOUT | POLLERR | POLLHUP)
    expect(client.takeSoError()).toBe(ECONNRESET)
    expect(state(client)).toBe(POLLIN | POLLOUT | POLLHUP)
  })
})

test("a fresh socket is writable and hung up, and a refused connect shuts both directions", async () => {
  await withTable((table) => {
    const { server, port } = listener(table)
    table.onLastRef(server.id)
    const client = stream(table)
    expect(state(client)).toBe(POLLOUT | POLLHUP)
    expect(table.connectTcp(client, v4(LOOPBACK, port))).toEqual(REFUSED_ATTEMPT)
    expect(state(client)).toBe(POLLIN | POLLOUT | POLLERR | POLLHUP)
    expect(client.takeSoError()).toBe(ECONNREFUSED)
    expect(state(client)).toBe(POLLIN | POLLOUT | POLLHUP)

    // The next connect reports the failure, ECONNABORTED once SO_ERROR took it, and reopens both
    // directions; the one after that connects.
    const reopened = listener(table)
    expect(table.connectTcp(client, v4(LOOPBACK, reopened.port))).toEqual({
      kind: SocketCallResult.Error,
      errno: ECONNABORTED,
    })
    expect(state(client)).toBe(POLLOUT | POLLHUP)
    expect(table.connectTcp(client, v4(LOOPBACK, reopened.port))).toEqual({
      kind: SocketState.Connected,
    })
    expect(state(client)).toBe(POLLOUT)
  })
})

test("a connect after a refused one reports the pending refusal", async () => {
  await withTable((table) => {
    const { server, port } = listener(table)
    table.onLastRef(server.id)
    const client = stream(table)
    expect(table.connectTcp(client, v4(LOOPBACK, port))).toEqual(REFUSED_ATTEMPT)
    expect(table.connectTcp(client, v4(LOOPBACK, port))).toEqual({
      kind: SocketCallResult.Error,
      errno: ECONNREFUSED,
    })
    expect(client.peekSoError()).toBe(0)
    expect(state(client)).toBe(POLLOUT | POLLHUP)
  })
})

test("an outbound connect that fails reports its error until SO_ERROR is read", async () => {
  await withTable(async (table) => {
    const refuse: NetConnect = async () => {
      throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" })
    }
    const client = stream(table)
    const pending = table.connectTcp(client, v4(DOCUMENTATION_ADDRESS, 81), { connect: refuse })
    expect(pending.kind).toBe(ConnectOutcome.Pending)
    expect(state(client)).toBe(0)
    const failed = Promise.withResolvers<void>()
    const unsubscribe = client.onStateChange(() => {
      if (client.state !== SocketState.Connecting) failed.resolve()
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

test("a connected UDP socket refused by its peer reports ERR, not a readable socket", async () => {
  await withTable((table) => {
    const server = udp(table)
    expect(server.datagram!.bind(v4(LOOPBACK, 0))).toBe(0)
    const client = udp(table)
    expect(client.datagram!.connect(v4(LOOPBACK, port(server)), undefined)).toBe(0)
    expect(state(client)).toBe(POLLOUT)
    table.onLastRef(server.id)
    expect(sendTo(client, enc.encode("lost"), undefined, undefined)).toBe(0)
    expect(state(client)).toBe(POLLOUT | POLLERR)
    const error = client.getOption(NET_SOL_SOCKET, NET_SO_ERROR)!
    expect(new DataView(error.buffer, error.byteOffset, 4).getInt32(0, true)).toBe(ECONNREFUSED)
    expect(state(client)).toBe(POLLOUT)
  })
})
