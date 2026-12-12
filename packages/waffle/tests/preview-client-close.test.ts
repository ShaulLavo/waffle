import { expect, test } from "bun:test"
import { NetDomain, NetType, type KernelSocketTable } from "../browser/net/endpoints.js"
import { NetHelper } from "../browser/net/helper.js"
import { NetHost } from "../browser/net/host.js"
import type { NetNamespace } from "../browser/net/namespace.js"
import { SocketCallResult } from "../browser/net/net-constants.js"
import { ERROR } from "../browser/net/protocol.js"
import { createRing } from "../browser/net/ring.js"
import { ECONNRESET, EPIPE } from "../core/control/errno.js"
import { wasiErrnoFromCode } from "../core/control/errno-names.js"
import { v4, withTable } from "./datagram-table.js"

const PORT = 32187
const HOST = "127.0.0.1"
const data = new Uint8Array([1])
const noFetch = () => Promise.reject(new Error("no external fetch"))

function kernelListener(table: KernelSocketTable) {
  const listener = table.createSocket(NetDomain.INET4, NetType.STREAM, 0)
  if ("error" in listener) throw new Error("socket failed")
  expect(table.bindTcp(listener, v4(HOST, PORT))).toBe(0)
  expect(table.listen(listener, 1)).toBe(0)
  return {
    async accept() {
      const socket = listener.claimNextAccept(1)
      if (!socket) throw new Error("no preview connection")
      expect(listener.commitClaimedAccept(1)).toBe(true)
      return (bytes: Uint8Array) => {
        const pending = socket.takeSendError()
        if (pending) return -pending
        const sent = socket.writeBytes(bytes)
        if (sent.kind === SocketCallResult.Sent) return sent.count
        if (sent.kind === SocketCallResult.Error) return -sent.errno
        throw new Error("unexpected blocked write")
      }
    },
    close() {
      table.onLastRef(listener.id)
    },
  }
}

function ringListener(ns: NetNamespace) {
  const ring = createRing()
  const helper = new NetHelper(ring, noFetch, {}, ns)
  const host = new NetHost(ring, (message) => helper.handle(message), undefined, { shared: true })
  const listener = host.listen(HOST, PORT)
  return {
    async accept() {
      const deadline = AbortSignal.timeout(10_000)
      while (!host.socketState(listener).readable) {
        deadline.throwIfAborted()
        await Bun.sleep(1)
      }
      const fd = host.accept(listener)
      expect(fd).toBeGreaterThan(0)
      return (bytes: Uint8Array) => {
        const count = host.write(fd, bytes)
        if (count !== ERROR) return count
        return -wasiErrnoFromCode(JSON.parse(String(host.error(fd))).code, 0)
      }
    },
    close() {
      host.dispose()
      helper.dispose()
    },
  }
}

const Ending = {
  Abort: "abort",
  Dispose: "dispose",
  Partial: "abort during send",
  Complete: "complete",
  Rejected: "rejected receipt",
  Late: "receipt rejected after disposal",
  Close: "normal close",
} as const
type Ending = (typeof Ending)[keyof typeof Ending]
const enc = new TextEncoder()
const head = enc.encode("HTTP/1.1 200 OK\r\n\r\n")
const response = enc.encode("HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nx")

async function exchange(
  table: KernelSocketTable,
  ns: NetNamespace,
  kernel: boolean,
  ending: Ending,
) {
  const listener = kernel ? kernelListener(table) : ringListener(ns)
  const client = new NetHelper(createRing(), noFetch, {}, ns)
  const controller = new AbortController()
  const failed = Promise.withResolvers<void>()
  const receipt = Promise.withResolvers<void>()
  const errors: string[] = []
  let received = 0
  let completed = 0
  const sink = {
    head() {},
    data(chunk: Uint8Array) {
      received += chunk.length
      if (ending === Ending.Partial) controller.abort()
      if (ending === Ending.Late) return receipt.promise
      if (ending === Ending.Rejected) return Promise.reject(new Error("receiver stopped"))
    },
    end() {
      completed++
    },
    error(message: string) {
      errors.push(message)
      failed.resolve()
    },
  }
  try {
    const raw = ending === Ending.Close || ending === Ending.Rejected || ending === Ending.Late
    const connection = raw ? client.connect(PORT, sink) : null
    if (raw) expect(connection).not.toBeNull()
    else
      expect(
        client.request(PORT, { method: "GET", target: "/", headers: [], body: null }, sink, {
          signal: controller.signal,
        }),
      ).toBe(true)
    const send = await listener.accept()
    if (ending === Ending.Complete) {
      expect(send(response)).toBe(response.length)
      expect(completed).toBe(1)
    }
    if (ending === Ending.Close) connection?.close()
    if (ending === Ending.Abort) controller.abort()
    if (ending === Ending.Dispose) client.dispose()
    if (ending === Ending.Rejected) {
      expect(send(data)).toBe(data.length)
      await failed.promise
    }
    if (ending === Ending.Late) {
      expect(send(data)).toBe(data.length)
      client.dispose()
      receipt.reject(new Error("late rejection"))
      await receipt.promise.catch(() => {})
    }
    if (ending === Ending.Partial) {
      expect(send(head)).toBe(head.length)
      const bytes = new Uint8Array(1 << 20)
      const count = send(bytes)
      expect(count).toBeGreaterThan(0)
      expect(count).toBeLessThan(bytes.length)
      expect(count).toBe(received)
    }
    const graceful = ending === Ending.Complete || ending === Ending.Close
    expect(send(data)).toBe(graceful ? data.length : -ECONNRESET)
    expect(send(data)).toBe(-EPIPE)
    client.dispose()
    const failedOnce =
      ending === Ending.Dispose || ending === Ending.Rejected || ending === Ending.Late
    expect(errors).toHaveLength(failedOnce ? 1 : 0)
  } finally {
    controller.abort()
    client.dispose()
    listener.close()
  }
}

for (const kernel of [false, true]) {
  test.each(Object.values(Ending))(`preview %s (kernel server: ${kernel})`, async (ending) => {
    await withTable((table, ns) => exchange(table, ns, kernel, ending))
  })
}
