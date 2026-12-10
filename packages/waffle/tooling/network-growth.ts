import assert from "node:assert/strict";

const NETWORK_GROWTH = { slabs: 136, slabPages: 65, envelopePages: 16384 } as const;
const PAGE = 65536;
const QUEUE_LIMIT = 1 << 20;
/** Mixed fill: stream pairs and datagram sockets share the 512 endpoint records. */
const STREAM_PAIRS = 128;
const DATAGRAM_SOCKETS = 256;
/** A datagram record's header bytes, and a payload whose record is exactly one chunk. */
const RECORD_HEADER = 24;
const CHUNK_RECORD = PAGE - RECORD_HEADER;
/** The fill's first record: 1,000 bytes with its header, so the queue starts inside a chunk. */
const OFFSET_RECORD = 1000 - RECORD_HEADER;
/** `net_udp_bind` kind for `[::]`. */
const UDP_WILDCARD6 = 60;
/** `net_udp_send` source `[::1]:1`: family, port and the address's four big-endian words. */
const UDP_SOURCE6 = [6, 1, 0, 0, 0, 1] as const;
function call(exports: Record<string, unknown>, name: string, ...args: number[]): number {
  const fn = exports[name];
  if (typeof fn !== "function") throw new Error(`Missing network export ${name}`);
  const result: unknown = fn(...args);
  if (typeof result !== "number") throw new Error(`Invalid network export ${name}`);
  return result;
}
/** Exact-artifact allocator regression: only equal slabs allocate after fixed initialization.
 * No native tcp_* operation or differently sized allocation is interleaved with this trace.
 */
export async function networkGrowth(bytes: Uint8Array<ArrayBuffer>) {
  const { instance } = await WebAssembly.instantiate(bytes, { waffle_tcp_host: { io: () => -10 } });
  const exports = instance.exports;
  const memory = exports.memory;
  if (!(memory instanceof WebAssembly.Memory)) throw new Error("Missing network memory");
  return traceNetworkGrowth(exports, memory);
}
export function traceNetworkGrowth(
  exports: Record<string, unknown>,
  memory: { readonly buffer: ArrayBuffer },
) {
  const pointer = call(exports, "tcp_buffer");
  const initialPages = memory.buffer.byteLength / PAGE;
  const growthPages: number[] = [];
  const ids: number[] = [];
  const write = (id: number, length: number): number => {
    const before = memory.buffer.byteLength;
    const slabs = Math.ceil(call(exports, "net_usage", 2) / 64);
    new Uint8Array(memory.buffer, pointer, length).fill(id & 255);
    const count = call(exports, "net_write", id, length);
    const growth = (memory.buffer.byteLength - before) / PAGE;
    if (Math.ceil(call(exports, "net_usage", 2) / 64) > slabs) growthPages.push(growth);
    return count;
  };
  const datagrams: number[] = [];
  const send = (id: number, length: number): number => {
    const before = memory.buffer.byteLength;
    const slabs = Math.ceil(call(exports, "net_usage", 2) / 64);
    new Uint8Array(memory.buffer, pointer, length).fill(id & 255);
    const delivery = call(exports, "net_udp_send", id, ...UDP_SOURCE6, length);
    const growth = (memory.buffer.byteLength - before) / PAGE;
    if (Math.ceil(call(exports, "net_usage", 2) / 64) > slabs) growthPages.push(growth);
    return delivery;
  };
  try {
    for (let pair = 0; pair < STREAM_PAIRS; pair++) {
      const id = call(exports, "net_pair");
      assert.ok(id > 0);
      ids.push(id, call(exports, "net_peer", id));
    }
    for (let socket = 0; socket < DATAGRAM_SOCKETS; socket++) {
      const id = call(exports, "net_udp_bind", UDP_WILDCARD6, 0);
      assert.ok(id > 0);
      call(exports, "net_udp_limit", id, QUEUE_LIMIT);
      datagrams.push(id);
    }
    assert.equal(call(exports, "net_pair"), -17);
    assert.equal(call(exports, "net_udp_bind", UDP_WILDCARD6, 0), -17);
    for (const id of datagrams) fillDatagrams(exports, send, id);
    for (const id of ids) {
      const peer = call(exports, "net_peer", id);
      assert.equal(write(id, 2000), 2000);
      assert.equal(call(exports, "net_take", peer, 1000), 1000);
      call(exports, "net_consumed", peer, 1000);
      let sent = 1000;
      for (let count = write(id, PAGE); count > 0; count = write(id, PAGE)) sent += count;
      assert.equal(sent, 1 << 20);
      assert.equal(write(id, 1), -1);
    }
    assert.equal(call(exports, "net_usage", 2), 8704);
    assert.equal(growthPages.length, NETWORK_GROWTH.slabs);
    assert.ok(growthPages.every((pages) => pages <= NETWORK_GROWTH.slabPages));
    const peakPages = memory.buffer.byteLength / PAGE;
    assert.ok(peakPages <= NETWORK_GROWTH.envelopePages);
    // Drain every fragmented queue intact, then close and reuse all records and chunks.
    for (const id of ids) drain(exports, memory, pointer, id);
    for (const id of datagrams) drainDatagrams(exports, memory, pointer, id);
    for (const id of ids) call(exports, "net_close", id);
    for (const id of datagrams) call(exports, "net_udp_close", id);
    assert.equal(call(exports, "net_usage", 0), 0);
    assert.equal(call(exports, "net_usage", 3), 8704);
    for (let pair = 0; pair < 256; pair++) {
      const id = call(exports, "net_pair");
      assert.ok(id > 0);
      assert.equal(write(id, PAGE), PAGE);
    }
    assert.equal(memory.buffer.byteLength / PAGE, peakPages);
    return { initialPages, growthPages, peakPages };
  } finally {
    call(exports, "tcp_dispose");
  }
}
/** One small record taken from the head, then whole-chunk records until the queue holds 1 MiB. */
function fillDatagrams(
  exports: Record<string, unknown>,
  send: (id: number, length: number) => number,
  id: number,
): void {
  assert.equal(send(id, OFFSET_RECORD), 2);
  assert.equal(send(id, CHUNK_RECORD), 1);
  assert.equal(call(exports, "net_udp_take", id, 0, 1), 0);
  let queued = PAGE;
  while (queued < QUEUE_LIMIT) {
    assert.equal(send(id, CHUNK_RECORD), 1);
    queued += PAGE;
  }
  // A full buffer drops the next record whole.
  assert.equal(send(id, 0), 0);
}
function drainDatagrams(
  exports: Record<string, unknown>,
  memory: { readonly buffer: ArrayBuffer },
  pointer: number,
  id: number,
): void {
  let taken = 0;
  while (call(exports, "net_udp_head", id) === CHUNK_RECORD) {
    assert.equal(call(exports, "net_udp_take", id, CHUNK_RECORD, 1), CHUNK_RECORD);
    const bytes = new Uint8Array(memory.buffer, pointer, CHUNK_RECORD);
    assert.ok(bytes.every((byte) => byte === (id & 255)));
    taken += PAGE;
  }
  assert.equal(taken, QUEUE_LIMIT);
  assert.equal(call(exports, "net_udp_head", id), -1);
}
function drain(
  exports: Record<string, unknown>,
  memory: { readonly buffer: ArrayBuffer },
  pointer: number,
  id: number,
): void {
  const peer = call(exports, "net_peer", id);
  let taken = 0;
  for (
    let count = call(exports, "net_take", peer, PAGE);
    count > 0;
    count = call(exports, "net_take", peer, PAGE)
  ) {
    assert.ok(new Uint8Array(memory.buffer, pointer, count).every((byte) => byte === (id & 255)));
    taken += count;
  }
  assert.equal(taken, 1 << 20);
}
export function verifyNetworkGrowth(value: unknown): void {
  if (
    typeof value !== "object" ||
    value === null ||
    !("growthPages" in value) ||
    !Array.isArray(value.growthPages)
  )
    throw new Error("Missing network allocator growth trace");
  if (
    value.growthPages.length !== NETWORK_GROWTH.slabs ||
    !value.growthPages.every(
      (n: unknown) =>
        typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= NETWORK_GROWTH.slabPages,
    )
  )
    throw new Error("Network allocator growth premise changed; establish a new bound");
  if (
    !("initialPages" in value) ||
    typeof value.initialPages !== "number" ||
    !("peakPages" in value) ||
    typeof value.peakPages !== "number" ||
    value.initialPages + value.growthPages.reduce((a: number, b: number) => a + b, 0) !==
      value.peakPages ||
    value.peakPages > NETWORK_GROWTH.envelopePages
  )
    throw new Error("Network allocator growth envelope mismatch");
}
