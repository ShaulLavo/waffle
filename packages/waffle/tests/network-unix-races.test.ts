import { expect, test } from "bun:test"
import { createRuntimeNetwork } from "../browser/net/runtime.js"
import { createRing } from "../browser/net/ring.js"
import { VfsRuntimeClient, type VfsIdentity } from "../vfs/runtime-bridge.js"
import { createRuntime } from "../index.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { ERROR, READ_COUNT_BYTES } from "../browser/net/protocol.js"
import { EBADF, ECANCELED, ECONNREFUSED, EINVAL } from "../browser/net/unix-status.js"
import { NetHelper, NetNamespace } from "../browser/net/helper.js"

async function fixture() {
  const gate = Promise.withResolvers<void>()
  let targetGate = gate
  const nodes = new Map<string, number>()
  let targets = 0
  let binds = 0
  const owner = await createRuntimeNetwork(
    () => {},
    async () => ({
      root: 0,
      rootIno: 1,
      client: {
        async asyncCall(operation, args) {
          if (operation === "connectSocket") {
            targets++
            await targetGate.promise
            const ino = nodes.get(String(args[1]))
            return ino === undefined ? { error: 44 } : { ino }
          }
          if (operation === "bindSocketPath") {
            binds++
            await gate.promise
            const ino = nodes.size + 1
            nodes.set(String(args[1]), ino)
            return { binding: { node: ino, parent: 0, ino, parentIno: 1 }, name: args[1] }
          }
          if (operation === "unbindSocket") {
            nodes.delete(String(args[1]))
            return 0
          }
          throw Error(operation)
        },
        dispose() {},
      },
    }),
  )
  const helper = owner.network.createHelper({
    ring: createRing(),
    fetch: async () => {
      throw Error("No external requests")
    },
    pathScope: { filesystem: {} as VfsIdentity, directory: 0 },
  })
  function listen(id: number, path: string) {
    const reply = new SharedArrayBuffer(12)
    helper.handle({ type: "unix-listen", id, path, unlinkOnClose: true, reply })
    return new Int32Array(reply)
  }
  function connect(id: number, path: string, read = new SharedArrayBuffer(READ_COUNT_BYTES)) {
    const reply = new SharedArrayBuffer(12)
    helper.handle({ type: "unix-connect", id, path, read, reply })
    return new Int32Array(reply)
  }
  return {
    gate,
    nodes,
    owner,
    helper,
    listen,
    connect,
    targets: () => targets,
    binds: () => binds,
    gateTargets() {
      targetGate = Promise.withResolvers<void>()
      return targetGate
    },
  }
}

test("pending connect admissions have a finite bound before filesystem work", async () => {
  const f = await fixture()
  try {
    for (let id = 1; id <= 512; id++)
      f.helper.handle({
        type: "unix-connect",
        id,
        path: "/missing",
        read: new SharedArrayBuffer(READ_COUNT_BYTES),
        reply: new SharedArrayBuffer(12),
      })
    await Bun.sleep(5)
    console.log(JSON.stringify({ pendingTargetCalls: f.targets() }))
    expect(f.targets()).toBeLessThanOrEqual(128)
  } finally {
    f.gate.resolve()
    f.helper.dispose()
    await f.owner.dispose()
  }
})

test("close cancels an in-flight pathname listen", async () => {
  const f = await fixture()
  try {
    const reply = f.listen(1, "/late")
    await Bun.sleep(5)
    expect(f.binds()).toBe(1)
    f.helper.handle({ type: "close", id: 1 })
    f.gate.resolve()
    await Bun.sleep(5)
    console.log(
      JSON.stringify({ lateBindReply: Array.from(reply), nodeAfterClose: f.nodes.has("/late") }),
    )
    expect(f.nodes.has("/late")).toBe(false)
  } finally {
    f.gate.resolve()
    f.helper.dispose()
    await f.owner.dispose()
  }
})

test("a repeated listener handle cannot lose the first lease", async () => {
  const f = await fixture()
  try {
    const first = f.listen(1, "/first")
    const second = f.listen(1, "/second")
    f.gate.resolve()
    await Bun.sleep(5)
    f.helper.dispose()
    await f.owner.dispose()
    console.log(
      JSON.stringify({
        first: Array.from(first),
        second: Array.from(second),
        retained: f.owner.retained(),
        remaining: Array.from(f.nodes.keys()),
      }),
    )
    expect(f.nodes.size).toBe(0)
  } finally {
    f.gate.resolve()
    f.helper.dispose()
    await f.owner.dispose()
  }
})

test("real FS repeated listener handle leaves no stale socket after helper disposal", async () => {
  const runtime = createRuntime({
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
    filesystem: { storage: "memory" },
  })
  const identity = runtime.filesystem.createIdentity()
  const client = new VfsRuntimeClient(runtime.filesystem.connect(identity))
  const root = await runtime.filesystem.directoryHandle("/")
  client.preopen("/")
  const network = await runtime.network()
  const helper = network.createHelper({
    ring: createRing(),
    fetch: async () => {
      throw Error("No external requests")
    },
    pathScope: { filesystem: identity, directory: root.handle },
  })
  try {
    const statuses: number[][] = []
    for (const path of ["/first", "/second"]) {
      const reply = new SharedArrayBuffer(12)
      const cells = new Int32Array(reply)
      helper.handle({ type: "unix-listen", id: 1, path, unlinkOnClose: true, reply })
      while (!Atomics.load(cells, 0)) await Atomics.waitAsync(cells, 0, 0).value
      statuses.push(Array.from(cells))
    }
    // The handle already owns /first, so the second listen is refused and creates nothing.
    expect(statuses).toEqual([
      [1, 0, 0],
      [1, -1, 8],
    ])
    expect(await runtime.filesystem.lookup("/second")).toBeUndefined()
    helper.dispose()
    for (let at = 0; at < 30 && (await runtime.filesystem.lookup("/first")); at++)
      await Bun.sleep(2)
    const first = await runtime.filesystem.lookup("/first")
    const second = await runtime.filesystem.lookup("/second")
    console.log(
      JSON.stringify({ realFsAfterHelperClose: { first: first?.kind, second: second?.kind } }),
    )
    expect(first).toBeUndefined()
  } finally {
    helper.dispose()
    root.release()
    client.dispose()
    await runtime.dispose()
  }
})

async function replied(cells: Int32Array): Promise<number[]> {
  while (!Atomics.load(cells, 0)) await Atomics.waitAsync(cells, 0, 0).value
  return Array.from(cells)
}

test("admission is released exactly once on success, failure and cancellation", async () => {
  const f = await fixture()
  f.gate.resolve()
  try {
    expect(await replied(f.listen(1, "/s"))).toEqual([1, 0, 0])
    const gate = f.gateTargets()
    const waiting = Array.from({ length: 128 }, (_, i) => f.connect(100 + i, i % 2 ? "/s" : "/x"))
    expect(await replied(f.connect(999, "/s"))).toEqual([1, -1, 42])
    // Cancel half while they wait, then let all finish: none may release twice.
    for (let i = 0; i < 64; i++) f.helper.handle({ type: "close", id: 100 + i })
    gate.resolve()
    const replies = await Promise.all(waiting.map(replied))
    expect(replies.slice(0, 64).every((cells) => cells[2] === 11)).toBe(true)
    const second = f.gateTargets()
    const again = Array.from({ length: 128 }, (_, i) => f.connect(1000 + i, "/x"))
    expect(await replied(f.connect(2000, "/x"))).toEqual([1, -1, 42])
    second.resolve()
    await Promise.all(again.map(replied))
  } finally {
    f.helper.dispose()
    await f.owner.dispose()
  }
})

test("an invalid Unix read cell leaves the connection handle free", async () => {
  const f = await fixture()
  f.gate.resolve()
  try {
    expect(await replied(f.listen(1, "/s"))).toEqual([1, 0, 0])
    const short = new SharedArrayBuffer(READ_COUNT_BYTES - 1)
    expect(await replied(f.connect(2, "/s", short))).toEqual([1, ERROR, EINVAL])
    expect(await replied(f.connect(2, "/s"))).toEqual([1, 0, 0])
  } finally {
    f.helper.dispose()
    await f.owner.dispose()
  }
})

test("close during a delayed connect cancels it and allocates no stream", async () => {
  const f = await fixture()
  f.gate.resolve()
  try {
    expect(await replied(f.listen(1, "/s"))).toEqual([1, 0, 0])
    const gate = f.gateTargets()
    const pending = f.connect(7, "/s")
    await Bun.sleep(5)
    f.helper.handle({ type: "close", id: 7 })
    gate.resolve()
    expect(await replied(pending)).toEqual([1, -1, 11])
    // The id is free again and a fresh connect to the same listener works.
    expect(await replied(f.connect(7, "/s"))).toEqual([1, 0, 0])
  } finally {
    f.helper.dispose()
    await f.owner.dispose()
  }
})

test("runtime disposal racing a first path request's scope attach leaves nothing behind", async () => {
  const options = {
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
    filesystem: {
      storage: "memory" as const,
    },
  }
  for (const disposeHelperFirst of [true, false]) {
    const runtime = createRuntime(options)
    await runtime.filesystem.mkdirp("/run")
    const identity = runtime.filesystem.createIdentity()
    const client = new VfsRuntimeClient(runtime.filesystem.connect(identity))
    client.preopen("/")
    const root = await runtime.filesystem.directoryHandle("/")
    const network = await runtime.network()
    const helper = network.createHelper({
      ring: createRing(),
      fetch: async () => {
        throw Error("No external requests")
      },
      pathScope: { filesystem: identity, directory: root.handle },
    })
    const reply = new SharedArrayBuffer(12)
    // The attach message is in flight to the filesystem worker; no reply has arrived yet.
    helper.handle({ type: "unix-listen", id: 1, path: "/run/s", unlinkOnClose: true, reply })
    if (disposeHelperFirst) helper.dispose()
    root.release()
    client.dispose()
    const settled = await Promise.race([
      runtime.dispose().then(() => "disposed"),
      Bun.sleep(5000).then(() => "stuck"),
    ])
    expect(settled).toBe("disposed")
    const cells = new Int32Array(reply)
    while (!Atomics.load(cells, 0)) await Atomics.waitAsync(cells, 0, 0).value
    expect(Array.from(cells)).toEqual([1, -1, 11])
  }
  // The page guard was released: no retained scope, pin or cleanup debt kept the runtime.
  await createRuntime(options).dispose()
})

test("TCP requests cannot take a handle owned by a pending or live path resource", async () => {
  const f = await fixture()
  try {
    const pending = f.listen(1, "/first")
    const tcpOnPending = new SharedArrayBuffer(12)
    f.helper.handle({ type: "tcp-listen", id: 1, port: 0, host: "localhost", reply: tcpOnPending })
    expect(Atomics.load(new Int32Array(tcpOnPending), 1)).toBeLessThan(0)
    f.gate.resolve()
    expect(await replied(pending)).toEqual([1, 0, 0])
    const tcpOnListener = new SharedArrayBuffer(12)
    f.helper.handle({
      type: "tcp-connect",
      id: 1,
      port: 1,
      host: "localhost",
      reply: tcpOnListener,
    })
    expect(Atomics.load(new Int32Array(tcpOnListener), 1)).toBeLessThan(0)
    expect(await replied(f.connect(2, "/first"))).toEqual([1, 0, 0])
    const tcpOnSocket = new SharedArrayBuffer(12)
    f.helper.handle({ type: "tcp-listen", id: 2, port: 0, host: "localhost", reply: tcpOnSocket })
    expect(Atomics.load(new Int32Array(tcpOnSocket), 1)).toBeLessThan(0)
    f.helper.dispose()
    await f.owner.dispose()
    expect(f.owner.retained()).toBe(false)
    expect(Array.from(f.nodes.keys())).toEqual([])
  } finally {
    f.helper.dispose()
    await f.owner.dispose()
  }
})

test("abstract requests cannot reuse a claimed handle and never reach the path scope", async () => {
  const f = await fixture()
  try {
    expect(await replied(f.listen(1, "\0a"))).toEqual([1, 0, 0])
    expect(await replied(f.listen(1, "\0b"))).toEqual([1, ERROR, EBADF])
    expect(await replied(f.connect(1, "\0a"))).toEqual([1, ERROR, EBADF])
    expect(await replied(f.connect(2, "\0a"))).toEqual([1, 0, 0])
    expect(await replied(f.listen(2, "\0c"))).toEqual([1, ERROR, EBADF])
    const pending = f.listen(3, "/path")
    expect(await replied(f.listen(3, "\0d"))).toEqual([1, ERROR, EBADF])
    f.gate.resolve()
    expect(await replied(pending)).toEqual([1, 0, 0])
    expect(f.binds()).toBe(1)
    expect(f.targets()).toBe(0)
    // Unclaimed handles 4 and 5 still fail: the listener at 1 owns "\0a" until it closes.
    expect(await replied(f.listen(4, "\0a"))).toEqual([1, ERROR, 3])
    f.helper.dispose()
    await f.owner.dispose()
    expect(Array.from(f.nodes.keys())).toEqual([])
  } finally {
    f.gate.resolve()
    f.helper.dispose()
    await f.owner.dispose()
  }
})

test("an abstract request reaching a shut-down helper replies ECANCELED and binds nothing", async () => {
  const namespace = await NetNamespace.create()
  let ended = false
  const noFetch = async () => {
    throw Error("No external requests")
  }
  const owner = new NetHelper(createRing(), noFetch, {}, namespace, () => {
    if (ended) throw Error("Runtime ended")
  })
  const other = new NetHelper(createRing(), noFetch, {}, namespace)
  const request = (helper: NetHelper, id: number, type: "unix-listen" | "unix-connect") => {
    const reply = new SharedArrayBuffer(12)
    if (type === "unix-listen")
      helper.handle({ type, id, path: "\0gone", unlinkOnClose: true, reply })
    else
      helper.handle({
        type,
        id,
        path: "\0gone",
        read: new SharedArrayBuffer(READ_COUNT_BYTES),
        reply,
      })
    return replied(new Int32Array(reply))
  }
  try {
    ended = true
    expect(await request(owner, 1, "unix-listen")).toEqual([1, ERROR, ECANCELED])
    ended = false
    owner.dispose()
    expect(await request(owner, 2, "unix-listen")).toEqual([1, ERROR, ECANCELED])
    expect(await request(other, 1, "unix-connect")).toEqual([1, ERROR, ECONNREFUSED])
    expect(await request(other, 2, "unix-listen")).toEqual([1, 0, 0])
  } finally {
    owner.dispose()
    other.dispose()
    namespace.dispose()
  }
})

test("socket cleanup does not unlink a replacement at the same pathname", async () => {
  const filesystem = new SharedFilesystem({
    worker: new URL("../browser/fs-worker.ts", import.meta.url),
    storage: "memory",
  })
  try {
    const identity = filesystem.createIdentity()
    const guestClient = new VfsRuntimeClient(filesystem.connect(identity))
    const directory = await filesystem.directoryHandle("/")
    guestClient.preopen("/")
    const scope = await filesystem.attachSocketScope(identity, directory.handle)
    try {
      const first = await scope.client.asyncCall("bindSocketPath", [scope.root, "/socket", 1])
      if (!first || typeof first !== "object" || !("binding" in first)) throw Error("bind failed")
      await filesystem.remove("/socket")
      const second = await scope.client.asyncCall("bindSocketPath", [scope.root, "/socket", 2])
      if (!second || typeof second !== "object" || !("binding" in second))
        throw Error("rebind failed")
      const status = await scope.client.asyncCall("unbindSocket", [
        first.binding,
        "/socket",
        1,
        true,
      ])
      expect((await filesystem.lookup("/socket"))?.kind).toBe("socket")
      expect(status).toBe(44)
    } finally {
      scope.client.dispose()
      guestClient.dispose()
      directory.release()
    }
  } finally {
    await filesystem.dispose()
  }
})
