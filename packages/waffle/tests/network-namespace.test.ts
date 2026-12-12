import { expect, test } from "bun:test"
import { NetHelper, NetNamespace } from "../browser/net/helper.js"
import { NetHost } from "../browser/net/host.js"
import { AGAIN, ERROR, Kind, OK } from "../browser/net/protocol.js"
import { CAPACITY, createRing, RingReader } from "../browser/net/ring.js"

const bytes = (text: string) => new TextEncoder().encode(text)
// Enough to read a preview request in one call.
const REQUEST_CAP = 65_536
function text(value: Uint8Array | number): string {
  if (typeof value === "number") throw Error(`Expected bytes, got ${value}`)
  return new TextDecoder().decode(value)
}
async function until<T>(read: () => T, ready: (value: T) => boolean): Promise<T> {
  for (let n = 0; n < 1000; n++) {
    const value = read()
    if (ready(value)) return value
    await Bun.sleep(1)
  }
  throw Error("Network progress timed out")
}
test("namespace canonicalizes expanded IPv6 connect targets", async () => {
  const namespace = await NetNamespace.create()
  const owner = {}
  try {
    expect(
      namespace.listen(32123, {
        owner,
        handle: 1,
        local: { address: "::1", family: "IPv6", port: 32123 },
        accept() {},
      }),
    ).toBe(32123)
    expect(namespace.commitListener(namespace.address(32123)!)).toBe(true)
    const connected = namespace.connect(32123, { data() {}, end() {} }, "0:0:0:0:0:0:0:1")
    if (typeof connected === "number") throw Error(`connect failed: ${connected}`)
    connected.socket.close()
  } finally {
    namespace.dispose()
  }
})

async function fixture() {
  const namespace = await NetNamespace.create()
  const namespaces = new Set([namespace])
  const helpers: NetHelper[] = []
  const hosts: NetHost[] = []
  const add = (space = namespace) => {
    namespaces.add(space)
    const ring = createRing()
    const helper = new NetHelper(
      ring,
      async () => {
        throw Error("External fetch")
      },
      {},
      space,
    )
    const host = new NetHost(ring, (request) => helper.handle(request), undefined, {
      shared: true,
    })
    helpers.push(helper)
    hosts.push(host)
    return { host, helper }
  }
  return {
    add,
    close() {
      for (const host of hosts) host.dispose()
      for (const helper of helpers) helper.dispose()
      for (const space of namespaces) space.dispose()
    },
  }
}

test("namespace routes independent rings with duplex HTTP, identity and half-close", async () => {
  const f = await fixture()
  try {
    const server = f.add().host,
      client = f.add().host
    const listener = server.listen("127.0.0.1", 32123)
    const conn = client.connect("localhost", 32123)
    expect(conn).toBeGreaterThan(0)
    const accepted = await until(
      () => server.accept(listener),
      (id) => id > 0,
    )
    expect(client.localAddr(conn)).toBe(server.peerAddr(accepted))
    expect(server.localAddr(accepted)).toBe(client.peerAddr(conn))
    const request =
      "POST /render?x=1 HTTP/1.1\r\nHost: localhost:32123\r\nContent-Length: 7\r\n\r\npayload"
    expect(client.write(conn, bytes(request))).toBe(request.length)
    expect(client.shutdown(conn)).toBe(OK)
    expect(client.write(conn, bytes("late"))).toBe(ERROR)
    expect(JSON.parse(String(client.error(conn))).code).toBe("EPIPE")
    expect(
      text(
        await until(
          () => server.read(accepted, 1000),
          (v) => v instanceof Uint8Array,
        ),
      ),
    ).toBe(request)
    await until(
      () => server.read(accepted, 1),
      (v) => v === 0,
    )
    const response = "HTTP/1.1 201 Created\r\nContent-Length: 7\r\n\r\ncreated"
    expect(server.write(accepted, bytes(response))).toBe(response.length)
    server.shutdown(accepted)
    expect(
      text(
        await until(
          () => client.read(conn, 1000),
          (v) => v instanceof Uint8Array,
        ),
      ),
    ).toBe(response)
    await until(
      () => client.read(conn, 1),
      (v) => v === 0,
    )
  } finally {
    f.close()
  }
})

test("namespace bind conflicts, ephemeral ports and isolated runtimes", async () => {
  const f = await fixture()
  try {
    const a = f.add().host,
      b = f.add().host,
      isolated = f.add(await NetNamespace.create()).host
    const first = a.listen("::", 0),
      second = b.listen("localhost", 0)
    expect(a.localPort(first)).not.toBe(b.localPort(second))
    expect(b.listen("localhost", a.localPort(first))).toBe(ERROR)
    expect(String(b.error(0))).toContain("EADDRINUSE")
    expect(isolated.connect("localhost", a.localPort(first))).toBe(ERROR)
    expect(String(isolated.error(0))).toContain("ECONNREFUSED")
    expect(isolated.listen("localhost", a.localPort(first))).toBeGreaterThan(0)
    expect(b.listen("localhost", 1.5)).toBe(ERROR)
  } finally {
    f.close()
  }
})

test("listener close resets queued accepts but preserves accepted sockets and other owners", async () => {
  const f = await fixture()
  try {
    const a = f.add(),
      b = f.add(),
      c = f.add()
    const listener = a.host.listen("localhost", 32124)
    const client = b.host.connect("localhost", 32124)
    const accepted = await until(
      () => a.host.accept(listener),
      (id) => id > 0,
    )
    const queued = c.host.connect("localhost", 32124)
    a.host.close(listener)
    // As in Linux, a connection the listener never accepted is reset, not ended.
    await until(
      () => c.host.read(queued, 1),
      (v) => v === ERROR,
    )
    expect(JSON.parse(String(c.host.error(queued))).code).toBe("ECONNRESET")
    expect(c.host.write(queued, bytes("late"))).toBe(ERROR)
    expect(a.host.write(accepted, bytes("alive"))).toBe(5)
    expect(
      text(
        await until(
          () => b.host.read(client, 20),
          (v) => v instanceof Uint8Array,
        ),
      ),
    ).toBe("alive")
    expect(b.host.connect("localhost", 32124)).toBe(ERROR)
    const foreignListener = c.host.listen("localhost", 32125)
    a.helper.dispose()
    await until(
      () => b.host.read(client, 1),
      (v) => v === 0,
    )
    expect(b.host.write(client, bytes("late"))).toBe(4)
    expect(b.host.write(client, bytes("again"))).toBe(ERROR)
    expect(errorCode(b.host, client)).toBe("EPIPE")
    expect(b.host.connect("localhost", 32125)).toBeGreaterThan(0)
    expect(c.host.localPort(foreignListener)).toBe(32125)
  } finally {
    f.close()
  }
})

test("namespace limits unread bytes, wakes after reads and preserves copied FIFO chunks", async () => {
  const f = await fixture()
  try {
    const a = f.add().host,
      b = f.add().host
    const listener = a.listen("localhost", 32126),
      client = b.connect("localhost", 32126)
    const accepted = await until(
      () => a.accept(listener),
      (id) => id > 0,
    )
    const chunk = new Uint8Array(65536).fill(7)
    for (let i = 0; i < 16; i++) expect(b.write(client, chunk)).toBe(chunk.length)
    chunk.fill(0)
    expect(b.write(client, bytes("blocked"))).toBe(AGAIN)
    const incoming = await until(
      () => a.read(accepted, 65536),
      (v) => v instanceof Uint8Array,
    )
    expect(incoming).toEqual(new Uint8Array(65536).fill(7))
    expect(b.write(client, bytes("tail"))).toBe(4)
    b.close(client)
    let total = 65536
    const remaining: string[] = []
    await until(
      () => {
        const value = a.read(accepted, 65536)
        if (!(value instanceof Uint8Array)) return value
        total += value.length
        remaining.push(text(value))
        return value
      },
      (v) => v === 0,
    )
    expect(total).toBe((1 << 20) + 4)
    expect(remaining.join("")).toEndWith("tail")
  } finally {
    f.close()
  }
})

test("owner disposal removes live listeners and pending sockets without touching a different runtime", async () => {
  const f = await fixture()
  try {
    const owner = f.add(),
      client = f.add(),
      isolated = f.add(await NetNamespace.create())
    owner.host.listen("localhost", 32127)
    const conn = client.host.connect("localhost", 32127)
    const foreign = isolated.host.listen("localhost", 32127)
    owner.helper.dispose()
    await until(
      () => client.host.socketState(conn),
      (state) => state.readable,
    )
    expect(client.host.read(conn, 1)).toBe(ERROR)
    expect(errorCode(client.host, conn)).toBe("ECONNRESET")
    expect(client.host.read(conn, 1)).toBe(0)
    expect(client.host.connect("localhost", 32127)).toBe(ERROR)
    expect(client.host.listen("localhost", 32127)).toBeGreaterThan(0)
    expect(isolated.host.localPort(foreign)).toBe(32127)
    expect(isolated.host.connect("localhost", 32127)).toBeGreaterThan(0)
    expect(owner.host.listen("localhost", 32128)).toBe(ERROR)
    owner.host.dispose()
    expect(owner.host.listen("localhost", 32128)).toBe(-3)
  } finally {
    f.close()
  }
})

const closedWithoutResponse = "error:the server closed the connection without a response"
test.each([
  [false, false, "error:the server reset the connection"],
  [true, false, "error:the server reset the connection"],
  [true, true, closedWithoutResponse],
] as const)(
  "preview retirement delivers one error (accepted: %s, read: %s)",
  async (accepted, read, expected) => {
    const f = await fixture()
    try {
      const server = f.add()
      const listener = server.host.listen("localhost", 32129)
      const events: string[] = []
      expect(
        server.helper.request(
          32129,
          { method: "GET", target: "/", headers: [], body: null },
          {
            head: () => events.push("head"),
            data: () => {
              events.push("data")
            },
            end: () => events.push("end"),
            error: (message) => events.push(`error:${message}`),
          },
        ),
      ).toBe(true)
      // A pending child resets even before the first write. Once accepted, wait for the
      // request so disposal observes either unread data or a full read.
      if (accepted) {
        const conn = await until(
          () => server.host.accept(listener),
          (id) => id > 0,
        )
        await until(
          () => server.host.socketState(conn).nbytes,
          (size) => size > 0,
        )
        if (read) expect(text(server.host.read(conn, REQUEST_CAP))).toStartWith("GET / ")
      }
      server.helper.dispose()
      expect(events).toEqual([expected])
      expect(server.host.listen("localhost", 32129)).toBe(ERROR)
    } finally {
      f.close()
    }
  },
)

test.each([
  ["HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok", ["head:200", "data:ok", "end"]],
  ["INVALID\r\n\r\n", ['error:malformed status line: "INVALID"']],
  ["", [closedWithoutResponse]],
])("preview response has one terminal callback for %j", async (response, expected) => {
  const f = await fixture()
  try {
    const server = f.add()
    const listener = server.host.listen("localhost", 32129)
    const events: string[] = []
    expect(
      server.helper.request(
        32129,
        { method: "GET", target: "/", headers: [], body: null },
        {
          head: (head) => events.push(`head:${head.status}`),
          data: (chunk) => {
            events.push(`data:${text(chunk)}`)
          },
          end: () => {
            events.push("end")
            server.helper.dispose()
          },
          error: (message) => {
            events.push(`error:${message}`)
            server.helper.dispose()
          },
        },
      ),
    ).toBe(true)
    const conn = await until(
      () => server.host.accept(listener),
      (id) => id > 0,
    )
    // The server reads the whole request, so an empty response closes with a FIN.
    await until(
      () => server.host.read(conn, REQUEST_CAP),
      (chunk) => typeof chunk !== "number",
    )
    if (response) expect(server.host.write(conn, bytes(response))).toBe(response.length)
    else server.host.close(conn)
    expect(events).toEqual(expected)
  } finally {
    f.close()
  }
})

test("a preview server that closes without reading the request resets it", async () => {
  const f = await fixture()
  try {
    const server = f.add()
    const listener = server.host.listen("localhost", 32129)
    const events: string[] = []
    const request = { method: "GET", target: "/", headers: [], body: null }
    expect(
      server.helper.request(32129, request, {
        head: (head) => events.push(`head:${head.status}`),
        data: (chunk) => {
          events.push(`data:${text(chunk)}`)
        },
        end: () => events.push("end"),
        error: (message) => events.push(`error:${message}`),
      }),
    ).toBe(true)
    const conn = await until(
      () => server.host.accept(listener),
      (id) => id > 0,
    )
    // The request reaches the server's ring, and it closes without reading it, as tcp_close
    // resets for bytes never read.
    await until(
      () => server.host.socketState(conn),
      (state) => state.readable,
    )
    server.host.close(conn)
    expect(events).toEqual(["error:the server reset the connection"])
  } finally {
    f.close()
  }
})

/**
 * Two ring hosts with a connection whose server sent a reply and closed with the client's request
 * unread, which resets the client after the reply.
 */
async function resetConnection(f: Awaited<ReturnType<typeof fixture>>) {
  const server = f.add().host,
    client = f.add().host
  const listener = server.listen("127.0.0.1", 0)
  const conn = client.connect("127.0.0.1", server.localPort(listener))
  const accepted = await until(
    () => server.accept(listener),
    (id) => id > 0,
  )
  expect(client.write(conn, bytes("req"))).toBe(3)
  expect(server.write(accepted, bytes("reply"))).toBe(5)
  await until(
    () => server.socketState(accepted),
    (state) => state.nbytes > 0,
  )
  server.close(accepted)
  await until(
    () => client.socketState(conn),
    (state) => state.error !== undefined,
  )
  return { client, conn }
}

const errorCode = (host: NetHost, handle: number): unknown =>
  JSON.parse(String(host.error(handle))).code

// Linux's tcp_reset leaves the error pending and shuts both directions: the first read or write
// takes ECONNRESET, reads then return the queued bytes and end, and writes fail EPIPE.
const HUNG_UP = { readable: true, writable: true, hangup: true }

test("a ring host reads the bytes before a reset, takes the reset once, then reads end of file", async () => {
  const f = await fixture()
  try {
    const { client, conn } = await resetConnection(f)
    expect(client.socketState(conn)).toMatchObject({ ...HUNG_UP, error: "ECONNRESET" })
    expect(text(client.read(conn, 16))).toBe("reply")
    expect(client.read(conn, 16)).toBe(ERROR)
    expect(errorCode(client, conn)).toBe("ECONNRESET")
    expect(client.socketState(conn)).toMatchObject({ ...HUNG_UP, error: undefined })
    expect(client.read(conn, 16)).toBe(0)
    expect(client.write(conn, bytes("x"))).toBe(ERROR)
    expect(errorCode(client, conn)).toBe("EPIPE")
    expect(client.write(conn, bytes("x"))).toBe(ERROR)
    expect(errorCode(client, conn)).toBe("EPIPE")
  } finally {
    f.close()
  }
})

test("a ring host's first write after a reset takes it, and reads still return the queued bytes", async () => {
  const f = await fixture()
  try {
    const { client, conn } = await resetConnection(f)
    expect(client.write(conn, bytes("x"))).toBe(ERROR)
    expect(errorCode(client, conn)).toBe("ECONNRESET")
    expect(client.socketState(conn)).toMatchObject({ ...HUNG_UP, error: undefined })
    expect(text(client.read(conn, 16))).toBe("reply")
    expect(client.read(conn, 16)).toBe(0)
    expect(client.write(conn, bytes("x"))).toBe(ERROR)
    expect(errorCode(client, conn)).toBe("EPIPE")
  } finally {
    f.close()
  }
})

test("aborting a streaming preview request closes the guest's connection and silences the sink", async () => {
  const f = await fixture()
  try {
    const server = f.add()
    const listener = server.host.listen("localhost", 32129)
    const events: string[] = []
    const controller = new AbortController()
    expect(
      server.helper.request(
        32129,
        { method: "GET", target: "/events", headers: [], body: null },
        {
          head: (head) => events.push(`head:${head.status}`),
          data: (chunk) => {
            events.push(`data:${text(chunk)}`)
          },
          end: () => events.push("end"),
          error: (message) => events.push(`error:${message}`),
        },
        { signal: controller.signal },
      ),
    ).toBe(true)
    const conn = await until(
      () => server.host.accept(listener),
      (id) => id > 0,
    )
    const head =
      "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n"
    const first = "6\r\nfirst\n\r\n"
    expect(server.host.write(conn, bytes(head + first))).toBe(head.length + first.length)
    await until(
      () => events.length,
      (n) => n === 2,
    )
    expect(events).toEqual(["head:200", "data:first\n"])

    controller.abort()
    // The queued request precedes the reset. Only one read takes the abort.
    await until(
      () => server.host.read(conn, 1024),
      (value) => value === ERROR,
    )
    expect(errorCode(server.host, conn)).toBe("ECONNRESET")
    expect(server.host.read(conn, 1024)).toBe(0)
    // Whatever it still sends reaches no one, and no terminal callback follows the abort.
    server.host.write(conn, bytes("7\r\nsecond\n\r\n"))
    server.host.close(conn)
    await Bun.sleep(5)
    expect(events).toEqual(["head:200", "data:first\n"])
  } finally {
    f.close()
  }
})

test("a preview request whose signal is already aborted sends nothing", async () => {
  const f = await fixture()
  try {
    const server = f.add()
    const listener = server.host.listen("localhost", 32129)
    const controller = new AbortController()
    controller.abort()
    const sink = { head() {}, data() {}, end() {}, error() {} }
    const request = { method: "GET", target: "/", headers: [], body: null }
    expect(server.helper.request(32129, request, sink, { signal: controller.signal })).toBe(true)
    expect(server.helper.request(32130, request, sink, { signal: controller.signal })).toBe(false)
    await Bun.sleep(5)
    expect(server.host.accept(listener)).toBeLessThanOrEqual(0)
  } finally {
    f.close()
  }
})

/** A signal that counts how often a listener is added to it and removed from it. */
function countedSignal(controller: AbortController) {
  const signal = controller.signal
  const counts = { added: 0, removed: 0 }
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  signal.addEventListener = ((...args: Parameters<typeof add>) => {
    counts.added++
    add(...args)
  }) as typeof signal.addEventListener
  signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
    counts.removed++
    remove(...args)
  }) as typeof signal.removeEventListener
  return { signal, counts }
}

function recordingSink(events: string[]) {
  return {
    head: (head: { status: number }) => void events.push(`head:${head.status}`),
    data: () => void events.push("data"),
    end: () => void events.push("end"),
    error: (message: string) => void events.push(`error:${message}`),
  }
}

test("a pre-aborted preview request answers for a server another helper of the runtime owns", async () => {
  const f = await fixture()
  try {
    const server = f.add(),
      client = f.add()
    const listener = server.host.listen("localhost", 32131)
    const request = { method: "GET", target: "/", headers: [], body: null }
    const aborted = new AbortController()
    aborted.abort()
    // The same answer as a live request through that helper, which the namespace accepts.
    expect(
      client.helper.request(32131, request, recordingSink([]), { signal: aborted.signal }),
    ).toBe(true)
    expect(
      client.helper.request(32132, request, recordingSink([]), { signal: aborted.signal }),
    ).toBe(false)
    const live = new AbortController()
    expect(client.helper.request(32131, request, recordingSink([]), { signal: live.signal })).toBe(
      true,
    )
    // Only the live request reached the server.
    await until(
      () => server.host.accept(listener),
      (id) => id > 0,
    )
    live.abort()
    await Bun.sleep(5)
    expect(server.host.accept(listener)).toBeLessThanOrEqual(0)
  } finally {
    f.close()
  }
})

test("an abort raised while the request is read opens no connection and leaves no listener", async () => {
  const f = await fixture()
  try {
    const server = f.add()
    const listener = server.host.listen("localhost", 32134)
    const controller = new AbortController()
    const { signal, counts } = countedSignal(controller)
    const events: string[] = []
    const request = {
      get method() {
        controller.abort()
        return "GET"
      },
      target: "/",
      headers: [],
      body: null,
    }
    expect(server.helper.request(32134, request, recordingSink(events), { signal })).toBe(true)
    await Bun.sleep(5)
    expect(server.host.accept(listener)).toBeLessThanOrEqual(0)
    expect(events).toEqual([])
    expect(counts.added).toBe(0)

    // A request nothing accepts arms its listener and removes it again.
    const missed = countedSignal(new AbortController())
    const plain = { method: "GET", target: "/", headers: [], body: null }
    expect(server.helper.request(32135, plain, recordingSink([]), { signal: missed.signal })).toBe(
      false,
    )
    expect(missed.counts).toEqual({ added: 1, removed: 1 })
  } finally {
    f.close()
  }
})

test("an aborted request sends none of its queued upload to a ring-backed server", async () => {
  const sab = createRing()
  const reader = new RingReader(sab)
  const namespace = await NetNamespace.create()
  const helper = new NetHelper(
    sab,
    async () => {
      throw Error("External fetch")
    },
    {},
    namespace,
  )
  try {
    helper.handle({ type: "listen", id: 1, port: 32133, host: "localhost" })
    const upload = () => ({
      method: "POST",
      target: "/upload",
      headers: [],
      body: new Uint8Array(200_000).fill(42),
    })
    const events: string[] = []
    const controller = new AbortController()
    expect(
      helper.request(32133, upload(), recordingSink(events), { signal: controller.signal }),
    ).toBe(true)
    controller.abort()
    await Bun.sleep(5)
    // The guest is told of the connection and then of its end, with no request bytes between.
    expect(reader.drain().map((record) => record.kind)).toEqual([Kind.Conn, Kind.End])
    expect(events).toEqual([])

    // Without the abort, the same request reaches the guest.
    expect(helper.request(32133, upload(), recordingSink([]))).toBe(true)
    await Bun.sleep(5)
    expect(reader.drain().map((record) => record.kind)).toContain(Kind.Data)
  } finally {
    helper.dispose()
    namespace.dispose()
  }
})

test("an aborted upload that waits for a full ring publishes no more of it before the end", async () => {
  const sab = createRing()
  const reader = new RingReader(sab)
  const namespace = await NetNamespace.create()
  const helper = new NetHelper(
    sab,
    async () => {
      throw Error("External fetch")
    },
    {},
    namespace,
  )
  try {
    helper.handle({ type: "listen", id: 1, port: 32136, host: "localhost" })
    const controller = new AbortController()
    // Twice the ring's capacity: the ring fills, and the next chunk waits for space.
    const body = new Uint8Array(2 * CAPACITY).fill(42)
    const request = { method: "POST", target: "/upload", headers: [], body }
    expect(helper.request(32136, request, recordingSink([]), { signal: controller.signal })).toBe(
      true,
    )
    await Bun.sleep(20)
    // The guest reads what is in the ring, which frees space for the waiting chunk, and the
    // request is aborted before that chunk is published.
    const before = reader.drain()
    expect(before[0]?.kind).toBe(Kind.Conn)
    expect(before.filter((record) => record.kind === Kind.Data).length).toBeGreaterThan(0)
    controller.abort()
    await Bun.sleep(20)
    expect(reader.drain().map((record) => record.kind)).toEqual([Kind.End])
  } finally {
    helper.dispose()
    namespace.dispose()
  }
})

test("preview terminal callback exceptions remain visible during disposal", async () => {
  const f = await fixture()
  try {
    const server = f.add()
    server.host.listen("localhost", 32129)
    let errors = 0
    expect(
      server.helper.request(
        32129,
        { method: "GET", target: "/", headers: [], body: null },
        {
          head() {},
          data() {},
          end() {},
          error: () => {
            errors++
            throw new Error("sink failed")
          },
        },
      ),
    ).toBe(true)
    expect(() => server.helper.dispose()).toThrow("Network helper disposal failed")
    expect(errors).toBe(1)
    expect(server.host.listen("localhost", 32129)).toBe(ERROR)
  } finally {
    f.close()
  }
})

test("reading a full connection wakes the blocked peer's ring and closing releases the port", async () => {
  const f = await fixture()
  try {
    const server = f.add().host,
      client = f.add().host
    const listener = server.listen("localhost", 32128),
      conn = client.connect("localhost", 32128)
    const accepted = await until(
      () => server.accept(listener),
      (id) => id > 0,
    )
    const port = client.localPort(conn)
    expect(server.listen("localhost", port)).toBe(ERROR)
    const payload = new Uint8Array(1 << 20).fill(1)
    expect(client.write(conn, payload)).toBe(payload.length)
    expect(client.write(conn, bytes("full"))).toBe(AGAIN)
    while (client.poll(0)) {}
    await until(
      () => server.read(accepted, 65536),
      (value) => value instanceof Uint8Array,
    )
    await until(
      () => client.poll(0),
      (value) => value === 1,
    )
    expect(client.write(conn, bytes("free"))).toBe(4)
    client.close(conn)
    expect(server.listen("localhost", port)).toBeGreaterThan(0)
  } finally {
    f.close()
  }
})

test("HTTP fetch crosses helpers with a body larger than the receive window", async () => {
  const f = await fixture()
  try {
    const server = f.add().host,
      client = f.add().host
    const listener = server.listen("localhost", 32129)
    const body = "a".repeat((1 << 20) + 12345).concat("tail")
    const request = client.fetch(
      JSON.stringify({ url: "http://localhost:32129/large", method: "POST" }),
      bytes(body),
    )
    const accepted = await until(
      () => server.accept(listener),
      (id) => id > 0,
    )
    let received = ""
    await until(
      () => {
        const chunk = server.read(accepted, 65536)
        if (chunk instanceof Uint8Array) received += text(chunk)
        return received
      },
      (value) => value.endsWith(body),
    )
    expect(received).toStartWith("POST /large HTTP/1.1\r\n")
    const echoed = received.slice(received.indexOf("\r\n\r\n") + 4)
    expect(echoed).toBe(body)
    const response = `length=${echoed.length};tail=${echoed.slice(-4)}`
    expect(
      server.write(
        accepted,
        bytes(`HTTP/1.1 200 OK\r\nContent-Length: ${response.length}\r\n\r\n${response}`),
      ),
    ).toBeGreaterThan(0)
    await until(
      () => client.fetchHead(request),
      (value) => value instanceof Uint8Array,
    )
    expect(
      text(
        await until(
          () => client.read(request, 65536),
          (value) => value instanceof Uint8Array,
        ),
      ),
    ).toBe(response)
    await until(
      () => client.read(request, 1),
      (value) => value === 0,
    )
  } finally {
    f.close()
  }
})

test("disposing a host inside its news callback stops the watcher and releases its own listener", async () => {
  const f = await fixture()
  try {
    const owner = f.add(),
      client = f.add()
    owner.host.listen("localhost", 32135)
    let calls = 0
    owner.host.onNews(() => {
      calls++
      owner.host.dispose()
    })
    await owner.helper.notifyFileChanged("/file.ts")
    await until(
      () => calls,
      (value) => value > 0,
    )
    const settled = calls
    await owner.helper.notifyFileChanged("/file.ts")
    await Bun.sleep(10)
    expect(calls).toBe(settled)
    expect(owner.host.poll(-1)).toBe(0)
    expect(client.host.connect("localhost", 32135)).toBe(ERROR)
  } finally {
    f.close()
  }
})

test("disposing a cross-helper preview client reports failure and releases a blocked sender", async () => {
  const f = await fixture()
  try {
    const server = f.add(),
      client = f.add()
    server.host.listen("localhost", 32148)
    let failures = 0
    const connection = client.helper.connect(32148, {
      data() {},
      end() {},
      error() {
        failures++
      },
    })
    expect(connection).not.toBeNull()
    connection!.write(new Uint8Array((1 << 20) + 1))
    await Bun.sleep(5)
    client.helper.dispose()
    await Bun.sleep(5)
    expect(failures).toBe(1)
    expect(client.host.listen("localhost", 32149)).toBe(ERROR)
  } finally {
    f.close()
  }
})

test("host disposal revokes a news callback already queued by a local pipe", async () => {
  const ring = createRing()
  const namespace = await NetNamespace.create()
  const helper = new NetHelper(
    ring,
    async () => {
      throw Error("Unexpected fetch")
    },
    {},
    namespace,
  )
  const host = new NetHost(ring, (request) => helper.handle(request))
  let calls = 0
  try {
    host.onNews(() => {
      calls++
    })
    host.listen("localhost", 32150)
    host.connect("localhost", 32150)
    host.dispose()
    await Bun.sleep(10)
    expect(calls).toBe(0)
  } finally {
    host.dispose()
    helper.dispose()
    namespace.dispose()
  }
})

test.each([false, true])(
  "host-side receipts wake the writer until close (dispose %s)",
  async (dispose) => {
    const f = await fixture()
    const receipt = Promise.withResolvers<void>()
    try {
      const server = f.add(),
        client = f.add()
      const listener = server.host.listen("localhost", 32211)
      const connection = client.helper.connect(32211, {
        data: () => receipt.promise,
        end() {},
        error() {},
      })
      expect(connection).not.toBeNull()
      const accepted = await until(
        () => server.host.accept(listener),
        (id) => id > 0,
      )
      expect(server.host.write(accepted, new Uint8Array(1 << 20))).toBe(1 << 20)
      expect(server.host.write(accepted, bytes("blocked"))).toBe(AGAIN)
      while (server.host.poll(0)) {}
      receipt.resolve()
      await until(
        () => server.host.poll(0),
        (value) => value === 1,
      )
      expect(server.host.write(accepted, bytes("resumed"))).toBe(7)
      if (dispose) client.helper.dispose()
      else connection!.close()
      const sent = server.host.write(accepted, bytes("closed"))
      expect(sent).toBe(dispose ? ERROR : 6)
      if (dispose) expect(errorCode(server.host, accepted)).toBe("ECONNRESET")
      expect(server.host.write(accepted, bytes("again"))).toBe(ERROR)
      expect(errorCode(server.host, accepted)).toBe("EPIPE")
    } finally {
      receipt.resolve()
      f.close()
    }
  },
)
