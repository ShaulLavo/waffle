import { afterEach, expect, test } from "bun:test"
import { createRuntimeNetwork } from "../browser/net/runtime.js"
import { createRing } from "../browser/net/ring.js"
import { AGAIN, ERROR, OK, UNSUPPORTED } from "../browser/net/protocol.js"
import { NetHost } from "../browser/net/host.js"
import type { AttachedSocketScope } from "../browser/net/unix-paths.js"
import type { VfsIdentity } from "../vfs/runtime-bridge.js"
import { disposeLive, Guest, live, readEnd } from "./network-unix-support.js"

const noFetch = async () => {
  throw Error("External fetch forbidden")
}
const EIO = 29

function stringArg(args: readonly unknown[], index: number): string {
  const value = args[index]
  if (typeof value !== "string")
    throw new TypeError(`Socket scope argument ${index} is not a string`)
  return value
}

function numberArg(args: readonly unknown[], index: number): number {
  const value = args[index]
  if (typeof value !== "number")
    throw new TypeError(`Socket scope argument ${index} is not a number`)
  return value
}

function booleanArg(args: readonly unknown[], index: number): boolean {
  const value = args[index]
  if (typeof value !== "boolean") {
    throw new TypeError(`Socket scope argument ${index} is not a boolean`)
  }
  return value
}

/** The `ino` of the `SocketBinding` argument at `index`. */
function bindingInoArg(args: readonly unknown[], index: number): number {
  const value = args[index]
  if (typeof value !== "object" || value === null || !("ino" in value)) {
    throw new TypeError(`Socket scope argument ${index} is not a socket binding`)
  }
  return numberArg([value.ino], 0)
}

/** A fake socket-only FS session: names and leases only. The real walk, permissions and
 * exact-edge cleanup are covered against the real filesystem in network-unix-fs.test.ts. */
class FakeTree {
  nodes = new Map<string, { kind: "socket" | "file"; ino: number; lease?: number }>()
  next = 1
  unbinds: { path: string; unlink: boolean }[] = []
  failUnbinds = 0
  gate: Promise<void> | undefined
  /** Runs when a bind reaches `gate`. */
  onBind: (() => void) | undefined
  closed = 0
  /** Scope attaches: abstract names must never cause one. */
  attaches = 0
  scope(rootIno: number): AttachedSocketScope {
    this.attaches++
    const calls: Record<string, (args: readonly unknown[]) => Promise<unknown>> = {
      bindSocketPath: async (args) => {
        const path = stringArg(args, 1)
        const lease = numberArg(args, 2)
        this.onBind?.()
        await this.gate
        // The kernel's bind answers an occupied name with EADDRINUSE (3), as Linux does.
        if (this.nodes.has(path)) return { error: 3 }
        const ino = this.next++
        this.nodes.set(path, { kind: "socket", ino, lease })
        return { binding: { node: ino, parent: 0, ino, parentIno: rootIno }, name: path }
      },
      connectSocket: async (args) => {
        const node = this.nodes.get(stringArg(args, 1))
        if (!node) return { error: 44 }
        return node.kind === "socket" ? { ino: node.ino } : { error: 14 }
      },
      unbindSocket: async (args) => {
        const bindingIno = bindingInoArg(args, 0)
        const name = stringArg(args, 1)
        const lease = numberArg(args, 2)
        const unlink = booleanArg(args, 3)
        this.unbinds.push({ path: name, unlink })
        if (this.failUnbinds > 0) {
          this.failUnbinds--
          return EIO
        }
        const node = this.nodes.get(name)
        if (node?.ino !== bindingIno || node.lease !== lease) return 44
        if (unlink) this.nodes.delete(name)
        return 0
      },
    }
    return {
      root: 0,
      rootIno,
      client: {
        asyncCall: (operation, args) => {
          const call = calls[operation]
          if (!call) throw new Error(`Unexpected socket scope call ${operation}`)
          return call(args)
        },
        dispose: () => this.closed++,
      },
    }
  }
}

const identity = {} as VfsIdentity
afterEach(disposeLive)

async function runtime(tree = new FakeTree()) {
  const owner = await createRuntimeNetwork(
    () => {},
    async (_identity, directory) => tree.scope(directory),
  )
  return { tree, owner, network: owner.network }
}

function guest(
  network: Awaited<ReturnType<typeof runtime>>["network"],
  directory: number | null = 1,
) {
  const ring = createRing()
  const helper = network.createHelper({
    ring,
    fetch: noFetch,
    pathScope: directory === null ? undefined : { filesystem: identity, directory },
  })
  live.push({ dispose: () => helper.dispose() })
  return new Guest(helper, ring)
}

async function pendingConnection(
  network: Awaited<ReturnType<typeof runtime>>["network"],
  path: string,
) {
  const server = guest(network)
  const client = guest(network)
  const listener = await server.call("listenPath", path)
  expect(listener).toBeGreaterThan(0)
  const conn = await client.call("connectPath", path)
  expect(conn).toBeGreaterThan(0)
  return { server, client, listener, conn }
}

async function connected(
  network: Awaited<ReturnType<typeof runtime>>["network"],
  path = "/run/s.sock",
) {
  const pending = await pendingConnection(network, path)
  const accepted = await pending.server.accept(pending.listener)
  return { ...pending, accepted }
}

test("path streams carry FIFO bytes both ways with Unix addresses", async () => {
  const { network } = await runtime()
  const { server, client, listener, conn, accepted } = await connected(network)
  expect(JSON.parse(await server.call("localAddr", listener))).toEqual({
    family: "Unix",
    path: "/run/s.sock",
  })
  expect(JSON.parse(await server.call("localAddr", accepted))).toEqual({
    family: "Unix",
    path: "/run/s.sock",
  })
  expect(JSON.parse(await server.call("peerAddr", accepted))).toEqual({
    family: "Unix",
    path: null,
  })
  expect(JSON.parse(await client.call("localAddr", conn))).toEqual({ family: "Unix", path: null })
  expect(JSON.parse(await client.call("peerAddr", conn))).toEqual({
    family: "Unix",
    path: "/run/s.sock",
  })
  expect(await client.call("localPort", conn)).toBe(UNSUPPORTED)
  expect(await server.call("localPort", listener)).toBe(UNSUPPORTED)
  expect(await client.call("write", conn, new TextEncoder().encode("abc"))).toBe(3)
  expect(await client.call("write", conn, new TextEncoder().encode("defgh"))).toBe(5)
  expect(new TextDecoder().decode(await server.readAll(accepted, 2))).toBe("ab")
  expect(new TextDecoder().decode(await server.readAll(accepted, 6))).toBe("cdefgh")
  expect(await server.call("write", accepted, new TextEncoder().encode("reply"))).toBe(5)
  expect(new TextDecoder().decode(await client.readAll(conn, 5))).toBe("reply")
})

test("1 MiB credit stops a writer with AGAIN until the reader consumes, then Writable wakes it", async () => {
  const { network } = await runtime()
  const { server, client, conn, accepted } = await connected(network)
  const bytes = new Uint8Array((1 << 20) + 4096)
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251
  expect(await client.call("write", conn, bytes)).toBe(1 << 20)
  expect(await client.call("write", conn, bytes.subarray(1 << 20))).toBe(AGAIN)
  const first = await server.readAll(accepted, 1 << 16)
  expect(first).toEqual(bytes.subarray(0, 1 << 16))
  // The blocked writer sleeps on its ring and wakes for the Writable record, without a timeout.
  expect(await client.call("poll", 5000)).toBe(1)
  expect(client.lastMs).toBeLessThan(4000)
  expect(await client.call("write", conn, bytes.subarray(1 << 20))).toBe(4096)
  const rest = await server.readAll(accepted, bytes.length - (1 << 16))
  expect(rest).toEqual(bytes.subarray(1 << 16))
})

test("half-close orders bytes before EOF and keeps the reverse direction", async () => {
  const { network } = await runtime()
  const { server, client, conn, accepted } = await connected(network)
  expect(await client.call("write", conn, new Uint8Array([1, 2, 3]))).toBe(3)
  expect(await client.call("shutdown", conn)).toBe(OK)
  expect(await client.call("write", conn, new Uint8Array([4]))).toBe(ERROR)
  expect((await client.error(conn)).code).toBe("EPIPE")
  expect(await server.readAll(accepted, 3)).toEqual(new Uint8Array([1, 2, 3]))
  let eof = await server.call<Uint8Array | number>("read", accepted, 16)
  while (eof === AGAIN) {
    await server.call("poll", 1000)
    eof = await server.call<Uint8Array | number>("read", accepted, 16)
  }
  expect(eof).toBe(0)
  expect(await server.call("write", accepted, new Uint8Array([9, 8]))).toBe(2)
  expect(await client.readAll(conn, 2)).toEqual(new Uint8Array([9, 8]))
})

// Linux AF_UNIX: a write sees EPIPE without consuming the reset waiting behind the reply.
async function expectFullClose(
  departing: Guest,
  fd: number,
  peer: Guest,
  other: number,
  consumed: number,
) {
  const reply = new Uint8Array([7, 7])
  const request = new Uint8Array([5, 6])
  expect(await departing.call("write", fd, reply)).toBe(reply.length)
  expect(await peer.call("write", other, request)).toBe(request.length)
  expect(await departing.readAll(fd, consumed)).toEqual(request.slice(0, consumed))
  const unread = request.length - consumed
  expect(await departing.call<{ nbytes: number }>("socketState", fd)).toMatchObject({
    nbytes: unread,
  })
  expect(await departing.call("close", fd)).toBe(OK)
  expect(await peer.readAll(other, reply.length)).toEqual(reply)
  expect(await peer.call("write", other, new Uint8Array([1]))).toBe(ERROR)
  expect((await peer.error(other)).code).toBe("EPIPE")
  if (unread) {
    expect(await readEnd(peer, other)).toBe(ERROR)
    expect((await peer.error(other)).code).toBe("ECONNRESET")
  }
  expect(await readEnd(peer, other)).toBe(0)
}

const ABSTRACT = "\0nuxt-vite-node-a.sock"
for (const [kind, path] of [
  ["pathname", "/run/s.sock"],
  ["abstract", ABSTRACT],
] as const) {
  test.each([0, 1, 2])(
    `${kind} client full close after reading %i of 2 bytes`,
    async (consumed) => {
      const { network } = await runtime()
      const { server, client, conn, accepted } = await connected(network, path)
      await expectFullClose(client, conn, server, accepted, consumed)
    },
  )

  test.each([0, 1, 2])(
    `${kind} accepted full close after reading %i of 2 bytes`,
    async (consumed) => {
      const { network } = await runtime()
      const { server, client, conn, accepted } = await connected(network, path)
      await expectFullClose(server, accepted, client, conn, consumed)
    },
  )

  test.each([0, 1])(
    `${kind} helper disposal with %i bytes read from the pre-accept queue`,
    async (consumed) => {
      const { network } = await runtime()
      const { server, client, listener, conn } = await pendingConnection(network, path)
      const request = new Uint8Array([9])
      expect(await client.call("write", conn, request)).toBe(1)
      const accepted = await server.accept(listener)
      expect(await server.readAll(accepted, consumed)).toEqual(request.slice(0, consumed))
      const pending = await client.call("connectPath", path)
      expect(pending).toBeGreaterThan(0)
      server.helper.dispose()
      expect(await readEnd(client, pending)).toBe(ERROR)
      expect((await client.error(pending)).code).toBe("ECONNRESET")
      if (!consumed) {
        expect(await readEnd(client, conn)).toBe(ERROR)
        expect((await client.error(conn)).code).toBe("ECONNRESET")
      }
      expect(await readEnd(client, conn)).toBe(0)
    },
  )
}

for (const unread of [false, true]) {
  test(`Unix SHUT_RD refuses new writes and resets only for earlier unread bytes (unread=${unread})`, async () => {
    const { network } = await runtime()
    const { server, client, conn, accepted } = await connected(network)
    const data = Uint8Array.of(5)
    if (unread) expect(await client.call("write", conn, data)).toBe(1)
    expect(await server.call("shutdownRead", accepted)).toBe(OK)
    expect(await server.call("read", accepted, 1)).toBe(0)
    expect(await client.call("write", conn, data)).toBe(ERROR)
    expect((await client.error()).code).toBe("EPIPE")
    expect(await server.call("write", accepted, data)).toBe(1)
    expect(await client.readAll(conn, 1)).toEqual(data)
    expect(await server.call("close", accepted)).toBe(OK)
    if (unread) {
      expect(await readEnd(client, conn)).toBe(ERROR)
      expect((await client.error(conn)).code).toBe("ECONNRESET")
    }
    expect(await readEnd(client, conn)).toBe(0)
  })
}

test("listener close keeps accepted streams, resets unaccepted peers, and unlinks by default", async () => {
  const { network, tree } = await runtime()
  const { server, client, listener, conn, accepted } = await connected(network)
  const late = await client.call("connectPath", "/run/s.sock")
  expect(late).toBeGreaterThan(0)
  expect(await server.call("close", listener)).toBe(OK)
  expect(tree.nodes.has("/run/s.sock")).toBe(false)
  expect(await readEnd(client, late)).toBe(ERROR)
  expect((await client.error(late)).code).toBe("ECONNRESET")
  expect(await client.call("write", conn, new Uint8Array([3]))).toBe(1)
  expect(await server.readAll(accepted, 1)).toEqual(new Uint8Array([3]))
  expect(await client.call("connectPath", "/run/s.sock")).toBe(ERROR)
  expect((await client.error()).code).toBe("ENOENT")
})

test("unlinkOnClose false leaves a stale name: connect refused, bind in use", async () => {
  const { network, tree } = await runtime()
  const server = guest(network)
  const listener = await server.call("listenPath", "/stale", { unlinkOnClose: false })
  expect(await server.call("close", listener)).toBe(OK)
  expect(tree.nodes.get("/stale")?.kind).toBe("socket")
  expect(await server.call("connectPath", "/stale")).toBe(ERROR)
  expect(await server.error()).toMatchObject({ code: "ECONNREFUSED", syscall: "connect" })
  expect(await server.call("listenPath", "/stale")).toBe(ERROR)
  expect(await server.error()).toMatchObject({ code: "EADDRINUSE", syscall: "listen" })
})

test("only the literal false turns unlinkOnClose off, whatever crosses the boundary", async () => {
  const { network, tree } = await runtime()
  const server = guest(network)
  for (const [path, unlinkOnClose] of [
    ["/one", 1],
    ["/text", "false"],
  ] as const) {
    const listener = await server.call("listenPath", path, { unlinkOnClose })
    expect(server.requests.at(-1)).toMatchObject({ type: "unix-listen", unlinkOnClose })
    expect(await server.call("close", listener)).toBe(OK)
    expect(tree.nodes.has(path)).toBe(false)
  }
  expect(tree.unbinds).toEqual([
    { path: "/one", unlink: true },
    { path: "/text", unlink: true },
  ])
})

test("invalid paths fail before any filesystem work", async () => {
  const { network, tree } = await runtime()
  const server = guest(network)
  const cases: [string, string][] = [
    ["/a\0b", "EINVAL"],
    ["relative.sock", "EINVAL"],
    ["", "ENOENT"],
    ["/" + "x".repeat(4096), "ENAMETOOLONG"],
    ["/\uD800", "EINVAL"],
  ]
  for (const [path, code] of cases) {
    expect(await server.call("listenPath", path)).toBe(ERROR)
    expect((await server.error()).code).toBe(code)
    expect(await server.call("connectPath", path)).toBe(ERROR)
    expect((await server.error()).code).toBe(code)
  }
  expect(await server.call("listenPath", "/" + "x".repeat(4095))).toBeGreaterThan(0)
  expect(tree.nodes.size).toBe(1)
})

test("a helper without a path scope gets ENOTCAPABLE; another root cannot reach a binding", async () => {
  const { network } = await runtime()
  const unscoped = guest(network, null)
  expect(await unscoped.call("listenPath", "/s")).toBe(ERROR)
  expect((await unscoped.error()).code).toBe("ENOTCAPABLE")
  expect(await unscoped.call("connectPath", "/s")).toBe(ERROR)
  expect((await unscoped.error()).code).toBe("ENOTCAPABLE")
  const server = guest(network, 1)
  expect(await server.call("listenPath", "/s")).toBeGreaterThan(0)
  const foreign = guest(network, 2)
  expect(await foreign.call("connectPath", "/s")).toBe(ERROR)
  expect((await foreign.error()).code).toBe("ECONNREFUSED")
  const second = await runtime()
  const otherRuntime = guest(second.network, 1)
  second.tree.nodes.set("/s", { kind: "socket", ino: 1 })
  expect(await otherRuntime.call("connectPath", "/s")).toBe(ERROR)
  expect((await otherRuntime.error()).code).toBe("ECONNREFUSED")
})

test("standalone hosts report ENOTSUP for path calls", () => {
  const host = new NetHost(createRing(), () => {})
  expect(host.listenPath("/s")).toBe(UNSUPPORTED)
  expect(JSON.parse(host.error(0) as string)).toMatchObject({ code: "ENOTSUP", syscall: "listen" })
  expect(host.connectPath("/s")).toBe(UNSUPPORTED)
  expect(JSON.parse(host.error(0) as string)).toMatchObject({
    code: "ENOTSUP",
    syscall: "connect",
  })
  host.dispose()
})

test("a full backlog refuses; runtime pair and listener caps fail with ENOBUFS and create nothing", async () => {
  const { network, tree } = await runtime()
  const server = guest(network)
  const client = guest(network)
  const listener = await server.call("listenPath", "/backlog")
  for (let i = 0; i < 64; i++)
    expect(await client.call("connectPath", "/backlog")).toBeGreaterThan(0)
  expect(await client.call("connectPath", "/backlog")).toBe(ERROR)
  expect((await client.error()).code).toBe("ECONNREFUSED")
  const second = await server.call("listenPath", "/more")
  const more: number[] = []
  for (let i = 0; i < 64; i++) more.push(await client.call("connectPath", "/more"))
  expect(more.every((conn) => conn > 0)).toBe(true)
  // 128 pairs are live (all unaccepted); accepting frees backlog but not the pair cap.
  await server.accept(listener)
  expect(await client.call("connectPath", "/backlog")).toBe(ERROR)
  expect((await client.error()).code).toBe("ENOBUFS")
  // A pair counts until both ends close: the listener closing its unaccepted end is not enough.
  expect(await server.call("close", second)).toBe(OK)
  expect(await client.call("connectPath", "/backlog")).toBe(ERROR)
  expect(await client.call("close", more[0])).toBe(OK)
  expect(await client.call("connectPath", "/backlog")).toBeGreaterThan(0)
  for (let i = 0; i < 127; i++) expect(await server.call("listenPath", `/l${i}`)).toBeGreaterThan(0)
  const before = tree.nodes.size
  expect(await server.call("listenPath", "/one-too-many")).toBe(ERROR)
  expect((await server.error()).code).toBe("ENOBUFS")
  expect(tree.nodes.size).toBe(before)
})

test("helper disposal during bind rolls the node back by lease and never publishes a handle", async () => {
  const { network, tree, owner } = await runtime()
  const gate = Promise.withResolvers<void>()
  const binding = Promise.withResolvers<void>()
  tree.gate = gate.promise
  tree.onBind = binding.resolve
  const server = guest(network)
  const pending = server.call("listenPath", "/late")
  await binding.promise
  server.helper.dispose()
  gate.resolve()
  expect(await pending).toBe(ERROR)
  expect((await server.error()).code).toBe("ECANCELED")
  await owner.dispose()
  expect(tree.nodes.has("/late")).toBe(false)
  expect(tree.unbinds).toEqual([{ path: "/late", unlink: true }])
})

test("helper disposal honors unlinkOnClose and leaves other helpers' peers at EOF", async () => {
  const { network, tree, owner } = await runtime()
  const { server, client, conn } = await connected(network, "/kept-by-flag")
  await server.call("listenPath", "/stays", { unlinkOnClose: false })
  server.helper.dispose()
  let eof = await client.call<Uint8Array | number>("read", conn, 1)
  while (eof === AGAIN) {
    await client.call("poll", 1000)
    eof = await client.call<Uint8Array | number>("read", conn, 1)
  }
  expect(eof).toBe(0)
  await owner.dispose()
  expect(tree.nodes.has("/kept-by-flag")).toBe(false)
  expect(tree.nodes.get("/stays")?.kind).toBe("socket")
})

test("failed unbinds stay retained across owner dispose until a retry settles them", async () => {
  const { network, tree, owner } = await runtime()
  const server = guest(network)
  await server.call("listenPath", "/retry")
  tree.failUnbinds = 2
  server.helper.dispose()
  await expect(owner.dispose()).rejects.toThrow(/Socket cleanup failed/)
  expect(owner.retained()).toBe(true)
  expect(tree.nodes.has("/retry")).toBe(true)
  await owner.dispose()
  expect(owner.retained()).toBe(false)
  expect(tree.nodes.has("/retry")).toBe(false)
  expect(tree.unbinds).toHaveLength(3)
})

test("acknowledged close reports an unbind failure and keeps the lease for the owner", async () => {
  const { network, tree, owner } = await runtime()
  const server = guest(network)
  const listener = await server.call("listenPath", "/ack")
  tree.failUnbinds = 1
  expect(await server.call("close", listener)).toBe(ERROR)
  expect(await server.error()).toMatchObject({ code: "EIO", syscall: "close" })
  expect(await server.call("connectPath", "/ack")).toBe(ERROR)
  expect((await server.error()).code).toBe("ECONNREFUSED")
  expect(owner.retained()).toBe(true)
  server.helper.dispose()
  await owner.dispose()
  expect(tree.nodes.has("/ack")).toBe(false)
})

test("a blocked poll wakes for accept, data and EOF without periodic polling", async () => {
  const { network } = await runtime()
  const server = guest(network)
  const client = guest(network)
  const listener = await server.call("listenPath", "/wake")
  const waiting = server.call("poll", 10_000)
  await Bun.sleep(30)
  const conn = await client.call("connectPath", "/wake")
  expect(await waiting).toBe(1)
  expect(server.lastMs).toBeLessThan(5000)
  const accepted = await server.call("accept", listener)
  expect(accepted).toBeGreaterThan(0)
  const data = server.call("poll", 10_000)
  await Bun.sleep(30)
  await client.call("write", conn, new Uint8Array([1]))
  expect(await data).toBe(1)
  expect(await server.call<Uint8Array | number>("read", accepted, 1)).toEqual(new Uint8Array([1]))
  const end = server.call("poll", 10_000)
  await Bun.sleep(30)
  await client.call("close", conn)
  expect(await end).toBe(1)
  expect(await server.call("read", accepted, 1)).toBe(0)
})

test("literal unix-* requests and reply cells", async () => {
  const { network } = await runtime()
  const server = guest(network)
  const client = guest(network)
  const listener = await server.call("listenPath", "/w.sock")
  const conn = await client.call("connectPath", "/w.sock")
  // Snapshot each completed reply before another call can reuse its backing.
  expect(await client.replies[0]).toEqual([1, 0, 0])
  expect(await client.call("connectPath", "/missing")).toBe(ERROR)
  const accepted = await server.accept(listener)
  expect(await server.replies[0]).toEqual([1, 0, 0])
  expect(await server.call("close", listener)).toBe(OK)
  expect(server.requests).toEqual([
    { type: "unix-listen", id: listener, path: "/w.sock", unlinkOnClose: true },
    { type: "tcp-accept", id: accepted, listener, read: expect.any(SharedArrayBuffer) },
    { type: "unix-close", id: listener },
  ])
  expect(client.requests.slice(0, 2)).toEqual([
    { type: "unix-connect", id: conn, path: "/w.sock", read: expect.any(SharedArrayBuffer) },
    { type: "unix-connect", id: conn + 1, path: "/missing", read: expect.any(SharedArrayBuffer) },
  ])
  expect(await Promise.all(client.replies)).toEqual([
    [1, 0, 0],
    [1, ERROR, 44],
  ])
  expect(await Promise.all(server.replies)).toEqual([
    [1, 0, 0],
    [1, 0, 0],
    [1, 0, 0],
  ])
})

test("a scope attach that never answers does not hold owner disposal", async () => {
  const stuck = new Promise<never>(() => {})
  const owner = await createRuntimeNetwork(
    () => {},
    () => stuck,
  )
  const server = guest(owner.network)
  void server.call("listenPath", "/never")
  await Bun.sleep(20)
  server.helper.dispose()
  const settled = await Promise.race([
    owner.dispose().then(() => "disposed"),
    Bun.sleep(1000).then(() => "stuck"),
  ])
  expect(settled).toBe("disposed")
})

async function failsWith(guest: Guest, call: Promise<number>, code: string, syscall: string) {
  expect(await call).toBe(ERROR)
  expect(await guest.error()).toMatchObject({ code, syscall })
}

test("abstract names stream across helpers with NUL addresses and no filesystem work", async () => {
  const { network, tree } = await runtime()
  const { server, client, listener, conn, accepted } = await connected(network, ABSTRACT)
  const named = { family: "Unix", path: ABSTRACT }
  const unnamed = { family: "Unix", path: null }
  expect(await server.call<string>("localAddr", listener)).toBe(JSON.stringify(named))
  expect(JSON.parse(await server.call("localAddr", accepted))).toEqual(named)
  expect(JSON.parse(await server.call("peerAddr", accepted))).toEqual(unnamed)
  expect(JSON.parse(await client.call("localAddr", conn))).toEqual(unnamed)
  expect(JSON.parse(await client.call("peerAddr", conn))).toEqual(named)
  expect(await client.call("write", conn, new TextEncoder().encode("ping"))).toBe(4)
  expect(await client.call("shutdown", conn)).toBe(OK)
  expect(new TextDecoder().decode(await server.readAll(accepted, 4))).toBe("ping")
  expect(await readEnd(server, accepted)).toBe(0)
  expect(await server.call("write", accepted, new TextEncoder().encode("pong"))).toBe(4)
  expect(new TextDecoder().decode(await client.readAll(conn, 4))).toBe("pong")
  expect(tree.attaches).toBe(0)
  expect(tree.nodes.size).toBe(0)
  expect(server.requests.find((r) => (r as { type: string }).type === "unix-listen")).toEqual({
    type: "unix-listen",
    id: listener,
    path: ABSTRACT,
    unlinkOnClose: true,
  })
})

test("abstract listener close frees the name at once and keeps accepted streams", async () => {
  const { network, tree } = await runtime()
  const { server, client, listener, conn, accepted } = await connected(network, ABSTRACT)
  const late = await client.call("connectPath", ABSTRACT)
  expect(late).toBeGreaterThan(0)
  expect(await server.call("close", listener)).toBe(OK)
  expect(await readEnd(client, late)).toBe(ERROR)
  expect((await client.error(late)).code).toBe("ECONNRESET")
  expect(await client.call("write", conn, new Uint8Array([3]))).toBe(1)
  expect(await server.readAll(accepted, 1)).toEqual(new Uint8Array([3]))
  await failsWith(client, client.call("connectPath", ABSTRACT), "ECONNREFUSED", "connect")
  // No stale name: another helper rebinds immediately. unlinkOnClose is accepted and ignored.
  const rebound = await client.call("listenPath", ABSTRACT, { unlinkOnClose: false })
  expect(rebound).toBeGreaterThan(0)
  expect(await server.call("connectPath", ABSTRACT)).toBeGreaterThan(0)
  expect(await client.call("close", rebound)).toBe(OK)
  expect(await server.call("listenPath", ABSTRACT)).toBeGreaterThan(0)
  expect(tree.unbinds).toEqual([])
  expect(tree.attaches).toBe(0)
})

test("abstract names need no path scope; that helper's pathname calls stay ENOTCAPABLE", async () => {
  const { network, tree } = await runtime()
  const unscoped = guest(network, null)
  const peer = guest(network, null)
  const listener = await unscoped.call("listenPath", ABSTRACT)
  expect(listener).toBeGreaterThan(0)
  const conn = await peer.call("connectPath", ABSTRACT)
  expect(conn).toBeGreaterThan(0)
  expect(await unscoped.accept(listener)).toBeGreaterThan(0)
  await failsWith(unscoped, unscoped.call("listenPath", "/s"), "ENOTCAPABLE", "listen")
  await failsWith(unscoped, unscoped.call("connectPath", "/s"), "ENOTCAPABLE", "connect")
  expect(tree.attaches).toBe(0)
})

test("abstract identity is the exact string; only a leading NUL is abstract", async () => {
  const { network, tree } = await runtime()
  const server = guest(network)
  const client = guest(network)
  const invalid = [
    "\0",
    "\0" + "x".repeat(108),
    "\0" + "é".repeat(54),
    "\0\uD800",
    "\0a\uDC00b",
    "/tmp/a\0b",
    "rel\0x",
  ]
  for (const name of invalid) {
    await failsWith(server, server.call("listenPath", name), "EINVAL", "listen")
    await failsWith(client, client.call("connectPath", name), "EINVAL", "connect")
  }
  const names = [
    "\0" + "x".repeat(107),
    "\0" + "é".repeat(53) + "x",
    "\0a",
    "\0A",
    "\0a\0",
    "\0a\0b",
    "\0/x",
    "\0x",
  ]
  const listeners = new Map<string, number>()
  for (const name of names.concat("/x")) listeners.set(name, await server.call("listenPath", name))
  expect(Array.from(listeners.values()).every((handle) => handle > 0)).toBe(true)
  await failsWith(client, client.call("listenPath", "\0a"), "EADDRINUSE", "listen")
  for (const name of names) expect(await client.call("connectPath", name)).toBeGreaterThan(0)
  for (const name of names) {
    const accepted = await server.accept(listeners.get(name)!)
    expect(JSON.parse(await server.call("localAddr", accepted))).toEqual({
      family: "Unix",
      path: name,
    })
  }
  expect(Array.from(tree.nodes.keys())).toEqual(["/x"])
})

test("abstract refusals: missing name, another runtime, standalone host", async () => {
  const { network } = await runtime()
  const server = guest(network)
  const client = guest(network)
  expect(await server.call("listenPath", ABSTRACT)).toBeGreaterThan(0)
  await failsWith(client, client.call("connectPath", "\0missing"), "ECONNREFUSED", "connect")
  const second = await runtime()
  const foreign = guest(second.network)
  await failsWith(foreign, foreign.call("connectPath", ABSTRACT), "ECONNREFUSED", "connect")
  expect(await foreign.call("listenPath", ABSTRACT)).toBeGreaterThan(0)
  const host = new NetHost(createRing(), () => {})
  expect(host.listenPath(ABSTRACT)).toBe(UNSUPPORTED)
  expect(JSON.parse(host.error(0) as string)).toMatchObject({ code: "ENOTSUP", syscall: "listen" })
  expect(host.connectPath(ABSTRACT)).toBe(UNSUPPORTED)
  expect(JSON.parse(host.error(0) as string)).toMatchObject({
    code: "ENOTSUP",
    syscall: "connect",
  })
  host.dispose()
})

test("abstract and pathname sockets share the listener, pair and backlog caps", async () => {
  const { network, tree } = await runtime()
  const server = guest(network)
  const client = guest(network)
  const abstract = await server.call("listenPath", "\0backlog")
  for (let i = 0; i < 64; i++)
    expect(await client.call("connectPath", "\0backlog")).toBeGreaterThan(0)
  await failsWith(client, client.call("connectPath", "\0backlog"), "ECONNREFUSED", "connect")
  expect(await server.call("listenPath", "/more")).toBeGreaterThan(0)
  for (let i = 0; i < 64; i++) expect(await client.call("connectPath", "/more")).toBeGreaterThan(0)
  // 128 pairs across both kinds: accepting frees backlog but not the shared pair cap.
  await server.accept(abstract)
  await failsWith(client, client.call("connectPath", "\0backlog"), "ENOBUFS", "connect")
  const extra: number[] = []
  for (let i = 0; i < 63; i++) {
    extra.push(await server.call("listenPath", `\0l${i}`))
    expect(await server.call("listenPath", `/l${i}`)).toBeGreaterThan(0)
  }
  expect(extra.every((handle) => handle > 0)).toBe(true)
  const nodes = tree.nodes.size
  await failsWith(server, server.call("listenPath", "\0over"), "ENOBUFS", "listen")
  await failsWith(server, server.call("listenPath", "/over"), "ENOBUFS", "listen")
  expect(tree.nodes.size).toBe(nodes)
  expect(await server.call("close", extra[0])).toBe(OK)
  expect(await server.call("listenPath", "/over")).toBeGreaterThan(0)
  await failsWith(server, server.call("listenPath", "\0over"), "ENOBUFS", "listen")
})

test("helper disposal and runtime end release abstract names synchronously", async () => {
  const { network, owner, tree } = await runtime()
  const { server, client, conn } = await connected(network, ABSTRACT)
  const kept = await server.call("listenPath", "\0second")
  expect(kept).toBeGreaterThan(0)
  server.helper.dispose()
  const next = guest(network)
  expect(await next.call("listenPath", ABSTRACT)).toBeGreaterThan(0)
  expect(await next.call("listenPath", "\0second")).toBeGreaterThan(0)
  expect(await readEnd(client, conn)).toBe(0)
  await owner.dispose()
  expect(owner.retained()).toBe(false)
  expect(tree.unbinds).toEqual([])
  expect(tree.attaches).toBe(0)
})
