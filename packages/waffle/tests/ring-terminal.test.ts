import { expect, test } from "bun:test"
import { NetHelper, NetNamespace } from "../browser/net/helper.js"
import { NetHost } from "../browser/net/host.js"
import { AGAIN, ERROR, OK } from "../browser/net/protocol.js"
import { createRing, RingReader } from "../browser/net/ring.js"

const LOOPBACK = "127.0.0.1"
const request = new Uint8Array([1])
const reply = new TextEncoder().encode("reply")
const reset = "ECONNRESET"
const pipe = "EPIPE"

function peer(ns: NetNamespace) {
  const ring = createRing()
  const helper = new NetHelper(ring, () => Promise.reject(new Error("no fetch")), {}, ns)
  const host = new NetHost(ring, (message) => helper.handle(message), undefined, { shared: true })
  return { host, helper, reader: new RingReader(ring) }
}

async function pair() {
  const ns = await NetNamespace.create()
  const server = peer(ns)
  const client = peer(ns)
  const listener = server.host.listen(LOOPBACK, 0)
  const fd = client.host.connect(LOOPBACK, server.host.localPort(listener))
  return {
    server: server.host,
    owner: server.helper,
    client: client.host,
    reader: client.reader,
    listener,
    fd,
    async accept() {
      await ready(() => server.host.socketState(listener).readable)
      const accepted = server.host.accept(listener)
      expect(accepted).toBeGreaterThan(0)
      expect(client.host.write(fd, request)).toBe(1)
      return accepted
    },
    close() {
      server.host.dispose()
      client.host.dispose()
      server.helper.dispose()
      client.helper.dispose()
      ns.dispose()
    },
  }
}

async function ready(check: () => boolean) {
  const deadline = AbortSignal.timeout(10_000)
  while (!check()) {
    deadline.throwIfAborted()
    await Bun.sleep(1)
  }
}

function expectFailure(host: NetHost, fd: number, result: number | Uint8Array, code: string) {
  expect(result).toBe(ERROR)
  expect(JSON.parse(String(host.error(fd))).code).toBe(code)
}

test("a write observes the reset before its ring record and preserves preceding reply bytes", async () => {
  const f = await pair()
  const { server, client, fd } = f
  try {
    const accepted = await f.accept()
    expect(server.write(accepted, reply)).toBe(reply.length)
    server.close(accepted)
    // No yield. The helper has closed the peer but neither record can have been published.
    expectFailure(client, fd, client.write(fd, request), reset)
    expect(client.read(fd, 10)).toBe(AGAIN)
    await ready(() => client.socketState(fd).hangup)
    expect(client.socketState(fd).error).toBeUndefined()
    expect(client.read(fd, 10)).toEqual(reply)
    expect(client.read(fd, 10)).toBe(0)
    expectFailure(client, fd, client.write(fd, request), pipe)
  } finally {
    f.close()
  }
})

test.each([false, true])("reset after peer FIN with local sends shut %s", async (shut) => {
  const f = await pair()
  const { server, client, fd } = f
  try {
    const accepted = await f.accept()
    expect(server.shutdown(accepted)).toBe(OK)
    await ready(() => client.socketState(fd).readable)
    if (shut) expect(client.shutdown(fd)).toBe(OK)
    const generation = f.reader.generation()
    server.close(accepted)
    // The ring still publishes the reset even when the receiving TCP state ignores it.
    await ready(() => f.reader.generation() !== generation)
    expect(client.read(fd, 1)).toBe(0)
    expect(client.socketState(fd).error).toBe(shut ? undefined : pipe)
    expectFailure(client, fd, client.write(fd, request), pipe)
    expect(client.socketState(fd).error).toBeUndefined()
  } finally {
    f.close()
  }
})

test.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "unaccepted TCP close resets with zero bytes (polled %s, disposed %s)",
  async (polled, disposed) => {
    const f = await pair()
    const { server, client, listener, fd, owner } = f
    try {
      if (polled) await ready(() => server.socketState(listener).readable)
      if (disposed) owner.dispose()
      else server.close(listener)
      await ready(() => client.socketState(fd).readable)
      expectFailure(client, fd, client.read(fd, 1), reset)
      expect(client.read(fd, 1)).toBe(0)
      expectFailure(client, fd, client.write(fd, request), pipe)
    } finally {
      f.close()
    }
  },
)

// Linux's closed-peer rows in libc-socket-poll.expected. A FIN permits sending. Once the
// peer has closed completely, the first nonempty send draws a reset after the FIN.
test.each([false, true])(
  "clean TCP close accepts one write (FIN observed: %s)",
  async (observed) => {
    const f = await pair()
    const { server, client, fd } = f
    try {
      const accepted = await f.accept()
      await ready(() => server.socketState(accepted).readable)
      expect(server.read(accepted, 1)).toEqual(request)
      expect(server.close(accepted)).toBe(OK)
      if (observed) {
        await ready(() => client.socketState(fd).readable)
        expect(client.socketState(fd)).toMatchObject({
          writable: true,
          hangup: false,
          error: undefined,
        })
        expect(client.read(fd, 1)).toBe(0)
      }
      expect(client.write(fd, new Uint8Array())).toBe(0)
      expect(client.write(fd, reply)).toBe(reply.length)
      if (!observed) expectFailure(client, fd, client.write(fd, request), pipe)
      await ready(() => client.socketState(fd).hangup)
      expect(client.read(fd, 1)).toBe(0)
      expect(client.socketState(fd).error).toBe(observed ? pipe : undefined)
      expectFailure(client, fd, client.write(fd, request), pipe)
      expect(client.socketState(fd).error).toBeUndefined()
      expect(client.read(fd, 1)).toBe(0)
    } finally {
      f.close()
    }
  },
)

test("a TCP half-close leaves the peer able to read more than one write", async () => {
  const f = await pair()
  const { server, client, fd } = f
  try {
    const accepted = await f.accept()
    await ready(() => server.socketState(accepted).readable)
    expect(server.read(accepted, 1)).toEqual(request)
    expect(server.shutdown(accepted)).toBe(OK)
    await ready(() => client.socketState(fd).readable)
    expect(client.write(fd, request)).toBe(1)
    expect(client.write(fd, reply)).toBe(reply.length)
    await ready(() => server.socketState(accepted).nbytes === 1 + reply.length)
    expect(server.read(accepted, 1)).toEqual(request)
    expect(server.read(accepted, reply.length)).toEqual(reply)
    expect(client.socketState(fd)).toMatchObject({ hangup: false, error: undefined })
  } finally {
    f.close()
  }
})
