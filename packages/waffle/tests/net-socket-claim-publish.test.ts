import { afterEach, expect, test } from "bun:test";
import type { KernelSocketEndpoint } from "../browser/net/endpoints.js";
import { CLAIM_CONTENDED, claimLaneSocket } from "../browser/net/socket-claim.js";
import {
  NET_CANCEL_CLEAR,
  NET_CANCEL_SET,
  NET_DOMAIN_UNIX,
  NET_LANE_BYTES,
  NET_LANE_HEADER_BYTES,
  NET_LANE_PAYLOAD_BYTES,
  NET_REPLY_DONE,
  NET_REPLY_RESTART,
  NET_STATE_DONE,
  NET_STATE_IDLE,
  NET_STATE_PENDING,
  NET_TYPE_STREAM,
  NET_WORD_ARG0,
  NET_WORD_ARG1,
  NET_WORD_CANCEL,
  NET_WORD_DESC_ID,
  NET_WORD_FD,
  NET_WORD_INCARNATION,
  NET_WORD_OP,
  NET_WORD_PAYLOAD_LEN,
  NET_WORD_REPLY_ERRNO,
  NET_WORD_REPLY_KIND,
  NET_WORD_REPLY_VAL0,
  NET_WORD_REPLY_VAL2,
  NET_WORD_SEQ,
  NET_WORD_STATE,
  NetOp,
  type NetOpCode,
  type SocketLaneMessage,
} from "../browser/net/socket-lane-layout.js";
import { EBADF, SUCCESS } from "../core/control/errno.js";
import {
  SLOT_GEN,
  SLOT_WORDS,
  SharedSlotTableWriter,
  SlotAccess,
  SlotKind,
  readSharedSlot,
  slotTableByteLength,
} from "../vfs/kernel/slot-table.js";
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js";
import { createNetHarness, type NetTestHarness } from "./fixtures/n1-socket-harness.js";

/** Long enough for several claim retries to run while a publish is held. */
const HELD_MS = 40;
const BYTES = new Uint8Array([1, 2, 3, 4]);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Reply {
  readonly kind: number;
  readonly errno: number;
  readonly val0: number;
  readonly val2: number;
}

interface Grant {
  readonly descId: number;
  readonly slotIncarnation: number;
}

interface Request {
  readonly op: NetOpCode;
  readonly fd?: number;
  /** The descriptor grant the request carries; a stable read of `fd`'s slot by default. */
  readonly grant?: Grant;
  readonly arg0?: number;
  readonly arg1?: number;
  readonly bytes?: Uint8Array;
}

/** One worker lane driven from the test: requests post to the router like a guest's would. */
interface Lane {
  readonly words: Int32Array;
  readonly port: MessagePort;
  send(req: Request): { readonly seq: number; readonly reply: Promise<Reply> };
  pending(): boolean;
}

interface Session {
  readonly h: NetTestHarness;
  readonly vfs: VfsRuntimeClient;
  readonly cells: Int32Array;
  readonly lane: Lane;
  attachLane(): Promise<Lane>;
  /**
   * Mark `fd`'s slot mid-publish, as a republish in flight leaves it, until `release`. `grant` is
   * the slot's identity from before the hold.
   */
  hold(fd: number): { readonly grant: Grant; readonly release: () => void };
}

async function createSession(): Promise<Session> {
  const h = await createNetHarness();
  const identity = h.fs.createIdentity();
  const vfs = new VfsRuntimeClient(h.fs.connect(identity));
  const cells = new Int32Array(identity.slotTable!);
  const detaches: (() => Promise<void>)[] = [];
  const attachLane = async (): Promise<Lane> => {
    const sab = new SharedArrayBuffer(NET_LANE_BYTES);
    const words = new Int32Array(sab, 0, NET_LANE_HEADER_BYTES / 4);
    const payload = new Uint8Array(sab, NET_LANE_HEADER_BYTES, NET_LANE_PAYLOAD_BYTES);
    const ch = new MessageChannel();
    const attached = await h.router.attachWorker({
      context: identity.contextKey,
      slotTable: identity.slotTable!,
      lane: sab,
      port: ch.port1,
    });
    detaches.push(async () => {
      ch.port2.close();
      await attached.detach();
    });
    let nextSeq = 1;
    const send = (req: Request) => {
      const seq = nextSeq++;
      const slot = req.grant ?? (req.fd === undefined ? undefined : readSharedSlot(cells, req.fd));
      Atomics.store(words, NET_WORD_CANCEL, NET_CANCEL_CLEAR);
      Atomics.store(words, NET_WORD_SEQ, seq);
      Atomics.store(words, NET_WORD_OP, req.op);
      Atomics.store(words, NET_WORD_FD, req.fd ?? -1);
      Atomics.store(words, NET_WORD_DESC_ID, slot?.descId ?? 0);
      Atomics.store(words, NET_WORD_INCARNATION, slot?.slotIncarnation ?? 0);
      Atomics.store(words, NET_WORD_ARG0, req.arg0 ?? 0);
      Atomics.store(words, NET_WORD_ARG1, req.arg1 ?? 0);
      if (req.bytes) payload.set(req.bytes, 0);
      Atomics.store(words, NET_WORD_PAYLOAD_LEN, req.bytes?.byteLength ?? 0);
      Atomics.store(words, NET_WORD_STATE, NET_STATE_PENDING);
      ch.port2.postMessage({ type: "request", seq } satisfies SocketLaneMessage);
      const reply = (async (): Promise<Reply> => {
        while (Atomics.load(words, NET_WORD_STATE) !== NET_STATE_DONE) await tick(1);
        const result = {
          kind: Atomics.load(words, NET_WORD_REPLY_KIND),
          errno: Atomics.load(words, NET_WORD_REPLY_ERRNO),
          val0: Atomics.load(words, NET_WORD_REPLY_VAL0),
          val2: Atomics.load(words, NET_WORD_REPLY_VAL2),
        };
        Atomics.store(words, NET_WORD_STATE, NET_STATE_IDLE);
        return result;
      })();
      return { seq, reply };
    };
    const pending = () => Atomics.load(words, NET_WORD_STATE) === NET_STATE_PENDING;
    return { words, port: ch.port2, send, pending };
  };
  // The writer bumps the generation relative to what it loads, so a kernel publish during the
  // hold leaves it odd again and the release's bump lands it even, on the kernel's final state.
  const hold = (fd: number) => {
    const grant = readSharedSlot(cells, fd)!;
    const generation = fd * SLOT_WORDS + SLOT_GEN;
    Atomics.add(cells, generation, 1);
    return { grant, release: () => void Atomics.add(cells, generation, 1) };
  };
  const lane = await attachLane();
  cleanups.push(async () => {
    for (const detach of detaches) await detach();
    vfs.dispose();
    await h.fs.quiesce(identity);
    await h.fs.reap(identity);
    await h.dispose();
  });
  return { h, vfs, cells, lane, attachLane, hold };
}

async function socketPair(s: Session): Promise<readonly [number, number]> {
  const request = { op: NetOp.SOCKETPAIR, arg0: NET_DOMAIN_UNIX, arg1: NET_TYPE_STREAM };
  const pair = await s.lane.send(request).reply;
  expect(pair.errno).toBe(SUCCESS);
  return [pair.val0, pair.val2];
}

test("a claim that meets its slot mid-publish is deferred, then completes", async () => {
  const s = await createSession();
  const [fdA, fdB] = await socketPair(s);
  const { grant, release } = s.hold(fdA);
  const sent = s.lane.send({ op: NetOp.SEND, fd: fdA, grant, bytes: BYTES });
  // The page keeps running: timers fire and another lane is served while the claim waits.
  const other = await s.attachLane();
  const name = await other.send({ op: NetOp.GETSOCKNAME, fd: fdB }).reply;
  expect(name.errno).toBe(SUCCESS);
  await tick(HELD_MS);
  expect(s.lane.pending()).toBe(true);
  release();
  const reply = await sent.reply;
  expect(reply).toMatchObject({ kind: NET_REPLY_DONE, errno: SUCCESS, val0: BYTES.byteLength });
  const recv = await other.send({ op: NetOp.RECV, fd: fdB, arg0: BYTES.byteLength }).reply;
  expect(recv).toMatchObject({ errno: SUCCESS, val0: BYTES.byteLength });
}, 30_000);

test("a slot closed or replaced during the publish still fails with EBADF", async () => {
  const s = await createSession();
  const [fdA, fdB] = await socketPair(s);
  const [fdC] = await socketPair(s);

  const heldA = s.hold(fdA);
  const closed = s.lane.send({ op: NetOp.GETSOCKNAME, fd: fdA, grant: heldA.grant });
  await tick(HELD_MS);
  expect(s.lane.pending()).toBe(true);
  s.vfs.client.closeFdSync(fdA, heldA.grant.slotIncarnation);
  heldA.release();
  expect((await closed.reply).errno).toBe(EBADF);

  const heldB = s.hold(fdB);
  const replaced = s.lane.send({ op: NetOp.GETSOCKNAME, fd: fdB, grant: heldB.grant });
  await tick(HELD_MS);
  expect(s.lane.pending()).toBe(true);
  s.vfs.client.dup2Sync(fdC, fdB);
  heldB.release();
  expect((await replaced.reply).errno).toBe(EBADF);
  // The replacement itself is live and claimable.
  expect((await s.lane.send({ op: NetOp.GETSOCKNAME, fd: fdB }).reply).errno).toBe(SUCCESS);
}, 30_000);

test("a guest cancel restarts a deferred claim before it touches the socket", async () => {
  const s = await createSession();
  const [fdA] = await socketPair(s);
  const { grant, release } = s.hold(fdA);
  const sent = s.lane.send({ op: NetOp.SEND, fd: fdA, grant, bytes: BYTES });
  await tick(HELD_MS);
  expect(s.lane.pending()).toBe(true);
  Atomics.store(s.lane.words, NET_WORD_CANCEL, NET_CANCEL_SET);
  s.lane.port.postMessage({ type: "cancel", seq: sent.seq } satisfies SocketLaneMessage);
  expect((await sent.reply).kind).toBe(NET_REPLY_RESTART);
  release();
}, 30_000);

test("a publish that never lands exhausts the bounded retries with EBADF", async () => {
  const s = await createSession();
  const [fdA] = await socketPair(s);
  const { grant, release } = s.hold(fdA);
  try {
    const reply = await s.lane.send({ op: NetOp.GETSOCKNAME, fd: fdA, grant }).reply;
    expect(reply.errno).toBe(EBADF);
  } finally {
    release();
  }
}, 30_000);

test("only a slot mid-publish makes a claim contended; settled slots answer at once", () => {
  const FD = 3;
  const DESC = 5;
  const INCARNATION = 7;
  const writer = new SharedSlotTableWriter(new SharedArrayBuffer(slotTableByteLength(8)));
  writer.writeSlot(FD, {
    descId: DESC,
    kind: SlotKind.SOCKET,
    cloexec: false,
    nonBlock: false,
    append: false,
    datagram: false,
    access: SlotAccess.STAT,
    endpointId: 1,
    slotIncarnation: INCARNATION,
  });
  const endpoint = { fdsClosed: false, destroyed: false } as KernelSocketEndpoint;
  const pinWords = new Int32Array(new SharedArrayBuffer(4));
  const claim = (fd: number, incarnation = INCARNATION) => {
    const words = new Int32Array(NET_LANE_HEADER_BYTES / 4);
    words[NET_WORD_FD] = fd;
    words[NET_WORD_DESC_ID] = DESC;
    words[NET_WORD_INCARNATION] = incarnation;
    const lane = { words, slotTable: writer.cells, pinIndex: 0 };
    return claimLaneSocket(lane, pinWords, SlotAccess.STAT, () => endpoint);
  };
  const generation = FD * SLOT_WORDS + SLOT_GEN;

  Atomics.add(writer.cells, generation, 1);
  expect(claim(FD)).toBe(CLAIM_CONTENDED);
  // A descriptor outside the table can never settle, so it fails at once.
  expect(claim(1_000)).toEqual({ error: EBADF });
  Atomics.add(writer.cells, generation, 1);

  const claimed = claim(FD);
  if (claimed === CLAIM_CONTENDED || "error" in claimed) throw new Error("claim failed");
  expect(claimed.endpoint).toBe(endpoint);
  claimed.release();
  expect(claim(FD, INCARNATION + 1)).toEqual({ error: EBADF });
  writer.clearSlot(FD);
  expect(claim(FD)).toEqual({ error: EBADF });
});
