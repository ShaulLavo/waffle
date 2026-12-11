import { expect, test } from "bun:test"
import {
  KernelSocketEndpoint,
  KernelSocketTable,
  NetDomain,
  type NetDomainValue,
  NetShutdownHow,
  NetType,
} from "../browser/net/endpoints.js"
import { NetHelper } from "../browser/net/helper.js"
import type { NetNamespace } from "../browser/net/namespace.js"
import { SocketCallResult, SocketState, TcpReplyCell } from "../browser/net/net-constants.js"
import { NetRequestType } from "../browser/net/protocol.js"
import { createRing } from "../browser/net/ring.js"
import { recvTerminalReply } from "../browser/net/socket-router-helpers.js"
import { NET_RECV_STOP, NET_SOL_SOCKET, NET_SO_LINGER } from "../browser/net/socket-lane-layout.js"
import { ECONNRESET, EPIPE } from "../core/control/errno.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { socketPollState } from "../core/wasi/poll-state.js"
import { v4, withTable } from "./datagram-table.js"

// Loopback TCP resets as Linux's tcp_close and tcp_reset do: a close with received bytes unread
// or SO_LINGER at zero resets the peer in place of the FIN, and a send to a peer that closed draws
// a reset. tests/fixtures/libc-socket-poll.expected holds Linux's rows for the same steps.
const { POLLIN, POLLOUT, POLLERR, POLLHUP } = PollEvent
const LOOPBACK = "127.0.0.1"
const RESET = POLLIN | POLLOUT | POLLERR | POLLHUP
const enc = new TextEncoder()
// The ring connection's id, and the bytes of a TCP request's reply cells.
const RING_CONNECTION = 7
const TCP_REPLY_BYTES = (TcpReplyCell.Value + 1) * Int32Array.BYTES_PER_ELEMENT

function stream(
  table: KernelSocketTable,
  domain: NetDomainValue = NetDomain.INET4,
): KernelSocketEndpoint {
  const endpoint = table.createSocket(domain, NetType.STREAM, 0)
  if (!(endpoint instanceof KernelSocketEndpoint)) throw new Error(`socket: ${endpoint.error}`)
  return endpoint
}

function state(endpoint: KernelSocketEndpoint): number {
  return socketPollState(endpoint.readiness())
}

/** A loopback client and the server's accepted end. */
function connectedPair(table: KernelSocketTable) {
  const server = stream(table)
  expect(table.bindTcp(server, v4(LOOPBACK, 0))).toBe(0)
  expect(table.listen(server, 4)).toBe(0)
  const port = server.localAddr?.domain === NetDomain.INET4 ? server.localAddr.port : 0
  const client = stream(table)
  expect(table.connectTcp(client, v4(LOOPBACK, port))).toEqual({ kind: SocketState.Connected })
  const peer = server.claimNextAccept(1)
  if (!peer) throw new Error("no pending accept")
  expect(server.commitClaimedAccept(1)).toBe(true)
  table.onLastRef(server.id)
  return { client, peer }
}

/** A drained read's result: the errno, or 0 at end of file. */
function drainedRead(endpoint: KernelSocketEndpoint): number {
  return recvTerminalReply(endpoint, NET_RECV_STOP).errno
}

/** A send as the socket router makes it: a pending error first, then the write. */
function send(endpoint: KernelSocketEndpoint) {
  const pending = endpoint.takeSendError()
  if (pending !== 0) return { kind: SocketCallResult.Error, errno: pending }
  return endpoint.writeBytes(enc.encode("z"))
}

function lingerZero(endpoint: KernelSocketEndpoint): void {
  const linger = new Uint8Array(8)
  new DataView(linger.buffer).setInt32(0, 1, true)
  expect(endpoint.setOption(NET_SOL_SOCKET, NET_SO_LINGER, linger)).toBe(0)
}

test("a close with received bytes unread resets the peer in place of the FIN", async () => {
  await withTable((table) => {
    const { client, peer } = connectedPair(table)
    expect(send(client)).toEqual({ kind: SocketCallResult.Sent, count: 1 })
    expect(peer.queuedBytes).toBe(1)
    table.onLastRef(peer.id)
    expect(client.peerEnded).toBe(false)
    expect(state(client)).toBe(RESET)
    expect(drainedRead(client)).toBe(ECONNRESET)
    expect(drainedRead(client)).toBe(0)
    expect(state(client)).toBe(POLLIN | POLLOUT | POLLHUP)
    expect(send(client)).toEqual({ kind: SocketCallResult.Error, errno: EPIPE })
  })
})

test("a reset after the peer's FIN leaves EPIPE pending, and a read reports the FIN first", async () => {
  await withTable((table) => {
    const { client, peer } = connectedPair(table)
    expect(peer.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(send(client).kind).toBe(SocketCallResult.Sent)
    table.onLastRef(peer.id)
    expect(state(client)).toBe(RESET)
    expect(drainedRead(client)).toBe(0)
    expect(client.takeSoError()).toBe(EPIPE)
  })
})

test("a close lingering zero seconds resets the peer, and a Unix close does not linger", async () => {
  await withTable((table) => {
    const { client, peer } = connectedPair(table)
    lingerZero(peer)
    table.onLastRef(peer.id)
    expect(state(client)).toBe(RESET)
    // A send reports the pending reset once, as Linux's sk_stream_error does; the read then ends.
    expect(send(client)).toEqual({ kind: SocketCallResult.Error, errno: ECONNRESET })
    expect(state(client)).toBe(POLLIN | POLLOUT | POLLHUP)
    expect(drainedRead(client)).toBe(0)

    const pair = table.createSocketPair(NetDomain.UNIX, NetType.STREAM, 0)
    if ("error" in pair) throw new Error(`socketpair: ${pair.error}`)
    const [closing, survivor] = pair
    lingerZero(closing)
    table.onLastRef(closing.id)
    expect(state(survivor)).toBe(POLLIN | POLLOUT | POLLHUP)
    expect(drainedRead(survivor)).toBe(0)
  })
})

test("a send to a peer that closed is taken and draws its reset, and the next send fails EPIPE", async () => {
  await withTable((table) => {
    const { client, peer } = connectedPair(table)
    table.onLastRef(peer.id)
    expect(state(client)).toBe(POLLIN | POLLOUT)
    expect(send(client)).toEqual({ kind: SocketCallResult.Sent, count: 1 })
    expect(state(client)).toBe(RESET)
    expect(drainedRead(client)).toBe(0)
    expect(client.takeSoError()).toBe(EPIPE)
    expect(send(client)).toEqual({ kind: SocketCallResult.Error, errno: EPIPE })

    // A peer that only shut its writes still takes bytes.
    const halfClosed = connectedPair(table)
    expect(halfClosed.peer.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(send(halfClosed.client)).toEqual({ kind: SocketCallResult.Sent, count: 1 })
    expect(halfClosed.peer.queuedBytes).toBe(1)
    expect(state(halfClosed.client)).toBe(POLLIN | POLLOUT)
  })
})

test("a Unix send after the peer's reset fails EPIPE and leaves ECONNRESET for the read", async () => {
  await withTable((table) => {
    const pair = table.createSocketPair(NetDomain.UNIX, NetType.STREAM, 0)
    if ("error" in pair) throw new Error(`socketpair: ${pair.error}`)
    const [survivor, closing] = pair
    expect(send(survivor).kind).toBe(SocketCallResult.Sent)
    table.onLastRef(closing.id)
    expect(send(survivor)).toEqual({ kind: SocketCallResult.Error, errno: EPIPE })
    expect(state(survivor)).toBe(RESET)
    expect(drainedRead(survivor)).toBe(ECONNRESET)
    expect(drainedRead(survivor)).toBe(0)
  })
})

test("a closing listener resets the TCP connections it never accepted", async () => {
  await withTable((table) => {
    const server = stream(table)
    expect(table.bindTcp(server, v4(LOOPBACK, 0))).toBe(0)
    expect(table.listen(server, 4)).toBe(0)
    const port = server.localAddr?.domain === NetDomain.INET4 ? server.localAddr.port : 0
    const client = stream(table)
    expect(table.connectTcp(client, v4(LOOPBACK, port))).toEqual({ kind: SocketState.Connected })
    table.onLastRef(server.id)
    expect(state(client)).toBe(RESET)
    expect(drainedRead(client)).toBe(ECONNRESET)
    expect(drainedRead(client)).toBe(0)
  })
})

test("a closing Unix listener resets a client that never sent a byte", async () => {
  await withTable((table) => {
    const name = "\0loopback-reset-listener"
    const server = stream(table, NetDomain.UNIX)
    expect(table.bindUnixAbstract(server, name)).toBe(0)
    expect(table.listen(server, 4)).toBe(0)
    const client = stream(table, NetDomain.UNIX)
    expect(table.connectUnixAbstract(client, name)).toEqual({ kind: SocketState.Connected })
    table.onLastRef(server.id)
    expect(state(client)).toBe(RESET)
    expect(drainedRead(client)).toBe(ECONNRESET)
    expect(drainedRead(client)).toBe(0)
  })
})

test("an accept claimed before its listener closed and then released resets its peer", async () => {
  await withTable((table) => {
    const name = "\0loopback-reset-claimed"
    const unixServer = stream(table, NetDomain.UNIX)
    expect(table.bindUnixAbstract(unixServer, name)).toBe(0)
    expect(table.listen(unixServer, 4)).toBe(0)
    const unixClient = stream(table, NetDomain.UNIX)
    expect(table.connectUnixAbstract(unixClient, name)).toEqual({ kind: SocketState.Connected })

    const tcpServer = stream(table)
    expect(table.bindTcp(tcpServer, v4(LOOPBACK, 0))).toBe(0)
    expect(table.listen(tcpServer, 4)).toBe(0)
    const port = tcpServer.localAddr?.domain === NetDomain.INET4 ? tcpServer.localAddr.port : 0
    const tcpClient = stream(table)
    expect(table.connectTcp(tcpClient, v4(LOOPBACK, port))).toEqual({
      kind: SocketState.Connected,
    })

    // An accept claims the connection, the listener's last descriptor closes, and the accept
    // fails to install its descriptor, as an EMFILE or a cancel does.
    for (const server of [unixServer, tcpServer]) {
      expect(server.claimNextAccept(1)).toBeDefined()
      table.onLastFdClosed(server.id)
      expect(server.releaseClaimedAccept(1)).toBe(true)
    }
    for (const client of [unixClient, tcpClient]) {
      expect(state(client)).toBe(RESET)
      expect(drainedRead(client)).toBe(ECONNRESET)
    }
  })
})

test("a reset on a TCP connection already shut both ways is ignored", async () => {
  await withTable((table) => {
    const { client, peer } = connectedPair(table)
    expect(peer.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(send(client).kind).toBe(SocketCallResult.Sent)
    expect(client.shutdown(NetShutdownHow.WR)).toBe(0)
    table.onLastRef(peer.id)
    expect(state(client)).toBe(POLLIN | POLLOUT | POLLHUP)
    expect(client.takeSoError()).toBe(0)
    expect(drainedRead(client)).toBe(0)
  })
})

test("a TCP socket that shut only its own writes still takes the peer's reset", async () => {
  await withTable((table) => {
    const { client, peer } = connectedPair(table)
    expect(send(client).kind).toBe(SocketCallResult.Sent)
    expect(client.shutdown(NetShutdownHow.WR)).toBe(0)
    table.onLastRef(peer.id)
    expect(state(client)).toBe(RESET)
    expect(drainedRead(client)).toBe(ECONNRESET)
  })
})

/**
 * A kernel listener and a connection to it owned through the NetHelper ring, as a Preview 1
 * guest's host connection is, with the listener's accepted end.
 */
function ringConnection(table: KernelSocketTable, ns: NetNamespace) {
  const server = stream(table)
  expect(table.bindTcp(server, v4(LOOPBACK, 0))).toBe(0)
  expect(table.listen(server, 4)).toBe(0)
  const port = server.localAddr?.domain === NetDomain.INET4 ? server.localAddr.port : 0
  const helper = new NetHelper(createRing(), () => Promise.reject(new Error("no fetch")), {}, ns)
  const reply = new Int32Array(new SharedArrayBuffer(TCP_REPLY_BYTES))
  helper.handle({
    type: NetRequestType.TCP_CONNECT,
    id: RING_CONNECTION,
    port,
    host: LOOPBACK,
    reply: reply.buffer,
  })
  const peer = server.claimNextAccept(1)
  if (!peer) throw new Error("no pending accept")
  expect(server.commitClaimedAccept(1)).toBe(true)
  table.onLastRef(server.id)
  return { helper, peer }
}

test("a ring connection's close with received bytes unread resets the kernel peer", async () => {
  await withTable((table, ns) => {
    const { helper, peer } = ringConnection(table, ns)
    try {
      // The bytes reach the ring, and the guest never reads them.
      expect(send(peer)).toEqual({ kind: SocketCallResult.Sent, count: 1 })
      helper.handle({ type: NetRequestType.CLOSE, id: RING_CONNECTION })
      expect(state(peer)).toBe(RESET)
      expect(drainedRead(peer)).toBe(ECONNRESET)
    } finally {
      helper.dispose()
    }
  })
})

test("a ring connection's close after the guest read every byte ends the kernel peer", async () => {
  await withTable((table, ns) => {
    const { helper, peer } = ringConnection(table, ns)
    try {
      expect(send(peer)).toEqual({ kind: SocketCallResult.Sent, count: 1 })
      helper.handle({ type: NetRequestType.TCP_READ, id: RING_CONNECTION, bytes: 1 })
      helper.handle({ type: NetRequestType.CLOSE, id: RING_CONNECTION })
      expect(state(peer)).toBe(POLLIN | POLLOUT)
      expect(peer.takeSoError()).toBe(0)
      expect(drainedRead(peer)).toBe(0)
    } finally {
      helper.dispose()
    }
  })
})
