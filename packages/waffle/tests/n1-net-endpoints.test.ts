import { expect, test } from "bun:test"
import {
  KernelSocketEndpoint,
  KernelSocketTable,
  NetDomain,
  NetProtocol,
  NetShutdownHow,
  NetType,
  SOCKET_RECEIVE_WINDOW,
} from "../browser/net/endpoints.js"
import { NetHelper } from "../browser/net/helper.js"
import { SOCKET_DROP_SEQUENCE_BYTES } from "../browser/net/socket-drop-fence.js"
import { BACKLOG_FULL, NetNamespace, TCP_INVALID, TCP_REFUSED } from "../browser/net/namespace.js"
import { ConnectOutcome } from "../browser/net/net-constants.js"
import type { NetConnect } from "../browser/net/outbound.js"
import { Kind, READ_COUNT_BYTES } from "../browser/net/protocol.js"
import { createRing, RingReader } from "../browser/net/ring.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import {
  EADDRINUSE,
  EADDRNOTAVAIL,
  ECONNREFUSED,
  EINVAL,
  ENETUNREACH,
  ENOPROTOOPT,
  EPIPE,
} from "../core/control/errno.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import {
  CanonicalOfd,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_WRITE,
  FsContextTable,
  pinSharedSlot,
  readSharedSlot,
  unpinSharedSlot,
} from "../vfs/kernel/index.js"
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { SocketScopeRegistry } from "../vfs/worker/socket-scopes.js"

// A loopback connect the namespace refused: an attempt that already failed, as Linux's connect
// returns before the reset to its SYN arrives.
const REFUSED_ATTEMPT = {
  kind: ConnectOutcome.Pending,
  attempt: { outcome: { kind: ConnectOutcome.Failed, errno: ECONNREFUSED } },
}

const enc = new TextEncoder()
const dec = new TextDecoder()

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function withSocketTable(
  run: (table: KernelSocketTable, ns: NetNamespace) => Promise<void> | void,
): Promise<void> {
  const ns = await NetNamespace.create()
  const table = new KernelSocketTable(ns)
  try {
    await run(table, ns)
  } finally {
    table.dispose()
    ns.dispose()
  }
}

async function withSharedFsAndSockets(
  run: (sharedFs: SharedFilesystem, table: KernelSocketTable, ns: NetNamespace) => Promise<void>,
): Promise<void> {
  const sharedFs = new SharedFilesystem({ storage: "memory" })
  const ns = await NetNamespace.create()
  const table = new KernelSocketTable(ns)
  try {
    await sharedFs.ready()
    await run(sharedFs, table, ns)
  } finally {
    table.dispose()
    ns.dispose()
    await sharedFs.dispose()
  }
}

function mustEndpoint(
  res: KernelSocketEndpoint | { readonly error: number },
): KernelSocketEndpoint {
  if (!(res instanceof KernelSocketEndpoint)) {
    throw new Error(`Expected endpoint, got errno ${res.error}`)
  }
  return res
}

test("TCP bind/listen generation reuse, IPV6_V6ONLY, immutable peek snapshot, and >1 MiB flow control", async () => {
  await withSocketTable(async (table, ns) => {
    // 1. Bound-but-unlistening TCP socket reserves port without publishing generation.
    const server = mustEndpoint(
      table.createSocket(NetDomain.INET6, NetType.STREAM, NetProtocol.TCP),
    )
    expect(table.bindTcp(server, { domain: 2, address: "::", port: 0, scopeId: 0 })).toBe(0)
    expect(server.localAddr?.domain).toBe(2)
    const port = server.localAddr?.domain === 2 ? server.localAddr.port : 0
    expect(port).toBeGreaterThan(0)
    expect(ns.has(port)).toBe(false)

    // Duplicate bind fails EADDRINUSE; setV6Only after bind fails EINVAL.
    const dupBind = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    expect(table.bindTcp(dupBind, { domain: 1, address: "127.0.0.1", port })).toBe(EADDRINUSE)
    expect(server.setV6Only(true)).toBe(EINVAL)
    expect(dupBind.setV6Only(true)).toBe(ENOPROTOOPT)

    // Connect before listen() is refused without allocating a pair.
    const earlyClient = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    expect(table.connectTcp(earlyClient, { domain: 1, address: "127.0.0.1", port })).toEqual(
      REFUSED_ATTEMPT,
    )

    // listen() commits generation; dual-stack (v6only=false default) accepts both IPv4 and IPv6.
    expect(table.listen(server, 4)).toBe(0)
    expect(ns.has(port)).toBe(true)

    const v4Client = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    expect(table.connectTcp(v4Client, { domain: 1, address: "127.0.0.1", port })).toEqual({
      kind: "connected",
    })
    const acceptedV4 = server.claimNextAccept(1)!
    expect(acceptedV4).toBeDefined()
    expect(server.commitClaimedAccept(1)).toBe(true)

    // Send data, capture immutable peek snapshot, consume concurrently: snapshot stays intact!
    expect(v4Client.writeBytes(enc.encode("hello-world"))).toEqual({ kind: "sent", count: 11 })
    const peekSnap = acceptedV4.peekBytes(11)
    expect(dec.decode(peekSnap)).toBe("hello-world")
    expect(acceptedV4.queuedBytes).toBe(11)
    const consumedPart = acceptedV4.consumeBytes(5)
    expect(dec.decode(consumedPart)).toBe("hello")
    expect(dec.decode(peekSnap)).toBe("hello-world")
    expect(dec.decode(acceptedV4.consumeBytes(6))).toBe("-world")

    // >1 MiB streaming proves consumeBytes releases transport credit cleanly.
    const totalBytes = SOCKET_RECEIVE_WINDOW + 128 * 1024
    const chunk = new Uint8Array(64 * 1024).fill(0x5a)
    let sentTotal = 0
    let recvTotal = 0
    while (recvTotal < totalBytes) {
      if (sentTotal < totalBytes) {
        const toSend = chunk.subarray(0, Math.min(chunk.byteLength, totalBytes - sentTotal))
        const res = v4Client.writeBytes(toSend)
        if (res.kind === "sent") sentTotal += res.count
      }
      if (acceptedV4.queuedBytes > 0) {
        recvTotal += acceptedV4.consumeBytes(64 * 1024).byteLength
      }
    }
    expect(sentTotal).toBe(totalBytes)
    expect(recvTotal).toBe(totalBytes)

    // shutdown(WR) sends EOF; further writes return EPIPE.
    expect(v4Client.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(acceptedV4.peerEnded).toBe(true)
    expect(v4Client.writeBytes(enc.encode("x"))).toEqual({ kind: "error", errno: EPIPE })

    // Buffer clamps & sticky SO_ERROR.
    v4Client.setBufferSize("rcv", 128)
    expect(v4Client.rcvBuf).toBe(4096)
    v4Client.setBufferSize("snd", SOCKET_RECEIVE_WINDOW * 4)
    expect(v4Client.sndBuf).toBe(SOCKET_RECEIVE_WINDOW)
    v4Client.setSoError(ECONNREFUSED)
    expect(v4Client.takeSoError()).toBe(ECONNREFUSED)
    expect(v4Client.takeSoError()).toBe(0)

    // 2. IPV6_V6ONLY = 1 rejects IPv4 and compressed/expanded IPv4-mapped IPv6 connects (POSIX & NetHelper).
    const v6Only = mustEndpoint(table.createSocket(NetDomain.INET6, NetType.STREAM, 0))
    expect(v6Only.setV6Only(true)).toBe(0)
    expect(table.bindTcp(v6Only, { domain: 2, address: "::", port: 0, scopeId: 0 })).toBe(0)
    const v6Port = v6Only.localAddr?.domain === 2 ? v6Only.localAddr.port : 0
    expect(table.listen(v6Only, 4)).toBe(0)

    const v4Blocked = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    expect(table.connectTcp(v4Blocked, { domain: 1, address: "127.0.0.1", port: v6Port })).toEqual(
      REFUSED_ATTEMPT,
    )
    for (const mapped of [
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:7f00:1",
      "0000:0000:0000:0000:0000:ffff:127.0.0.1",
    ]) {
      const blocked = mustEndpoint(table.createSocket(NetDomain.INET6, NetType.STREAM, 0))
      expect(
        table.connectTcp(blocked, { domain: 2, address: mapped, port: v6Port, scopeId: 0 }),
      ).toEqual(REFUSED_ATTEMPT)
      expect(ns.connect(v6Port, { data() {}, end() {} }, mapped)).toBe(TCP_REFUSED)
    }

    const v6Ok = mustEndpoint(table.createSocket(NetDomain.INET6, NetType.STREAM, 0))
    expect(table.connectTcp(v6Ok, { domain: 2, address: "::1", port: v6Port, scopeId: 0 })).toEqual(
      { kind: "connected" },
    )

    // IPV6_V6ONLY = 1 on the connecting CLIENT rejects compressed & expanded IPv4-mapped destinations
    // with ENETUNREACH before either loopback or outbound routing, while allowing ::1.
    const v4Listener = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    expect(table.bindTcp(v4Listener, { domain: 1, address: "127.0.0.1", port: 0 })).toBe(0)
    const v4Port = v4Listener.localAddr?.domain === 1 ? v4Listener.localAddr.port : 0
    expect(table.listen(v4Listener, 4)).toBe(0)
    let outboundCalls = 0
    const spyConnect: NetConnect = async () => {
      outboundCalls++
      throw new Error("should not be called")
    }
    const v6OnlyClient = mustEndpoint(table.createSocket(NetDomain.INET6, NetType.STREAM, 0))
    expect(v6OnlyClient.setV6Only(true)).toBe(0)
    for (const mapped of ["::ffff:127.0.0.1", "0:0:0:0:0:ffff:7f00:1"]) {
      expect(
        table.connectTcp(v6OnlyClient, { domain: 2, address: mapped, port: v4Port, scopeId: 0 }),
      ).toEqual({ kind: "error", errno: ENETUNREACH })
    }
    for (const extMapped of ["::ffff:93.184.216.34", "0:0:0:0:0:ffff:5db8:d822"]) {
      expect(
        table.connectTcp(
          v6OnlyClient,
          { domain: 2, address: extMapped, port: 443, scopeId: 0 },
          { connect: spyConnect },
        ),
      ).toEqual({ kind: "error", errno: ENETUNREACH })
    }
    expect(outboundCalls).toBe(0)
    expect(
      table.connectTcp(v6OnlyClient, { domain: 2, address: "::1", port: v6Port, scopeId: 0 }),
    ).toEqual({ kind: "connected" })

    // Dual-stack `::` (IPV6_V6ONLY = 0) accepts expanded IPv4-mapped IPv6 connects.
    const v6Dual = mustEndpoint(table.createSocket(NetDomain.INET6, NetType.STREAM, 0))
    expect(table.bindTcp(v6Dual, { domain: 2, address: "::", port: 0, scopeId: 0 })).toBe(0)
    const dualPort = v6Dual.localAddr?.domain === 2 ? v6Dual.localAddr.port : 0
    expect(table.listen(v6Dual, 4)).toBe(0)
    const mappedDual = mustEndpoint(table.createSocket(NetDomain.INET6, NetType.STREAM, 0))
    expect(
      table.connectTcp(mappedDual, {
        domain: 2,
        address: "0:0:0:0:0:ffff:7f00:1",
        port: dualPort,
        scopeId: 0,
      }),
    ).toEqual({ kind: "connected" })
  })
})

test("lossless EMFILE & claim-to-publication cancel preserve exact peer; shared backlog=1 across POSIX and NetHelper", async () => {
  await withSocketTable((table, ns) => {
    // 1. AF_UNIX abstract listener with backlog = 1.
    const listener = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
    expect(table.bindUnixAbstract(listener, "\0n1-backlog-one")).toBe(0)
    // Connect before listen() -> ECONNREFUSED.
    const early = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
    expect(table.connectUnixAbstract(early, "\0n1-backlog-one")).toEqual({
      kind: "error",
      errno: ECONNREFUSED,
    })

    expect(table.listen(listener, 1)).toBe(0)
    const c1 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
    expect(table.connectUnixAbstract(c1, "\0n1-backlog-one")).toEqual({ kind: "connected" })
    expect(c1.writeBytes(enc.encode("peer-one-bytes"))).toEqual({ kind: "sent", count: 14 })
    expect(listener.pendingCount()).toBe(1)

    // 2nd POSIX connect AND NetHelper-level namespace.connectAbstract both observe BACKLOG_FULL!
    const c2 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
    const res2 = table.connectUnixAbstract(c2, "\0n1-backlog-one")
    expect(res2.kind).toBe("backlog-full")
    expect(
      ns.connectAbstract("\0n1-backlog-one", {
        data() {},
        end() {},
      }),
    ).toBe(BACKLOG_FULL)

    // Claim peer 1 in place: pendingCount() stays 1 so backlog is STILL enforced during claim window!
    const claimed1 = listener.claimNextAccept(101)!
    expect(claimed1).toBeDefined()
    expect(listener.pendingCount()).toBe(1)
    expect(listener.claimNextAccept(102)).toBeUndefined()
    expect(table.connectUnixAbstract(c2, "\0n1-backlog-one").kind).toBe("backlog-full")

    // Simulate EMFILE / cancellation before commitSocketSlot: release puts EXACT same peer back!
    expect(listener.releaseClaimedAccept(101)).toBe(true)
    expect(listener.pendingCount()).toBe(1)

    const claimed2 = listener.claimNextAccept(103)!
    expect(claimed2).toBe(claimed1)
    expect(listener.commitClaimedAccept(103)).toBe(true)
    expect(listener.pendingCount()).toBe(0)
    expect(dec.decode(claimed2.consumeBytes(64))).toBe("peer-one-bytes")

    // Now backlog has space: c2 connects cleanly!
    expect(table.connectUnixAbstract(c2, "\0n1-backlog-one")).toEqual({ kind: "connected" })

    // 2. TCP listener with backlog = 1 enforced identically across POSIX & NetNamespace.connect.
    const tcpServer = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    expect(table.bindTcp(tcpServer, { domain: 1, address: "127.0.0.1", port: 0 })).toBe(0)
    const tcpPort = tcpServer.localAddr?.domain === 1 ? tcpServer.localAddr.port : 0
    expect(table.listen(tcpServer, 1)).toBe(0)

    const tc1 = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    expect(table.connectTcp(tc1, { domain: 1, address: "127.0.0.1", port: tcpPort })).toEqual({
      kind: "connected",
    })
    expect(
      ns.connect(
        tcpPort,
        {
          data() {},
          end() {},
        },
        "127.0.0.1",
      ),
    ).toBe(BACKLOG_FULL)

    // Claim-vs-listener-close race: unclaimed peer closes immediately, claimed peer survives until
    // commit or destroys cleanly on rollback.
    const claimedTcp = tcpServer.claimNextAccept(201)!
    expect(claimedTcp).toBeDefined()
    table.onLastFdClosed(tcpServer.id)
    expect(claimedTcp.destroyed).toBe(false)
    expect(tcpServer.releaseClaimedAccept(201)).toBe(true)
    expect(claimedTcp.destroyed).toBe(true)
    expect(table.get(claimedTcp.id)).toBeUndefined()
  })
})

test("AF_UNIX backlog waiters: commit wake, re-listen increase/decrease, listener close, and connecting close", async () => {
  await withSocketTable((table) => {
    const listener = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
    expect(table.bindUnixAbstract(listener, "\0n1-waiters")).toBe(0)
    expect(table.listen(listener, 1)).toBe(0)

    // Fill backlog = 1.
    const c1 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
    expect(table.connectUnixAbstract(c1, "\0n1-waiters")).toEqual({ kind: "connected" })

    // Park c2, c3, c4 on the shared PathListener backlog queue.
    const c2 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
    const c3 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
    const c4 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
    const full = table.connectUnixAbstract(c2, "\0n1-waiters")
    if (full.kind !== "backlog-full") throw new Error("expected backlog-full")
    const wakes: string[] = []
    c2.parkOnBacklogListener(full.listener, (reason) => wakes.push(`c2:${reason}`))
    c3.parkOnBacklogListener(full.listener, (reason) => wakes.push(`c3:${reason}`))
    c4.parkOnBacklogListener(full.listener, (reason) => wakes.push(`c4:${reason}`))
    expect(listener.backlogWaiterCount()).toBe(3)

    // Closing c2 while parked cancels waitingOnListener -> wakes c2 with ebadf & removes from listener!
    table.onLastFdClosed(c2.id)
    expect(wakes).toEqual(["c2:ebadf"])
    expect(c2.waitingOnListenerCount()).toBe(0)
    expect(listener.backlogWaiterCount()).toBe(2)

    // Increasing backlog from 1 to 2 wakes exactly 1 eligible waiter (c3)!
    expect(table.listen(listener, 2)).toBe(0)
    expect(wakes).toEqual(["c2:ebadf", "c3:space"])
    expect(c3.waitingOnListenerCount()).toBe(0)
    expect(listener.backlogWaiterCount()).toBe(1)
    expect(table.connectUnixAbstract(c3, "\0n1-waiters")).toEqual({ kind: "connected" })
    expect(listener.pendingCount()).toBe(2)

    // Decreasing backlog from 2 to 1 while 2 are pending keeps c4 parked until pending drops < 1!
    expect(table.listen(listener, 1)).toBe(0)
    expect(wakes).toEqual(["c2:ebadf", "c3:space"])
    expect(listener.claimNextAccept(1)).toBeDefined()
    expect(listener.commitClaimedAccept(1)).toBe(true)
    expect(listener.pendingCount()).toBe(1)
    expect(wakes).toEqual(["c2:ebadf", "c3:space"])

    // Accepting the 2nd pending drops pending to 0 < 1 -> wakes c4 with "space"!
    expect(listener.claimNextAccept(2)).toBeDefined()
    expect(listener.commitClaimedAccept(2)).toBe(true)
    expect(wakes).toEqual(["c2:ebadf", "c3:space", "c4:space"])
    expect(c4.waitingOnListenerCount()).toBe(0)
    expect(listener.backlogWaiterCount()).toBe(0)

    // Park a new waiter and close listener -> wakes with "closed"!
    const c5 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
    expect(table.connectUnixAbstract(c4, "\0n1-waiters")).toEqual({ kind: "connected" })
    const full2 = table.connectUnixAbstract(c5, "\0n1-waiters")
    if (full2.kind !== "backlog-full") throw new Error("expected backlog-full")
    c5.parkOnBacklogListener(full2.listener, (reason) => wakes.push(`c5:${reason}`))
    table.onLastFdClosed(listener.id)
    expect(wakes).toEqual(["c2:ebadf", "c3:space", "c4:space", "c5:closed"])
    expect(c5.waitingOnListenerCount()).toBe(0)
    expect(listener.backlogWaiterCount()).toBe(0)
  })
})

test("I1: SharedFilesystem lastFdClosed wakes listener immediately while pin defers onLastRef", async () => {
  await withSharedFsAndSockets(async (sharedFs, table, ns) => {
    const unsubClosed = sharedFs
      .socketKernelBridge()
      .onSocketLastFdClosed((endpointId) => table.onLastFdClosed(endpointId))
    const unsubRef = sharedFs
      .socketKernelBridge()
      .onSocketLastRefDrop((endpointId) => table.onLastRef(endpointId))
    const identity = sharedFs.createIdentity()
    const conn = sharedFs.connect(identity)
    const fs = new VfsRuntimeClient(conn)
    const slotCells = new Int32Array(identity.slotTable)
    const pagePinSab = new SharedArrayBuffer(4096)
    const pagePinCells = new Int32Array(pagePinSab)
    await sharedFs.host.registerPinTable(
      1,
      pagePinSab,
      new SharedArrayBuffer(SOCKET_DROP_SEQUENCE_BYTES),
    )

    try {
      const listener = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
      expect(table.bindTcp(listener, { domain: 1, address: "127.0.0.1", port: 0 })).toBe(0)
      const port = listener.localAddr?.domain === 1 ? listener.localAddr.port : 0
      expect(table.listen(listener, 2)).toBe(0)
      expect(ns.has(port)).toBe(true)

      const ctx = await sharedFs.host.getProcessContext(identity.contextKey)
      const [installed] = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: listener.id,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: FD_RIGHT_READ | FD_RIGHT_WRITE | FD_RIGHT_POLL,
          },
        ],
      })

      let wakeCount = 0
      listener.onStateChange(() => {
        wakeCount++
      })

      // Hold an active operation pin on the listener's OFD in pagePinWords.
      const snap = readSharedSlot(slotCells, installed!.fd)!
      const pinned = pinSharedSlot(
        slotCells,
        installed!.fd,
        pagePinCells,
        0,
        undefined,
        0,
        undefined,
        installed!.slotIncarnation,
      )
      expect(pinned?.descId).toBe(snap.descId)

      // Close the last fd while pin is still held:
      // onLastFdClosed must fire IMMEDIATELY (waking listener & freeing port), while onLastRef waits!
      const closePromise = fs.client.closeFd(installed!.fd, installed!.slotIncarnation)
      await waitUntil(() => listener.fdsClosed)
      expect(wakeCount).toBeGreaterThanOrEqual(1)
      expect(ns.has(port)).toBe(false)
      expect(listener.destroyed).toBe(false)
      expect(table.get(listener.id)).toBe(listener)

      // Release pin: close finishes and onLastRef destroys and removes the endpoint!
      unpinSharedSlot(pagePinCells, 0)
      await closePromise
      await waitUntil(() => listener.destroyed)
      expect(table.get(listener.id)).toBeUndefined()
    } finally {
      unsubClosed()
      unsubRef()
      await sharedFs.host.unregisterPinTable(1)
      fs.close()
      await sharedFs.reapProcess(identity)
    }
  })
})

test("Mount-disambiguated SocketKey, POSIX bind/commit/rollback/connect, cwd, symlinks, and scope interop", async () => {
  await withSharedFsAndSockets(async (sharedFs, table, ns) => {
    // Mount two distinct tmpfs volumes under /mnt/a and /mnt/b (both allocate matching low inos!).
    await sharedFs.mounts.mount({ at: "/mnt/a", type: "tmpfs", createMountPoint: true })
    await sharedFs.mounts.mount({ at: "/mnt/b", type: "tmpfs", createMountPoint: true })

    const identity = sharedFs.createIdentity()
    const conn = sharedFs.connect(identity)
    const fs = new VfsRuntimeClient(conn)

    try {
      // Open root `/` preopen fd so this process is rooted!
      const rootHandle = fs.preopen("/")
      expect(typeof rootHandle).toBe("number")
      if (typeof rootHandle !== "number") throw new Error("preopen failed")
      const ctx = await sharedFs.host.getProcessContext(identity.contextKey)

      // Bind POSIX sockets at /mnt/a/app.sock and /mnt/b/app.sock: identical ino, distinct mountKeys!
      expect(ns.reservePathListener()).toBe(true)
      const boundA = await sharedFs.host.bindProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "/mnt/a/app.sock",
      })
      const serverA = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
      expect(table.bindUnixPath(serverA, boundA, "/mnt/a/app.sock")).toBe(0)
      await sharedFs.host.commitSocketPath(boundA.rollbackId)
      expect(table.listen(serverA, 4)).toBe(0)

      expect(ns.reservePathListener()).toBe(true)
      const boundB = await sharedFs.host.bindProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "/mnt/b/app.sock",
      })
      expect(boundA.mountKey).not.toBe(boundB.mountKey)
      expect(boundA.rootIno).toBe(boundB.rootIno)
      const serverB = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
      expect(table.bindUnixPath(serverB, boundB, "/mnt/b/app.sock")).toBe(0)
      await sharedFs.host.commitSocketPath(boundB.rollbackId)
      expect(table.listen(serverB, 4)).toBe(0)

      // Connect to /mnt/a/app.sock and /mnt/b/app.sock reach distinct servers (zero collision!).
      const keyA = await sharedFs.host.connectProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "/mnt/a/app.sock",
      })
      const keyB = await sharedFs.host.connectProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "/mnt/b/app.sock",
      })
      expect(keyA).toEqual({
        rootIno: boundA.rootIno,
        mountKey: boundA.mountKey,
        ino: boundA.ino,
      })
      expect(keyB).toEqual({
        rootIno: boundB.rootIno,
        mountKey: boundB.mountKey,
        ino: boundB.ino,
      })

      const clientA = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
      expect(table.connectUnixPath(clientA, keyA, "/mnt/a/app.sock")).toEqual({
        kind: "connected",
      })
      expect(serverA.pendingCount()).toBe(1)
      expect(serverB.pendingCount()).toBe(0)

      // Cross-interop: SocketScopeRegistry opened on `/` resolves the EXACT SAME SocketKey!
      const dirLease = await sharedFs.host.openDirHandle("/")
      const scope = await sharedFs.attachSocketScope(identity, dirLease.handle)
      try {
        const scopeResolved = (await scope.client.asyncCall("connectSocket", [
          scope.root,
          "/mnt/b/app.sock",
        ])) as { readonly mountKey: number; readonly ino: number }
        expect({
          rootIno: scope.rootIno,
          mountKey: scopeResolved.mountKey,
          ino: scopeResolved.ino,
        }).toEqual(keyB)
        const scopeClient = ns.connectPath(
          { rootIno: scope.rootIno, mountKey: scopeResolved.mountKey, ino: scopeResolved.ino },
          { data() {}, end() {} },
        )
        expect(typeof scopeClient).toBe("object")
        expect(serverB.pendingCount()).toBe(1)
        if (typeof scopeClient === "object") scopeClient.close()
      } finally {
        scope.client.dispose()
        await sharedFs.host.closeDirHandle(dirLease.handle)
      }

      // Relative path resolution via live kernel cwd + symlink following on connect!
      fs.client.chdirSync("/mnt/a")
      await sharedFs.host.symlink("/mnt/a/app.sock", "/mnt/a/link.sock")
      const keyViaLink = await sharedFs.host.connectProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "link.sock",
      })
      expect(keyViaLink).toEqual(keyA)

      // As on Linux, an existing path is EADDRINUSE with or without a trailing slash, a trailing
      // slash on a missing name is ENOENT, and a non-socket refuses connect with ECONNREFUSED.
      const bindErrno = async (path: string) => {
        try {
          await sharedFs.host.bindProcessSocketPath({
            contextKey: ctx.contextKey,
            contextIncarnation: ctx.contextIncarnation,
            path,
          })
        } catch (err) {
          return (err as VfsErrnoError).errno
        }
        return undefined
      }
      expect(await bindErrno("/mnt/a/bad/")).toBe(Errno.ENOENT)
      expect(await bindErrno("/mnt/a/app.sock")).toBe(Errno.EADDRINUSE)
      expect(await bindErrno("/mnt/a/app.sock/")).toBe(Errno.EADDRINUSE)

      await sharedFs.writeFile("/mnt/a/regular.txt", enc.encode("hi"))
      let notSockErr: unknown
      try {
        await sharedFs.host.connectProcessSocketPath({
          contextKey: ctx.contextKey,
          contextIncarnation: ctx.contextIncarnation,
          path: "/mnt/a/regular.txt",
        })
      } catch (err) {
        notSockErr = err
      }
      expect((notSockErr as VfsErrnoError).errno).toBe(Errno.ECONNREFUSED)

      // Identity-checked rollback unlinks created node, and refuses to unlink a replacement.
      const rb1 = await sharedFs.host.bindProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "/mnt/a/rb1.sock",
      })
      expect(await sharedFs.stat("/mnt/a/rb1.sock")).toBeDefined()
      await sharedFs.host.rollbackSocketPath(rb1.rollbackId)
      expect(await sharedFs.stat("/mnt/a/rb1.sock").catch(() => undefined)).toBeUndefined()

      const rb2 = await sharedFs.host.bindProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "/mnt/a/rb2.sock",
      })
      await sharedFs.host.unlink("/mnt/a/rb2.sock")
      await sharedFs.writeFile("/mnt/a/rb2.sock", enc.encode("replacement"))
      await sharedFs.host.rollbackSocketPath(rb2.rollbackId)
      expect(dec.decode(await sharedFs.host.readFile("/mnt/a/rb2.sock"))).toBe("replacement")

      // Unrooted process (after closing `/` preopen) is refused EPERM!
      fs.release(rootHandle)
      let unrootedErr: unknown
      try {
        await sharedFs.host.connectProcessSocketPath({
          contextKey: ctx.contextKey,
          contextIncarnation: ctx.contextIncarnation,
          path: "/mnt/a/app.sock",
        })
      } catch (err) {
        unrootedErr = err
      }
      expect((unrootedErr as VfsErrnoError).errno).toBe(Errno.EPERM)
    } finally {
      fs.close()
      await sharedFs.reapProcess(identity)
    }
  })
})

test("OutboundSocket over OutboundSink: ENETUNREACH without connector, stream I/O, and SO_ERROR on failure", async () => {
  await withSocketTable(async (table) => {
    const epNoNet = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    expect(table.connectTcp(epNoNet, { domain: 1, address: "93.184.216.34", port: 80 })).toEqual({
      kind: "error",
      errno: ENETUNREACH,
    })

    // Working outbound connector backed by Web Streams.
    const writtenChunks: string[] = []
    const echoConnect: NetConnect = async (target) => {
      let push!: (chunk: Uint8Array) => void
      let finish!: () => void
      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          push = (bytes) => controller.enqueue(bytes)
          finish = () => controller.close()
        },
      })
      const writable = new WritableStream<Uint8Array>({
        write(chunk) {
          const text = dec.decode(chunk)
          writtenChunks.push(text)
          push(enc.encode(`echo:${text}`))
        },
        close() {
          finish()
        },
      })
      return {
        remote: { address: target.host, family: "IPv4", port: target.port },
        readable,
        writable,
      }
    }

    // First connect notification must already be writable and accept an immediate write!
    const ep = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    let firstWritable: boolean | undefined
    let firstWriteResult: ReturnType<KernelSocketEndpoint["writeBytes"]> | undefined
    const unsub = ep.onStateChange(() => {
      if (ep.state !== "connected" || firstWriteResult !== undefined) return
      firstWritable = ep.readiness().writable
      firstWriteResult = ep.writeBytes(enc.encode("ping"))
    })
    try {
      const pending = table.connectTcp(
        ep,
        { domain: 1, address: "93.184.216.34", port: 443 },
        { connect: echoConnect },
      )
      expect(pending.kind).toBe("pending")
      await waitUntil(() => ep.state === "connected")
    } finally {
      unsub()
    }
    expect(ep.peerAddr).toEqual({ domain: 1, address: "93.184.216.34", port: 443 })
    expect(firstWritable).toBe(true)
    expect(firstWriteResult).toEqual({ kind: "sent", count: 4 })
    await waitUntil(() => ep.queuedBytes >= 9)
    expect(dec.decode(ep.consumeBytes(64))).toBe("echo:ping")
    expect(ep.shutdown(NetShutdownHow.WR)).toBe(0)
    await waitUntil(() => ep.peerEnded)
    expect(writtenChunks).toEqual(["ping"])

    // Failing outbound connector sets sticky SO_ERROR and resets state.
    const failConnect: NetConnect = async () => {
      const err = new Error("refused") as Error & { code: string }
      err.code = "ECONNREFUSED"
      throw err
    }
    const epFail = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    const pendingFail = table.connectTcp(
      epFail,
      { domain: 1, address: "93.184.216.34", port: 81 },
      { connect: failConnect },
    )
    expect(pendingFail.kind).toBe("pending")
    await waitUntil(() => epFail.state === "unbound")
    expect(epFail.takeSoError()).toBe(ECONNREFUSED)
    expect(epFail.takeSoError()).toBe(0)
  })
})

test("bound TCP sockets reserve one port on loopback connect and reject unhonorable bound outbound connects", async () => {
  await withSocketTable((table) => {
    const server = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    // Bind server on an explicit non-ephemeral port so 49152 stays untouched.
    expect(table.bindTcp(server, { domain: 1, address: "127.0.0.1", port: 49002 })).toBe(0)
    expect(table.listen(server, 4)).toBe(0)

    // 1. Loopback: bind explicit port 49001, fail connect -> still bound & reserved; connect -> both peers see 49001
    //    AND VirtualNet does NOT allocate a second ephemeral port (49152 stays bindable!).
    const boundPort = 49001
    const client = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    expect(table.bindTcp(client, { domain: 1, address: "127.0.0.1", port: boundPort })).toBe(0)
    expect(table.connectTcp(client, { domain: 1, address: "127.0.0.1", port: 49999 })).toEqual(
      REFUSED_ATTEMPT,
    )
    // A blocking connect takes the refusal back, leaving the socket ready for the next connect.
    expect(client.disconnectFailedConnect()).toBe(ECONNREFUSED)
    expect(client.state).toBe("bound")
    expect(client.localAddr).toEqual({ domain: 1, address: "127.0.0.1", port: boundPort })
    const contender = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    expect(table.bindTcp(contender, { domain: 1, address: "127.0.0.1", port: boundPort })).toBe(
      EADDRINUSE,
    )

    expect(table.connectTcp(client, { domain: 1, address: "127.0.0.1", port: 49002 })).toEqual({
      kind: "connected",
    })
    expect(client.localAddr).toEqual({ domain: 1, address: "127.0.0.1", port: boundPort })
    expect(client.peerAddr).toEqual({ domain: 1, address: "127.0.0.1", port: 49002 })
    const accepted = server.claimNextAccept(1)!
    expect(accepted.peerAddr).toEqual({ domain: 1, address: "127.0.0.1", port: boundPort })
    expect(server.commitClaimedAccept(1)).toBe(true)
    expect(table.bindTcp(contender, { domain: 1, address: "127.0.0.1", port: boundPort })).toBe(
      EADDRINUSE,
    )

    // First ephemeral port 49152 must still be free (no hidden second port allocation)!
    const unrelated = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
    expect(table.bindTcp(unrelated, { domain: 1, address: "127.0.0.1", port: 49152 })).toBe(0)

    // Data flows cleanly over the bound-source loopback pair and closing frees 49001.
    expect(client.writeBytes(enc.encode("bound-ok"))).toEqual({ kind: "sent", count: 8 })
    expect(dec.decode(accepted.consumeBytes(32))).toBe("bound-ok")
    table.onLastFdClosed(client.id)
    expect(table.bindTcp(contender, { domain: 1, address: "127.0.0.1", port: boundPort })).toBe(0)

    // 2. Outbound: bound sockets (loopback-bound or wildcard-bound) cannot be honored by NetConnect -> EADDRNOTAVAIL,
    //    never invoking the connector and keeping the socket bound until close.
    let connectorCalls = 0
    const spyConnect: NetConnect = async (target) => {
      connectorCalls++
      return {
        remote: { address: target.host, family: "IPv4", port: target.port },
        readable: new ReadableStream<Uint8Array>({ start() {} }),
        writable: new WritableStream<Uint8Array>({ write() {} }),
      }
    }
    for (const [address, outPort] of [
      ["127.0.0.1", 49157],
      ["0.0.0.0", 49158],
    ] as const) {
      const outClient = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
      expect(table.bindTcp(outClient, { domain: 1, address, port: outPort })).toBe(0)
      expect(
        table.connectTcp(
          outClient,
          { domain: 1, address: "93.184.216.34", port: 443 },
          { connect: spyConnect },
        ),
      ).toEqual({ kind: "error", errno: EADDRNOTAVAIL })
      expect(outClient.state).toBe("bound")
      expect(outClient.localAddr).toEqual({ domain: 1, address, port: outPort })
      const outContender = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0))
      expect(table.bindTcp(outContender, { domain: 1, address, port: outPort })).toBe(EADDRINUSE)
      table.onLastFdClosed(outClient.id)
      expect(table.bindTcp(outContender, { domain: 1, address, port: outPort })).toBe(0)
    }
    expect(connectorCalls).toBe(0)
  })
})

function registerAccept(helper: NetHelper, listener: number, id: number, bytes: number) {
  const reply = new SharedArrayBuffer(12)
  const read = new SharedArrayBuffer(bytes)
  helper.handle({ type: "tcp-accept", listener, id, read, reply })
  return Array.from(new Int32Array(reply))
}

test("blocking POSIX AF_UNIX connect parks on a full NetHelper listener and wakes on accept or close", async () => {
  await withSocketTable(async (table, ns) => {
    const ring = createRing()
    const reader = new RingReader(ring)
    const helper = new NetHelper(
      ring,
      async () => {
        throw new Error("no fetch")
      },
      {},
      ns,
    )
    try {
      const name = "\0n1-nethelper-backlog"
      const listenerId = 10
      const listenReply = new Int32Array(new SharedArrayBuffer(12))
      helper.handle({
        type: "unix-listen",
        id: listenerId,
        path: name,
        unlinkOnClose: false,
        reply: listenReply.buffer,
      })
      await waitUntil(() => Atomics.load(listenReply, 0) === 1)
      expect(listenReply[2]).toBe(0)

      // Fill NetHelper's full 64-entry Unix backlog.
      for (let i = 0; i < 64; i++) {
        const ep = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
        expect(table.connectUnixAbstract(ep, name)).toEqual({ kind: "connected" })
      }

      // 65th POSIX connect hits backlog-full with NetHelper's shared PathListener!
      const waiter1 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
      const waiter2 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0))
      const res1 = table.connectUnixAbstract(waiter1, name)
      if (res1.kind !== "backlog-full") throw new Error(`expected backlog-full, got ${res1.kind}`)
      const wakes: string[] = []
      waiter1.parkOnBacklogListener(res1.listener, (reason) => wakes.push(`w1:${reason}`))
      waiter2.parkOnBacklogListener(res1.listener, (reason) => wakes.push(`w2:${reason}`))

      // A failed registration must leave this child queued and both waiters parked.
      let rec: ReturnType<RingReader["drain"]>[number] | undefined
      await waitUntil(() => {
        rec = reader.drain()[0]
        return rec !== undefined
      })
      expect(rec?.kind).toBe(Kind.Conn)
      const { conn } = JSON.parse(dec.decode(rec!.payload)) as { conn: number }
      helper.handle({ type: "tcp-accept", listener: listenerId, id: conn })
      expect(registerAccept(helper, listenerId, conn, READ_COUNT_BYTES - 1)).toEqual([
        1,
        TCP_INVALID,
        0,
      ])
      expect(wakes).toEqual([])
      expect(registerAccept(helper, listenerId, conn, READ_COUNT_BYTES)).toEqual([1, 0, 0])
      expect(registerAccept(helper, listenerId, conn, READ_COUNT_BYTES)).toEqual([
        1,
        TCP_INVALID,
        0,
      ])
      expect(wakes).toEqual(["w1:space"])
      expect(table.connectUnixAbstract(waiter1, name)).toEqual({ kind: "connected" })

      // Closing NetHelper listener wakes remaining waiter2 with "closed"!
      const closeReply = new Int32Array(new SharedArrayBuffer(12))
      helper.handle({ type: "unix-close", id: listenerId, reply: closeReply.buffer })
      await waitUntil(() => Atomics.load(closeReply, 0) === 1)
      expect(closeReply[2]).toBe(0)
      expect(wakes).toEqual(["w1:space", "w2:closed"])
    } finally {
      helper.dispose()
    }
  })
})

test("connectProcessSocketPath rejects with ESRCH when context retires while path resolution is suspended", async () => {
  const engine = new VfsEngine()
  const processTable = new FsContextTable(engine)
  const scopes = new SocketScopeRegistry(engine, processTable)
  const baseDriver = new TmpfsDriver()
  let lookupPaused!: () => void
  const pausedReady = new Promise<void>((resolve) => {
    lookupPaused = resolve
  })
  let releaseLookup!: () => void
  const lookupGate = new Promise<void>((resolve) => {
    releaseLookup = resolve
  })
  let pauseNextTarget = false
  const slowDriver = new Proxy(baseDriver, {
    get(target, prop, receiver) {
      if (prop === "lookup") {
        return async (
          caller: Parameters<TmpfsDriver["lookup"]>[0],
          dirIno: Parameters<TmpfsDriver["lookup"]>[1],
          name: Parameters<TmpfsDriver["lookup"]>[2],
        ) => {
          if (pauseNextTarget && dec.decode(name) === "app.sock") {
            pauseNextTarget = false
            lookupPaused()
            await lookupGate
          }
          return target.lookup(caller, dirIno, name)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })

  await engine.mount({ at: "/", driver: slowDriver, type: "tmpfs" })
  const proc = processTable.createProcess({ context: 1, caller: ROOT_CALLER })
  const rootOfd = await engine.openPath("/", { access: "read", directory: true }, ROOT_CALLER)
  await proc.fds.installAt(3, new CanonicalOfd({ kind: "vfs", file: rootOfd }), {
    rights: FD_RIGHT_READ,
  })

  try {
    const bound = await scopes.bindProcessSocketPath(proc.contextKey, proc.incarnation, "/app.sock")
    await scopes.commitProcessSocketPath(bound.rollbackId)

    pauseNextTarget = true
    const pendingConnect = scopes.connectProcessSocketPath(
      proc.contextKey,
      proc.incarnation,
      "/app.sock",
    )
    await pausedReady
    await processTable.retireContext(proc.context)
    releaseLookup()

    let caught: unknown
    try {
      await pendingConnect
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(VfsErrnoError)
    expect((caught as VfsErrnoError).errno).toBe(Errno.ESRCH)
  } finally {
    await scopes.closeAll()
  }
})

test("bindProcessSocketPath and connectProcessSocketPath revalidate AFTER suspended cwd cleanup and roll back bind", async () => {
  const engine = new VfsEngine()
  const processTable = new FsContextTable(engine)
  const scopes = new SocketScopeRegistry(engine, processTable)
  await engine.mount({ at: "/", driver: new TmpfsDriver(), type: "tmpfs" })

  let pauseRelease: { readonly entered: () => void; readonly gate: Promise<void> } | undefined
  const origRelease = engine.releaseRetainedDirectory.bind(engine)
  engine.releaseRetainedDirectory = async (ref) => {
    const hook = pauseRelease
    if (hook) {
      pauseRelease = undefined
      hook.entered()
      await hook.gate
    }
    return origRelease(ref)
  }

  async function spawnRootedWithCwd(pid: number) {
    const cwdRef = await engine.retainDirectory(encodeBytePath("/"), ROOT_CALLER)
    const proc = processTable.createProcess({ context: pid, caller: ROOT_CALLER, cwdRef })
    const rootOfd = await engine.openPath("/", { access: "read", directory: true }, ROOT_CALLER)
    await proc.fds.installAt(3, new CanonicalOfd({ kind: "vfs", file: rootOfd }), {
      rights: FD_RIGHT_READ,
    })
    return proc
  }

  try {
    // 1. Bind: context retires while `releaseRetainedDirectory(pinnedCwd)` is suspended -> ESRCH + unlinked!
    const bindProc = await spawnRootedWithCwd(10)
    let bindCleanupEntered!: () => void
    const bindCleanupReady = new Promise<void>((r) => {
      bindCleanupEntered = r
    })
    let releaseBindCleanup!: () => void
    pauseRelease = {
      entered: bindCleanupEntered,
      gate: new Promise<void>((r) => {
        releaseBindCleanup = r
      }),
    }
    const pendingBind = scopes.bindProcessSocketPath(
      bindProc.contextKey,
      bindProc.incarnation,
      "/cleanup-race.sock",
    )
    await bindCleanupReady
    await processTable.retireContext(bindProc.context)
    releaseBindCleanup()
    let bindErr: unknown
    try {
      await pendingBind
    } catch (err) {
      bindErr = err
    }
    expect(bindErr).toBeInstanceOf(VfsErrnoError)
    expect((bindErr as VfsErrnoError).errno).toBe(Errno.ESRCH)
    expect(
      await engine.statPath("/cleanup-race.sock", { caller: ROOT_CALLER }).catch(() => undefined),
    ).toBeUndefined()

    // 2. Connect: context retires while `releaseRetainedDirectory(pinnedCwd)` is suspended -> ESRCH!
    const seedProc = await spawnRootedWithCwd(11)
    const seeded = await scopes.bindProcessSocketPath(
      seedProc.contextKey,
      seedProc.incarnation,
      "/existing.sock",
    )
    await scopes.commitProcessSocketPath(seeded.rollbackId)

    const connProc = await spawnRootedWithCwd(12)
    let connCleanupEntered!: () => void
    const connCleanupReady = new Promise<void>((r) => {
      connCleanupEntered = r
    })
    let releaseConnCleanup!: () => void
    pauseRelease = {
      entered: connCleanupEntered,
      gate: new Promise<void>((r) => {
        releaseConnCleanup = r
      }),
    }
    const pendingConn = scopes.connectProcessSocketPath(
      connProc.contextKey,
      connProc.incarnation,
      "/existing.sock",
    )
    await connCleanupReady
    await processTable.retireContext(connProc.context)
    releaseConnCleanup()
    let connErr: unknown
    try {
      await pendingConn
    } catch (err) {
      connErr = err
    }
    expect(connErr).toBeInstanceOf(VfsErrnoError)
    expect((connErr as VfsErrnoError).errno).toBe(Errno.ESRCH)
  } finally {
    await scopes.closeAll()
  }
})

test("socketpair(AF_UNIX, SOCK_STREAM, 0) bidirectional I/O and shutdown", async () => {
  await withSocketTable((table) => {
    const pair = table.createSocketPair(NetDomain.UNIX, NetType.STREAM, 0)
    expect(Array.isArray(pair)).toBe(true)
    const [a, b] = pair as readonly [KernelSocketEndpoint, KernelSocketEndpoint]
    expect(a.state).toBe("connected")
    expect(b.state).toBe("connected")
    expect(a.writeBytes(enc.encode("ab"))).toEqual({ kind: "sent", count: 2 })
    expect(b.writeBytes(enc.encode("ba"))).toEqual({ kind: "sent", count: 2 })
    expect(dec.decode(b.consumeBytes(8))).toBe("ab")
    expect(dec.decode(a.consumeBytes(8))).toBe("ba")
    expect(a.shutdown(NetShutdownHow.WR)).toBe(0)
    expect(b.peerEnded).toBe(true)
    table.onLastRef(a.id)
    table.onLastRef(b.id)
    expect(table.size).toBe(0)
  })
})
