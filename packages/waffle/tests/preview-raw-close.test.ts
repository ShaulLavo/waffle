import { expect, test } from "bun:test"
import { NetHelper, NetNamespace, type ConnectionSink } from "../browser/net/helper.js"
import type { LoopbackSocket } from "../browser/net/namespace.js"
import { IpFamily } from "../browser/net/net-constants.js"
import { createRing } from "../browser/net/ring.js"

const PORT = 32186
const WINDOW = 1 << 20
const tail = new Uint8Array([4, 5])
const late = new Uint8Array([6])

async function listener(onData?: () => void) {
  const ns = await NetNamespace.create()
  const helper = new NetHelper(
    createRing(),
    () => Promise.reject(new Error("unexpected fetch")),
    {},
    ns,
  )
  const started = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const failed = Promise.withResolvers<void>()
  const errors: string[] = []
  const chunks: Uint8Array[] = []
  const ends: number[] = []
  const resets: boolean[] = []
  let count = 0
  let peer: LoopbackSocket | undefined
  const sink: ConnectionSink = {
    data() {},
    end() {},
    error(message) {
      errors.push(message)
      failed.resolve()
    },
  }
  const receiver = {
    data(bytes: Uint8Array) {
      count += bytes.length
      chunks.push(bytes)
      started.resolve()
      onData?.()
    },
    end: () => ends.push(count),
    peerClosed(reset: boolean) {
      resets.push(reset)
      closed.resolve()
    },
  }
  function server() {
    if (!peer) throw new Error("no connection")
    return peer
  }
  function connect() {
    const client = helper.connect(PORT, sink)
    if (!client) throw new Error("connect failed")
    return client
  }
  function dispose() {
    helper.dispose()
    ns.dispose()
  }
  try {
    const port = ns.listen(PORT, {
      owner: {},
      handle: 1,
      local: { family: IpFamily.V4, address: "127.0.0.1", port: PORT },
      accept: (_remote, _local, socket) => {
        peer = socket
        socket.receive(receiver)
      },
    })
    expect(port).toBe(PORT)
    expect(ns.commitListener(ns.address(port)!)).toBe(true)
    return {
      helper,
      sink,
      server,
      connect,
      errors,
      ends,
      resets,
      dispose,
      started: started.promise,
      closed: closed.promise,
      failed: failed.promise,
      bytes: () => Buffer.concat(chunks),
    }
  } catch (error) {
    dispose()
    throw error
  }
}

test("a raw close in the write turn delivers snapshots in order before EOF", async () => {
  const f = await listener()
  try {
    const client = f.connect()
    const bytes = Buffer.from([1, 2, 3])
    client.write(bytes)
    bytes.fill(0)
    client.write(tail)
    client.close()
    const detached = new Uint8Array(1)
    structuredClone(detached.buffer, { transfer: [detached.buffer] })
    client.write(detached)
    client.close()
    await f.closed
    expect(Array.from(f.bytes())).toEqual([1, 2, 3, 4, 5])
    expect(f.ends).toEqual([5])
    expect(f.resets).toEqual([false])
    f.helper.dispose()
    expect(f.errors).toEqual([])
  } finally {
    f.dispose()
  }
})

test("a raw close waits for the blocked suffix and later writes before EOF", async () => {
  const f = await listener()
  try {
    const callbacks: string[] = []
    f.sink.data = () => {
      callbacks.push("data")
    }
    f.sink.end = () => callbacks.push("end")
    const client = f.connect()
    const bytes = new Uint8Array(WINDOW + 3).fill(1)
    bytes.set([2, 3], WINDOW + 1)
    client.write(bytes)
    client.write(tail)
    await f.started
    expect(f.bytes().length).toBe(WINDOW)
    client.close()
    client.write(late)
    expect(f.ends).toEqual([])
    expect(f.server().write(tail)).toBe(tail.length)
    f.server().shutdown()
    expect(callbacks).toEqual([])
    f.server().consumed(WINDOW)
    await f.closed
    expect(f.bytes().equals(Buffer.concat([bytes, tail]))).toBe(true)
    expect(f.ends).toEqual([bytes.length + tail.length])
    expect(f.resets).toEqual([false])
    f.helper.dispose()
    expect(f.errors).toEqual([])
  } finally {
    f.dispose()
  }
})

test("disposal before the first queued send drops the entire drain", async () => {
  const f = await listener()
  try {
    const client = f.connect()
    client.write(tail)
    client.close()
    f.helper.dispose()
    expect(f.resets).toEqual([true])
    await f.closed
    expect(f.bytes().length).toBe(0)
    expect(f.ends).toEqual([])
    expect(f.errors).toHaveLength(1)
  } finally {
    f.dispose()
  }
})

test("disposing a draining client resets the peer without waiting for credit", async () => {
  const f = await listener()
  try {
    const client = f.connect()
    client.write(new Uint8Array(WINDOW + 1))
    client.write(tail)
    await f.started
    client.close()
    f.helper.dispose()
    expect(f.resets).toEqual([true])
    expect(f.errors).toHaveLength(1)
    f.server().consumed(WINDOW)
    client.write(late)
    client.close()
    expect(f.bytes().length).toBe(WINDOW)
    expect(f.ends).toEqual([])
  } finally {
    f.dispose()
  }
})

test("a rejected receipt interrupts a raw drain and reports the failure once", async () => {
  const f = await listener()
  const receipt = Promise.withResolvers<void>()
  try {
    f.sink.data = () => receipt.promise
    const client = f.connect()
    client.write(new Uint8Array(WINDOW + 1))
    client.write(tail)
    await f.started
    expect(f.server().write(tail)).toBe(tail.length)
    client.close()
    receipt.reject(new Error("reader stopped"))
    await f.failed
    expect(f.resets).toEqual([true])
    expect(f.ends).toEqual([])
    f.helper.dispose()
    expect(f.errors).toEqual(["Error: reader stopped"])
  } finally {
    receipt.resolve()
    f.dispose()
  }
})

test("a peer closing during a blocked raw send retires the queue once", async () => {
  const f = await listener()
  try {
    const client = f.connect()
    client.write(new Uint8Array(WINDOW + 1))
    client.write(tail)
    await f.started
    client.close()
    f.server().close()
    await f.failed
    client.write(late)
    f.helper.dispose()
    expect(f.errors).toHaveLength(1)
    expect(f.bytes().length).toBe(WINDOW)
  } finally {
    f.dispose()
  }
})

test("aborting a request drops a blocked upload without waiting for its peer", async () => {
  const f = await listener()
  const controller = new AbortController()
  try {
    const request = { method: "POST", target: "/", headers: [], body: new Uint8Array(WINDOW + 1) }
    expect(
      f.helper.request(PORT, request, { ...f.sink, head() {} }, { signal: controller.signal }),
    ).toBe(true)
    await f.started
    controller.abort()
    expect(f.resets).toEqual([true])
    expect(f.ends).toEqual([])
    expect(f.errors).toEqual([])
  } finally {
    controller.abort()
    f.dispose()
  }
})

test("a complete HTTP response releases the client even with a blocked upload", async () => {
  const f = await listener()
  try {
    const request = { method: "POST", target: "/", headers: [], body: new Uint8Array(WINDOW + 1) }
    expect(f.helper.request(PORT, request, { ...f.sink, head() {} })).toBe(true)
    await f.started
    const response = new TextEncoder().encode("HTTP/1.1 204 No Content\r\n\r\n")
    expect(f.server().write(response)).toBe(response.length)
    expect(f.resets).toEqual([false])
    expect(f.ends).toEqual([WINDOW])
    expect(f.errors).toEqual([])
  } finally {
    f.dispose()
  }
})

test("a thrown delivery rejects the queued send, releases the peer and drops later writes", async () => {
  const f = await listener(() => {
    throw new Error("delivery failed")
  })
  try {
    const client = f.connect()
    client.write(tail)
    client.write(late)
    client.close()
    await f.failed
    expect(f.resets).toEqual([true])
    expect(f.ends).toEqual([])
    expect(f.bytes().equals(tail)).toBe(true)
    f.helper.dispose()
    expect(f.errors).toEqual(["Error: delivery failed"])
  } finally {
    f.dispose()
  }
})
