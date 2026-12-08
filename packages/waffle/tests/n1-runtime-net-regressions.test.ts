import { afterEach, expect, test } from "bun:test";
import { createRuntime } from "../runtime.js";
import { defineProgramPackage, installPrograms } from "../programs/index.js";
import { NetConnectError, type NetConnect } from "../browser/net/outbound.ts";
import {
  NET_DOMAIN_INET4,
  NET_DOMAIN_UNIX,
  NET_LANE_BYTES,
  NET_LANE_HEADER_BYTES,
  NET_LANE_PAYLOAD_BYTES,
  NET_MSG_PEEK,
  NET_MSG_WAITALL,
  NET_PROTO_TCP,
  NET_REPLY_DONE,
  NET_REPLY_RESTART,
  NET_REPLY_RESTART_NOHAND,
  NET_SOCK_NONBLOCK,
  NET_SOL_SOCKET,
  NET_SO_ERROR,
  NET_SO_SNDTIMEO,
  NET_STATE_DONE,
  NET_STATE_IDLE,
  NET_STATE_PENDING,
  NET_TYPE_STREAM,
  NET_WORD_ARG0,
  NET_WORD_ARG1,
  NET_WORD_ARG2,
  NET_WORD_CANCEL,
  NET_WORD_DESC_ID,
  NET_WORD_FD,
  NET_WORD_INCARNATION,
  NET_WORD_OP,
  NET_WORD_PAYLOAD_LEN,
  NET_WORD_REPLY_ERRNO,
  NET_WORD_REPLY_KIND,
  NET_WORD_REPLY_LEN,
  NET_WORD_REPLY_VAL0,
  NET_WORD_REPLY_VAL1,
  NET_WORD_REPLY_VAL2,
  NET_WORD_SEQ,
  NET_WORD_STATE,
  NetOp,
  encodeWireSockAddr,
  type NetOpCode,
  type SocketLaneMessage,
} from "../browser/net/socket-lane-layout.ts";
import { createRuntimeNetImports } from "../browser/worker/socket-abi.ts";
import type {
  KernelSocketClient,
  KernelSocketStreamHost,
} from "../browser/worker/socket-client.ts";
import {
  EAGAIN,
  EBADF,
  ECONNREFUSED,
  EINPROGRESS,
  EINVAL,
  SUCCESS,
} from "../core/control/errno.ts";
import {
  DescriptorTable,
  OpenDescription,
  type Readiness,
  type Stream,
} from "../core/descriptors.ts";
import { FilesystemError } from "../core/filesystem.ts";
import { RIGHT_POLL_FD_READWRITE } from "../core/rights.ts";
import { Wasi } from "../core/wasi.ts";
import { ProcessABI } from "../proc/abi.ts";
import { createLocalSignalTransport } from "../proc/signals.ts";
import { Signal } from "../proc/types.ts";
import { readSharedSlot } from "../vfs/kernel/slot-table.ts";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.ts";
import { createNetHarness, type NetTestHarness } from "./fixtures/n1-socket-harness.js";
import { buildNetForkChildSigpipeWasm } from "./fixtures/n1-wasm-programs.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

const activeRuntimes: ReturnType<typeof createRuntime>[] = [];

afterEach(async () => {
  while (activeRuntimes.length > 0) {
    const rt = activeRuntimes.pop()!;
    await rt.dispose().catch(() => {});
  }
});

interface RawLaneSession {
  readonly h: NetTestHarness;
  readonly slotWords: Int32Array;
  readonly words: Int32Array;
  readonly payload: Uint8Array;
  readonly port: MessagePort;
  sendRaw(req: {
    op: NetOpCode;
    fd?: number;
    descId?: number;
    incarnation?: number;
    arg0?: number;
    arg1?: number;
    arg2?: number;
    bytes?: Uint8Array;
    preCancel?: boolean;
  }): { readonly seq: number; readonly done: Promise<RawReply> };
  dispose(): Promise<void>;
}

interface RawReply {
  readonly kind: number;
  readonly errno: number;
  readonly val0: number;
  readonly val1: number;
  readonly val2: number;
  readonly payload: Uint8Array;
}

async function createRawLaneSession(connect?: NetConnect): Promise<RawLaneSession> {
  const h = await createNetHarness();
  const identity = h.fs.createIdentity();
  const conn = h.fs.connect(identity);
  const vfs = new VfsRuntimeClient(conn);
  const slotWords = new Int32Array(identity.slotTable!);
  const laneSab = new SharedArrayBuffer(NET_LANE_BYTES);
  const words = new Int32Array(laneSab, 0, NET_LANE_HEADER_BYTES / 4);
  const payload = new Uint8Array(laneSab, NET_LANE_HEADER_BYTES, NET_LANE_PAYLOAD_BYTES);
  const ch = new MessageChannel();
  const attached = await h.router.attachWorker({
    vfsPid: identity.pid,
    slotTable: identity.slotTable!,
    lane: laneSab,
    port: ch.port1,
    connect,
  });
  let seqCounter = 1;
  return {
    h,
    slotWords,
    words,
    payload,
    port: ch.port2,
    sendRaw(req) {
      const seq = seqCounter++;
      const slot = req.fd !== undefined ? readSharedSlot(slotWords, req.fd) : undefined;
      Atomics.store(words, NET_WORD_CANCEL, req.preCancel ? 1 : 0);
      Atomics.store(words, NET_WORD_SEQ, seq);
      Atomics.store(words, NET_WORD_OP, req.op);
      Atomics.store(words, NET_WORD_FD, req.fd ?? -1);
      Atomics.store(words, NET_WORD_DESC_ID, req.descId ?? slot?.descId ?? 0);
      Atomics.store(words, NET_WORD_INCARNATION, req.incarnation ?? slot?.slotIncarnation ?? 0);
      Atomics.store(words, NET_WORD_ARG0, (req.arg0 ?? 0) | 0);
      Atomics.store(words, NET_WORD_ARG1, (req.arg1 ?? 0) | 0);
      Atomics.store(words, NET_WORD_ARG2, (req.arg2 ?? 0) | 0);
      const len = req.bytes?.byteLength ?? 0;
      if (req.bytes && len > 0) payload.set(req.bytes, 0);
      Atomics.store(words, NET_WORD_PAYLOAD_LEN, len);
      Atomics.store(words, NET_WORD_STATE, NET_STATE_PENDING);
      ch.port2.postMessage({ type: "request", seq } satisfies SocketLaneMessage);
      const done = (async (): Promise<RawReply> => {
        while (Atomics.load(words, NET_WORD_STATE) !== NET_STATE_DONE) {
          await new Promise((r) => setTimeout(r, 2));
        }
        const replyLen = Atomics.load(words, NET_WORD_REPLY_LEN);
        const res: RawReply = {
          kind: Atomics.load(words, NET_WORD_REPLY_KIND),
          errno: Atomics.load(words, NET_WORD_REPLY_ERRNO),
          val0: Atomics.load(words, NET_WORD_REPLY_VAL0),
          val1: Atomics.load(words, NET_WORD_REPLY_VAL1),
          val2: Atomics.load(words, NET_WORD_REPLY_VAL2),
          payload: replyLen > 0 ? payload.slice(0, replyLen) : new Uint8Array(0),
        };
        Atomics.store(words, NET_WORD_STATE, NET_STATE_IDLE);
        return res;
      })();
      return { seq, done };
    },
    async dispose() {
      ch.port2.close();
      await attached.detach();
      vfs.dispose();
      await h.fs.quiesce(identity);
      await h.fs.reap(identity);
      await h.dispose();
    },
  };
}

// ---------------------------------------------------------------------------
// R2 P1 #1: Cancelled recv / MSG_PEEK must not consume or snapshot after wake
// ---------------------------------------------------------------------------

test("R2 P1 #1: post-wake cancelled recv and MSG_PEEK consume zero bytes while partial MSG_WAITALL still commits", async () => {
  const s = await createRawLaneSession();
  try {
    const pair = await s.sendRaw({
      op: NetOp.SOCKETPAIR,
      arg0: NET_DOMAIN_UNIX,
      arg1: NET_TYPE_STREAM,
    }).done;
    expect(pair.errno).toBe(SUCCESS);
    const [fdA, fdB] = [pair.val0, pair.val2];
    const epA = s.h.sockets.get(readSharedSlot(s.slotWords, fdA)!.endpointId)!;
    const epB = s.h.sockets.get(readSharedSlot(s.slotWords, fdB)!.endpointId)!;

    // 1. Ordinary blocking recv parks -> NET_WORD_CANCEL published BEFORE data arrives -> data wakes waitEndpointChange
    //    -> recvLoop MUST observe cancel and return RESTART without consuming a single byte!
    const pendingRecv = s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: 0 });
    await new Promise((r) => setTimeout(r, 15));
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    expect(epA.writeBytes(enc.encode("keep-me")).kind).toBe("sent");
    const recvRes = await pendingRecv.done;
    expect(recvRes.kind).toBe(NET_REPLY_RESTART);
    expect(epB.queuedBytes).toBe(7);

    // Drain cleanly first so next test starts empty.
    const drained = await s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: 0 }).done;
    expect(drained.errno).toBe(SUCCESS);
    expect(dec.decode(drained.payload)).toBe("keep-me");
    expect(epB.queuedBytes).toBe(0);

    // 2. Ordinary MSG_PEEK parks -> NET_WORD_CANCEL published BEFORE data arrives -> MUST return RESTART, not snapshot!
    const pendingPeek = s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: NET_MSG_PEEK });
    await new Promise((r) => setTimeout(r, 15));
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    expect(epA.writeBytes(enc.encode("peek-me")).kind).toBe("sent");
    const peekRes = await pendingPeek.done;
    expect(peekRes.kind).toBe(NET_REPLY_RESTART);
    expect(epB.queuedBytes).toBe(7);

    // 3. MSG_WAITALL with already-observed partial bytes STILL commits partial bytes when cancelled mid-wait.
    const waitAll = s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: NET_MSG_WAITALL });
    await new Promise((r) => setTimeout(r, 15));
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    s.port.postMessage({ type: "cancel", seq: waitAll.seq } satisfies SocketLaneMessage);
    const partialRes = await waitAll.done;
    expect(partialRes.kind).toBe(NET_REPLY_DONE);
    expect(partialRes.errno).toBe(SUCCESS);
    expect(dec.decode(partialRes.payload)).toBe("peek-me");
  } finally {
    await s.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R2 P1 #2: Interrupted outbound connect aborts/disarms the pending attempt
// ---------------------------------------------------------------------------

test("R2 P1 #2: interrupted blocking outbound connect aborts pending attempt so late open never connects", async () => {
  let closeCalls = 0;
  let openGate: PromiseWithResolvers<Awaited<ReturnType<NetConnect>>> | undefined;
  const connect: NetConnect = () => {
    openGate = Promise.withResolvers<Awaited<ReturnType<NetConnect>>>();
    return openGate.promise;
  };

  const s = await createRawLaneSession(connect);
  try {
    const created = await s.sendRaw({
      op: NetOp.SOCKET,
      arg0: NET_DOMAIN_INET4,
      arg1: NET_TYPE_STREAM,
      arg2: NET_PROTO_TCP,
    }).done;
    expect(created.errno).toBe(SUCCESS);
    const fd = created.val0;
    const ep = s.h.sockets.get(readSharedSlot(s.slotWords, fd)!.endpointId)!;

    const pendingConn = s.sendRaw({
      op: NetOp.CONNECT,
      fd,
      bytes: encodeWireSockAddr({ domain: 1, address: "203.0.113.20", port: 443 }),
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(ep.state).toBe("connecting");

    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    s.port.postMessage({ type: "cancel", seq: pendingConn.seq } satisfies SocketLaneMessage);
    const res = await pendingConn.done;
    expect(res.kind).toBe(NET_REPLY_RESTART_NOHAND);
    expect(ep.state).toBe("unbound");

    // Late connector completion after EINTR MUST close the late connection and NEVER connect the socket!
    openGate!.resolve({
      readable: new ReadableStream<Uint8Array>({
        cancel() {
          closeCalls++;
        },
      }),
      writable: new WritableStream<Uint8Array>({
        abort() {
          closeCalls++;
        },
        close() {
          closeCalls++;
        },
      }),
      remote: { address: "203.0.113.20", family: "IPv4", port: 443 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(closeCalls).toBeGreaterThanOrEqual(1);
    expect(ep.state).toBe("unbound");
    expect(ep.peerAddr).toBeUndefined();
  } finally {
    await s.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R2 P1 #3: Failed nonblocking connect wakes both poll_oneoff & runtime_proc.poll
// ---------------------------------------------------------------------------

test("R2 P1 #3: failed nonblocking connect wakes both WASI poll_oneoff and runtime_proc.poll with SO_ERROR", async () => {
  const gates: PromiseWithResolvers<Awaited<ReturnType<NetConnect>>>[] = [];
  const connect: NetConnect = () => {
    const gate = Promise.withResolvers<Awaited<ReturnType<NetConnect>>>();
    gates.push(gate);
    return gate.promise;
  };

  const h = await createNetHarness();
  try {
    // Part A: WASI poll_oneoff(FD_WRITE) wakes on failed nonblocking connect in real Worker.
    const w = await h.spawnWorker({ connect });
    const sock = await w.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM | NET_SOCK_NONBLOCK,
      protocol: NET_PROTO_TCP,
    });
    expect(sock.errno).toBe(SUCCESS);
    const conn = await w.call<{ errno: number }>({
      op: "connect",
      fd: sock.fd,
      addr: encodeWireSockAddr({ domain: 1, address: "203.0.113.30", port: 443 })!,
    });
    expect(conn.errno).toBe(EINPROGRESS);

    const pollPending = w.call<{ errno: number; nevents: number; events: { error: number }[] }>({
      op: "wasiPollOneoff",
      fd: sock.fd,
      eventType: 2,
      timeoutNs: String(3_000_000_000),
    });
    await new Promise((r) => setTimeout(r, 20));
    gates[0]!.reject(new NetConnectError("ECONNREFUSED", "connection refused"));
    const pollRes = await pollPending;
    expect(pollRes.errno).toBe(SUCCESS);
    expect(pollRes.nevents).toBe(1);
    expect(pollRes.events[0]!.error).toBe(ECONNREFUSED);

    const soErr = await w.call<{ errno: number; value: Uint8Array }>({
      op: "getsockopt",
      fd: sock.fd,
      level: NET_SOL_SOCKET,
      optname: NET_SO_ERROR,
      bufLen: 4,
    });
    expect(soErr.errno).toBe(SUCCESS);
    expect(new DataView(soErr.value.buffer, soErr.value.byteOffset, 4).getInt32(0, true)).toBe(
      ECONNREFUSED,
    );

    // Part B: runtime_proc.poll wakes immediately when a socket reports error-only readiness.
    const descriptors = new DescriptorTable();
    let errorState = false;
    let unwatched = 0;
    const fakeErrSocket: Stream = {
      kind: "socket",
      read: () => 0,
      write: () => 0,
      readiness: (): Readiness => ({
        readable: false,
        writable: false,
        hangup: false,
        ...(errorState ? { error: ECONNREFUSED } : {}),
      }),
      unwatchReadiness: () => {
        unwatched++;
      },
      close: () => {},
    };
    const errFd = descriptors.add(new OpenDescription(fakeErrSocket), {
      rightsBase: RIGHT_POLL_FD_READWRITE,
      rightsInheriting: 0n,
    });
    const memory = new WebAssembly.Memory({ initial: 1 });
    const view = new DataView(memory.buffer);
    const procAbi = new ProcessABI({
      pid: 1,
      processIdentity: { pid: 1, parentPid: 0 },
      memory: () => memory,
      descriptors,
      fs: {} as never,
      service: {} as never,
      signals: createLocalSignalTransport(),
    });
    // Subscription at 0: kind=1 (write), id=errFd, userdata=42n
    view.setUint32(0, 1, true);
    view.setUint32(4, errFd, true);
    view.setBigUint64(8, 42n, true);
    expect(procAbi.imports.poll!(0, 1, 0, 64)).toBe(0);
    errorState = true;
    expect(procAbi.imports.poll!(0, 1, 0, 64)).toBe(1);
    expect(view.getBigUint64(64, true)).toBe(42n);
    expect(unwatched).toBe(2);
  } finally {
    await h.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R2 P1 #4: Router rejects zero descId or zero slotIncarnation with EBADF
// ---------------------------------------------------------------------------

test("R2 P1 #4: router rejects fd-bearing requests with zero descId or zero slotIncarnation with EBADF", async () => {
  const s = await createRawLaneSession();
  try {
    const pair = await s.sendRaw({
      op: NetOp.SOCKETPAIR,
      arg0: NET_DOMAIN_UNIX,
      arg1: NET_TYPE_STREAM,
    }).done;
    expect(pair.errno).toBe(SUCCESS);
    const fdA = pair.val0;
    const slot = readSharedSlot(s.slotWords, fdA)!;

    // Zero descId -> EBADF
    const zeroDesc = await s.sendRaw({
      op: NetOp.GETSOCKNAME,
      fd: fdA,
      descId: 0,
      incarnation: slot.slotIncarnation,
    }).done;
    expect(zeroDesc.errno).toBe(EBADF);

    // Zero slotIncarnation -> EBADF
    const zeroInc = await s.sendRaw({
      op: NetOp.GETSOCKNAME,
      fd: fdA,
      descId: slot.descId,
      incarnation: 0,
    }).done;
    expect(zeroInc.errno).toBe(EBADF);

    // Valid descId + valid slotIncarnation -> SUCCESS
    const valid = await s.sendRaw({
      op: NetOp.GETSOCKNAME,
      fd: fdA,
      descId: slot.descId,
      incarnation: slot.slotIncarnation,
    }).done;
    expect(valid.errno).toBe(SUCCESS);
  } finally {
    await s.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R2 P1 #5: Worker validates grant slotIncarnation on adoption
// ---------------------------------------------------------------------------

test("R2 P1 #5: adoptKernelFd and runtime_net.socket reject stale slotIncarnation without touching replacement", async () => {
  const h = await createNetHarness();
  const identity = h.fs.createIdentity();
  const conn = h.fs.connect(identity);
  const vfs = new VfsRuntimeClient(conn);
  try {
    const bridge = h.fs.socketKernelBridge();
    const ctx = await bridge.getProcessContext(identity.pid);
    const ep1 = h.sockets.createSocket(NET_DOMAIN_UNIX, NET_TYPE_STREAM, 0);
    if ("error" in ep1) throw new Error("socket create failed");
    const [inst1] = await bridge.installSocketFds({
      contextKey: ctx.contextKey,
      contextIncarnation: ctx.contextIncarnation,
      ownerToken: 1,
      endpoints: [{ endpointId: ep1.id, cloexec: false, nonBlock: false, rights: 0xffffn }],
    });
    expect(inst1).toBeDefined();
    const staleFd = inst1!.fd;
    const staleInc = inst1!.slotIncarnation;

    // Sibling closes staleFd and installs a replacement socket into the same numeric fd slot.
    const h1 = vfs.adoptKernelFd(staleFd, "socket", staleInc);
    vfs.release(h1);
    const ep2 = h.sockets.createSocket(NET_DOMAIN_UNIX, NET_TYPE_STREAM, 0);
    if ("error" in ep2) throw new Error("socket create 2 failed");
    const [inst2] = await bridge.installSocketFds({
      contextKey: ctx.contextKey,
      contextIncarnation: ctx.contextIncarnation,
      ownerToken: 1,
      endpoints: [{ endpointId: ep2.id, cloexec: false, nonBlock: false, rights: 0xffffn }],
    });
    expect(inst2!.fd).toBe(staleFd);
    expect(inst2!.slotIncarnation).not.toBe(staleInc);

    // Direct adoptKernelFd with staleInc MUST fail with EBADF and leave inst2 intact!
    expect(() => vfs.adoptKernelFd(staleFd, "socket", staleInc)).toThrow(FilesystemError);
    const liveSlot = readSharedSlot(new Int32Array(identity.slotTable!), staleFd)!;
    expect(liveSlot.slotIncarnation).toBe(inst2!.slotIncarnation);
    expect(liveSlot.endpointId).toBe(ep2.id);

    // runtime_net.socket receiving stale (fd, inc) from client returns EBADF without closing inst2!
    const memory = new WebAssembly.Memory({ initial: 1 });
    const descriptors = new DescriptorTable();
    const fakeClient = {
      socket: () => ({
        errno: SUCCESS,
        kernelFd: staleFd,
        slotIncarnation: staleInc,
        cloexec: false,
        nonBlock: false,
      }),
    } as unknown as KernelSocketClient;
    const imports = createRuntimeNetImports({
      client: fakeClient,
      host: vfs as unknown as KernelSocketStreamHost,
      descriptors,
      memory: () => memory,
      checkActive: () => {},
    });
    expect(imports.socket!(NET_DOMAIN_UNIX, NET_TYPE_STREAM, 0, 0)).toBe(EBADF);
    expect(readSharedSlot(new Int32Array(identity.slotTable!), staleFd)!.slotIncarnation).toBe(
      inst2!.slotIncarnation,
    );
  } finally {
    vfs.dispose();
    await h.fs.quiesce(identity);
    await h.fs.reap(identity);
    await h.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R2 P1 #6: Phase 1 fork child default SIGPIPE, SIG_IGN, and post-landing trap
// ---------------------------------------------------------------------------

test("R2 P1 #6: Phase 1 fork child default SIGPIPE commits WIFSIGNALED(SIGPIPE), SIG_IGN survives, post-landing runtime_net traps", async () => {
  const runtime = createRuntime();
  activeRuntimes.push(runtime);
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "n1-fork-sigpipe",
      programs: [
        {
          path: "/usr/bin/fork-sigpipe-dfl",
          source: async () => buildNetForkChildSigpipeWasm("default"),
        },
        {
          path: "/usr/bin/fork-sigpipe-ign",
          source: async () => buildNetForkChildSigpipeWasm("ignore"),
        },
        {
          path: "/usr/bin/fork-sigpipe-trap",
          source: async () => buildNetForkChildSigpipeWasm("post-landing-trap"),
        },
      ],
    }),
  ]);

  // 1. Default SIGPIPE terminates fork child with signaled(13) while parent lands and exits 0.
  const dfl = await runtime.run("/usr/bin/fork-sigpipe-dfl", []);
  expect(dfl.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  expect(dfl.stdout.bytes.byteLength).toBe(8);
  const dflView = new DataView(dfl.stdout.bytes.buffer, dfl.stdout.bytes.byteOffset, 8);
  expect(dflView.getUint32(0, true)).toBe(1); // signaled
  expect(dflView.getUint32(4, true)).toBe(Signal.SIGPIPE); // 13

  // 2. SIG_IGN survives in fork child and exits with EPIPE (64).
  const ign = await runtime.run("/usr/bin/fork-sigpipe-ign", []);
  expect(ign.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  expect(ign.stdout.bytes.byteLength).toBe(8);
  const ignView = new DataView(ign.stdout.bytes.buffer, ign.stdout.bytes.byteOffset, 8);
  expect(ignView.getUint32(0, true)).toBe(0); // exited
  expect(ignView.getUint32(4, true)).toBe(64); // EPIPE

  // 3. Calling runtime_net.* after SIGPIPE terminal landing before fork_restore traps.
  const trapped = await runtime.run("/usr/bin/fork-sigpipe-trap", []);
  expect(!trapped.exit || trapped.exit.kind !== "exited" || trapped.exit.code !== 0).toBe(true);
  expect(dec.decode(trapped.stderr.bytes)).toContain("pending fork landing");
}, 60_000);

// ---------------------------------------------------------------------------
// R2 P2 #7: Page-monotonic callId deadline across multi-frame sends
// ---------------------------------------------------------------------------

test("R2 P2 #7: framed send enforces one Page-monotonic callId deadline across delayed continuation frames", async () => {
  const s = await createRawLaneSession();
  try {
    const pair = await s.sendRaw({
      op: NetOp.SOCKETPAIR,
      arg0: NET_DOMAIN_UNIX,
      arg1: NET_TYPE_STREAM,
    }).done;
    const [fdA, fdB] = [pair.val0, pair.val2];
    const epB = s.h.sockets.get(readSharedSlot(s.slotWords, fdB)!.endpointId)!;

    // SO_SNDTIMEO = 35 ms
    const tv = new Uint8Array(16);
    new DataView(tv.buffer).setBigInt64(8, 35_000n, true);
    expect(
      (
        await s.sendRaw({
          op: NetOp.SETSOCKOPT,
          fd: fdA,
          arg0: NET_SOL_SOCKET,
          arg1: NET_SO_SNDTIMEO,
          bytes: tv,
        }).done
      ).errno,
    ).toBe(SUCCESS);

    // Frame 1 with callId = 77 writes 4 bytes and starts the Page-monotonic 35 ms deadline.
    const f1 = await s.sendRaw({
      op: NetOp.SEND,
      fd: fdA,
      arg0: 0,
      arg1: 77,
      bytes: enc.encode("part"),
    }).done;
    expect(f1.errno).toBe(SUCCESS);
    expect(f1.val0).toBe(4);

    // Wait past the 35 ms Page-monotonic deadline before dispatching frame 2 of the same callId.
    await new Promise((r) => setTimeout(r, 55));
    const f2 = await s.sendRaw({
      op: NetOp.SEND,
      fd: fdA,
      arg0: 0,
      arg1: 77,
      bytes: enc.encode("late"),
    }).done;
    expect(f2.errno).toBe(EAGAIN);
    expect(epB.queuedBytes).toBe(4);

    // A new callId = 78 starts a fresh deadline and succeeds.
    const f3 = await s.sendRaw({
      op: NetOp.SEND,
      fd: fdA,
      arg0: 0,
      arg1: 78,
      bytes: enc.encode("next"),
    }).done;
    expect(f3.errno).toBe(SUCCESS);
    expect(epB.queuedBytes).toBe(8);
  } finally {
    await s.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R2 P2 #8: Poll cleanup unwatches original Stream even if fd is replaced mid-poll
// ---------------------------------------------------------------------------

test("R2 P2 #8: poll_oneoff and runtime_proc.poll unwatch original stream even when fd is replaced mid-poll", () => {
  const makeReplacingStream = (descriptors: DescriptorTable, fdHolder: { fd: number }) => {
    let originalUnwatched = 0;
    let replacementUnwatched = 0;
    const replacement: Stream = {
      kind: "socket",
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: true, writable: true, hangup: false }),
      unwatchReadiness: () => {
        replacementUnwatched++;
      },
      close: () => {},
    };
    const original: Stream = {
      kind: "socket",
      read: () => 0,
      write: () => 0,
      readiness: () => {
        // Simulate a sibling closing and replacing the fd mid-poll!
        descriptors.close(fdHolder.fd);
        descriptors.addAt(fdHolder.fd, new OpenDescription(replacement), {
          rightsBase: RIGHT_POLL_FD_READWRITE,
          rightsInheriting: 0n,
        });
        return { readable: true, writable: true, hangup: false };
      },
      unwatchReadiness: () => {
        originalUnwatched++;
      },
      close: () => {},
    };
    return {
      original,
      counts: () => ({ originalUnwatched, replacementUnwatched }),
    };
  };

  // 1. WASI poll_oneoff
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: {} as never,
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
  });
  const mem1 = new WebAssembly.Memory({ initial: 1 });
  wasi.bindMemory(mem1);
  const holder1 = { fd: -1 };
  const s1 = makeReplacingStream(wasi.descriptors, holder1);
  holder1.fd = wasi.descriptors.add(new OpenDescription(s1.original), {
    rightsBase: RIGHT_POLL_FD_READWRITE,
    rightsInheriting: 0n,
  });
  const v1 = new DataView(mem1.buffer);
  v1.setBigUint64(0, 1n, true);
  v1.setUint8(8, 1); // EVENTTYPE_FD_READ
  v1.setUint32(16, holder1.fd, true);
  const pollMod = new WebAssembly.Module(
    new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x09, 0x01, 0x60, 0x04, 0x7f, 0x7f,
      0x7f, 0x7f, 0x01, 0x7f, 0x02, 0x26, 0x01, 0x16, 0x77, 0x61, 0x73, 0x69, 0x5f, 0x73, 0x6e,
      0x61, 0x70, 0x73, 0x68, 0x6f, 0x74, 0x5f, 0x70, 0x72, 0x65, 0x76, 0x69, 0x65, 0x77, 0x31,
      0x0b, 0x70, 0x6f, 0x6c, 0x6c, 0x5f, 0x6f, 0x6e, 0x65, 0x6f, 0x66, 0x66, 0x00, 0x00,
    ]),
  );
  const wasiImp = wasi.imports(pollMod).wasi_snapshot_preview1 as Record<
    string,
    (...args: number[]) => number
  >;
  expect(wasiImp.poll_oneoff!(0, 64, 1, 128)).toBe(SUCCESS);
  expect(s1.counts().originalUnwatched).toBe(1);
  expect(s1.counts().replacementUnwatched).toBe(0);

  // 2. runtime_proc.poll
  const descriptors2 = new DescriptorTable();
  const holder2 = { fd: -1 };
  const s2 = makeReplacingStream(descriptors2, holder2);
  holder2.fd = descriptors2.add(new OpenDescription(s2.original), {
    rightsBase: RIGHT_POLL_FD_READWRITE,
    rightsInheriting: 0n,
  });
  const mem2 = new WebAssembly.Memory({ initial: 1 });
  const v2 = new DataView(mem2.buffer);
  const procAbi = new ProcessABI({
    pid: 1,
    processIdentity: { pid: 1, parentPid: 0 },
    memory: () => mem2,
    descriptors: descriptors2,
    fs: {} as never,
    service: {} as never,
    signals: createLocalSignalTransport(),
  });
  v2.setUint32(0, 0, true); // read
  v2.setUint32(4, holder2.fd, true);
  v2.setBigUint64(8, 2n, true);
  expect(procAbi.imports.poll!(0, 1, 0, 64)).toBe(1);
  expect(s2.counts().originalUnwatched).toBe(1);
  expect(s2.counts().replacementUnwatched).toBe(0);
});

// ---------------------------------------------------------------------------
// R2 P2 #9: Byte-preserving AF_UNIX abstract names and invalid-UTF-8 path reject
// ---------------------------------------------------------------------------

test("R2 P2 #9: non-UTF-8 AF_UNIX abstract names bind distinctly and round-trip exact bytes; invalid UTF-8 pathname returns EINVAL", async () => {
  const s = await createRawLaneSession();
  try {
    const rawAddrA = new Uint8Array([NET_DOMAIN_UNIX, 0x00, 0xff, 0x80, 0x41]);
    const rawAddrB = new Uint8Array([NET_DOMAIN_UNIX, 0x00, 0xfe, 0x80, 0x41]);
    const rawBadPath = new Uint8Array([NET_DOMAIN_UNIX, 0x2f, 0xff, 0x80]);

    const srvA = (
      await s.sendRaw({
        op: NetOp.SOCKET,
        arg0: NET_DOMAIN_UNIX,
        arg1: NET_TYPE_STREAM | NET_SOCK_NONBLOCK,
      }).done
    ).val0;
    const srvB = (
      await s.sendRaw({
        op: NetOp.SOCKET,
        arg0: NET_DOMAIN_UNIX,
        arg1: NET_TYPE_STREAM | NET_SOCK_NONBLOCK,
      }).done
    ).val0;
    const cli = (
      await s.sendRaw({ op: NetOp.SOCKET, arg0: NET_DOMAIN_UNIX, arg1: NET_TYPE_STREAM }).done
    ).val0;
    const bad = (
      await s.sendRaw({ op: NetOp.SOCKET, arg0: NET_DOMAIN_UNIX, arg1: NET_TYPE_STREAM }).done
    ).val0;

    // Bind both distinct non-UTF-8 abstract names without EADDRINUSE collision.
    expect((await s.sendRaw({ op: NetOp.BIND, fd: srvA, bytes: rawAddrA }).done).errno).toBe(
      SUCCESS,
    );
    expect((await s.sendRaw({ op: NetOp.BIND, fd: srvB, bytes: rawAddrB }).done).errno).toBe(
      SUCCESS,
    );
    expect((await s.sendRaw({ op: NetOp.LISTEN, fd: srvA, arg0: 4 }).done).errno).toBe(SUCCESS);
    expect((await s.sendRaw({ op: NetOp.LISTEN, fd: srvB, arg0: 4 }).done).errno).toBe(SUCCESS);

    // getsockname preserves exact raw bytes.
    const nameA = await s.sendRaw({ op: NetOp.GETSOCKNAME, fd: srvA }).done;
    const nameB = await s.sendRaw({ op: NetOp.GETSOCKNAME, fd: srvB }).done;
    expect(Array.from(nameA.payload)).toEqual(Array.from(rawAddrA));
    expect(Array.from(nameB.payload)).toEqual(Array.from(rawAddrB));

    // Connect to rawAddrA reaches srvA (not srvB) and getpeername preserves exact raw bytes.
    expect((await s.sendRaw({ op: NetOp.CONNECT, fd: cli, bytes: rawAddrA }).done).errno).toBe(
      SUCCESS,
    );
    const peerName = await s.sendRaw({ op: NetOp.GETPEERNAME, fd: cli }).done;
    expect(Array.from(peerName.payload)).toEqual(Array.from(rawAddrA));
    const accA = await s.sendRaw({ op: NetOp.ACCEPT4, fd: srvA, arg0: NET_SOCK_NONBLOCK }).done;
    expect(accA.errno).toBe(SUCCESS);
    const accB = await s.sendRaw({ op: NetOp.ACCEPT4, fd: srvB, arg0: NET_SOCK_NONBLOCK }).done;
    expect(accB.errno).toBe(EAGAIN);

    // Non-abstract invalid UTF-8 pathname fails EINVAL on both bind and connect.
    expect((await s.sendRaw({ op: NetOp.BIND, fd: bad, bytes: rawBadPath }).done).errno).toBe(
      EINVAL,
    );
    expect((await s.sendRaw({ op: NetOp.CONNECT, fd: bad, bytes: rawBadPath }).done).errno).toBe(
      EINVAL,
    );
  } finally {
    await s.dispose();
  }
}, 30_000);
