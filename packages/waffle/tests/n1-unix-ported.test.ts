import { describe, expect, spyOn, test } from "bun:test"
import type { KernelSocketEndpoint } from "../browser/net/endpoints.js"
import {
  encodeWireSockAddr,
  NET_DOMAIN_UNIX,
  NET_MSG_DONTWAIT,
  NET_MSG_NOSIGNAL,
  NET_PROTO_DEFAULT,
  NET_SHUT_WR,
  NET_SOCK_CLOEXEC,
  NET_SOCK_NONBLOCK,
  NET_TYPE_STREAM,
  NET_WORD_POLL_NOTIFY,
  NET_WORD_SEQ,
} from "../browser/net/socket-lane-layout.js"
import {
  EACCES,
  EADDRINUSE,
  EAGAIN,
  EBADF,
  ECONNRESET,
  EINVAL,
  EMFILE,
  ENOENT,
  EPIPE,
  SUCCESS,
} from "../core/control/errno.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_SOCK_SHUTDOWN } from "../core/rights.js"
import { readSharedSlot } from "../vfs/kernel/index.js"
import {
  createNetHarness,
  type NetTestHarness,
  type SocketWorkerRig,
} from "./fixtures/n1-socket-harness.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

const WASI_EVENTTYPE_FD_READ = 1 as const
const WASI_POLL_FD_USERDATA = 1

interface PollOneoffReply {
  readonly errno: number
  readonly nevents: number
  readonly events: readonly {
    readonly userdata: number
    readonly error: number
    readonly type: number
    readonly flags: number
  }[]
}

function unixAddr(path: string): Uint8Array {
  const bytes = encodeWireSockAddr({ domain: NET_DOMAIN_UNIX, path })
  if (!bytes) throw new Error(`Invalid AF_UNIX path: ${path}`)
  return bytes
}

async function endpointForFd(
  h: NetTestHarness,
  worker: SocketWorkerRig,
  fd: number,
): Promise<KernelSocketEndpoint> {
  const { kernelFd } = await worker.call<{ kernelFd: number }>({ op: "kernelFdOf", fd })
  const snap = readSharedSlot(new Int32Array(worker.identity.slotTable!), kernelFd)
  if (!snap) throw new Error(`slot ${kernelFd} is not populated`)
  const ep = h.sockets.get(snap.endpointId)
  if (!ep) throw new Error(`endpoint ${snap.endpointId} not found`)
  return ep
}

function spyParkHook(
  ep: KernelSocketEndpoint,
  hook: "onStateChange" | "waitForBacklogSpace",
  onRegistered: () => void,
) {
  if (hook === "onStateChange") {
    const orig = ep.onStateChange
    return spyOn(ep, "onStateChange").mockImplementation((fn) => {
      const unsub = orig.call(ep, fn)
      onRegistered()
      return unsub
    })
  }
  const orig = ep.waitForBacklogSpace
  return spyOn(ep, "waitForBacklogSpace").mockImplementation((wake) => {
    const unsub = orig.call(ep, wake)
    onRegistered()
    return unsub
  })
}

/**
 * Start a blocking socket call and resolve only after the router registers its wait callback
 * on `ep` (`onStateChange` for recv/accept4/poll watch, `waitForBacklogSpace` for full-backlog connect).
 * Fails immediately if the operation completes without parking.
 */
async function startAndWaitParked<T>(
  ep: KernelSocketEndpoint,
  hook: "onStateChange" | "waitForBacklogSpace",
  start: () => Promise<T>,
  timeoutMs = 5_000,
): Promise<{ readonly done: Promise<T> }> {
  const deferred = Promise.withResolvers<void>()
  let settled = false
  const finish = (err?: Error) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    spy.mockRestore()
    if (err) deferred.reject(err)
    else deferred.resolve()
  }
  const spy = spyParkHook(ep, hook, () => finish())
  const timer = setTimeout(
    () => finish(new Error(`timed out waiting for ${hook} registration`)),
    timeoutMs,
  )
  const opPromise = start()
  void opPromise.then(
    (res) => finish(new Error(`operation settled before parking: ${JSON.stringify(res)}`)),
    (err) => finish(err instanceof Error ? err : new Error(String(err))),
  )
  await deferred.promise
  return { done: opPromise }
}

async function runPlainStreamParity(
  writer: SocketWorkerRig,
  reader: SocketWorkerRig,
  writeFd: number,
  readFd: number,
): Promise<void> {
  const written = await writer.call<{ errno: number; written: number }>({
    op: "wasiWrite",
    fd: writeFd,
    data: enc.encode("sock-msg"),
  })
  expect(written.errno).toBe(SUCCESS)
  expect(written.written).toBe(8)

  const polled = await reader.call<PollOneoffReply>({
    op: "wasiPollOneoff",
    fd: readFd,
    eventType: WASI_EVENTTYPE_FD_READ,
    timeoutNs: String(2_000_000_000n),
  })
  expect(polled.errno).toBe(SUCCESS)
  expect(polled.nevents).toBe(1)
  expect(polled.events[0]!.userdata).toBe(WASI_POLL_FD_USERDATA)
  expect(polled.events[0]!.error).toBe(SUCCESS)
  expect(polled.events[0]!.type).toBe(WASI_EVENTTYPE_FD_READ)

  const got = await reader.call<{ errno: number; read: number; data: Uint8Array }>({
    op: "wasiRead",
    fd: readFd,
    len: 8,
  })
  expect(got.errno).toBe(SUCCESS)
  expect(got.read).toBe(8)
  expect(dec.decode(got.data)).toBe("sock-msg")
}

describe("Ported AF_UNIX stream invariants on live N1 socket engine", () => {
  test("plain stream write -> poll_oneoff(FD_READ) -> read parity across same-worker and sibling-worker routes", async () => {
    const h = await createNetHarness()
    try {
      // 1. Same-worker route.
      const single = await h.spawnWorker()
      const pair1 = await single.call<{ errno: number; fds: number[] }>({
        op: "socketpair",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM | NET_SOCK_CLOEXEC,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(pair1.errno).toBe(SUCCESS)
      const [sr1, sw1] = pair1.fds as [number, number]
      await runPlainStreamParity(single, single, sw1, sr1)
      await single.call({ op: "close", fd: sr1 })
      await single.call({ op: "close", fd: sw1 })

      // 2. Sibling-worker route sharing one process FD table.
      const t1 = await h.spawnWorker()
      const t2 = await h.spawnWorker({ siblingOf: t1.identity })
      const pair2 = await t1.call<{ errno: number; fds: number[] }>({
        op: "socketpair",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM | NET_SOCK_CLOEXEC,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(pair2.errno).toBe(SUCCESS)
      const [sr2, sw2] = pair2.fds as [number, number]
      const sr2Kernel = await t1.call<{ kernelFd: number; slotIncarnation: number }>({
        op: "kernelFdOf",
        fd: sr2,
      })
      const sr2T2 = (
        await t2.call<{ fd: number }>({
          op: "adoptSocket",
          kernelFd: sr2Kernel.kernelFd,
          slotIncarnation: sr2Kernel.slotIncarnation,
        })
      ).fd
      await runPlainStreamParity(t1, t2, sw2, sr2T2)
      await t2.call({ op: "close", fd: sr2T2 })
      await t1.call({ op: "close", fd: sr2 })
      await t1.call({ op: "close", fd: sw2 })
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("bind /run/wayland-0 socket inode, EADDRINUSE, unlink lifetime & rebind, and shutdown(SHUT_WR) poll wakeup + EOF", async () => {
    const h = await createNetHarness()
    try {
      await h.fs.mkdirp("/run")
      const server = await h.spawnWorker()
      const client = await h.spawnWorker()

      const listen = await server.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM | NET_SOCK_CLOEXEC,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(listen.errno).toBe(SUCCESS)

      const bind1 = await server.call<{ errno: number }>({
        op: "bind",
        fd: listen.fd,
        addr: unixAddr("/run/wayland-0"),
      })
      expect(bind1.errno).toBe(SUCCESS)
      expect((await h.fs.lookup("/run/wayland-0"))?.kind).toBe("socket")

      // Second bind at the same path fails EADDRINUSE.
      const dupBind = await server.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(
        (
          await server.call<{ errno: number }>({
            op: "bind",
            fd: dupBind.fd,
            addr: unixAddr("/run/wayland-0"),
          })
        ).errno,
      ).toBe(EADDRINUSE)
      await server.call({ op: "close", fd: dupBind.fd })

      expect(
        (await server.call<{ errno: number }>({ op: "listen", fd: listen.fd, backlog: 8 })).errno,
      ).toBe(SUCCESS)

      const cli = await client.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      const listenEp = await endpointForFd(h, server, listen.fd)
      const { done: acceptP } = await startAndWaitParked(listenEp, "onStateChange", () =>
        server.call<{ errno: number; fd: number }>({
          op: "accept4",
          fd: listen.fd,
          flags: NET_SOCK_CLOEXEC,
          omitAddr: true,
        }),
      )
      expect(
        (
          await client.call<{ errno: number }>({
            op: "connect",
            fd: cli.fd,
            addr: unixAddr("/run/wayland-0"),
          })
        ).errno,
      ).toBe(SUCCESS)
      const accepted = await acceptP
      expect(accepted.errno).toBe(SUCCESS)

      // Unlink /run/wayland-0: live connection keeps working, new connect gets ENOENT, rebind succeeds.
      expect(await h.fs.remove("/run/wayland-0")).toBe(true)
      const failCli = await client.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(
        (
          await client.call<{ errno: number }>({
            op: "connect",
            fd: failCli.fd,
            addr: unixAddr("/run/wayland-0"),
          })
        ).errno,
      ).toBe(ENOENT)
      await client.call({ op: "close", fd: failCli.fd })

      const rebind = await server.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(
        (
          await server.call<{ errno: number }>({
            op: "bind",
            fd: rebind.fd,
            addr: unixAddr("/run/wayland-0"),
          })
        ).errno,
      ).toBe(SUCCESS)
      await server.call({ op: "close", fd: rebind.fd })

      // Existing accepted connection still transfers data after unlink.
      await server.call({
        op: "send",
        fd: accepted.fd,
        data: enc.encode("still-live"),
        flags: 0,
      })
      const got = await client.call<{ errno: number; data: Uint8Array }>({
        op: "recv",
        fd: cli.fd,
        len: 32,
        flags: 0,
      })
      expect(got.errno).toBe(SUCCESS)
      expect(dec.decode(got.data)).toBe("still-live")

      // Register poll_oneoff(FD_READ) BEFORE shutdown(SHUT_WR) and wait for the watch to install.
      // Because `client` has no signals configured, poll_oneoff waits without 10 ms rescans;
      // Atomics.waitAsync on NET_WORD_POLL_NOTIFY proves shutdown actively notifies the waiter.
      const cliEp = await endpointForFd(h, client, cli.fd)
      const pollNotify = new Int32Array(client.laneSab, NET_WORD_POLL_NOTIFY * 4, 1)
      const { done: pollP } = await startAndWaitParked(cliEp, "onStateChange", () =>
        client.call<PollOneoffReply>({
          op: "wasiPollOneoff",
          fd: cli.fd,
          eventType: WASI_EVENTTYPE_FD_READ,
          timeoutNs: String(5_000_000_000n),
        }),
      )
      const notifyBefore = Atomics.load(pollNotify, 0)
      const waitNotified = Atomics.waitAsync(pollNotify, 0, notifyBefore, 5_000)
      expect(waitNotified.async).toBe(true)
      expect(
        (
          await server.call<{ errno: number }>({
            op: "shutdown",
            fd: accepted.fd,
            how: NET_SHUT_WR,
          })
        ).errno,
      ).toBe(SUCCESS)
      const [polled, wakeResult] = await Promise.all([pollP, waitNotified.value])
      expect(wakeResult).toBe("ok")
      expect(Atomics.load(pollNotify, 0)).toBeGreaterThan(notifyBefore)
      expect(polled.errno).toBe(SUCCESS)
      expect(polled.nevents).toBe(1)
      expect(polled.events[0]!.userdata).toBe(WASI_POLL_FD_USERDATA)
      expect(polled.events[0]!.error).toBe(SUCCESS)
      expect(polled.events[0]!.type).toBe(WASI_EVENTTYPE_FD_READ)

      const eof = await client.call<{ errno: number; read: number }>({
        op: "recv",
        fd: cli.fd,
        len: 64,
        flags: 0,
      })
      expect(eof.errno).toBe(SUCCESS)
      expect(eof.read).toBe(0)

      await client.call({ op: "close", fd: cli.fd })
      await server.call({ op: "close", fd: accepted.fd })
      await server.call({ op: "close", fd: listen.fd })
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("sibling-thread concurrent close safety and close-while-accept wakeup", async () => {
    const h = await createNetHarness()
    try {
      await h.fs.mkdirp("/run")
      const t1 = await h.spawnWorker()
      const t2 = await h.spawnWorker({ siblingOf: t1.identity })

      // 1. With a dup'd FD retaining the socket OFD, closing sr lets in-flight parked recv receive "safe".
      const pair = await t1.call<{ errno: number; fds: number[] }>({
        op: "socketpair",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(pair.errno).toBe(SUCCESS)
      const [sr, sw] = pair.fds as [number, number]
      const srDup = (await t1.call<{ fd: number }>({ op: "dup", fd: sr })).fd
      const srKernel = await t1.call<{ kernelFd: number; slotIncarnation: number }>({
        op: "kernelFdOf",
        fd: sr,
      })
      const srDupKernel = await t1.call<{ kernelFd: number; slotIncarnation: number }>({
        op: "kernelFdOf",
        fd: srDup,
      })
      const swKernel = await t1.call<{ kernelFd: number; slotIncarnation: number }>({
        op: "kernelFdOf",
        fd: sw,
      })
      const swT2 = (
        await t2.call<{ fd: number }>({
          op: "adoptSocket",
          kernelFd: swKernel.kernelFd,
          slotIncarnation: swKernel.slotIncarnation,
        })
      ).fd

      const srEp = await endpointForFd(h, t1, sr)
      const { done: parkedKeep } = await startAndWaitParked(srEp, "onStateChange", () =>
        t1.call<{ errno: number; read: number; data: Uint8Array }>({
          op: "recv",
          fd: sr,
          len: 4,
          flags: 0,
        }),
      )
      await t2.call({ op: "fsClose", fd: srKernel.kernelFd })
      const sent = await t2.call<{ errno: number; written: number }>({
        op: "send",
        fd: swT2,
        data: enc.encode("safe"),
        flags: 0,
      })
      expect(sent.errno).toBe(SUCCESS)
      expect(sent.written).toBe(4)
      const got = await parkedKeep
      expect(got.errno).toBe(SUCCESS)
      expect(dec.decode(got.data)).toBe("safe")

      // 2. Closing the LAST FD to the read end wakes a parked reader immediately and yields EPIPE on peer.
      const { done: parkedLast } = await startAndWaitParked(srEp, "onStateChange", () =>
        t1.call<{ errno: number; read: number }>({
          op: "recv",
          fd: srDup,
          len: 4,
          flags: 0,
        }),
      )
      await t2.call({ op: "fsClose", fd: srDupKernel.kernelFd })
      const woke = await parkedLast
      expect(woke.errno === SUCCESS || woke.errno === EBADF).toBe(true)
      if (woke.errno === SUCCESS) expect(woke.read).toBe(0)
      const broken = await t2.call<{ errno: number }>({
        op: "send",
        fd: swT2,
        data: enc.encode("x"),
        flags: NET_MSG_NOSIGNAL,
      })
      expect(broken.errno).toBe(EPIPE)
      await t2.call({ op: "close", fd: swT2 })

      // 3. Closing a listening socket while a sibling thread is parked in accept4 wakes with EBADF.
      const srv = await t1.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(
        (
          await t1.call<{ errno: number }>({
            op: "bind",
            fd: srv.fd,
            addr: unixAddr("/run/close-accept.sock"),
          })
        ).errno,
      ).toBe(SUCCESS)
      expect(
        (await t1.call<{ errno: number }>({ op: "listen", fd: srv.fd, backlog: 4 })).errno,
      ).toBe(SUCCESS)
      const srvKernel = await t1.call<{ kernelFd: number; slotIncarnation: number }>({
        op: "kernelFdOf",
        fd: srv.fd,
      })
      const srvT2 = (
        await t2.call<{ fd: number }>({
          op: "adoptSocket",
          kernelFd: srvKernel.kernelFd,
          slotIncarnation: srvKernel.slotIncarnation,
        })
      ).fd
      const srvEp = await endpointForFd(h, t1, srv.fd)
      const { done: acceptP } = await startAndWaitParked(srvEp, "onStateChange", () =>
        t2.call<{ errno: number; fd: number }>({
          op: "accept4",
          fd: srvT2,
          flags: 0,
          omitAddr: true,
        }),
      )
      await t1.call({ op: "close", fd: srv.fd })
      expect((await acceptP).errno).toBe(EBADF)
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("parked accept4 does not starve concurrent VFS operations on sibling lanes", async () => {
    const h = await createNetHarness()
    try {
      await h.fs.mkdirp("/run")
      const acceptor = await h.spawnWorker()
      const runner = await h.spawnWorker({ siblingOf: acceptor.identity })
      const connector = await h.spawnWorker()

      const srv = await acceptor.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(
        (
          await acceptor.call<{ errno: number }>({
            op: "bind",
            fd: srv.fd,
            addr: unixAddr("/run/parked.sock"),
          })
        ).errno,
      ).toBe(SUCCESS)
      expect(
        (await acceptor.call<{ errno: number }>({ op: "listen", fd: srv.fd, backlog: 4 })).errno,
      ).toBe(SUCCESS)

      const srvEp = await endpointForFd(h, acceptor, srv.fd)
      const { done: parkedAccept } = await startAndWaitParked(srvEp, "onStateChange", () =>
        acceptor.call<{ errno: number; fd: number }>({
          op: "accept4",
          fd: srv.fd,
          flags: 0,
          omitAddr: true,
        }),
      )

      // Sibling thread runs 50 full VFS create/write/stat/unlink cycles while accept4 is parked.
      const cycled = await runner.call<{ count: number }>({
        op: "fsCycle",
        prefix: "/run/fast",
        count: 50,
      })
      expect(cycled.count).toBe(50)

      const cli = await connector.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(
        (
          await connector.call<{ errno: number }>({
            op: "connect",
            fd: cli.fd,
            addr: unixAddr("/run/parked.sock"),
          })
        ).errno,
      ).toBe(SUCCESS)
      const accepted = await parkedAccept
      expect(accepted.errno).toBe(SUCCESS)

      await connector.call({ op: "close", fd: cli.fd })
      await acceptor.call({ op: "close", fd: accepted.fd })
      await acceptor.call({ op: "close", fd: srv.fd })
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("parked short recv never reenters or double-consumes across chunks", async () => {
    const h = await createNetHarness()
    try {
      const p1 = await h.spawnWorker()
      const p2 = await h.spawnWorker({ siblingOf: p1.identity })

      const pair = await p1.call<{ errno: number; fds: number[] }>({
        op: "socketpair",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(pair.errno).toBe(SUCCESS)
      const [sA, sB] = pair.fds as [number, number]
      const sBKernel = await p1.call<{ kernelFd: number; slotIncarnation: number }>({
        op: "kernelFdOf",
        fd: sB,
      })
      const sBP2 = (
        await p2.call<{ fd: number }>({
          op: "adoptSocket",
          kernelFd: sBKernel.kernelFd,
          slotIncarnation: sBKernel.slotIncarnation,
        })
      ).fd

      const sBEp = await endpointForFd(h, p1, sB)
      const { done: parked } = await startAndWaitParked(sBEp, "onStateChange", () =>
        p2.call<{ errno: number; read: number; data: Uint8Array }>({
          op: "recv",
          fd: sBP2,
          len: 2,
          flags: 0,
        }),
      )
      await p1.call({ op: "send", fd: sA, data: enc.encode("123456"), flags: 0 })
      await p1.call({ op: "send", fd: sA, data: enc.encode("789"), flags: 0 })

      const m1 = await parked
      expect(m1.errno).toBe(SUCCESS)
      expect(dec.decode(m1.data)).toBe("12")

      let remaining = ""
      while (remaining.length < 7) {
        const next = await p2.call<{ errno: number; read: number; data: Uint8Array }>({
          op: "recv",
          fd: sBP2,
          len: 16,
          flags: 0,
        })
        expect(next.errno).toBe(SUCCESS)
        expect(next.read).toBeGreaterThan(0)
        remaining += dec.decode(next.data)
      }
      expect(remaining).toBe("3456789")

      await p1.call({ op: "close", fd: sA })
      await p1.call({ op: "close", fd: sB })
      await p2.call({ op: "close", fd: sBP2 })
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test("rights attenuation, invalid shutdown EINVAL, backlog=1 blocking/nonblocking connect, and lossless EMFILE accept4", async () => {
    const h = await createNetHarness()
    try {
      await h.fs.mkdirp("/run")
      const p1 = await h.spawnWorker()
      const p2 = await h.spawnWorker({ siblingOf: p1.identity })

      // 1. Both read and write rights attenuation: verify worker-side ABI checks AND direct
      // KernelSocketClient -> KernelSocketRouter SlotAccess enforcement (bypassing DescriptorTable).
      const pair = await p1.call<{ errno: number; fds: number[] }>({
        op: "socketpair",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(pair.errno).toBe(SUCCESS)
      const [sA, sB] = pair.fds as [number, number]
      const grantA = await p1.call<{
        kernelFd: number
        descId: number
        slotIncarnation: number
      }>({ op: "kernelFdOf", fd: sA })
      const grantB = await p1.call<{
        kernelFd: number
        descId: number
        slotIncarnation: number
      }>({ op: "kernelFdOf", fd: sB })

      const seqWord = new Int32Array(p1.laneSab, NET_WORD_SEQ * 4, 1)

      expect(
        (
          await p1.call<{ ok: number }>({
            op: "setRights",
            fd: sA,
            rightsHex: `0x${(RIGHT_FD_READ | RIGHT_SOCK_SHUTDOWN).toString(16)}`,
          })
        ).ok,
      ).toBe(SUCCESS)
      const seqBeforeSend = Atomics.load(seqWord, 0)
      expect(
        (await p1.call<{ errno: number }>({ op: "send", fd: sA, data: enc.encode("no"), flags: 0 }))
          .errno,
      ).toBe(EACCES)
      expect(Atomics.load(seqWord, 0)).toBe(seqBeforeSend)
      expect(
        (
          await p1.call<{ errno: number }>({
            op: "rawSend",
            grant: grantA,
            data: enc.encode("no-router"),
            flags: 0,
          })
        ).errno,
      ).toBe(EACCES)
      expect(Atomics.load(seqWord, 0)).toBeGreaterThan(seqBeforeSend)

      expect(
        (
          await p1.call<{ ok: number }>({
            op: "setRights",
            fd: sB,
            rightsHex: `0x${(RIGHT_FD_WRITE | RIGHT_SOCK_SHUTDOWN).toString(16)}`,
          })
        ).ok,
      ).toBe(SUCCESS)
      const seqBeforeRecv = Atomics.load(seqWord, 0)
      expect(
        (
          await p1.call<{ errno: number }>({
            op: "recv",
            fd: sB,
            len: 16,
            flags: NET_MSG_DONTWAIT,
          })
        ).errno,
      ).toBe(EACCES)
      expect(Atomics.load(seqWord, 0)).toBe(seqBeforeRecv)
      expect(
        (
          await p1.call<{ errno: number }>({
            op: "rawRecv",
            grant: grantB,
            len: 16,
            flags: NET_MSG_DONTWAIT,
          })
        ).errno,
      ).toBe(EACCES)
      expect(Atomics.load(seqWord, 0)).toBeGreaterThan(seqBeforeRecv)

      // Positive control on the same raw KernelSocketClient path: allowed directions still work.
      const rawSent = await p1.call<{ errno: number; written: number }>({
        op: "rawSend",
        grant: grantB,
        data: enc.encode("router-ok"),
        flags: 0,
      })
      expect(rawSent.errno).toBe(SUCCESS)
      expect(rawSent.written).toBe(9)
      const rawGot = await p1.call<{ errno: number; read: number; data: Uint8Array }>({
        op: "rawRecv",
        grant: grantA,
        len: 16,
        flags: 0,
      })
      expect(rawGot.errno).toBe(SUCCESS)
      expect(rawGot.read).toBe(9)
      expect(dec.decode(rawGot.data)).toBe("router-ok")
      await p1.call({ op: "close", fd: sA })
      await p1.call({ op: "close", fd: sB })

      // 2. Backlog=1 full: invalid shutdown(99) -> EINVAL, nonblocking connect -> EAGAIN, blocking connect parks until accept4().
      const srv = await p1.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(
        (
          await p1.call<{ errno: number }>({
            op: "bind",
            fd: srv.fd,
            addr: unixAddr("/run/r2-sock.sock"),
          })
        ).errno,
      ).toBe(SUCCESS)
      expect(
        (await p1.call<{ errno: number }>({ op: "listen", fd: srv.fd, backlog: 1 })).errno,
      ).toBe(SUCCESS)

      const c1 = await p1.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(
        (
          await p1.call<{ errno: number }>({
            op: "connect",
            fd: c1.fd,
            addr: unixAddr("/run/r2-sock.sock"),
          })
        ).errno,
      ).toBe(SUCCESS)
      expect((await p1.call<{ errno: number }>({ op: "shutdown", fd: c1.fd, how: 99 })).errno).toBe(
        EINVAL,
      )

      const cNb = await p1.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM | NET_SOCK_NONBLOCK,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(
        (
          await p1.call<{ errno: number }>({
            op: "connect",
            fd: cNb.fd,
            addr: unixAddr("/run/r2-sock.sock"),
          })
        ).errno,
      ).toBe(EAGAIN)
      await p1.call({ op: "close", fd: cNb.fd })

      const cBlk = await p2.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      const srvEp = await endpointForFd(h, p1, srv.fd)
      const { done: connectP } = await startAndWaitParked(srvEp, "waitForBacklogSpace", () =>
        p2.call<{ errno: number }>({
          op: "connect",
          fd: cBlk.fd,
          addr: unixAddr("/run/r2-sock.sock"),
        }),
      )
      const a1 = await p1.call<{ errno: number; fd: number }>({
        op: "accept4",
        fd: srv.fd,
        flags: 0,
        omitAddr: true,
      })
      expect(a1.errno).toBe(SUCCESS)
      expect((await connectP).errno).toBe(SUCCESS)
      const a2 = await p1.call<{ errno: number; fd: number }>({
        op: "accept4",
        fd: srv.fd,
        flags: 0,
        omitAddr: true,
      })
      expect(a2.errno).toBe(SUCCESS)
      await p1.call({ op: "close", fd: a1.fd })
      await p1.call({ op: "close", fd: a2.fd })
      await p1.call({ op: "close", fd: c1.fd })
      await p2.call({ op: "close", fd: cBlk.fd })

      // 3. accept4() on EMFILE does NOT dequeue/strand the pending connection.
      const peerClient = await h.spawnWorker()
      const cFull = await peerClient.call<{ errno: number; fd: number }>({
        op: "socket",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(
        (
          await peerClient.call<{ errno: number }>({
            op: "connect",
            fd: cFull.fd,
            addr: unixAddr("/run/r2-sock.sock"),
          })
        ).errno,
      ).toBe(SUCCESS)
      await peerClient.call({
        op: "send",
        fd: cFull.fd,
        data: enc.encode("survived-emfile"),
        flags: 0,
      })

      // Make the listener nonblocking so a regression that loses the queued peer on EMFILE
      // fails immediately with EAGAIN on the recovery accept4 instead of parking until timeout.
      expect(
        (
          await p1.call<{ errno: number }>({
            op: "wasiFdstatSetFlags",
            fd: srv.fd,
            fdflags: FDFLAG_NONBLOCK,
          })
        ).errno,
      ).toBe(SUCCESS)

      const { fds: fillerFds } = await p1.call<{ fds: number[] }>({
        op: "fillFds",
        seedPath: "/run/emfile-seed.txt",
      })
      expect(fillerFds.length).toBeGreaterThan(0)

      expect(
        (
          await p1.call<{ errno: number }>({
            op: "accept4",
            fd: srv.fd,
            flags: NET_SOCK_NONBLOCK,
            omitAddr: true,
          })
        ).errno,
      ).toBe(EMFILE)

      // Free 1 FD slot -> pending connection MUST still be in backlog and deliver its data!
      const freed = fillerFds.pop()!
      await p1.call({ op: "closeFds", fds: [freed] })
      const recovered = await p1.call<{ errno: number; fd: number }>({
        op: "accept4",
        fd: srv.fd,
        flags: NET_SOCK_NONBLOCK,
        omitAddr: true,
      })
      expect(recovered.errno).toBe(SUCCESS)
      const payload = await p1.call<{ errno: number; data: Uint8Array }>({
        op: "recv",
        fd: recovered.fd,
        len: 32,
        flags: 0,
      })
      expect(payload.errno).toBe(SUCCESS)
      expect(dec.decode(payload.data)).toBe("survived-emfile")

      await p1.call({ op: "close", fd: recovered.fd })
      await peerClient.call({ op: "close", fd: cFull.fd })
      await p1.call({ op: "close", fd: srv.fd })
      await p1.call({ op: "closeFds", fds: fillerFds })
    } finally {
      await h.dispose()
    }
  }, 30_000)
  test("a send after the peer's reset fails EPIPE through the router and leaves ECONNRESET for the read", async () => {
    const h = await createNetHarness()
    try {
      const worker = await h.spawnWorker()
      const pair = await worker.call<{ errno: number; fds: number[] }>({
        op: "socketpair",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM | NET_SOCK_CLOEXEC,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(pair.errno).toBe(SUCCESS)
      const [survivor, closing] = pair.fds as [number, number]
      const sent = await worker.call<{ errno: number }>({
        op: "send",
        fd: survivor,
        data: enc.encode("x"),
        flags: 0,
      })
      expect(sent.errno).toBe(SUCCESS)
      // Closing with that byte unread resets the survivor, as unix_release_sock does.
      expect((await worker.call<{ errno: number }>({ op: "close", fd: closing })).errno).toBe(
        SUCCESS,
      )
      // unix_stream_sendmsg never takes the pending error: the send fails EPIPE.
      const failed = await worker.call<{ errno: number; sigpipeCount: number }>({
        op: "send",
        fd: survivor,
        data: enc.encode("y"),
        flags: NET_MSG_NOSIGNAL,
      })
      expect(failed).toMatchObject({ errno: EPIPE, sigpipeCount: 0 })
      const reset = await worker.call<{ errno: number }>({
        op: "recv",
        fd: survivor,
        len: 8,
        flags: 0,
      })
      expect(reset.errno).toBe(ECONNRESET)
      const end = await worker.call<{ errno: number; read: number }>({
        op: "recv",
        fd: survivor,
        len: 8,
        flags: 0,
      })
      expect(end).toMatchObject({ errno: SUCCESS, read: 0 })
    } finally {
      await h.dispose()
    }
  }, 30_000)
  test("an empty send fails EPIPE and raises SIGPIPE once the peer closed", async () => {
    const h = await createNetHarness()
    try {
      const worker = await h.spawnWorker()
      const pair = await worker.call<{ errno: number; fds: number[] }>({
        op: "socketpair",
        domain: NET_DOMAIN_UNIX,
        type: NET_TYPE_STREAM | NET_SOCK_CLOEXEC,
        protocol: NET_PROTO_DEFAULT,
      })
      expect(pair.errno).toBe(SUCCESS)
      const [survivor, closing] = pair.fds as [number, number]
      const live = await worker.call<{ errno: number; written: number; sigpipeCount: number }>({
        op: "send",
        fd: survivor,
        data: new Uint8Array(0),
        flags: 0,
      })
      expect(live).toMatchObject({ errno: SUCCESS, written: 0 })
      expect((await worker.call<{ errno: number }>({ op: "close", fd: closing })).errno).toBe(
        SUCCESS,
      )
      // unix_stream_sendmsg checks SEND_SHUTDOWN before it looks at the size.
      const failed = await worker.call<{ errno: number; sigpipeCount: number }>({
        op: "send",
        fd: survivor,
        data: new Uint8Array(0),
        flags: 0,
      })
      expect(failed).toMatchObject({ errno: EPIPE, sigpipeCount: live.sigpipeCount + 1 })
      const suppressed = await worker.call({
        op: "send",
        fd: survivor,
        data: new Uint8Array(0),
        flags: NET_MSG_NOSIGNAL,
      })
      expect(suppressed).toMatchObject({ errno: EPIPE, sigpipeCount: failed.sigpipeCount })
    } finally {
      await h.dispose()
    }
  }, 30_000)

  test.each(["wasiWrite", "wasiSockSend"] as const)(
    "empty %s after SHUT_WR fails EPIPE and raises SIGPIPE once",
    async (op) => {
      const h = await createNetHarness()
      try {
        const worker = await h.spawnWorker()
        const pair = await worker.call<{ errno: number; fds: number[] }>({
          op: "socketpair",
          domain: NET_DOMAIN_UNIX,
          type: NET_TYPE_STREAM | NET_SOCK_CLOEXEC,
          protocol: NET_PROTO_DEFAULT,
        })
        expect(pair.errno).toBe(SUCCESS)
        const [writer] = pair.fds as [number, number]
        const live = await worker.call<{ errno: number; written: number; sigpipeCount: number }>({
          op,
          fd: writer,
          data: new Uint8Array(0),
        })
        expect(live).toMatchObject({ errno: SUCCESS, written: 0 })
        const shut = await worker.call<{ errno: number }>({
          op: "shutdown",
          fd: writer,
          how: NET_SHUT_WR,
        })
        expect(shut.errno).toBe(SUCCESS)
        // A socket's write reaches sendmsg, which fails a shut socket before it looks at the size.
        const failed = await worker.call<{ errno: number; sigpipeCount: number }>({
          op,
          fd: writer,
          data: new Uint8Array(0),
        })
        expect(failed).toMatchObject({ errno: EPIPE, sigpipeCount: live.sigpipeCount + 1 })
      } finally {
        await h.dispose()
      }
    },
    30_000,
  )
})
