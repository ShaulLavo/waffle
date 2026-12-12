import { expect, test } from "bun:test"
import { NetHost } from "../browser/net/host.js"
import { NetHelper, NetNamespace } from "../browser/net/helper.js"
import { TcpReplyCell, TcpReplyDone } from "../browser/net/net-constants.js"
import { BADF, ERROR, OK, READ_COUNT_BYTES } from "../browser/net/protocol.js"
import { createRing } from "../browser/net/ring.js"
import {
  CONTROL_GRANT_STATE_BYTES,
  consumedControlBytes,
  createSharedControlAllocator,
  installSharedControlAllocator,
} from "../memory/control.js"
import { ProcessError } from "../core/control/errors.js"

const REPLY_BYTES = (TcpReplyCell.Value + 1) * Int32Array.BYTES_PER_ELEMENT
const noFetch = () => Promise.reject(new Error("no fetch"))
const address = "127.0.0.1"

function grant(limit: number) {
  const state = {
    kind: "bounded" as const,
    limit,
    state: new SharedArrayBuffer(CONTROL_GRANT_STATE_BYTES),
  }
  const receipts: SharedArrayBuffer[] = []
  const restore = installSharedControlAllocator(
    createSharedControlAllocator(state, (buffer) => receipts.push(buffer)),
  )
  return { receipts, restore, consumed: () => consumedControlBytes(state) }
}

test("only shared hosts reserve one reply before sending anything", () => {
  const ring = createRing()
  const budget = grant(REPLY_BYTES - 1)
  let requests = 0
  const send = () => {
    requests++
  }
  try {
    const local = new NetHost(ring, send)
    local.dispose()
    expect(() => new NetHost(ring, send, undefined, { shared: true })).toThrow(ProcessError)
    expect(requests).toBe(0)
    expect(budget.consumed()).toBe(0)
    expect(budget.receipts).toEqual([])
  } finally {
    budget.restore()
  }
})

test("Unix connect needs a read cell before sending a request", () => {
  const host = new NetHost(
    createRing(),
    () => {
      throw new Error("unexpected request")
    },
    undefined,
    { shared: true },
  )
  const budget = grant(READ_COUNT_BYTES - 1)
  try {
    expect(() => host.connectPath("/s")).toThrow(ProcessError)
    expect(budget.consumed()).toBe(0)
    expect(budget.receipts).toEqual([])
  } finally {
    budget.restore()
    host.dispose()
  }
})

test("success, failure and success again use one cleared host reply", async () => {
  const ns = await NetNamespace.create()
  const ring = createRing()
  const helper = new NetHelper(ring, noFetch, {}, ns)
  const budget = grant(REPLY_BYTES)
  const buffers = new Set<SharedArrayBuffer>()
  const host = new NetHost(
    ring,
    (request) => {
      if ("reply" in request) {
        buffers.add(request.reply)
        expect(Atomics.load(new Int32Array(request.reply), TcpReplyCell.Done)).toBe(
          TcpReplyDone.Pending,
        )
      }
      helper.handle(request)
    },
    undefined,
    { shared: true },
  )
  try {
    expect(budget.consumed()).toBe(REPLY_BYTES)
    const first = host.listen(address, 32157)
    expect(host.localPort(first)).toBe(32157)
    expect(host.listen(address, 32157)).toBe(ERROR)
    expect(host.close(first)).toBe(OK)
    const next = host.listen(address, 32158)
    expect(host.localPort(next)).toBe(32158)
    expect(buffers.size).toBe(1)
    expect(buffers.has(budget.receipts[0]!)).toBe(true)
    expect(budget.receipts).toHaveLength(1)
    expect(budget.consumed()).toBe(REPLY_BYTES)
  } finally {
    budget.restore()
    host.dispose()
    helper.dispose()
    ns.dispose()
  }
})

test("a synchronous listening hook cannot replace the active reply", async () => {
  const ns = await NetNamespace.create()
  const ring = createRing()
  let nested = false
  const helper = new NetHelper(
    ring,
    noFetch,
    {
      listening() {
        if (nested) return
        nested = true
        expect(() => host.listen(address, 32161)).toThrow(/reply/)
      },
    },
    ns,
  )
  const host = new NetHost(ring, (message) => helper.handle(message), undefined, { shared: true })
  try {
    const listener = host.listen(address, 32160)
    expect(nested).toBe(true)
    expect(host.localPort(listener)).toBe(32160)
    expect(host.listen(address, 32161)).toBeGreaterThan(0)
  } finally {
    host.dispose()
    helper.dispose()
    ns.dispose()
  }
})

test("a late asynchronous Unix completion after a sender throw cannot satisfy the next call", async () => {
  const ns = await NetNamespace.create()
  const ring = createRing()
  const helper = new NetHelper(ring, noFetch, {}, ns)
  let late: Int32Array | undefined
  const host = new NetHost(
    ring,
    (message) => {
      helper.handle(message)
      if (late || !("reply" in message)) return
      late = new Int32Array(message.reply)
      throw new Error("sender failed after dispatch")
    },
    undefined,
    { shared: true },
  )
  try {
    expect(() => host.connectPath("")).toThrow("sender failed after dispatch")
    expect(() => host.listen(address, 32162)).toThrow(/reply/)
    if (!late) throw new Error("missing Unix request")
    const done = Atomics.waitAsync(late, TcpReplyCell.Done, TcpReplyDone.Pending)
    await done.value
    expect(Atomics.load(late, TcpReplyCell.Done)).toBe(TcpReplyDone.Ready)
    const listener = host.listen(address, 32162)
    expect(host.localPort(listener)).toBe(32162)
    host.dispose()
    expect(host.listen(address, 32163)).toBe(BADF)
  } finally {
    host.dispose()
    helper.dispose()
    ns.dispose()
  }
})

test("a completed TCP reply stays private until the sender returns, even if it throws", async () => {
  const ns = await NetNamespace.create()
  const ring = createRing()
  const helper = new NetHelper(ring, noFetch, {}, ns)
  let first = true
  const host = new NetHost(
    ring,
    (message) => {
      helper.handle(message)
      if (!first || !("reply" in message)) return
      first = false
      expect(Atomics.load(new Int32Array(message.reply), TcpReplyCell.Done)).toBe(
        TcpReplyDone.Ready,
      )
      expect(() => host.listen(address, 32167)).toThrow(/reply/)
      throw new Error("sender failed after completion")
    },
    undefined,
    { shared: true },
  )
  try {
    expect(() => host.listen(address, 32166)).toThrow("sender failed after completion")
    const listener = host.listen(address, 32167)
    expect(host.localPort(listener)).toBe(32167)
  } finally {
    host.dispose()
    helper.dispose()
    ns.dispose()
  }
})

test("disposal during a synchronous send cannot publish a new handle", async () => {
  const ns = await NetNamespace.create()
  const ring = createRing()
  const helper = new NetHelper(ring, noFetch, {}, ns)
  const host = new NetHost(
    ring,
    (message) => {
      helper.handle(message)
      host.dispose()
      helper.dispose()
    },
    undefined,
    { shared: true },
  )
  try {
    expect(() => host.listen(address, 32169)).toThrow(/disposed/)
    expect(host.localPort(1)).toBe(BADF)
    expect(ns.activeListener(32169)).toBeUndefined()
  } finally {
    host.dispose()
    helper.dispose()
    ns.dispose()
  }
})
