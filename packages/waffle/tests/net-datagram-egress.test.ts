import { expect, test } from "bun:test";
import {
  EACCES,
  EAGAIN,
  ECONNREFUSED,
  ECONNRESET,
  EMSGSIZE,
  ENETUNREACH,
} from "../core/control/errno.js";
import { EGRESS_RECORDS } from "../browser/net/datagram-egress.js";
import {
  KernelSocketTable,
  NetDomain,
  type KernelSocketEndpoint,
} from "../browser/net/endpoints.js";
import { NetNamespace } from "../browser/net/namespace.js";
import { EndpointWake, IpFamily } from "../browser/net/net-constants.js";
import {
  NetConnectError,
  type NetDatagramAssociation,
  type NetDatagramTarget,
  type NetworkEgress,
} from "../browser/net/outbound.js";
import type { PeerAddr } from "../browser/net/protocol.js";
import { encodeWireSockAddr, NET_REPLY_DONE } from "../browser/net/socket-lane-layout.js";
import { sendDatagram, type DatagramWait } from "../browser/net/socket-router-datagram.js";
import { sendTo, udp, v4, v6, withTable } from "./datagram-table.js";

// The kernel half of external UDP: routing through the caller's egress record, the commit and
// drop rules, the association's single record, failures as pending errors, and its lifetime.
const enc = new TextEncoder();
const dec = new TextDecoder();
const PEER = "198.51.100.7";

/** A page carrier the test drives: it accepts sends while `accepting`, and records them. */
class FakeAssociation implements NetDatagramAssociation {
  readonly sent: { readonly target: NetDatagramTarget; readonly text: string }[] = [];
  accepting = true;
  closeCalls = 0;
  private handler: ((from: PeerAddr, bytes: Uint8Array) => void) | undefined;
  private readonly waiters: (() => void)[] = [];
  private readonly ended = Promise.withResolvers<NetConnectError | undefined>();
  readonly closed = this.ended.promise;

  trySend(target: NetDatagramTarget, bytes: Uint8Array): boolean {
    if (!this.accepting) return false;
    this.sent.push({ target, text: dec.decode(bytes) });
    return true;
  }

  writable(): Promise<void> {
    if (this.accepting) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Accept sends again and wake the link's `writable()` wait. */
  open(): void {
    this.accepting = true;
    for (const wake of this.waiters.splice(0)) wake();
  }

  onDatagram(handler: (from: PeerAddr, bytes: Uint8Array) => void): void {
    this.handler = handler;
  }

  deliver(from: PeerAddr, text: string): void {
    this.handler!(from, enc.encode(text));
  }

  end(error: NetConnectError | undefined): void {
    this.ended.resolve(error);
  }

  close(): void {
    this.closeCalls++;
    this.ended.resolve(undefined);
  }
}

interface FakeEgressOptions {
  /** Keep opens pending until `release()`. */
  readonly hold?: boolean;
  /** Reject every open with this error. */
  readonly refuse?: NetConnectError;
  /** Throw this error from `open` itself, before any promise exists. */
  readonly throwNow?: NetConnectError;
}

/** A record whose datagram egress hands out `FakeAssociation`s, or holds opens until released. */
function fakeEgress(options: FakeEgressOptions = {}) {
  const associations: FakeAssociation[] = [];
  const opens: { family: number; signal: AbortSignal }[] = [];
  const held: ((association: FakeAssociation) => void)[] = [];
  const opening = async (): Promise<FakeAssociation> => {
    if (options.refuse) throw options.refuse;
    const association = new FakeAssociation();
    associations.push(association);
    if (options.hold) await new Promise<void>((resolve) => held.push(() => resolve()));
    return association;
  };
  const egress: NetworkEgress = {
    datagram: {
      open: (family, signal) => {
        opens.push({ family, signal });
        if (options.throwNow) throw options.throwNow;
        return opening();
      },
    },
  };
  return {
    egress,
    associations,
    opens,
    release: () => {
      for (const resume of held.splice(0)) resume(associations[0]!);
    },
  };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const from = (address: string, port: number, family: IpFamily = IpFamily.V4): PeerAddr => ({
  address,
  port,
  family,
});

function send(ep: KernelSocketEndpoint, text: string, egress: NetworkEgress | undefined): number {
  return sendTo(ep, enc.encode(text), v4(PEER, 7000), egress);
}

function received(ep: KernelSocketEndpoint) {
  const got = ep.datagram!.receive(65_536, false);
  return got && { text: dec.decode(got.bytes), source: got.source };
}

test("external UDP without datagram egress is unreachable", async () => {
  await withTable(async (table) => {
    const ep = udp(table);
    const connectOnly: NetworkEgress = { connect: async () => Promise.reject(new Error("no")) };
    expect(send(ep, "x", undefined)).toBe(ENETUNREACH);
    expect(send(ep, "x", connectOnly)).toBe(ENETUNREACH);
    expect(ep.datagram!.connect(v4(PEER, 7000), undefined)).toBe(ENETUNREACH);
    expect(ep.datagram!.connect(v4(PEER, 7000), connectOnly)).toBe(ENETUNREACH);
    // Nothing bound a port for the refused calls.
    expect(ep.localAddr).toBeUndefined();
  });
});

test("a connected external peer leaves the wildcard source; nothing opens before a send", async () => {
  await withTable(async (table) => {
    const { egress, opens, associations } = fakeEgress();
    const ep = udp(table);
    expect(ep.datagram!.connect(v4(PEER, 7000), egress)).toBe(0);
    expect(opens).toHaveLength(0);
    expect(ep.localAddr).toMatchObject({ domain: 1, address: "0.0.0.0" });
    expect(ep.peerAddr).toEqual(v4(PEER, 7000));
    expect(sendTo(ep, enc.encode("hi"), undefined, egress)).toBe(0);
    await settle();
    expect(opens.map((open) => open.family)).toEqual([4]);
    expect(associations[0]!.sent).toEqual([{ target: { host: PEER, port: 7000 }, text: "hi" }]);
    // Only the connected peer's datagrams are queued, under its address.
    associations[0]!.deliver(from("203.0.113.9", 7000), "other host");
    associations[0]!.deliver(from(PEER, 7001), "other port");
    associations[0]!.deliver(from(PEER, 7000), "peer");
    expect(received(ep)).toEqual({ text: "peer", source: v4(PEER, 7000) });
    expect(received(ep)).toBeUndefined();
  });
});

test("an external datagram carries the names whose answers gave its own egress the peer", async () => {
  await withTable(async (table, ns) => {
    const { egress, associations } = fakeEgress();
    ns.nameHints.learn(egress, "echo.test", [{ address: PEER, ttlSeconds: 60 }]);
    // Another record's answers name nobody for this one.
    ns.nameHints.learn(fakeEgress().egress, "other.test", [{ address: PEER, ttlSeconds: 60 }]);
    const ep = udp(table);
    expect(send(ep, "named", egress)).toBe(0);
    expect(sendTo(ep, enc.encode("bare"), v4("203.0.113.9", 7000), egress)).toBe(0);
    const mapped = udp(table, NetDomain.INET6);
    expect(sendTo(mapped, enc.encode("mapped"), v6(`::ffff:${PEER}`, 7000), egress)).toBe(0);
    await settle();
    expect(associations[0]!.sent).toEqual([
      { target: { host: PEER, port: 7000, names: ["echo.test"] }, text: "named" },
      { target: { host: "203.0.113.9", port: 7000 }, text: "bare" },
    ]);
    expect(associations[1]!.sent).toEqual([
      { target: { host: `::ffff:${PEER}`, port: 7000, names: ["echo.test"] }, text: "mapped" },
    ]);
  });
});

test("IPv6 sockets open IPv6 associations and see IPv4 peers v4-mapped", async () => {
  await withTable(async (table) => {
    const { egress, opens, associations } = fakeEgress();
    const ep = udp(table, NetDomain.INET6);
    expect(sendTo(ep, new Uint8Array(65_508), v6(`::ffff:${PEER}`, 7000), egress)).toBe(EMSGSIZE);
    expect(sendTo(ep, enc.encode("v6"), v6("2001:db8::7", 53), egress)).toBe(0);
    await settle();
    expect(opens.map((open) => open.family)).toEqual([6]);
    associations[0]!.deliver(from(PEER, 7000), "mapped");
    associations[0]!.deliver(from("2001:0db8:0:0::7", 53, IpFamily.V6), "v6");
    associations[0]!.deliver(from("not an address", 53), "dropped");
    associations[0]!.deliver(from(PEER, 0), "dropped");
    expect(received(ep)).toEqual({ text: "mapped", source: v6(`::ffff:${PEER}`, 7000) });
    expect(received(ep)).toEqual({ text: "v6", source: v6("2001:db8::7", 53) });
    expect(received(ep)).toBeUndefined();
  });
});

test("sends commit before the association opens, within the record and byte bounds", async () => {
  await withTable(async (table) => {
    const { egress, associations, release } = fakeEgress({ hold: true });
    const ep = udp(table);
    for (let i = 0; i < EGRESS_RECORDS; i++) expect(send(ep, String(i), egress)).toBe(0);
    expect(send(ep, "over", egress)).toBe(EAGAIN);
    expect(ep.readiness().writable).toBe(false);
    let wakes = 0;
    ep.onStateChange(() => wakes++);
    release();
    await settle();
    const sent = associations[0]!.sent.map((entry) => entry.text);
    expect(sent).toEqual(Array.from({ length: EGRESS_RECORDS }, (_, i) => String(i)));
    expect(ep.readiness().writable).toBe(true);
    expect(wakes).toBeGreaterThan(0);

    // SO_SNDBUF bounds committed bytes; an empty queue admits any one datagram.
    const small = udp(table);
    small.setBufferSize("snd", 4096);
    const carrier = fakeEgress();
    expect(sendTo(small, new Uint8Array(5000), v4(PEER, 7000), carrier.egress)).toBe(0);
    await settle();
    carrier.associations[0]!.accepting = false;
    for (let i = 0; i < 4; i++) {
      expect(sendTo(small, new Uint8Array(1000), v4(PEER, 7000), carrier.egress)).toBe(0);
    }
    expect(sendTo(small, new Uint8Array(1000), v4(PEER, 7000), carrier.egress)).toBe(EAGAIN);
    carrier.associations[0]!.open();
    await settle();
    expect(carrier.associations[0]!.sent).toHaveLength(5);
  });
});

test("an association is bound to the record that opened it", async () => {
  await withTable(async (table) => {
    const a = fakeEgress();
    const b = fakeEgress();
    const ep = udp(table);
    expect(send(ep, "a", a.egress)).toBe(0);
    expect(send(ep, "b", b.egress)).toBe(EACCES);
    expect(send(ep, "none", undefined)).toBe(EACCES);
    expect(send(ep, "a again", a.egress)).toBe(0);
    await settle();
    expect(b.opens).toHaveLength(0);
    expect(a.associations[0]!.sent.map((entry) => entry.text)).toEqual(["a", "a again"]);
  });
});

test("an association failure becomes the pending error and drops what was committed", async () => {
  await withTable(async (table) => {
    const refused = fakeEgress({ refuse: new NetConnectError("EACCES", "denied") });
    const ep = udp(table);
    expect(send(ep, "denied", refused.egress)).toBe(0);
    await settle();
    expect(ep.readiness()).toMatchObject({ readable: true, error: true });
    expect(ep.takeSoError()).toBe(EACCES);

    // A later send opens a fresh association with the caller's record.
    const working = fakeEgress();
    expect(send(ep, "fresh", working.egress)).toBe(0);
    await settle();
    const association = working.associations[0]!;
    association.accepting = false;
    expect(send(ep, "stranded", working.egress)).toBe(0);
    association.end(new NetConnectError("ECONNREFUSED", "gone"));
    await settle();
    expect(ep.takeSoError()).toBe(ECONNREFUSED);
    expect(association.sent.map((entry) => entry.text)).toEqual(["fresh"]);
    expect(association.closeCalls).toBe(1);

    // A clean close under the socket is a reset; a throwing carrier is too.
    const clean = fakeEgress();
    expect(send(ep, "x", clean.egress)).toBe(0);
    await settle();
    clean.associations[0]!.end(undefined);
    await settle();
    expect(ep.takeSoError()).toBe(ECONNRESET);
    const throwing = fakeEgress();
    expect(send(ep, "x", throwing.egress)).toBe(0);
    await settle();
    throwing.associations[0]!.trySend = () => {
      throw new Error("carrier broke");
    };
    expect(send(ep, "y", throwing.egress)).toBe(0);
    expect(ep.takeSoError()).toBe(ECONNRESET);
  });
});

test("an open that throws synchronously fails like a rejected one, and the next send reopens", async () => {
  await withTable(async (table) => {
    const thrown = fakeEgress({ throwNow: new NetConnectError("EACCES", "unavailable") });
    const ep = udp(table);
    expect(send(ep, "lost", thrown.egress)).toBe(0);
    expect(ep.readiness()).toMatchObject({ error: true, writable: true });
    expect(ep.takeSoError()).toBe(EACCES);
    const working = fakeEgress();
    expect(send(ep, "reopened", working.egress)).toBe(0);
    await settle();
    expect(thrown.opens).toHaveLength(1);
    expect(working.opens).toHaveLength(1);
    expect(working.associations[0]!.sent.map((entry) => entry.text)).toEqual(["reopened"]);
  });
});

test("last close aborts a pending open and closes the association that opens late", async () => {
  await withTable(async (table) => {
    const { egress, opens, associations, release } = fakeEgress({ hold: true });
    const ep = udp(table);
    expect(send(ep, "x", egress)).toBe(0);
    await settle();
    table.onLastFdClosed(ep.id);
    expect(opens[0]!.signal.aborted).toBe(true);
    release();
    await settle();
    expect(associations[0]!.closeCalls).toBe(1);
    expect(associations[0]!.sent).toHaveLength(0);
  });
});

test("runtime disposal closes open associations", async () => {
  const ns = await NetNamespace.create();
  const table = new KernelSocketTable(ns);
  const { egress, associations } = fakeEgress();
  const ep = udp(table);
  expect(send(ep, "x", egress)).toBe(0);
  await settle();
  table.dispose();
  ns.dispose();
  expect(associations[0]!.closeCalls).toBe(1);
  // A datagram arriving after disposal reaches nothing.
  associations[0]!.deliver(from(PEER, 7000), "late");
});

/** The reply a test control returns when it interrupts a parked send. */
const INTERRUPTED = { kind: -1, errno: 0 } as const;

/** A blocking `sendDatagram` control whose wait resolves on the next endpoint change. */
function blockingControl(ep: KernelSocketEndpoint, cancelled: () => boolean): DatagramWait {
  return {
    nonBlock: false,
    timedOut: () => false,
    interrupted: () => (cancelled() ? INTERRUPTED : undefined),
    wait: () =>
      new Promise((resolve) => {
        const unsubscribe = ep.onStateChange(() => {
          unsubscribe();
          resolve(EndpointWake.Changed);
        });
      }),
  };
}

test("a blocking send parks while committed datagrams are full and finishes once they drain", async () => {
  await withTable(async (table) => {
    const { egress, associations } = fakeEgress();
    const ep = udp(table);
    const to = encodeWireSockAddr(v4(PEER, 7000))!;
    expect(send(ep, "0", egress)).toBe(0);
    await settle();
    const association = associations[0]!;
    association.accepting = false;
    for (let i = 1; i <= EGRESS_RECORDS; i++) expect(send(ep, String(i), egress)).toBe(0);
    const payload = enc.encode("parked");
    const control = blockingControl(ep, () => false);
    const parked = sendDatagram(ep, ep.datagram!, payload, payload.byteLength, to, egress, control);
    let done = false;
    void parked.then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    association.open();
    const reply = await parked;
    expect(reply).toMatchObject({ kind: NET_REPLY_DONE, errno: 0, val0: payload.byteLength });
    await settle();
    expect(association.sent.at(-1)?.text).toBe("parked");

    // A send interrupted while parked has committed nothing.
    association.accepting = false;
    for (let i = 0; i < EGRESS_RECORDS; i++) send(ep, String(i), egress);
    let cancel = false;
    const stopping = blockingControl(ep, () => cancel);
    const interrupted = sendDatagram(
      ep,
      ep.datagram!,
      payload,
      payload.byteLength,
      to,
      egress,
      stopping,
    );
    await settle();
    cancel = true;
    ep.notifyChange();
    expect(await interrupted).toBe(INTERRUPTED);
    association.open();
    await settle();
    expect(association.sent.filter((entry) => entry.text === "parked")).toHaveLength(1);
  });
});

test("a parked connected send goes to the peer it addressed, not one connected later", async () => {
  await withTable(async (table) => {
    const { egress, associations } = fakeEgress();
    const ep = udp(table);
    expect(ep.datagram!.connect(v4(PEER, 7000), egress)).toBe(0);
    expect(sendTo(ep, enc.encode("open"), undefined, egress)).toBe(0);
    await settle();
    const association = associations[0]!;
    association.accepting = false;
    for (let i = 0; i < EGRESS_RECORDS; i++) {
      expect(sendTo(ep, enc.encode(String(i)), undefined, egress)).toBe(0);
    }
    const payload = enc.encode("parked");
    const control = blockingControl(ep, () => false);
    const parked = sendDatagram(
      ep,
      ep.datagram!,
      payload,
      payload.byteLength,
      undefined,
      egress,
      control,
    );
    await settle();
    expect(ep.datagram!.connect(v4(PEER, 7001), egress)).toBe(0);
    association.open();
    expect(await parked).toMatchObject({ kind: NET_REPLY_DONE, errno: 0 });
    await settle();
    expect(association.sent.at(-1)).toEqual({ target: { host: PEER, port: 7000 }, text: "parked" });
    // Later calls use the new peer.
    expect(sendTo(ep, enc.encode("after"), undefined, egress)).toBe(0);
    await settle();
    expect(association.sent.at(-1)).toEqual({ target: { host: PEER, port: 7001 }, text: "after" });
  });
});

test("raising SO_SNDBUF wakes a send parked on committed bytes and POLLOUT waiters", async () => {
  await withTable(async (table) => {
    const { egress, associations } = fakeEgress();
    const ep = udp(table);
    ep.setBufferSize("snd", 4096);
    const to = encodeWireSockAddr(v4(PEER, 7000))!;
    expect(send(ep, "open", egress)).toBe(0);
    await settle();
    associations[0]!.accepting = false;
    for (let i = 0; i < 4; i++) {
      expect(sendTo(ep, new Uint8Array(1024), v4(PEER, 7000), egress)).toBe(0);
    }
    expect(ep.readiness().writable).toBe(false);
    const payload = new Uint8Array(1);
    const control = blockingControl(ep, () => false);
    const parked = sendDatagram(ep, ep.datagram!, payload, payload.byteLength, to, egress, control);
    let done = false;
    void parked.then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    let wakes = 0;
    ep.onStateChange(() => wakes++);
    ep.setBufferSize("snd", 8192);
    expect(wakes).toBeGreaterThan(0);
    await settle();
    expect(done).toBe(true);
    expect(await parked).toMatchObject({ kind: NET_REPLY_DONE, errno: 0, val0: 1 });
  });
});

/** Park a blocking `size`-byte send to the peer; `state.done` flips when it finishes. */
async function parkSend(ep: KernelSocketEndpoint, egress: NetworkEgress, size: number) {
  const to = encodeWireSockAddr(v4(PEER, 7000))!;
  const control = blockingControl(ep, () => false);
  const parked = sendDatagram(ep, ep.datagram!, new Uint8Array(size), size, to, egress, control);
  const state = { done: false };
  void parked.then(() => (state.done = true));
  await settle();
  expect(state.done).toBe(false);
  return { parked, state };
}

/** A socket with `sndBuf`, its association open and then held, so commits stay queued. */
async function heldSocket(table: KernelSocketTable, sndBuf: number) {
  const carrier = fakeEgress();
  const ep = udp(table);
  ep.setBufferSize("snd", sndBuf);
  expect(send(ep, "open", carrier.egress)).toBe(0);
  await settle();
  const association = carrier.associations[0]!;
  association.accepting = false;
  return { ep, egress: carrier.egress, association };
}

test("SO_SNDBUF wakes nobody when it adds no usable room", async () => {
  await withTable(async (table) => {
    // The same size again: still 4 KiB committed against 4 KiB.
    const same = await heldSocket(table, 4096);
    for (let i = 0; i < 4; i++) {
      expect(sendTo(same.ep, new Uint8Array(1024), v4(PEER, 7000), same.egress)).toBe(0);
    }
    const parkedSame = await parkSend(same.ep, same.egress, 1);
    let sameWakes = 0;
    same.ep.onStateChange(() => sameWakes++);
    same.ep.setBufferSize("snd", 4096);
    await settle();
    expect(sameWakes).toBe(0);
    expect(parkedSame.state.done).toBe(false);
    expect(same.ep.readiness().writable).toBe(false);

    // Growth while every record slot is taken.
    const full = await heldSocket(table, 8192);
    for (let i = 0; i < EGRESS_RECORDS; i++) expect(send(full.ep, String(i), full.egress)).toBe(0);
    const parkedFull = await parkSend(full.ep, full.egress, 1);
    let fullWakes = 0;
    full.ep.onStateChange(() => fullWakes++);
    full.ep.setBufferSize("snd", 16_384);
    await settle();
    expect(fullWakes).toBe(0);
    expect(parkedFull.state.done).toBe(false);
    expect(full.ep.readiness().writable).toBe(false);

    // Draining still finishes both.
    same.association.open();
    full.association.open();
    expect(await parkedSame.parked).toMatchObject({ kind: NET_REPLY_DONE, errno: 0 });
    expect(await parkedFull.parked).toMatchObject({ kind: NET_REPLY_DONE, errno: 0 });
  });
});

test("SO_SNDBUF growth wakes a larger send that now fits while smaller ones already could", async () => {
  await withTable(async (table) => {
    const { ep, egress } = await heldSocket(table, 4096);
    for (let i = 0; i < 2; i++) {
      expect(sendTo(ep, new Uint8Array(1024), v4(PEER, 7000), egress)).toBe(0);
    }
    expect(ep.readiness().writable).toBe(true);
    const { parked, state } = await parkSend(ep, egress, 3000);
    let wakes = 0;
    ep.onStateChange(() => wakes++);
    ep.setBufferSize("snd", 8192);
    expect(wakes).toBeGreaterThan(0);
    await settle();
    expect(state.done).toBe(true);
    expect(await parked).toMatchObject({ kind: NET_REPLY_DONE, errno: 0, val0: 3000 });
  });
});

test("SO_SNDBUF growth to exactly the committed bytes wakes a parked zero-length send", async () => {
  await withTable(async (table) => {
    const { ep, egress } = await heldSocket(table, 4096);
    // An empty queue admits one datagram larger than SO_SNDBUF.
    expect(sendTo(ep, new Uint8Array(5000), v4(PEER, 7000), egress)).toBe(0);
    const { parked, state } = await parkSend(ep, egress, 0);
    let wakes = 0;
    ep.onStateChange(() => wakes++);
    ep.setBufferSize("snd", 5000);
    expect(wakes).toBeGreaterThan(0);
    await settle();
    expect(state.done).toBe(true);
    expect(await parked).toMatchObject({ kind: NET_REPLY_DONE, errno: 0, val0: 0 });
  });
});
