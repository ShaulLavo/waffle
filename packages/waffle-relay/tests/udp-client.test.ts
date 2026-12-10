import { expect, test } from "bun:test";
import { createRelayConnect } from "../src/tcp-client.js";
import { RelayConnectError } from "../src/tcp-protocol.js";
import type { ClientWebSocket, WebSocketEvents } from "../src/tcp-websocket.js";
import {
  MAX_IPV4_PAYLOAD_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_NAME_BYTES,
  MAX_PAYLOAD_BYTES,
  UdpFamily,
  encodeDatagram,
  parseInbound,
} from "../src/udp-protocol.js";
import { HIGH_WATER_BYTES } from "../src/udp-websocket.js";

const OK = JSON.stringify({ v: 1, ok: true });
const PROTOCOL_CLOSE = 1008;

/** A relay client whose every carrier is one scripted WebSocket answering the open with `reply`. */
function fixture(reply: string | null = OK) {
  let events: WebSocketEvents | undefined;
  const closes: number[] = [];
  const urls: string[] = [];
  const frames: (string | Uint8Array)[] = [];
  let buffered = 0;
  const socket: ClientWebSocket = {
    get bufferedAmount() {
      return buffered;
    },
    send(data) {
      frames.push(data);
      if (typeof data === "string" && reply !== null) queueMicrotask(() => events!.message(reply));
    },
    close(code) {
      closes.push(code);
      queueMicrotask(() => events?.close(code));
    },
    listen(value) {
      events = value;
      queueMicrotask(() => value.open());
      return () => {
        events = undefined;
      };
    },
  };
  const relay = createRelayConnect({
    endpoint: "https://relay.example/",
    getToken: () => "fixture",
    webSocket: (url) => {
      urls.push(url);
      return socket;
    },
    connectTimeoutMs: 20,
  });
  return {
    relay,
    frames,
    closes,
    urls,
    get events() {
      return events!;
    },
    set buffered(bytes: number) {
      buffered = bytes;
    },
  };
}

/** An inbound frame from `address`:`port`. */
function inbound(family: UdpFamily, address: number[], port: number, payload: Uint8Array) {
  const frame = new Uint8Array(4 + address.length + payload.byteLength);
  frame[1] = family;
  new DataView(frame.buffer).setUint16(2, port);
  frame.set(address, 4);
  frame.set(payload, 4 + address.length);
  return frame;
}

test("the open names the family and the token, on the UDP route", async () => {
  const run = fixture();
  const association = await run.relay.datagram.open(UdpFamily.V6, new AbortController().signal);
  expect(run.urls).toEqual(["wss://relay.example/v1/udp"]);
  expect(JSON.parse(run.frames[0] as string)).toEqual({
    v: 1,
    token: "fixture",
    family: 6,
  });
  association.close();
  expect(await association.closed).toBeUndefined();
  expect(run.closes).toEqual([1000]);
  await run.relay.close();
});

test("a refused open rejects with the refusal's code", async () => {
  const run = fixture(JSON.stringify({ v: 1, ok: false, code: "relay-auth" }));
  const opening = run.relay.datagram.open(UdpFamily.V4, new AbortController().signal);
  await expect(opening).rejects.toMatchObject({ code: "EACCES" });
  await run.relay.close();
});

test("an open with no reply times out at the connect deadline", async () => {
  const run = fixture(null);
  const opening = run.relay.datagram.open(UdpFamily.V4, new AbortController().signal);
  await expect(opening).rejects.toMatchObject({ code: "ETIMEDOUT" });
  await run.relay.close();
});

test("a revoked relay refuses new associations and resets open ones", async () => {
  const run = fixture();
  const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal);
  run.relay.revoke();
  expect(await association.closed).toMatchObject({ code: "ECONNRESET" });
  const after = run.relay.datagram.open(UdpFamily.V4, new AbortController().signal);
  await expect(after).rejects.toMatchObject({ code: "EACCES" });
  await run.relay.close();
});

test("aborting after the open resets the association", async () => {
  const run = fixture();
  const controller = new AbortController();
  const association = await run.relay.datagram.open(UdpFamily.V4, controller.signal);
  controller.abort();
  expect(await association.closed).toMatchObject({ code: "ECONNRESET" });
  await run.relay.close();
});

test("datagrams cross both ways with their peers", async () => {
  const run = fixture();
  const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal);
  const received: [unknown, Uint8Array][] = [];
  association.onDatagram((from, bytes) => received.push([from, bytes.slice()]));
  const payload = new TextEncoder().encode("ping");
  expect(
    association.trySend({ host: "93.184.216.34", port: 7, names: ["echo.example"] }, payload),
  ).toBe(true);
  expect(run.frames[1]).toEqual(
    encodeDatagram(
      UdpFamily.V4,
      { host: "93.184.216.34", port: 7, names: ["echo.example"] },
      payload,
    ),
  );
  run.events.message(inbound(UdpFamily.V4, [93, 184, 216, 34], 7, payload).buffer);
  expect(received).toEqual([[{ address: "93.184.216.34", port: 7, family: "IPv4" }, payload]]);
  association.close();
  await run.relay.close();
});

test("an IPv6 peer on an IPv4 association is refused before it is framed", async () => {
  const run = fixture();
  const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal);
  const payload = new Uint8Array(1);
  expect(() => association.trySend({ host: "2001:db8::1", port: 7 }, payload)).toThrow(
    expect.objectContaining({ code: "EACCES" }),
  );
  // Nothing reached the carrier, and the association still sends; a mapped IPv4 peer is IPv4.
  expect(run.frames).toHaveLength(1);
  expect(association.trySend({ host: "::ffff:93.184.216.34", port: 7 }, payload)).toBe(true);
  expect(run.frames[1]).toEqual(
    encodeDatagram(UdpFamily.V4, { host: "93.184.216.34", port: 7 }, payload),
  );
  expect(run.closes).toEqual([]);
  association.close();
  await run.relay.close();
});

test("a malformed or oversize inbound frame is a protocol close", async () => {
  for (const frame of [
    new Uint8Array([0, 5, 0, 7, 1, 2, 3, 4]),
    inbound(UdpFamily.V4, [1, 2, 3, 4], 7, new Uint8Array(MAX_MESSAGE_BYTES)),
    inbound(UdpFamily.V4, [1, 2, 3, 4], 7, new Uint8Array(MAX_IPV4_PAYLOAD_BYTES + 1)),
  ]) {
    const run = fixture();
    const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal);
    run.events.message(frame);
    expect(await association.closed).toMatchObject({ code: "ECONNRESET" });
    expect(run.closes).toEqual([PROTOCOL_CLOSE]);
    await run.relay.close();
  }
});

test("a carrier over its threshold refuses sends until it drains", async () => {
  const run = fixture();
  const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal);
  const target = { host: "93.184.216.34", port: 7 };
  run.buffered = HIGH_WATER_BYTES + 1;
  expect(association.trySend(target, new Uint8Array(1))).toBe(false);
  const drained = association.writable();
  run.buffered = 0;
  await drained;
  expect(association.trySend(target, new Uint8Array(1))).toBe(true);
  association.close();
  await run.relay.close();
});

test("the largest frame carries the largest payload and metadata in the route's cap", () => {
  const name = (letter: string) =>
    Array.from({ length: 4 }, () => letter.repeat(63))
      .join(".")
      .slice(0, MAX_NAME_BYTES);
  const names = [name("a"), name("b")];
  expect(names[0]!.length).toBe(MAX_NAME_BYTES);
  const target = { host: "2001:db8::1", port: 65535, names };
  const frame = encodeDatagram(UdpFamily.V6, target, new Uint8Array(MAX_PAYLOAD_BYTES));
  expect(frame.byteLength).toBe(MAX_MESSAGE_BYTES);
  expect(() => encodeDatagram(UdpFamily.V6, target, new Uint8Array(MAX_PAYLOAD_BYTES + 1))).toThrow(
    RelayConnectError,
  );
  const back = parseInbound(
    inbound(
      UdpFamily.V6,
      [0x20, 1, 0xd, 0xb8].concat(Array(11).fill(0), [1]),
      65535,
      new Uint8Array(MAX_PAYLOAD_BYTES),
    ),
  );
  expect(back.from).toEqual({
    address: "2001:db8::1",
    port: 65535,
    family: "IPv6",
  });
  expect(back.payload.byteLength).toBe(MAX_PAYLOAD_BYTES);
});

test("a datagram to an IPv4 peer carries at most the IPv4 payload, from either family", () => {
  const largest = new Uint8Array(MAX_IPV4_PAYLOAD_BYTES);
  const over = new Uint8Array(MAX_IPV4_PAYLOAD_BYTES + 1);
  for (const [family, host] of [
    [UdpFamily.V4, "93.184.216.34"],
    [UdpFamily.V6, "93.184.216.34"],
    [UdpFamily.V6, "::ffff:93.184.216.34"],
  ] as const) {
    const target = { host, port: 7 };
    expect(() => encodeDatagram(family, target, largest)).not.toThrow();
    expect(() => encodeDatagram(family, target, over)).toThrow(
      expect.objectContaining({ code: "EACCES" }),
    );
  }
  // An IPv6 peer takes 20 bytes more, and the IPv4 limit inbound too.
  expect(() => encodeDatagram(UdpFamily.V6, { host: "2001:db8::1", port: 7 }, over)).not.toThrow();
  expect(parseInbound(inbound(UdpFamily.V4, [1, 2, 3, 4], 7, largest)).payload.byteLength).toBe(
    MAX_IPV4_PAYLOAD_BYTES,
  );
});

test("a target the relay would refuse is refused before it is framed", () => {
  const payload = new Uint8Array(1);
  for (const target of [
    { host: "echo.example", port: 7 },
    { host: "93.184.216.34", port: 0 },
    { host: "93.184.216.34", port: 7, names: ["a", "b", "c"] },
    { host: "93.184.216.34", port: 7, names: ["10.0.0.1"] },
  ])
    expect(() => encodeDatagram(UdpFamily.V6, target, payload)).toThrow(RelayConnectError);
});
