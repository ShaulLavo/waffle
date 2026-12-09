import { afterEach, expect, spyOn, test } from "bun:test";
import { createRuntime } from "../runtime.js";
import { defineProgramPackage, installPrograms } from "../programs/index.js";
import { NetConnectError, type NetConnect } from "../browser/net/outbound.ts";
import {
  NET_DOMAIN_INET4,
  NET_DOMAIN_UNIX,
  NET_LANE_BYTES,
  NET_LANE_HEADER_BYTES,
  NET_LANE_PAYLOAD_BYTES,
  NET_MSG_DONTWAIT,
  NET_MSG_PEEK,
  NET_MSG_WAITALL,
  NET_PROTO_TCP,
  NET_REPLY_DONE,
  NET_REPLY_RESTART,
  NET_REPLY_RESTART_NOHAND,
  NET_SOCK_NONBLOCK,
  NET_SOL_SOCKET,
  NET_SO_ERROR,
  NET_SO_RCVTIMEO,
  NET_SO_SNDTIMEO,
  NET_STATE_DONE,
  NET_STATE_IDLE,
  NET_STATE_PENDING,
  NET_TYPE_STREAM,
  NET_WORD_ARG0,
  NET_WORD_ARG1,
  NET_WORD_ARG2,
  NET_WORD_CANCEL,
  NET_WORD_CLOSED,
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
  decodeWireSockAddr,
  encodeWireSockAddr,
  type NetOpCode,
  type SocketLaneMessage,
} from "../browser/net/socket-lane-layout.ts";
import { createRuntimeNetImports } from "../browser/worker/socket-abi.ts";
import {
  KernelSocketStream,
  type KernelSocketClient,
  type KernelSocketStreamHost,
} from "../browser/worker/socket-client.ts";
import {
  EAGAIN,
  EBADF,
  ECANCELED,
  ECONNREFUSED,
  EINPROGRESS,
  EINVAL,
  EISCONN,
  ENOTCONN,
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
import {
  SLOT_FLAG_NONBLOCK,
  SLOT_FLAGS,
  SLOT_WORDS,
  SlotKind,
  readSharedSlot,
} from "../vfs/kernel/slot-table.ts";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.ts";
import { createNetHarness, type NetTestHarness } from "./fixtures/n1-socket-harness.js";
import { buildNetForkChildSigpipeWasm } from "./fixtures/n1-wasm-programs.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

const activeRuntimes: ReturnType<typeof createRuntime>[] = [];
const activeCleanups = new Set<() => void | Promise<void>>();

afterEach(async () => {
  for (const cleanup of Array.from(activeCleanups)) {
    activeCleanups.delete(cleanup);
    await Promise.resolve(cleanup()).catch(() => {});
  }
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
    ...(connect ? { egress: { connect } } : {}),
  });
  let seqCounter = 1;
  let disposed = false;
  const wakePollers = new Set<() => void>();
  const waitPollTick = () =>
    new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        wakePollers.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, 2);
      wakePollers.add(finish);
    });
  const closedReply = (errno: number): RawReply => ({
    kind: NET_REPLY_DONE,
    errno,
    val0: 0,
    val1: 0,
    val2: 0,
    payload: new Uint8Array(0),
  });
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    activeCleanups.delete(dispose);
    for (const wake of wakePollers) wake();
    wakePollers.clear();
    ch.port2.close();
    await attached.detach();
    vfs.dispose();
    await h.fs.quiesce(identity);
    await h.fs.reap(identity);
    await h.dispose();
  };
  activeCleanups.add(dispose);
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
          const closedErrno = Atomics.load(words, NET_WORD_CLOSED);
          if (disposed || closedErrno !== 0) {
            return closedReply(closedErrno !== 0 ? closedErrno : ECANCELED);
          }
          await waitPollTick();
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
    dispose,
  };
}

async function openRawSocketPair(s: RawLaneSession) {
  const pair = await s.sendRaw({
    op: NetOp.SOCKETPAIR,
    arg0: NET_DOMAIN_UNIX,
    arg1: NET_TYPE_STREAM,
  }).done;
  expect(pair.errno).toBe(SUCCESS);
  const [fdA, fdB] = [pair.val0, pair.val2];
  const epA = s.h.sockets.get(readSharedSlot(s.slotWords, fdA)!.endpointId)!;
  const epB = s.h.sockets.get(readSharedSlot(s.slotWords, fdB)!.endpointId)!;
  return { fdA, fdB, epA, epB };
}

function makeDeferredOutboundConnect() {
  let openGate: PromiseWithResolvers<Awaited<ReturnType<NetConnect>>> | undefined;
  const connect: NetConnect = () => {
    openGate = Promise.withResolvers<Awaited<ReturnType<NetConnect>>>();
    return openGate.promise;
  };
  return { connect, gate: () => openGate! };
}

const POLL_ONEOFF_MODULE = new WebAssembly.Module(
  new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x09, 0x01, 0x60, 0x04, 0x7f, 0x7f, 0x7f,
    0x7f, 0x01, 0x7f, 0x02, 0x26, 0x01, 0x16, 0x77, 0x61, 0x73, 0x69, 0x5f, 0x73, 0x6e, 0x61, 0x70,
    0x73, 0x68, 0x6f, 0x74, 0x5f, 0x70, 0x72, 0x65, 0x76, 0x69, 0x65, 0x77, 0x31, 0x0b, 0x70, 0x6f,
    0x6c, 0x6c, 0x5f, 0x6f, 0x6e, 0x65, 0x6f, 0x66, 0x66, 0x00, 0x00,
  ]),
);

function wasiPollImport(wasi: Wasi): (...args: number[]) => number {
  const ns = wasi.imports(POLL_ONEOFF_MODULE).wasi_snapshot_preview1 as Record<
    string,
    (...args: number[]) => number
  >;
  return ns.poll_oneoff!;
}

// ---------------------------------------------------------------------------
// R2 P1 #1: Cancelled recv / MSG_PEEK must not consume or snapshot after wake
// ---------------------------------------------------------------------------

test("R2 P1 #1: post-wake cancelled recv and MSG_PEEK consume zero bytes while partial MSG_WAITALL still commits", async () => {
  const s = await createRawLaneSession();
  try {
    const { fdB, epA, epB } = await openRawSocketPair(s);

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
  const outbound = makeDeferredOutboundConnect();
  const s = await createRawLaneSession(outbound.connect);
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
    outbound.gate().resolve({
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
  expect(dflView.getInt32(0, true)).toBe(2); // CLD_KILLED
  expect(dflView.getInt32(4, true)).toBe(Signal.SIGPIPE); // 13

  // 2. SIG_IGN survives in fork child and exits with EPIPE (64).
  const ign = await runtime.run("/usr/bin/fork-sigpipe-ign", []);
  expect(ign.exit).toEqual({ kind: "exited", code: 0, status: 0 });
  expect(ign.stdout.bytes.byteLength).toBe(8);
  const ignView = new DataView(ign.stdout.bytes.buffer, ign.stdout.bytes.byteOffset, 8);
  expect(ignView.getInt32(0, true)).toBe(1); // CLD_EXITED
  expect(ignView.getInt32(4, true)).toBe(64); // EPIPE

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
  expect(wasiPollImport(wasi)(0, 64, 1, 128)).toBe(SUCCESS);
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

// ---------------------------------------------------------------------------
// R3 P1 #1: Cancelled MSG_WAITALL must not consume/snapshot post-cancel arrivals
// ---------------------------------------------------------------------------

test("R3 P1 #1: cancelled MSG_WAITALL and MSG_PEEK|MSG_WAITALL never consume or snapshot post-cancel arrivals", async () => {
  const s = await createRawLaneSession();
  try {
    const { fdB, epA, epB } = await openRawSocketPair(s);

    // 1. MSG_WAITALL with 4 bytes pre-queued, then cancel published, then 12 MORE bytes arrive ->
    //    MUST commit ONLY the 4 pre-cancel bytes and leave all 12 post-cancel bytes queued!
    expect(epA.writeBytes(enc.encode("head")).kind).toBe("sent");
    const waitAll = s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: NET_MSG_WAITALL });
    await new Promise((r) => setTimeout(r, 15));
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    expect(epA.writeBytes(enc.encode("tail12345678")).kind).toBe("sent");
    const partial = await waitAll.done;
    expect(partial.kind).toBe(NET_REPLY_DONE);
    expect(partial.errno).toBe(SUCCESS);
    expect(dec.decode(partial.payload)).toBe("head");
    expect(epB.queuedBytes).toBe(12);

    // Drain the 12 post-cancel bytes intact.
    const rest = await s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: 0 }).done;
    expect(rest.errno).toBe(SUCCESS);
    expect(dec.decode(rest.payload)).toBe("tail12345678");
    expect(epB.queuedBytes).toBe(0);

    // 2. MSG_PEEK | MSG_WAITALL with 4 bytes pre-queued, then cancel + 12 more bytes -> snapshots ONLY 4 bytes!
    expect(epA.writeBytes(enc.encode("pre4")).kind).toBe("sent");
    const waitPeek = s.sendRaw({
      op: NetOp.RECV,
      fd: fdB,
      arg0: 16,
      arg1: NET_MSG_PEEK | NET_MSG_WAITALL,
    });
    await new Promise((r) => setTimeout(r, 15));
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    expect(epA.writeBytes(enc.encode("post12345678")).kind).toBe("sent");
    const peekPartial = await waitPeek.done;
    expect(peekPartial.kind).toBe(NET_REPLY_DONE);
    expect(peekPartial.errno).toBe(SUCCESS);
    expect(dec.decode(peekPartial.payload)).toBe("pre4");
    expect(epB.queuedBytes).toBe(16);

    // Drain all 16 bytes so queue is empty.
    const drained = await s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 32, arg1: 0 }).done;
    expect(dec.decode(drained.payload)).toBe("pre4post12345678");

    // 3. MSG_WAITALL starting at 0 bytes, then cancel + 4 bytes arrive -> RESTART with 0 bytes consumed!
    const zeroWaitAll = s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: NET_MSG_WAITALL });
    await new Promise((r) => setTimeout(r, 15));
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    expect(epA.writeBytes(enc.encode("late")).kind).toBe("sent");
    const zeroRes = await zeroWaitAll.done;
    expect(zeroRes.kind).toBe(NET_REPLY_RESTART);
    expect(epB.queuedBytes).toBe(4);
  } finally {
    await s.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R3 P1 #2: Outbound completion racing AFTER NET_WORD_CANCEL before cancel msg
// ---------------------------------------------------------------------------

test("R3 P1 #2: outbound completion after NET_WORD_CANCEL is published aborts instead of connecting", async () => {
  let closeCalls = 0;
  const outbound = makeDeferredOutboundConnect();
  const s = await createRawLaneSession(outbound.connect);
  try {
    const created = await s.sendRaw({
      op: NetOp.SOCKET,
      arg0: NET_DOMAIN_INET4,
      arg1: NET_TYPE_STREAM,
      arg2: NET_PROTO_TCP,
    }).done;
    const fd = created.val0;
    const ep = s.h.sockets.get(readSharedSlot(s.slotWords, fd)!.endpointId)!;

    const pendingConn = s.sendRaw({
      op: NetOp.CONNECT,
      fd,
      bytes: encodeWireSockAddr({ domain: 1, address: "203.0.113.21", port: 443 })!,
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(ep.state).toBe("connecting");

    // Publish NET_WORD_CANCEL in shared memory WITHOUT posting `{ type: "cancel" }`, then resolve
    // the outbound connector so sink.open/ready race directly against the published cancel word!
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    outbound.gate().resolve({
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
      remote: { address: "203.0.113.21", family: "IPv4", port: 443 },
    });

    const res = await pendingConn.done;
    expect(res.kind).toBe(NET_REPLY_RESTART_NOHAND);
    expect(ep.state).toBe("unbound");
    expect(ep.peerAddr).toBeUndefined();
    expect(closeCalls).toBeGreaterThanOrEqual(1);
  } finally {
    await s.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R3 P1 #5: Slot replacement between adoptKernelFd & DescriptorTable.add / stream I/O
// ---------------------------------------------------------------------------

test("R3 P1 #5: sibling slot replacement after adoption is rejected by DescriptorTable.add and KernelSocketStream", async () => {
  const h = await createNetHarness();
  const identity = h.fs.createIdentity();
  const conn = h.fs.connect(identity);
  const vfs = new VfsRuntimeClient(conn);
  try {
    const bridge = h.fs.socketKernelBridge();
    const ctx = await bridge.getProcessContext(identity.pid);
    const ep1 = h.sockets.createSocket(NET_DOMAIN_UNIX, NET_TYPE_STREAM, 0);
    if ("error" in ep1) throw new Error("socket create 1 failed");
    const [inst1] = await bridge.installSocketFds({
      contextKey: ctx.contextKey,
      contextIncarnation: ctx.contextIncarnation,
      ownerToken: 1,
      endpoints: [{ endpointId: ep1.id, cloexec: false, nonBlock: false, rights: 0xffffn }],
    });
    const fd = inst1!.fd;
    const inc1 = inst1!.slotIncarnation;

    // Adopt handle h1 while inc1 is live, and construct KernelSocketStream locking grant inc1.
    const h1 = vfs.adoptKernelFd(fd, "socket", inc1);
    const clientCalls: number[] = [];
    const spyClient = {
      pollNotify: new Int32Array(new SharedArrayBuffer(4)),
      send: (grant: { slotIncarnation: number }) => {
        clientCalls.push(grant.slotIncarnation);
        return { errno: 0, count: 1 };
      },
      recv: (grant: { slotIncarnation: number }) => {
        clientCalls.push(grant.slotIncarnation);
        return { errno: 0, count: 0 };
      },
      pollReadiness: (grant: { slotIncarnation: number }) => {
        clientCalls.push(grant.slotIncarnation);
        return { errno: 0, mask: 0, soError: 0 };
      },
    } as unknown as KernelSocketClient;
    const host = vfs as unknown as KernelSocketStreamHost;
    const stream = new KernelSocketStream(spyClient, host, h1);

    // Sibling closes fd (via its own handle) and installs ep2 (inc2) into the SAME numeric fd!
    const siblingHandle = vfs.adoptKernelFd(fd, "socket", inc1);
    vfs.release(siblingHandle);
    const ep2 = h.sockets.createSocket(NET_DOMAIN_UNIX, NET_TYPE_STREAM, 0);
    if ("error" in ep2) throw new Error("socket create 2 failed");
    const [inst2] = await bridge.installSocketFds({
      contextKey: ctx.contextKey,
      contextIncarnation: ctx.contextIncarnation,
      ownerToken: 1,
      endpoints: [{ endpointId: ep2.id, cloexec: false, nonBlock: false, rights: 0xffffn }],
    });
    expect(inst2!.fd).toBe(fd);
    expect(inst2!.slotIncarnation).not.toBe(inc1);

    // 1. inspectHandle and readSlot on h1 reject mismatched inc2!
    expect(vfs.descriptorControl.inspectHandle(h1)?.snapshot).toBeUndefined();
    expect(vfs.descriptorControl.readSlot(h1)).toBe("closed");

    // 2. DescriptorTable.add with h1 MUST refuse to bind sibling's inc2!
    const table = new DescriptorTable();
    table.attachKernelControl(vfs.descriptorControl);
    expect(() =>
      table.add(new OpenDescription(stream), {
        rightsBase: RIGHT_POLL_FD_READWRITE,
        rightsInheriting: 0n,
      }),
    ).toThrow();

    // 3. KernelSocketStream I/O and readiness return EBADF without ever issuing a client call for inc2!
    expect(stream.write([enc.encode("x")])).toBe(-EBADF);
    expect(stream.read([new Uint8Array(4)])).toBe(-EBADF);
    expect(stream.readiness().error).toBe(EBADF);
    expect(clientCalls).toEqual([]);

    // 4. Releasing h1 leaves sibling's inc2 untouched and open!
    vfs.release(h1);
    const liveSlot = readSharedSlot(new Int32Array(identity.slotTable!), fd)!;
    expect(liveSlot.slotIncarnation).toBe(inst2!.slotIncarnation);
    expect(liveSlot.endpointId).toBe(ep2.id);
  } finally {
    vfs.dispose();
    await h.fs.quiesce(identity);
    await h.fs.reap(identity);
    await h.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R3 P1 (backlog): Concurrent AF_UNIX connects on aliases never strand waiter #1
// ---------------------------------------------------------------------------

test("R3 P1: concurrent AF_UNIX connects on aliases of the same socket settle both waiters cleanly", async () => {
  const h = await createNetHarness();
  const identity = h.fs.createIdentity();
  const conn = h.fs.connect(identity);
  const vfs = new VfsRuntimeClient(conn);
  const slotWords = new Int32Array(identity.slotTable!);

  const makeLane = async () => {
    const laneSab = new SharedArrayBuffer(NET_LANE_BYTES);
    const words = new Int32Array(laneSab, 0, NET_LANE_HEADER_BYTES / 4);
    const payload = new Uint8Array(laneSab, NET_LANE_HEADER_BYTES, NET_LANE_PAYLOAD_BYTES);
    const ch = new MessageChannel();
    const attached = await h.router.attachWorker({
      vfsPid: identity.pid,
      slotTable: identity.slotTable!,
      lane: laneSab,
      port: ch.port1,
    });
    let seq = 1;
    return {
      send(op: NetOpCode, fd?: number, arg0 = 0, arg1 = 0, bytes?: Uint8Array) {
        const s = seq++;
        const slot = fd !== undefined ? readSharedSlot(slotWords, fd) : undefined;
        Atomics.store(words, NET_WORD_CANCEL, 0);
        Atomics.store(words, NET_WORD_SEQ, s);
        Atomics.store(words, NET_WORD_OP, op);
        Atomics.store(words, NET_WORD_FD, fd ?? -1);
        Atomics.store(words, NET_WORD_DESC_ID, slot?.descId ?? 0);
        Atomics.store(words, NET_WORD_INCARNATION, slot?.slotIncarnation ?? 0);
        Atomics.store(words, NET_WORD_ARG0, arg0 | 0);
        Atomics.store(words, NET_WORD_ARG1, arg1 | 0);
        Atomics.store(words, NET_WORD_ARG2, 0);
        const len = bytes?.byteLength ?? 0;
        if (bytes && len > 0) payload.set(bytes, 0);
        Atomics.store(words, NET_WORD_PAYLOAD_LEN, len);
        Atomics.store(words, NET_WORD_STATE, NET_STATE_PENDING);
        ch.port2.postMessage({ type: "request", seq: s } satisfies SocketLaneMessage);
        return (async () => {
          while (Atomics.load(words, NET_WORD_STATE) !== NET_STATE_DONE) {
            await new Promise((r) => setTimeout(r, 2));
          }
          const res = {
            kind: Atomics.load(words, NET_WORD_REPLY_KIND),
            errno: Atomics.load(words, NET_WORD_REPLY_ERRNO),
            val0: Atomics.load(words, NET_WORD_REPLY_VAL0),
          };
          Atomics.store(words, NET_WORD_STATE, NET_STATE_IDLE);
          return res;
        })();
      },
      async close() {
        ch.port2.close();
        await attached.detach();
      },
    };
  };

  const lane1 = await makeLane();
  const lane2 = await makeLane();
  const lane3 = await makeLane();
  try {
    const addr = encodeWireSockAddr({ domain: 3, path: "\0concurrent-unix-backlog" })!;
    const srv = (await lane3.send(NetOp.SOCKET, undefined, NET_DOMAIN_UNIX, NET_TYPE_STREAM)).val0;
    expect((await lane3.send(NetOp.BIND, srv, 0, 0, addr)).errno).toBe(SUCCESS);
    expect((await lane3.send(NetOp.LISTEN, srv, 1)).errno).toBe(SUCCESS);

    // Fill backlog = 1 with one pre-connected client.
    const filler = (await lane3.send(NetOp.SOCKET, undefined, NET_DOMAIN_UNIX, NET_TYPE_STREAM))
      .val0;
    expect((await lane3.send(NetOp.CONNECT, filler, 0, 0, addr)).errno).toBe(SUCCESS);

    // Create one client socket and park BOTH lane1 and lane2 concurrently on the same socket!
    const sharedCli = (await lane1.send(NetOp.SOCKET, undefined, NET_DOMAIN_UNIX, NET_TYPE_STREAM))
      .val0;
    const c1 = lane1.send(NetOp.CONNECT, sharedCli, 0, 0, addr);
    await new Promise((r) => setTimeout(r, 15));
    const c2 = lane2.send(NetOp.CONNECT, sharedCli, 0, 0, addr);
    await new Promise((r) => setTimeout(r, 15));

    const srvEp = h.sockets.get(readSharedSlot(slotWords, srv)!.endpointId)!;
    expect(srvEp.backlogWaiterCount()).toBe(2);

    // Accept the filler -> frees backlog slot -> c1 connects (SUCCESS), c2 wakes with EISCONN (NOT stranded!).
    expect((await lane3.send(NetOp.ACCEPT4, srv, 0)).errno).toBe(SUCCESS);
    const [r1, r2] = await Promise.all([c1, c2]);
    expect([r1.errno, r2.errno].sort((a, b) => a - b)).toEqual([SUCCESS, EISCONN]);
  } finally {
    await lane1.close();
    await lane2.close();
    await lane3.close();
    vfs.dispose();
    await h.fs.quiesce(identity);
    await h.fs.reap(identity);
    await h.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R3 P1 #8: WASI poll_oneoff private authority under tampered prototypes
// ---------------------------------------------------------------------------

test("R3 P1 #8: WASI poll_oneoff uses captured Set and TypedArray intrinsics under prototype tampering", () => {
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: {} as never,
    preopens: {},
    stdout: () => {},
    stderr: () => {},
    sleep: () => {},
  });
  const mem = new WebAssembly.Memory({ initial: 1 });
  wasi.bindMemory(mem);
  let unwatched = 0;
  const notifyWord = new Int32Array(new SharedArrayBuffer(4));
  const stream: Stream = {
    kind: "socket",
    notification: notifyWord,
    read: () => 0,
    write: () => 0,
    readiness: () => ({ readable: true, writable: false, hangup: false }),
    unwatchReadiness: () => {
      unwatched++;
    },
    close: () => {},
  };
  const fd = wasi.descriptors.add(new OpenDescription(stream), {
    rightsBase: RIGHT_POLL_FD_READWRITE,
    rightsInheriting: 0n,
  });
  const v = new DataView(mem.buffer);
  v.setBigUint64(0, 1n, true);
  v.setUint8(8, 1); // EVENTTYPE_FD_READ
  v.setUint32(16, fd, true);
  const pollOneoff = wasiPollImport(wasi);

  let tamperedHits = 0;
  const origSetAdd = Set.prototype.add;
  const origSetIter = Set.prototype[Symbol.iterator];
  const origMapSet = Map.prototype.set;
  const origMapHas = Map.prototype.has;
  const origMapIter = Map.prototype[Symbol.iterator];
  const taProto = Object.getPrototypeOf(Int32Array.prototype) as object;
  const origBufDesc = Object.getOwnPropertyDescriptor(taProto, "buffer")!;
  const origLenDesc = Object.getOwnPropertyDescriptor(taProto, "length")!;
  const origOffDesc = Object.getOwnPropertyDescriptor(taProto, "byteOffset")!;
  try {
    Set.prototype.add = function (...args) {
      tamperedHits++;
      return origSetAdd.apply(this, args);
    };
    Set.prototype[Symbol.iterator] = function () {
      tamperedHits++;
      return origSetIter.call(this);
    };
    Map.prototype.set = function (...args) {
      tamperedHits++;
      return origMapSet.apply(this, args);
    };
    Map.prototype.has = function (...args) {
      tamperedHits++;
      return origMapHas.apply(this, args);
    };
    Map.prototype[Symbol.iterator] = function () {
      tamperedHits++;
      return origMapIter.call(this);
    };
    Object.defineProperty(taProto, "buffer", {
      configurable: true,
      get() {
        tamperedHits++;
        return origBufDesc.get!.call(this);
      },
    });
    Object.defineProperty(taProto, "length", {
      configurable: true,
      get() {
        tamperedHits++;
        return origLenDesc.get!.call(this);
      },
    });
    Object.defineProperty(taProto, "byteOffset", {
      configurable: true,
      get() {
        tamperedHits++;
        return origOffDesc.get!.call(this);
      },
    });
    expect(pollOneoff(0, 64, 1, 128)).toBe(SUCCESS);
  } finally {
    Set.prototype.add = origSetAdd;
    Set.prototype[Symbol.iterator] = origSetIter;
    Map.prototype.set = origMapSet;
    Map.prototype.has = origMapHas;
    Map.prototype[Symbol.iterator] = origMapIter;
    Object.defineProperty(taProto, "buffer", origBufDesc);
    Object.defineProperty(taProto, "length", origLenDesc);
    Object.defineProperty(taProto, "byteOffset", origOffDesc);
  }
  expect(tamperedHits).toBe(0);
  expect(unwatched).toBe(1);
});

// ---------------------------------------------------------------------------
// R3 P2 #3: Blocked runtime_proc.poll wakes directly on wake word (no 10ms fallback)
// ---------------------------------------------------------------------------

test("R3 P2 #3: blocked runtime_proc.poll wakes directly on KernelSocketStream failed connect without 10ms fallback", async () => {
  let openGate: PromiseWithResolvers<Awaited<ReturnType<NetConnect>>> | undefined;
  const connect: NetConnect = () => {
    openGate = Promise.withResolvers<Awaited<ReturnType<NetConnect>>>();
    return openGate.promise;
  };
  const h = await createNetHarness();
  try {
    const w = await h.spawnWorker({ connect });
    const sock = await w.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM | NET_SOCK_NONBLOCK,
      protocol: NET_PROTO_TCP,
    });
    expect(sock.errno).toBe(SUCCESS);
    expect(
      (
        await w.call<{ errno: number }>({
          op: "connect",
          fd: sock.fd,
          addr: encodeWireSockAddr({ domain: 1, address: "203.0.113.31", port: 443 })!,
        })
      ).errno,
    ).toBe(EINPROGRESS);

    // Block in real runtime_proc.poll with 5000 ms timeout; KernelSocketStream.registerWake(wake)
    // must make poll fullyNotified so wait() parks for ~5000 ms (NOT 10 ms!) and wakes on reject!
    const pendingPoll = w.call<{
      count: number;
      userdata: number;
      flags: number;
      waitTimeouts: number[];
    }>({
      op: "procPoll",
      fd: sock.fd,
      kind: 1,
      timeoutMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(h.router.pollWatchCount).toBe(1);
    openGate!.reject(new NetConnectError("ECONNREFUSED", "refused"));

    const res = await pendingPoll;
    expect(res.count).toBe(1);
    expect(res.userdata).toBe(99);
    expect(res.waitTimeouts.length).toBe(1);
    expect(res.waitTimeouts[0]!).toBeGreaterThan(1000);
    await new Promise((r) => setTimeout(r, 15));
    expect(h.router.pollWatchCount).toBe(0);
  } finally {
    await h.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R3 P2 #7: Clearing SO_SNDTIMEO mid-call cannot erase an in-flight callId deadline
// ---------------------------------------------------------------------------

test("R3 P2 #7: clearing or setting SO_SNDTIMEO mid-call preserves the callId's initial timed/untimed state", async () => {
  const s = await createRawLaneSession();
  try {
    const pair = await s.sendRaw({
      op: NetOp.SOCKETPAIR,
      arg0: NET_DOMAIN_UNIX,
      arg1: NET_TYPE_STREAM,
    }).done;
    const [fdA, fdB] = [pair.val0, pair.val2];
    const epB = s.h.sockets.get(readSharedSlot(s.slotWords, fdB)!.endpointId)!;

    // 1. Frame 1 starts timed (35 ms); sibling clears SO_SNDTIMEO = 0 before frame 2 -> frame 2 STILL expires!
    const tv35 = new Uint8Array(16);
    new DataView(tv35.buffer).setBigInt64(8, 35_000n, true);
    const tvZero = new Uint8Array(16);
    expect(
      (
        await s.sendRaw({
          op: NetOp.SETSOCKOPT,
          fd: fdA,
          arg0: NET_SOL_SOCKET,
          arg1: NET_SO_SNDTIMEO,
          bytes: tv35,
        }).done
      ).errno,
    ).toBe(SUCCESS);

    expect(
      (
        await s.sendRaw({ op: NetOp.SEND, fd: fdA, arg0: 0, arg1: 91, bytes: enc.encode("f1") })
          .done
      ).errno,
    ).toBe(SUCCESS);
    // Sibling clears SO_SNDTIMEO to 0 mid-call!
    expect(
      (
        await s.sendRaw({
          op: NetOp.SETSOCKOPT,
          fd: fdA,
          arg0: NET_SOL_SOCKET,
          arg1: NET_SO_SNDTIMEO,
          bytes: tvZero,
        }).done
      ).errno,
    ).toBe(SUCCESS);
    await new Promise((r) => setTimeout(r, 55));
    expect(
      (
        await s.sendRaw({ op: NetOp.SEND, fd: fdA, arg0: 0, arg1: 91, bytes: enc.encode("f2") })
          .done
      ).errno,
    ).toBe(EAGAIN);
    expect(epB.queuedBytes).toBe(2);

    // 2. Reverse: Frame 1 starts untimed (0); sibling sets SO_SNDTIMEO = 1 ms -> frame 2 stays untimed!
    expect(
      (
        await s.sendRaw({ op: NetOp.SEND, fd: fdA, arg0: 0, arg1: 92, bytes: enc.encode("u1") })
          .done
      ).errno,
    ).toBe(SUCCESS);
    const tv1 = new Uint8Array(16);
    new DataView(tv1.buffer).setBigInt64(8, 1_000n, true);
    expect(
      (
        await s.sendRaw({
          op: NetOp.SETSOCKOPT,
          fd: fdA,
          arg0: NET_SOL_SOCKET,
          arg1: NET_SO_SNDTIMEO,
          bytes: tv1,
        }).done
      ).errno,
    ).toBe(SUCCESS);
    await new Promise((r) => setTimeout(r, 15));
    expect(
      (
        await s.sendRaw({ op: NetOp.SEND, fd: fdA, arg0: 0, arg1: 92, bytes: enc.encode("u2") })
          .done
      ).errno,
    ).toBe(SUCCESS);
    expect(epB.queuedBytes).toBe(6);
  } finally {
    await s.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R3 P2 #9: AF_UNIX pathname preserves leading UTF-8 BOM without collapsing
// ---------------------------------------------------------------------------

test("R3 P2 #9: AF_UNIX wire codec preserves leading UTF-8 BOM and classifies by first wire byte", () => {
  const plainBytes = new Uint8Array([NET_DOMAIN_UNIX, ...enc.encode("/bom-test")]);
  const bomBytes = new Uint8Array([NET_DOMAIN_UNIX, 0xef, 0xbb, 0xbf, ...enc.encode("/bom-test")]);
  const nonAbstractInvalid = new Uint8Array([NET_DOMAIN_UNIX, 0xff, 0x80]);

  const plainDecoded = decodeWireSockAddr(plainBytes);
  const bomDecoded = decodeWireSockAddr(bomBytes);
  const invalidDecoded = decodeWireSockAddr(nonAbstractInvalid);

  expect(plainDecoded?.domain).toBe(3);
  expect(bomDecoded?.domain).toBe(3);
  expect(invalidDecoded?.domain).toBe(3);
  if (plainDecoded?.domain === 3 && bomDecoded?.domain === 3 && invalidDecoded?.domain === 3) {
    expect(plainDecoded.path).toBe("/bom-test");
    expect(bomDecoded.path).toBe("\uFEFF/bom-test");
    expect(bomDecoded.path).not.toBe(plainDecoded.path);
    expect(Array.from(encodeWireSockAddr(bomDecoded)!)).toEqual(Array.from(bomBytes));
    // Non-abstract invalid UTF-8 never starts with '\0' and is marked rawNonUtf8.
    expect(invalidDecoded.rawNonUtf8).toBe(true);
    expect(invalidDecoded.path.charCodeAt(0)).not.toBe(0);
    expect(invalidDecoded.pathBytes?.[0]).toBe(0xff);
  }
});

async function sendAndWaitParked(
  ep: { onStateChange(fn: () => void): () => void },
  observerCount: number,
  start: () => { readonly seq: number; readonly done: Promise<RawReply> },
  timeoutMs = 5_000,
): Promise<{ readonly seq: number; readonly done: Promise<RawReply> }> {
  const original = ep.onStateChange;
  let seen = 0;
  let settled = false;
  const deferred = Promise.withResolvers<void>();
  const spy = spyOn(ep, "onStateChange").mockImplementation((fn: () => void) => {
    const unsub = original.call(ep, fn);
    seen += 1;
    if (seen >= observerCount) finish();
    return unsub;
  });
  const finish = (err?: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    spy.mockRestore();
    activeCleanups.delete(abortOnTeardown);
    if (err) deferred.reject(err);
    else deferred.resolve();
  };
  const abortOnTeardown = () => finish(new Error("test torn down while waiting to park"));
  activeCleanups.add(abortOnTeardown);
  const timer = setTimeout(
    () =>
      finish(new Error(`timed out waiting for ${observerCount} endpoint observers (saw ${seen})`)),
    timeoutMs,
  );
  let req: { readonly seq: number; readonly done: Promise<RawReply> };
  try {
    req = start();
  } catch (err) {
    finish(err instanceof Error ? err : new Error(String(err)));
    throw err;
  }
  void req.done.then(
    (reply) =>
      finish(
        new Error(
          `operation completed before parking (kind=${reply.kind}, errno=${reply.errno}, saw=${seen}/${observerCount})`,
        ),
      ),
    (err) => finish(err instanceof Error ? err : new Error(String(err))),
  );
  await deferred.promise;
  return req;
}

function createFakeClock(initialMs = 10_000): {
  set(ms: number): void;
  restore(): void;
} {
  let current = initialMs;
  const spy = spyOn(performance, "now").mockImplementation(() => current);
  const restore = () => {
    activeCleanups.delete(restore);
    spy.mockRestore();
  };
  activeCleanups.add(restore);
  return {
    set(ms: number) {
      current = ms;
    },
    restore,
  };
}

function makeTimeval(sec: bigint, usec = 0n): Uint8Array {
  const tv = new Uint8Array(16);
  const view = new DataView(tv.buffer);
  view.setBigInt64(0, sec, true);
  view.setBigInt64(8, usec, true);
  return tv;
}

// ---------------------------------------------------------------------------
// R4 P1: Concurrent reader draining observed MSG_WAITALL bytes before cancel/timeout
// ---------------------------------------------------------------------------

test("R4 P1: cancelled or timed-out MSG_WAITALL/MSG_PEEK never consumes post-cancel bytes after a concurrent reader drains observed bytes", async () => {
  const s = await createRawLaneSession();
  const clock = createFakeClock(10_000);
  try {
    const { fdB, epA, epB } = await openRawSocketPair(s);

    // 1. MSG_WAITALL observes 4 bytes ("head"), concurrent reader drains all 4, then cancel + "newbytes" arrive ->
    //    MUST return RESTART and leave all 8 bytes of "newbytes" untouched!
    expect(epA.writeBytes(enc.encode("head")).kind).toBe("sent");
    const waitAll = await sendAndWaitParked(epB, 2, () =>
      s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: NET_MSG_WAITALL }),
    );
    expect(dec.decode(epB.consumeBytes(4))).toBe("head");
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    expect(epA.writeBytes(enc.encode("newbytes")).kind).toBe("sent");
    const cancelRes = await waitAll.done;
    expect(cancelRes.kind).toBe(NET_REPLY_RESTART);
    expect(epB.queuedBytes).toBe(8);
    expect(dec.decode(epB.consumeBytes(8))).toBe("newbytes");

    // 2. Partial concurrent drain: observes "abcd" ([8..12)), concurrent reader consumes "ab" ([8..10)),
    //    then cancel + "ZZZZ" ([12..16)) arrive -> commits ONLY remaining observed "cd" ([10..12))!
    expect(epA.writeBytes(enc.encode("abcd")).kind).toBe("sent");
    const partialWait = await sendAndWaitParked(epB, 2, () =>
      s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: NET_MSG_WAITALL }),
    );
    expect(dec.decode(epB.consumeBytes(2))).toBe("ab");
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    expect(epA.writeBytes(enc.encode("ZZZZ")).kind).toBe("sent");
    const partialRes = await partialWait.done;
    expect(partialRes.kind).toBe(NET_REPLY_DONE);
    expect(partialRes.errno).toBe(SUCCESS);
    expect(dec.decode(partialRes.payload)).toBe("cd");
    expect(epB.queuedBytes).toBe(4);
    expect(dec.decode(epB.consumeBytes(4))).toBe("ZZZZ");

    // 3. MSG_PEEK | MSG_WAITALL observes "peek", concurrent reader drains "peek", then cancel + "fresh" -> RESTART!
    expect(epA.writeBytes(enc.encode("peek")).kind).toBe("sent");
    const peekWait = await sendAndWaitParked(epB, 2, () =>
      s.sendRaw({
        op: NetOp.RECV,
        fd: fdB,
        arg0: 16,
        arg1: NET_MSG_PEEK | NET_MSG_WAITALL,
      }),
    );
    expect(dec.decode(epB.consumeBytes(4))).toBe("peek");
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    expect(epA.writeBytes(enc.encode("fresh")).kind).toBe("sent");
    const peekRes = await peekWait.done;
    expect(peekRes.kind).toBe(NET_REPLY_RESTART);
    expect(dec.decode(epB.consumeBytes(5))).toBe("fresh");

    // 4. Timeout path: SO_RCVTIMEO = 5 s, observes "old4", concurrent reader drains "old4",
    //    clock passes deadline + "late" arrives -> returns EAGAIN (not stale count) and leaves "late" queued!
    expect(
      (
        await s.sendRaw({
          op: NetOp.SETSOCKOPT,
          fd: fdB,
          arg0: NET_SOL_SOCKET,
          arg1: NET_SO_RCVTIMEO,
          bytes: makeTimeval(5n),
        }).done
      ).errno,
    ).toBe(SUCCESS);
    expect(epA.writeBytes(enc.encode("old4")).kind).toBe("sent");
    const timedWait = await sendAndWaitParked(epB, 2, () =>
      s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: NET_MSG_WAITALL }),
    );
    expect(dec.decode(epB.consumeBytes(4))).toBe("old4");
    clock.set(15_001);
    expect(epA.writeBytes(enc.encode("late")).kind).toBe("sent");
    const timedRes = await timedWait.done;
    expect(timedRes.kind).toBe(NET_REPLY_DONE);
    expect(timedRes.errno).toBe(EAGAIN);
    expect(epB.queuedBytes).toBe(4);
    expect(dec.decode(epB.consumeBytes(4))).toBe("late");
  } finally {
    clock.restore();
    await s.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R5 P1 & P2: Pre-cancel wake watermark & post-deadline arrival vs delayed timer
// ---------------------------------------------------------------------------

test("R5 P1: pre-cancel data arrival before microtask resume is committed by MSG_WAITALL and MSG_PEEK|MSG_WAITALL", async () => {
  const s = await createRawLaneSession();
  try {
    const { fdB, epA, epB } = await openRawSocketPair(s);

    // 1. Park MSG_WAITALL on empty queue; data arrives BEFORE cancel, then cancel is published BEFORE
    //    microtask resumes -> MUST commit "pre4" (not RESTART)!
    const emptyWait = await sendAndWaitParked(epB, 2, () =>
      s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: NET_MSG_WAITALL }),
    );
    expect(epA.writeBytes(enc.encode("pre4")).kind).toBe("sent");
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    const emptyRes = await emptyWait.done;
    expect(emptyRes.kind).toBe(NET_REPLY_DONE);
    expect(emptyRes.errno).toBe(SUCCESS);
    expect(dec.decode(emptyRes.payload)).toBe("pre4");
    expect(epB.queuedBytes).toBe(0);

    // 2. Partial pre-queued "aa", then "bb" arrives BEFORE cancel, then cancel published BEFORE microtask
    //    resumes, then "cc" arrives AFTER cancel -> commits "aabb" and leaves "cc" queued!
    expect(epA.writeBytes(enc.encode("aa")).kind).toBe("sent");
    const partialWait = await sendAndWaitParked(epB, 2, () =>
      s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: NET_MSG_WAITALL }),
    );
    expect(epA.writeBytes(enc.encode("bb")).kind).toBe("sent");
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    expect(epA.writeBytes(enc.encode("cc")).kind).toBe("sent");
    const partialRes = await partialWait.done;
    expect(partialRes.kind).toBe(NET_REPLY_DONE);
    expect(partialRes.errno).toBe(SUCCESS);
    expect(dec.decode(partialRes.payload)).toBe("aabb");
    expect(epB.queuedBytes).toBe(2);
    expect(dec.decode(epB.consumeBytes(2))).toBe("cc");

    // 3. MSG_PEEK | MSG_WAITALL on empty queue: "pk4" arrives BEFORE cancel -> commits snapshot "pk4"!
    const peekWait = await sendAndWaitParked(epB, 2, () =>
      s.sendRaw({
        op: NetOp.RECV,
        fd: fdB,
        arg0: 16,
        arg1: NET_MSG_PEEK | NET_MSG_WAITALL,
      }),
    );
    expect(epA.writeBytes(enc.encode("pk4")).kind).toBe("sent");
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    const peekRes = await peekWait.done;
    expect(peekRes.kind).toBe(NET_REPLY_DONE);
    expect(peekRes.errno).toBe(SUCCESS);
    expect(dec.decode(peekRes.payload)).toBe("pk4");
    expect(epB.queuedBytes).toBe(3);
  } finally {
    await s.dispose();
  }
}, 30_000);

test("R5 P2: post-deadline data or send credit racing a delayed timer returns EAGAIN without committing", async () => {
  const s = await createRawLaneSession();
  const clock = createFakeClock(10_000);
  try {
    const { fdA, fdB, epA, epB } = await openRawSocketPair(s);

    // 1. SO_RCVTIMEO = 5 s: advance clock past deadline before the real timer fires, then deliver data ->
    //    ep.onStateChange MUST observe performance.now() >= deadline -> EAGAIN and data remains queued!
    expect(
      (
        await s.sendRaw({
          op: NetOp.SETSOCKOPT,
          fd: fdB,
          arg0: NET_SOL_SOCKET,
          arg1: NET_SO_RCVTIMEO,
          bytes: makeTimeval(5n),
        }).done
      ).errno,
    ).toBe(SUCCESS);
    const recvTimed = await sendAndWaitParked(epB, 1, () =>
      s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: 0 }),
    );
    clock.set(15_001);
    expect(epA.writeBytes(enc.encode("post-deadline")).kind).toBe("sent");
    const recvRes = await recvTimed.done;
    expect(recvRes.kind).toBe(NET_REPLY_DONE);
    expect(recvRes.errno).toBe(EAGAIN);
    expect(epB.queuedBytes).toBe(13);
    epB.consumeBytes(13);

    // 2. SO_SNDTIMEO = 5 s: fill the 1 MiB receive window so send blocks, advance clock past deadline
    //    before the real timer fires, then drain credit -> MUST return EAGAIN without writing!
    clock.set(20_000);
    expect(
      (
        await s.sendRaw({
          op: NetOp.SETSOCKOPT,
          fd: fdA,
          arg0: NET_SOL_SOCKET,
          arg1: NET_SO_SNDTIMEO,
          bytes: makeTimeval(5n),
        }).done
      ).errno,
    ).toBe(SUCCESS);
    const chunk = new Uint8Array(65_536);
    chunk.fill(0x41);
    while (epA.writeBytes(chunk).kind === "sent") {
      // Fill peer receive window until backpressure engages.
    }
    const queuedFull = epB.queuedBytes;
    const sendTimed = await sendAndWaitParked(epA, 1, () =>
      s.sendRaw({
        op: NetOp.SEND,
        fd: fdA,
        arg0: 0,
        arg1: 0,
        bytes: enc.encode("late-write"),
      }),
    );
    clock.set(25_001);
    epB.consumeBytes(65_536);
    const sendRes = await sendTimed.done;
    expect(sendRes.kind).toBe(NET_REPLY_DONE);
    expect(sendRes.errno).toBe(EAGAIN);
    expect(epB.queuedBytes).toBe(queuedFull - 65_536);
  } finally {
    clock.restore();
    await s.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R6 P1: Multi-event wakes before microtask resume (writable + multi-chunk)
// ---------------------------------------------------------------------------

test("R6 P1: writable wake or multiple pre-cancel/pre-deadline arrivals before microtask resume are all preserved in watermark", async () => {
  const s = await createRawLaneSession();
  const clock = createFakeClock(10_000);
  try {
    const { fdB, epA, epB } = await openRawSocketPair(s);

    // 1. Spurious notifyChange (e.g. writable) wakes first, then "pre" arrives BEFORE cancel -> commits "pre"!
    const recvAfterWritable = await sendAndWaitParked(epB, 2, () =>
      s.sendRaw({
        op: NetOp.RECV,
        fd: fdB,
        arg0: 16,
        arg1: NET_MSG_WAITALL,
      }),
    );
    epB.notifyChange();
    expect(epA.writeBytes(enc.encode("pre")).kind).toBe("sent");
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    const res1 = await recvAfterWritable.done;
    expect(res1.kind).toBe(NET_REPLY_DONE);
    expect(res1.errno).toBe(SUCCESS);
    expect(dec.decode(res1.payload)).toBe("pre");
    expect(epB.queuedBytes).toBe(0);

    // 2. Same for MSG_PEEK | MSG_WAITALL: notifyChange -> "pk" -> cancel -> commits snapshot "pk"!
    const peekAfterWritable = await sendAndWaitParked(epB, 2, () =>
      s.sendRaw({
        op: NetOp.RECV,
        fd: fdB,
        arg0: 16,
        arg1: NET_MSG_PEEK | NET_MSG_WAITALL,
      }),
    );
    epB.notifyChange();
    expect(epA.writeBytes(enc.encode("pk")).kind).toBe("sent");
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    const res2 = await peekAfterWritable.done;
    expect(res2.kind).toBe(NET_REPLY_DONE);
    expect(res2.errno).toBe(SUCCESS);
    expect(dec.decode(res2.payload)).toBe("pk");
    epB.consumeBytes(2);

    // 3. Two separate pre-cancel chunks ("a", "b") before microtask resume, then cancel, then "c" ->
    //    commits BOTH "ab" and leaves post-cancel "c" queued!
    const multiChunk = await sendAndWaitParked(epB, 2, () =>
      s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: NET_MSG_WAITALL }),
    );
    expect(epA.writeBytes(enc.encode("a")).kind).toBe("sent");
    expect(epA.writeBytes(enc.encode("b")).kind).toBe("sent");
    Atomics.store(s.words, NET_WORD_CANCEL, 1);
    expect(epA.writeBytes(enc.encode("c")).kind).toBe("sent");
    const res3 = await multiChunk.done;
    expect(res3.kind).toBe(NET_REPLY_DONE);
    expect(res3.errno).toBe(SUCCESS);
    expect(dec.decode(res3.payload)).toBe("ab");
    expect(epB.queuedBytes).toBe(1);
    expect(dec.decode(epB.consumeBytes(1))).toBe("c");

    // 4. Timed MSG_WAITALL: notifyChange -> "ok" arrives BEFORE deadline -> clock advances past deadline ->
    //    "late" arrives -> commits "ok" and leaves post-deadline "late" queued!
    expect(
      (
        await s.sendRaw({
          op: NetOp.SETSOCKOPT,
          fd: fdB,
          arg0: NET_SOL_SOCKET,
          arg1: NET_SO_RCVTIMEO,
          bytes: makeTimeval(5n),
        }).done
      ).errno,
    ).toBe(SUCCESS);
    const timedMulti = await sendAndWaitParked(epB, 2, () =>
      s.sendRaw({ op: NetOp.RECV, fd: fdB, arg0: 16, arg1: NET_MSG_WAITALL }),
    );
    epB.notifyChange();
    expect(epA.writeBytes(enc.encode("ok")).kind).toBe("sent");
    clock.set(15_001);
    expect(epA.writeBytes(enc.encode("late")).kind).toBe("sent");
    const res4 = await timedMulti.done;
    expect(res4.kind).toBe(NET_REPLY_DONE);
    expect(res4.errno).toBe(SUCCESS);
    expect(dec.decode(res4.payload)).toBe("ok");
    expect(epB.queuedBytes).toBe(4);
    expect(dec.decode(epB.consumeBytes(4))).toBe("late");
  } finally {
    clock.restore();
    await s.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R8 P2: Nonblocking recv drains min(len, queued) across >64 KiB lane frames
// ---------------------------------------------------------------------------

test("R8 P2: nonblocking recv with MSG_DONTWAIT or SOCK_NONBLOCK drains min(len, queued) across 64 KiB frames", async () => {
  const h = await createNetHarness();
  try {
    const w = await h.spawnWorker({ memoryPages: 32 });
    const pair = await w.call<{ errno: number; fds: [number, number] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    expect(pair.errno).toBe(SUCCESS);
    const [tx, rx] = pair.fds;

    const fillPattern = (len: number, seed: number) => {
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) buf[i] = (i * 31 + seed) & 0xff;
      return buf;
    };

    // 1. 128 KiB queued, request 128 KiB with MSG_DONTWAIT | MSG_WAITALL -> returns full 128 KiB.
    const data128 = fillPattern(131_072, 1);
    expect(
      (
        await w.call<{ errno: number; written: number }>({
          op: "send",
          fd: tx,
          data: data128,
          flags: 0,
        })
      ).written,
    ).toBe(131_072);
    const r1 = await w.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: rx,
      len: 131_072,
      flags: NET_MSG_DONTWAIT | NET_MSG_WAITALL,
    });
    expect(r1.errno).toBe(SUCCESS);
    expect(r1.read).toBe(131_072);
    expect(r1.data).toEqual(data128);

    // 2. 90 KiB queued, request 128 KiB with MSG_DONTWAIT | MSG_WAITALL -> returns 90 KiB without blocking.
    const data90 = fillPattern(92_160, 7);
    expect(
      (
        await w.call<{ errno: number; written: number }>({
          op: "send",
          fd: tx,
          data: data90,
          flags: 0,
        })
      ).written,
    ).toBe(92_160);
    const r2 = await w.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: rx,
      len: 131_072,
      flags: NET_MSG_DONTWAIT | NET_MSG_WAITALL,
    });
    expect(r2.errno).toBe(SUCCESS);
    expect(r2.read).toBe(92_160);
    expect(r2.data).toEqual(data90);

    // 3. 200 KiB queued, request 128 KiB with MSG_DONTWAIT -> returns exact 128 KiB, leaving 72 KiB queued.
    const data200 = fillPattern(204_800, 13);
    expect(
      (
        await w.call<{ errno: number; written: number }>({
          op: "send",
          fd: tx,
          data: data200,
          flags: 0,
        })
      ).written,
    ).toBe(204_800);
    const r3 = await w.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: rx,
      len: 131_072,
      flags: NET_MSG_DONTWAIT,
    });
    expect(r3.errno).toBe(SUCCESS);
    expect(r3.read).toBe(131_072);
    expect(r3.data).toEqual(data200.subarray(0, 131_072));
    const r3Rest = await w.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: rx,
      len: 131_072,
      flags: NET_MSG_DONTWAIT,
    });
    expect(r3Rest.errno).toBe(SUCCESS);
    expect(r3Rest.read).toBe(73_728);
    expect(r3Rest.data).toEqual(data200.subarray(131_072));

    // 4. SOCK_NONBLOCK socketpair with MSG_WAITALL drains 90 KiB across frames without blocking.
    const nbPair = await w.call<{ errno: number; fds: [number, number] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM | NET_SOCK_NONBLOCK,
      protocol: 0,
    });
    expect(nbPair.errno).toBe(SUCCESS);
    const [nbTx, nbRx] = nbPair.fds;
    expect(
      (
        await w.call<{ errno: number; written: number }>({
          op: "send",
          fd: nbTx,
          data: data90,
          flags: 0,
        })
      ).written,
    ).toBe(92_160);
    const r4 = await w.call<{ errno: number; read: number; data: Uint8Array }>({
      op: "recv",
      fd: nbRx,
      len: 131_072,
      flags: NET_MSG_WAITALL,
    });
    expect(r4.errno).toBe(SUCCESS);
    expect(r4.read).toBe(92_160);
    expect(r4.data).toEqual(data90);
  } finally {
    await h.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R9 P2: Nonblocking recv/send ignore timeouts and latch O_NONBLOCK across frames
// ---------------------------------------------------------------------------

test("R9 P2: nonblocking recv/send ignore SO_RCVTIMEO/SO_SNDTIMEO and latch O_NONBLOCK across concurrent clearing", async () => {
  const h = await createNetHarness();
  const clock = createFakeClock(10_000);
  try {
    const w = await h.spawnWorker({ memoryPages: 64 });
    const slotWords = new Int32Array(w.identity.slotTable!);
    const findSocketSlots = () => {
      const found: { readonly slot: number; readonly endpointId: number }[] = [];
      const cap = Math.floor(slotWords.length / SLOT_WORDS);
      for (let slot = 0; slot < cap; slot += 1) {
        const snap = readSharedSlot(slotWords, slot);
        if (snap && snap.kind === SlotKind.SOCKET) {
          found.push({ slot, endpointId: snap.endpointId });
        }
      }
      return found;
    };
    const fillPattern = (len: number, seed: number) => {
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) buf[i] = (i * 17 + seed) & 0xff;
      return buf;
    };

    // 1. SO_RCVTIMEO = 1 ms on a socket with 128 KiB queued: advancing clock past 1 ms between frames
    //    MUST NOT truncate MSG_DONTWAIT | MSG_WAITALL (drains full 128 KiB).
    const pair1 = await w.call<{ errno: number; fds: [number, number] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM,
      protocol: 0,
    });
    expect(pair1.errno).toBe(SUCCESS);
    const [tx1, rx1] = pair1.fds;
    expect(
      (
        await w.call<{ errno: number }>({
          op: "setsockopt",
          fd: rx1,
          level: NET_SOL_SOCKET,
          optname: NET_SO_RCVTIMEO,
          value: makeTimeval(0n, 1_000n),
        })
      ).errno,
    ).toBe(SUCCESS);
    const data128 = fillPattern(131_072, 3);
    expect(
      (await w.call<{ written: number }>({ op: "send", fd: tx1, data: data128, flags: 0 })).written,
    ).toBe(131_072);
    const [, rxSlot1] = findSocketSlots();
    const epRx1 = h.sockets.get(rxSlot1!.endpointId)!;
    expect(epRx1.queuedBytes).toBe(131_072);
    const origConsume1 = epRx1.consumeBytes;
    const spyConsume1 = spyOn(epRx1, "consumeBytes").mockImplementation((maxLen: number) => {
      const out = origConsume1.call(epRx1, maxLen);
      clock.set(99_999);
      return out;
    });
    try {
      const rTimed = await w.call<{ errno: number; read: number; data: Uint8Array }>({
        op: "recv",
        fd: rx1,
        len: 131_072,
        flags: NET_MSG_DONTWAIT | NET_MSG_WAITALL,
      });
      expect(rTimed.errno).toBe(SUCCESS);
      expect(rTimed.read).toBe(131_072);
      expect(rTimed.data).toEqual(data128);
    } finally {
      spyConsume1.mockRestore();
    }

    // 2. SOCK_NONBLOCK recv: sibling clears O_NONBLOCK and drains remaining bytes after Frame 1 ->
    //    Frame 2 MUST stay nonblocking and return the first 64 KiB immediately without parking.
    const pair2 = await w.call<{ errno: number; fds: [number, number] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM | NET_SOCK_NONBLOCK,
      protocol: 0,
    });
    expect(pair2.errno).toBe(SUCCESS);
    const [tx2, rx2] = pair2.fds;
    const data65 = fillPattern(66_560, 11);
    expect(
      (await w.call<{ written: number }>({ op: "send", fd: tx2, data: data65, flags: 0 })).written,
    ).toBe(66_560);
    const slotsAfter2 = findSocketSlots();
    const rxSlot2 = slotsAfter2[3]!;
    const epRx2 = h.sockets.get(rxSlot2.endpointId)!;
    expect(epRx2.queuedBytes).toBe(66_560);
    const origConsume2 = epRx2.consumeBytes;
    let clearedRecvFlag = false;
    const spyConsume2 = spyOn(epRx2, "consumeBytes").mockImplementation((maxLen: number) => {
      const out = origConsume2.call(epRx2, maxLen);
      if (!clearedRecvFlag) {
        clearedRecvFlag = true;
        Atomics.and(slotWords, rxSlot2.slot * SLOT_WORDS + SLOT_FLAGS, ~SLOT_FLAG_NONBLOCK);
        // Schedule sibling drain right after Frame 1 computes NET_RECV_CONTINUE_NONBLOCK (1 KiB left).
        queueMicrotask(() => {
          origConsume2.call(epRx2, 1024);
        });
      }
      return out;
    });
    try {
      const rFlip = await w.call<{ errno: number; read: number; data: Uint8Array }>({
        op: "recv",
        fd: rx2,
        len: 131_072,
        flags: 0,
      });
      expect(rFlip.errno).toBe(SUCCESS);
      expect(rFlip.read).toBe(65_536);
      expect(rFlip.data).toEqual(data65.subarray(0, 65_536));
      expect(readSharedSlot(slotWords, rxSlot2.slot)!.nonBlock).toBe(false);
    } finally {
      spyConsume2.mockRestore();
    }

    // 3. SOCK_NONBLOCK send (>1 MiB peer receive window) with SO_SNDTIMEO = 1 ms:
    //    after Frame 1, advance clock past SO_SNDTIMEO AND clear O_NONBLOCK on tx3 ->
    //    subsequent frames MUST latch nonblocking mode, ignore SO_SNDTIMEO, fill the 1 MiB window,
    //    and return 1_048_576 immediately instead of blocking!
    clock.set(10_000);
    const pair3 = await w.call<{ errno: number; fds: [number, number] }>({
      op: "socketpair",
      domain: NET_DOMAIN_UNIX,
      type: NET_TYPE_STREAM | NET_SOCK_NONBLOCK,
      protocol: 0,
    });
    expect(pair3.errno).toBe(SUCCESS);
    const [tx3] = pair3.fds;
    expect(
      (
        await w.call<{ errno: number }>({
          op: "setsockopt",
          fd: tx3,
          level: NET_SOL_SOCKET,
          optname: NET_SO_SNDTIMEO,
          value: makeTimeval(0n, 1_000n),
        })
      ).errno,
    ).toBe(SUCCESS);
    const txSlot3 = findSocketSlots()[4]!;
    const epTx3 = h.sockets.get(txSlot3.endpointId)!;
    const origWrite3 = epTx3.writeBytes;
    let clearedSendFlag = false;
    const spyWrite3 = spyOn(epTx3, "writeBytes").mockImplementation((bytes: Uint8Array) => {
      const res = origWrite3.call(epTx3, bytes);
      if (!clearedSendFlag) {
        clearedSendFlag = true;
        clock.set(99_999);
        Atomics.and(slotWords, txSlot3.slot * SLOT_WORDS + SLOT_FLAGS, ~SLOT_FLAG_NONBLOCK);
      }
      return res;
    });
    try {
      const data125m = fillPattern(1_310_720, 29);
      const sFlip = await w.call<{ errno: number; written: number }>({
        op: "send",
        fd: tx3,
        data: data125m,
        flags: 0,
      });
      expect(sFlip.errno).toBe(SUCCESS);
      expect(sFlip.written).toBe(1_048_576);
      expect(readSharedSlot(slotWords, txSlot3.slot)!.nonBlock).toBe(false);
    } finally {
      spyWrite3.mockRestore();
    }
  } finally {
    clock.restore();
    await h.dispose();
  }
}, 30_000);

// ---------------------------------------------------------------------------
// R10 P2: Zero-length recv on a connecting socket never blocks or returns EAGAIN
// ---------------------------------------------------------------------------

test("R10 P2: zero-length recv on a pending outbound connect returns ENOTCONN immediately with or without O_NONBLOCK", async () => {
  const h = await createNetHarness();
  try {
    const deferred = makeDeferredOutboundConnect();
    const w = await h.spawnWorker({ connect: deferred.connect });
    const sock = await w.call<{ errno: number; fd: number }>({
      op: "socket",
      domain: NET_DOMAIN_INET4,
      type: NET_TYPE_STREAM | NET_SOCK_NONBLOCK,
      protocol: NET_PROTO_TCP,
    });
    expect(sock.errno).toBe(SUCCESS);
    const addr = encodeWireSockAddr({ domain: 1, address: "198.51.100.10", port: 443 })!;
    const conn = await w.call<{ errno: number }>({ op: "connect", fd: sock.fd, addr });
    expect(conn.errno).toBe(EINPROGRESS);

    const flagMatrix = [0, NET_MSG_WAITALL, NET_MSG_PEEK, NET_MSG_DONTWAIT];

    // 1. With O_NONBLOCK still set, zero-length recv MUST return ENOTCONN immediately across all flags (not EAGAIN).
    for (const flags of flagMatrix) {
      const rNonBlock = await w.call<{ errno: number; read: number }>({
        op: "recv",
        fd: sock.fd,
        len: 0,
        flags,
      });
      expect(rNonBlock.errno).toBe(ENOTCONN);
      expect(rNonBlock.read).toBe(0);
    }

    // 2. Clear O_NONBLOCK via fd_fdstat_set_flags while connect is still pending:
    //    zero-length recv MUST still return ENOTCONN immediately across all flags (never park!).
    expect(
      (await w.call<{ errno: number }>({ op: "wasiFdstatSetFlags", fd: sock.fd, fdflags: 0 }))
        .errno,
    ).toBe(SUCCESS);
    for (const flags of flagMatrix) {
      const rBlocking = await w.call<{ errno: number; read: number }>({
        op: "recv",
        fd: sock.fd,
        len: 0,
        flags,
      });
      expect(rBlocking.errno).toBe(ENOTCONN);
      expect(rBlocking.read).toBe(0);
    }

    // 3. Reject the pending outbound connect so teardown settles cleanly.
    deferred.gate().reject(new NetConnectError("ECONNREFUSED", "refused"));
    await w.call({ op: "close", fd: sock.fd });
  } finally {
    await h.dispose();
  }
}, 30_000);
