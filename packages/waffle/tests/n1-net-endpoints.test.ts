import { expect, test } from "bun:test";
import {
  KernelSocketEndpoint,
  KernelSocketTable,
  NetDomain,
  NetProtocol,
  NetShutdownHow,
  NetType,
  SOCKET_RECEIVE_WINDOW,
} from "../browser/net/endpoints.js";
import { BACKLOG_FULL, NetNamespace } from "../browser/net/namespace.js";
import type { NetConnect } from "../browser/net/outbound.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import {
  EADDRINUSE,
  ECONNREFUSED,
  EINVAL,
  ENETUNREACH,
  ENOPROTOOPT,
  EPIPE,
} from "../core/control/errno.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import {
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_WRITE,
  pinSharedSlot,
  readSharedSlot,
  unpinSharedSlot,
} from "../vfs/kernel/index.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function withSocketTable(
  run: (table: KernelSocketTable, ns: NetNamespace) => Promise<void> | void,
): Promise<void> {
  const ns = await NetNamespace.create();
  const table = new KernelSocketTable(ns);
  try {
    await run(table, ns);
  } finally {
    table.dispose();
    ns.dispose();
  }
}

async function withSharedFsAndSockets(
  run: (sharedFs: SharedFilesystem, table: KernelSocketTable, ns: NetNamespace) => Promise<void>,
): Promise<void> {
  const sharedFs = new SharedFilesystem({ storage: "memory" });
  const ns = await NetNamespace.create();
  const table = new KernelSocketTable(ns);
  try {
    await sharedFs.ready();
    await run(sharedFs, table, ns);
  } finally {
    table.dispose();
    ns.dispose();
    await sharedFs.dispose();
  }
}

function mustEndpoint(
  res: KernelSocketEndpoint | { readonly error: number },
): KernelSocketEndpoint {
  if (!(res instanceof KernelSocketEndpoint)) {
    throw new Error(`Expected endpoint, got errno ${res.error}`);
  }
  return res;
}

test("TCP bind/listen generation reuse, IPV6_V6ONLY, immutable peek snapshot, and >1 MiB flow control", async () => {
  await withSocketTable(async (table, ns) => {
    // 1. Bound-but-unlistening TCP socket reserves port without publishing generation.
    const server = mustEndpoint(
      table.createSocket(NetDomain.INET6, NetType.STREAM, NetProtocol.TCP),
    );
    expect(table.bindTcp(server, { domain: 2, address: "::", port: 0, scopeId: 0 })).toBe(0);
    expect(server.localAddr?.domain).toBe(2);
    const port = server.localAddr?.domain === 2 ? server.localAddr.port : 0;
    expect(port).toBeGreaterThan(0);
    expect(ns.has(port)).toBe(false);

    // Duplicate bind fails EADDRINUSE; setV6Only after bind fails EINVAL.
    const dupBind = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0));
    expect(table.bindTcp(dupBind, { domain: 1, address: "127.0.0.1", port })).toBe(EADDRINUSE);
    expect(server.setV6Only(true)).toBe(EINVAL);
    expect(dupBind.setV6Only(true)).toBe(ENOPROTOOPT);

    // Connect before listen() fails ECONNREFUSED without allocating a pair.
    const earlyClient = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0));
    expect(table.connectTcp(earlyClient, { domain: 1, address: "127.0.0.1", port })).toEqual({
      kind: "error",
      errno: ECONNREFUSED,
    });

    // listen() commits generation; dual-stack (v6only=false default) accepts both IPv4 and IPv6.
    expect(table.listen(server, 4)).toBe(0);
    expect(ns.has(port)).toBe(true);

    const v4Client = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0));
    expect(table.connectTcp(v4Client, { domain: 1, address: "127.0.0.1", port })).toEqual({
      kind: "connected",
    });
    const acceptedV4 = server.claimNextAccept(1)!;
    expect(acceptedV4).toBeDefined();
    expect(server.commitClaimedAccept(1)).toBe(true);

    // Send data, capture immutable peek snapshot, consume concurrently: snapshot stays intact!
    expect(v4Client.writeBytes(enc.encode("hello-world"))).toEqual({ kind: "sent", count: 11 });
    const peekSnap = acceptedV4.peekBytes(11);
    expect(dec.decode(peekSnap)).toBe("hello-world");
    expect(acceptedV4.queuedBytes).toBe(11);
    const consumedPart = acceptedV4.consumeBytes(5);
    expect(dec.decode(consumedPart)).toBe("hello");
    expect(dec.decode(peekSnap)).toBe("hello-world");
    expect(dec.decode(acceptedV4.consumeBytes(6))).toBe("-world");

    // >1 MiB streaming proves consumeBytes releases transport credit cleanly.
    const totalBytes = SOCKET_RECEIVE_WINDOW + 128 * 1024;
    const chunk = new Uint8Array(64 * 1024).fill(0x5a);
    let sentTotal = 0;
    let recvTotal = 0;
    while (recvTotal < totalBytes) {
      if (sentTotal < totalBytes) {
        const toSend = chunk.subarray(0, Math.min(chunk.byteLength, totalBytes - sentTotal));
        const res = v4Client.writeBytes(toSend);
        if (res.kind === "sent") sentTotal += res.count;
      }
      if (acceptedV4.queuedBytes > 0) {
        recvTotal += acceptedV4.consumeBytes(64 * 1024).byteLength;
      }
    }
    expect(sentTotal).toBe(totalBytes);
    expect(recvTotal).toBe(totalBytes);

    // shutdown(WR) sends EOF; further writes return EPIPE.
    expect(v4Client.shutdown(NetShutdownHow.WR)).toBe(0);
    expect(acceptedV4.peerEnded).toBe(true);
    expect(v4Client.writeBytes(enc.encode("x"))).toEqual({ kind: "error", errno: EPIPE });

    // Buffer clamps & sticky SO_ERROR.
    v4Client.setBufferSize("rcv", 128);
    expect(v4Client.rcvBuf).toBe(4096);
    v4Client.setBufferSize("snd", SOCKET_RECEIVE_WINDOW * 4);
    expect(v4Client.sndBuf).toBe(SOCKET_RECEIVE_WINDOW);
    v4Client.setSoError(ECONNREFUSED);
    expect(v4Client.takeSoError()).toBe(ECONNREFUSED);
    expect(v4Client.takeSoError()).toBe(0);

    // 2. IPV6_V6ONLY = 1 rejects IPv4 and IPv4-mapped IPv6 connects while accepting ::1.
    const v6Only = mustEndpoint(table.createSocket(NetDomain.INET6, NetType.STREAM, 0));
    expect(v6Only.setV6Only(true)).toBe(0);
    expect(table.bindTcp(v6Only, { domain: 2, address: "::", port: 0, scopeId: 0 })).toBe(0);
    const v6Port = v6Only.localAddr?.domain === 2 ? v6Only.localAddr.port : 0;
    expect(table.listen(v6Only, 4)).toBe(0);

    const v4Blocked = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0));
    expect(table.connectTcp(v4Blocked, { domain: 1, address: "127.0.0.1", port: v6Port })).toEqual({
      kind: "error",
      errno: ECONNREFUSED,
    });
    const v4MappedBlocked = mustEndpoint(table.createSocket(NetDomain.INET6, NetType.STREAM, 0));
    expect(
      table.connectTcp(v4MappedBlocked, {
        domain: 2,
        address: "::ffff:127.0.0.1",
        port: v6Port,
        scopeId: 0,
      }),
    ).toEqual({ kind: "error", errno: ECONNREFUSED });

    const v6Ok = mustEndpoint(table.createSocket(NetDomain.INET6, NetType.STREAM, 0));
    expect(table.connectTcp(v6Ok, { domain: 2, address: "::1", port: v6Port, scopeId: 0 })).toEqual(
      { kind: "connected" },
    );
  });
});

test("lossless EMFILE & claim-to-publication cancel preserve exact peer; shared backlog=1 across POSIX and NetHelper", async () => {
  await withSocketTable((table, ns) => {
    // 1. AF_UNIX abstract listener with backlog = 1.
    const listener = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0));
    expect(table.bindUnixAbstract(listener, "\0n1-backlog-one")).toBe(0);
    // Connect before listen() -> ECONNREFUSED.
    const early = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0));
    expect(table.connectUnixAbstract(early, "\0n1-backlog-one")).toEqual({
      kind: "error",
      errno: ECONNREFUSED,
    });

    expect(table.listen(listener, 1)).toBe(0);
    const c1 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0));
    expect(table.connectUnixAbstract(c1, "\0n1-backlog-one")).toEqual({ kind: "connected" });
    expect(c1.writeBytes(enc.encode("peer-one-bytes"))).toEqual({ kind: "sent", count: 14 });
    expect(listener.pendingCount()).toBe(1);

    // 2nd POSIX connect AND NetHelper-level namespace.connectAbstract both observe BACKLOG_FULL!
    const c2 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0));
    const res2 = table.connectUnixAbstract(c2, "\0n1-backlog-one");
    expect(res2).toEqual({ kind: "backlog-full", listener });
    expect(
      ns.connectAbstract("\0n1-backlog-one", {
        data() {},
        end() {},
      }),
    ).toBe(BACKLOG_FULL);

    // Claim peer 1 in place: pendingCount() stays 1 so backlog is STILL enforced during claim window!
    const claimed1 = listener.claimNextAccept(101)!;
    expect(claimed1).toBeDefined();
    expect(listener.pendingCount()).toBe(1);
    expect(listener.claimNextAccept(102)).toBeUndefined();
    expect(table.connectUnixAbstract(c2, "\0n1-backlog-one")).toEqual({
      kind: "backlog-full",
      listener,
    });

    // Simulate EMFILE / cancellation before commitSocketSlot: release puts EXACT same peer back!
    expect(listener.releaseClaimedAccept(101)).toBe(true);
    expect(listener.pendingCount()).toBe(1);

    const claimed2 = listener.claimNextAccept(103)!;
    expect(claimed2).toBe(claimed1);
    expect(listener.commitClaimedAccept(103)).toBe(true);
    expect(listener.pendingCount()).toBe(0);
    expect(dec.decode(claimed2.consumeBytes(64))).toBe("peer-one-bytes");

    // Now backlog has space: c2 connects cleanly!
    expect(table.connectUnixAbstract(c2, "\0n1-backlog-one")).toEqual({ kind: "connected" });

    // 2. TCP listener with backlog = 1 enforced identically across POSIX & NetNamespace.connect.
    const tcpServer = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0));
    expect(table.bindTcp(tcpServer, { domain: 1, address: "127.0.0.1", port: 0 })).toBe(0);
    const tcpPort = tcpServer.localAddr?.domain === 1 ? tcpServer.localAddr.port : 0;
    expect(table.listen(tcpServer, 1)).toBe(0);

    const tc1 = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0));
    expect(table.connectTcp(tc1, { domain: 1, address: "127.0.0.1", port: tcpPort })).toEqual({
      kind: "connected",
    });
    expect(
      ns.connect(
        tcpPort,
        {
          data() {},
          end() {},
        },
        "127.0.0.1",
      ),
    ).toBe(BACKLOG_FULL);

    // Claim-vs-listener-close race: unclaimed peer closes immediately, claimed peer survives until
    // commit or destroys cleanly on rollback.
    const claimedTcp = tcpServer.claimNextAccept(201)!;
    expect(claimedTcp).toBeDefined();
    table.onLastFdClosed(tcpServer.id);
    expect(claimedTcp.destroyed).toBe(false);
    expect(tcpServer.releaseClaimedAccept(201)).toBe(true);
    expect(claimedTcp.destroyed).toBe(true);
    expect(table.get(claimedTcp.id)).toBeUndefined();
  });
});

test("AF_UNIX backlogWaiters with waitingOnListener back-pointer: commit wake, listener close, and connecting socket close", async () => {
  await withSocketTable((table) => {
    const listener = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0));
    expect(table.bindUnixAbstract(listener, "\0n1-waiters")).toBe(0);
    expect(table.listen(listener, 1)).toBe(0);

    // Fill backlog = 1.
    const c1 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0));
    expect(table.connectUnixAbstract(c1, "\0n1-waiters")).toEqual({ kind: "connected" });

    // Park c2 and c3 on backlogWaiters.
    const c2 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0));
    const c3 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0));
    const c4 = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0));
    const wakes: string[] = [];
    listener.parkBacklogWaiter(c2, (reason) => wakes.push(`c2:${reason}`));
    listener.parkBacklogWaiter(c3, (reason) => wakes.push(`c3:${reason}`));
    listener.parkBacklogWaiter(c4, (reason) => wakes.push(`c4:${reason}`));
    expect(listener.backlogWaiters.length).toBe(3);

    // Closing c2 while parked cancels waitingOnListener -> wakes c2 with ebadf & removes from listener!
    table.onLastFdClosed(c2.id);
    expect(wakes).toEqual(["c2:ebadf"]);
    expect(c2.waitingOnListener).toBeUndefined();
    expect(listener.backlogWaiters.length).toBe(2);

    // Committing c1's accept wakes next waiter (c3) with "space"!
    expect(listener.claimNextAccept(1)).toBeDefined();
    expect(listener.commitClaimedAccept(1)).toBe(true);
    expect(wakes).toEqual(["c2:ebadf", "c3:space"]);
    expect(c3.waitingOnListener).toBeUndefined();
    expect(listener.backlogWaiters.length).toBe(1);

    // Closing listener fails remaining waiter (c4) with "closed" (ECONNREFUSED)!
    table.onLastFdClosed(listener.id);
    expect(wakes).toEqual(["c2:ebadf", "c3:space", "c4:closed"]);
    expect(c4.waitingOnListener).toBeUndefined();
    expect(listener.backlogWaiters.length).toBe(0);
  });
});

test("I1: SharedFilesystem lastFdClosed wakes listener immediately while pin defers onLastRef", async () => {
  await withSharedFsAndSockets(async (sharedFs, table, ns) => {
    const unsubClosed = sharedFs.onLastFdClosed((drop) => table.onLastFdClosed(drop.endpointId));
    const unsubRef = sharedFs.onLastRefDrop((drop) => table.onLastRef(drop.endpointId));
    const identity = sharedFs.createIdentity();
    const conn = sharedFs.connect(identity);
    const fs = new VfsRuntimeClient(conn);
    const slotCells = new Int32Array(identity.slotTable);
    const pagePinSab = new SharedArrayBuffer(4096);
    const pagePinCells = new Int32Array(pagePinSab);
    await sharedFs.host.registerPinTable(1, pagePinSab);

    try {
      const listener = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0));
      expect(table.bindTcp(listener, { domain: 1, address: "127.0.0.1", port: 0 })).toBe(0);
      const port = listener.localAddr?.domain === 1 ? listener.localAddr.port : 0;
      expect(table.listen(listener, 2)).toBe(0);
      expect(ns.has(port)).toBe(true);

      const ctx = await sharedFs.host.getProcessContext(identity.pid);
      const [installed] = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: listener.id,
            cloexec: false,
            nonBlock: false,
            rights: FD_RIGHT_READ | FD_RIGHT_WRITE | FD_RIGHT_POLL,
          },
        ],
      });

      let wakeCount = 0;
      listener.onStateChange(() => {
        wakeCount++;
      });

      // Hold an active operation pin on the listener's OFD in pagePinWords.
      const snap = readSharedSlot(slotCells, installed!.fd)!;
      const pinned = pinSharedSlot(
        slotCells,
        installed!.fd,
        pagePinCells,
        0,
        undefined,
        0,
        undefined,
        installed!.slotIncarnation,
      );
      expect(pinned?.descId).toBe(snap.descId);

      // Close the last fd while pin is still held:
      // onLastFdClosed must fire IMMEDIATELY (waking listener & freeing port), while onLastRef waits!
      const closePromise = fs.client.closeFd(installed!.fd, installed!.slotIncarnation);
      await waitUntil(() => listener.fdsClosed);
      expect(wakeCount).toBeGreaterThanOrEqual(1);
      expect(ns.has(port)).toBe(false);
      expect(listener.destroyed).toBe(false);
      expect(table.get(listener.id)).toBe(listener);

      // Release pin: close finishes and onLastRef destroys and removes the endpoint!
      unpinSharedSlot(pagePinCells, 0);
      await closePromise;
      await waitUntil(() => listener.destroyed);
      expect(table.get(listener.id)).toBeUndefined();
    } finally {
      unsubClosed();
      unsubRef();
      await sharedFs.host.unregisterPinTable(1);
      fs.close();
      await sharedFs.reapProcess(identity);
    }
  });
});

test("Mount-disambiguated SocketKey, POSIX bind/commit/rollback/connect, cwd, symlinks, and scope interop", async () => {
  await withSharedFsAndSockets(async (sharedFs, table, ns) => {
    // Mount two distinct tmpfs volumes under /mnt/a and /mnt/b (both allocate matching low inos!).
    await sharedFs.mounts.mount({ at: "/mnt/a", type: "tmpfs", createMountPoint: true });
    await sharedFs.mounts.mount({ at: "/mnt/b", type: "tmpfs", createMountPoint: true });

    const identity = sharedFs.createIdentity();
    const conn = sharedFs.connect(identity);
    const fs = new VfsRuntimeClient(conn);

    try {
      // Open root `/` preopen fd so this process is rooted!
      const rootHandle = fs.preopen("/");
      expect(typeof rootHandle).toBe("number");
      if (typeof rootHandle !== "number") throw new Error("preopen failed");
      const ctx = await sharedFs.host.getProcessContext(identity.pid);

      // Bind POSIX sockets at /mnt/a/app.sock and /mnt/b/app.sock: identical ino, distinct mountKeys!
      expect(ns.reservePathListener()).toBe(true);
      const boundA = await sharedFs.host.bindProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "/mnt/a/app.sock",
      });
      const serverA = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0));
      expect(table.bindUnixPath(serverA, boundA, "/mnt/a/app.sock")).toBe(0);
      await sharedFs.host.commitSocketPath(boundA.rollbackId);
      expect(table.listen(serverA, 4)).toBe(0);

      expect(ns.reservePathListener()).toBe(true);
      const boundB = await sharedFs.host.bindProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "/mnt/b/app.sock",
      });
      expect(boundA.mountKey).not.toBe(boundB.mountKey);
      expect(boundA.rootIno).toBe(boundB.rootIno);
      const serverB = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0));
      expect(table.bindUnixPath(serverB, boundB, "/mnt/b/app.sock")).toBe(0);
      await sharedFs.host.commitSocketPath(boundB.rollbackId);
      expect(table.listen(serverB, 4)).toBe(0);

      // Connect to /mnt/a/app.sock and /mnt/b/app.sock reach distinct servers (zero collision!).
      const keyA = await sharedFs.host.connectProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "/mnt/a/app.sock",
      });
      const keyB = await sharedFs.host.connectProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "/mnt/b/app.sock",
      });
      expect(keyA).toEqual({
        rootIno: boundA.rootIno,
        mountKey: boundA.mountKey,
        ino: boundA.ino,
      });
      expect(keyB).toEqual({
        rootIno: boundB.rootIno,
        mountKey: boundB.mountKey,
        ino: boundB.ino,
      });

      const clientA = mustEndpoint(table.createSocket(NetDomain.UNIX, NetType.STREAM, 0));
      expect(table.connectUnixPath(clientA, keyA, "/mnt/a/app.sock")).toEqual({
        kind: "connected",
      });
      expect(serverA.pendingCount()).toBe(1);
      expect(serverB.pendingCount()).toBe(0);

      // Cross-interop: SocketScopeRegistry opened on `/` resolves the EXACT SAME SocketKey!
      const dirLease = await sharedFs.host.openDirHandle("/");
      const scope = await sharedFs.attachSocketScope(identity, dirLease.handle);
      try {
        const scopeResolved = (await scope.client.asyncCall("connectSocket", [
          scope.root,
          "/mnt/b/app.sock",
        ])) as { readonly mountKey: number; readonly ino: number };
        expect({
          rootIno: scope.rootIno,
          mountKey: scopeResolved.mountKey,
          ino: scopeResolved.ino,
        }).toEqual(keyB);
        const scopeClient = ns.connectPath(
          { rootIno: scope.rootIno, mountKey: scopeResolved.mountKey, ino: scopeResolved.ino },
          { data() {}, end() {} },
        );
        expect(typeof scopeClient).toBe("object");
        expect(serverB.pendingCount()).toBe(1);
        if (typeof scopeClient === "object") scopeClient.close();
      } finally {
        scope.client.dispose();
        await sharedFs.host.closeDirHandle(dirLease.handle);
      }

      // Relative path resolution via live kernel cwd + symlink following on connect!
      fs.client.chdirSync("/mnt/a");
      await sharedFs.host.symlink("/mnt/a/app.sock", "/mnt/a/link.sock");
      const keyViaLink = await sharedFs.host.connectProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "link.sock",
      });
      expect(keyViaLink).toEqual(keyA);

      // Trailing slash rejected ENOTDIR; existing path rejected EADDRINUSE; non-socket rejected ECONNREFUSED.
      let trailingErr: unknown;
      try {
        await sharedFs.host.bindProcessSocketPath({
          contextKey: ctx.contextKey,
          contextIncarnation: ctx.contextIncarnation,
          path: "/mnt/a/bad/",
        });
      } catch (err) {
        trailingErr = err;
      }
      expect((trailingErr as VfsErrnoError).errno).toBe(Errno.ENOTDIR);

      let existsErr: unknown;
      try {
        await sharedFs.host.bindProcessSocketPath({
          contextKey: ctx.contextKey,
          contextIncarnation: ctx.contextIncarnation,
          path: "/mnt/a/app.sock",
        });
      } catch (err) {
        existsErr = err;
      }
      expect((existsErr as VfsErrnoError).errno).toBe(Errno.EADDRINUSE);

      await sharedFs.writeFile("/mnt/a/regular.txt", enc.encode("hi"));
      let notSockErr: unknown;
      try {
        await sharedFs.host.connectProcessSocketPath({
          contextKey: ctx.contextKey,
          contextIncarnation: ctx.contextIncarnation,
          path: "/mnt/a/regular.txt",
        });
      } catch (err) {
        notSockErr = err;
      }
      expect((notSockErr as VfsErrnoError).errno).toBe(Errno.ECONNREFUSED);

      // Identity-checked rollback unlinks created node, and refuses to unlink a replacement.
      const rb1 = await sharedFs.host.bindProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "/mnt/a/rb1.sock",
      });
      expect(await sharedFs.stat("/mnt/a/rb1.sock")).toBeDefined();
      await sharedFs.host.rollbackSocketPath(rb1.rollbackId);
      expect(await sharedFs.stat("/mnt/a/rb1.sock").catch(() => undefined)).toBeUndefined();

      const rb2 = await sharedFs.host.bindProcessSocketPath({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        path: "/mnt/a/rb2.sock",
      });
      await sharedFs.host.unlink("/mnt/a/rb2.sock");
      await sharedFs.writeFile("/mnt/a/rb2.sock", enc.encode("replacement"));
      await sharedFs.host.rollbackSocketPath(rb2.rollbackId);
      expect(dec.decode(await sharedFs.host.readFile("/mnt/a/rb2.sock"))).toBe("replacement");

      // Unrooted process (after closing `/` preopen) is refused EPERM!
      fs.release(rootHandle);
      let unrootedErr: unknown;
      try {
        await sharedFs.host.connectProcessSocketPath({
          contextKey: ctx.contextKey,
          contextIncarnation: ctx.contextIncarnation,
          path: "/mnt/a/app.sock",
        });
      } catch (err) {
        unrootedErr = err;
      }
      expect((unrootedErr as VfsErrnoError).errno).toBe(Errno.EPERM);
    } finally {
      fs.close();
      await sharedFs.reapProcess(identity);
    }
  });
});

test("OutboundSocket over OutboundSink: ENETUNREACH without connector, stream I/O, and SO_ERROR on failure", async () => {
  await withSocketTable(async (table) => {
    const epNoNet = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0));
    expect(table.connectTcp(epNoNet, { domain: 1, address: "93.184.216.34", port: 80 })).toEqual({
      kind: "error",
      errno: ENETUNREACH,
    });

    // Working outbound connector backed by Web Streams.
    const writtenChunks: string[] = [];
    const echoConnect: NetConnect = async (target) => {
      let push!: (chunk: Uint8Array) => void;
      let finish!: () => void;
      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          push = (bytes) => controller.enqueue(bytes);
          finish = () => controller.close();
        },
      });
      const writable = new WritableStream<Uint8Array>({
        write(chunk) {
          const text = dec.decode(chunk);
          writtenChunks.push(text);
          push(enc.encode(`echo:${text}`));
        },
        close() {
          finish();
        },
      });
      return {
        remote: { address: target.host, family: "IPv4", port: target.port },
        readable,
        writable,
      };
    };

    const ep = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0));
    expect(
      table.connectTcp(ep, { domain: 1, address: "93.184.216.34", port: 443 }, echoConnect),
    ).toEqual({ kind: "pending" });
    await waitUntil(() => ep.state === "connected");
    expect(ep.peerAddr).toEqual({ domain: 1, address: "93.184.216.34", port: 443 });

    expect(ep.writeBytes(enc.encode("ping"))).toEqual({ kind: "sent", count: 4 });
    await waitUntil(() => ep.queuedBytes >= 9);
    expect(dec.decode(ep.consumeBytes(64))).toBe("echo:ping");
    expect(ep.shutdown(NetShutdownHow.WR)).toBe(0);
    await waitUntil(() => ep.peerEnded);
    expect(writtenChunks).toEqual(["ping"]);

    // Failing outbound connector sets sticky SO_ERROR and resets state.
    const failConnect: NetConnect = async () => {
      const err = new Error("refused") as Error & { code: string };
      err.code = "ECONNREFUSED";
      throw err;
    };
    const epFail = mustEndpoint(table.createSocket(NetDomain.INET4, NetType.STREAM, 0));
    expect(
      table.connectTcp(epFail, { domain: 1, address: "93.184.216.34", port: 81 }, failConnect),
    ).toEqual({ kind: "pending" });
    await waitUntil(() => epFail.state === "unbound");
    expect(epFail.takeSoError()).toBe(ECONNREFUSED);
    expect(epFail.takeSoError()).toBe(0);
  });
});

test("socketpair(AF_UNIX, SOCK_STREAM, 0) bidirectional I/O and shutdown", async () => {
  await withSocketTable((table) => {
    const pair = table.createSocketPair(NetDomain.UNIX, NetType.STREAM, 0);
    expect(Array.isArray(pair)).toBe(true);
    const [a, b] = pair as readonly [KernelSocketEndpoint, KernelSocketEndpoint];
    expect(a.state).toBe("connected");
    expect(b.state).toBe("connected");
    expect(a.writeBytes(enc.encode("ab"))).toEqual({ kind: "sent", count: 2 });
    expect(b.writeBytes(enc.encode("ba"))).toEqual({ kind: "sent", count: 2 });
    expect(dec.decode(b.consumeBytes(8))).toBe("ab");
    expect(dec.decode(a.consumeBytes(8))).toBe("ba");
    expect(a.shutdown(NetShutdownHow.WR)).toBe(0);
    expect(b.peerEnded).toBe(true);
    table.onLastRef(a.id);
    table.onLastRef(b.id);
    expect(table.size).toBe(0);
  });
});
