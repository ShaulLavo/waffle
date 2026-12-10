// Datagram halves of the SEND/SENDTO and RECV/RECVFROM lane ops: one whole datagram per call,
// with the peer address in the lane header's reserved address region.
import { EAGAIN, EINVAL, EMSGSIZE, ENETDOWN } from "../../core/control/errno.js";
import type { KernelSocketEndpoint } from "./endpoints.js";
import type { DatagramSocket } from "./datagram.js";
import { EndpointWake } from "./net-constants.js";
import type { NetworkEgress } from "./outbound.js";
import {
  NET_ADDR_BYTES,
  NET_ADDR_BYTE_OFFSET,
  NET_DOMAIN_UNSPEC,
  NET_LANE_PAYLOAD_BYTES,
  NET_MSG_PEEK,
  NET_MSG_TRUNC,
  NET_RECV_STOP,
  NET_SEND_FLAG_NONBLOCK,
  NET_WORD_ADDR_LEN,
  decodeWireSockAddr,
  encodeWireSockAddr,
} from "./socket-lane-layout.js";
import { doneReply, restartReply, type ReplySpec } from "./socket-router-helpers.js";

/** A lane reply that may also carry a wire socket address in the reserved address region. */
export interface LaneReply extends ReplySpec {
  readonly address?: Uint8Array;
}

function addressRegion(words: Int32Array): Uint8Array {
  return new Uint8Array(words.buffer, words.byteOffset + NET_ADDR_BYTE_OFFSET, NET_ADDR_BYTES);
}

/** The request's wire address bytes, or undefined when it carries none. */
export function readRequestAddress(words: Int32Array): Uint8Array | undefined {
  const length = Atomics.load(words, NET_WORD_ADDR_LEN);
  if (length <= 0) return undefined;
  return addressRegion(words).slice(0, Math.min(length, NET_ADDR_BYTES));
}

/** `NET_WORD_ADDR_LEN` of a reply that carries no address. */
const NO_ADDRESS_LEN = 0;

/** Publish the reply's address, or none, before the reply words that release it. */
export function writeReplyAddress(words: Int32Array, reply: LaneReply): void {
  const address = reply.address;
  if (address) addressRegion(words).set(address.subarray(0, NET_ADDR_BYTES));
  const length = address ? Math.min(address.byteLength, NET_ADDR_BYTES) : NO_ADDRESS_LEN;
  Atomics.store(words, NET_WORD_ADDR_LEN, length);
}

/**
 * `connect` of a datagram socket: set the default peer, or drop it for `AF_UNSPEC`. Both are
 * synchronous, so a cancel observed just before them leaves the socket as it was. `egress` is
 * the caller's record, which an external peer needs.
 */
export function connectDatagram(
  datagram: DatagramSocket,
  payload: Uint8Array,
  egress: NetworkEgress | undefined,
  cancelled: () => boolean,
): ReplySpec {
  const unspec = payload.byteLength === 1 && payload[0] === NET_DOMAIN_UNSPEC;
  const addr = unspec ? undefined : decodeWireSockAddr(payload);
  if (!unspec && !addr) return doneReply(EINVAL);
  if (cancelled()) return restartReply(true);
  return doneReply(addr ? datagram.connect(addr, egress) : datagram.disconnect());
}

/**
 * One datagram: `total` is the caller's whole length, so a datagram too large for one lane frame
 * fails with `EMSGSIZE` before anything is sent. `egress` is the caller's record. A send to an
 * external peer whose committed datagrams are full parks, or returns `EAGAIN` when nonblocking;
 * a parked send that is cancelled or interrupted has committed nothing. The destination is
 * fixed when the call starts, so a reconnect while it is parked changes only later calls.
 */
export async function sendDatagram(
  ep: KernelSocketEndpoint,
  datagram: DatagramSocket,
  payload: Uint8Array,
  total: number,
  to: Uint8Array | undefined,
  egress: NetworkEgress | undefined,
  control: DatagramWait,
): Promise<ReplySpec> {
  if (total !== payload.byteLength) return doneReply(EMSGSIZE);
  const target = to ? decodeWireSockAddr(to) : undefined;
  if (to && !target) return doneReply(EINVAL);
  const destination = datagram.destination(target);
  for (;;) {
    const stop = parkedStop(ep, control);
    if (stop) return stop;
    if (typeof destination === "number") return doneReply(destination);
    const errno = datagram.send(payload, destination, egress);
    if (errno === 0)
      return doneReply(0, payload.byteLength, control.nonBlock ? NET_SEND_FLAG_NONBLOCK : 0);
    if (errno !== EAGAIN || control.nonBlock) return doneReply(errno);
    const woke = await control.wait();
    if (woke !== EndpointWake.Changed) return woke;
  }
}

/**
 * The reply that ends a datagram op before its next attempt: an interruption, an expired
 * `SO_SNDTIMEO`/`SO_RCVTIMEO`, or a pending socket error, which comes before queued work as on Linux.
 */
function parkedStop(ep: KernelSocketEndpoint, control: DatagramWait): ReplySpec | undefined {
  const stop = control.interrupted();
  if (stop) return stop;
  if (control.timedOut()) return doneReply(EAGAIN);
  const pending = ep.takeSoError();
  return pending === 0 ? undefined : doneReply(pending);
}

/** How a parked datagram send or receive checks for interruption and waits for its endpoint. */
export interface DatagramWait {
  readonly nonBlock: boolean;
  readonly timedOut: () => boolean;
  /** A terminal reply when the op must stop (closed, detached, cancelled). */
  readonly interrupted: () => ReplySpec | undefined;
  readonly wait: () => Promise<typeof EndpointWake.Changed | ReplySpec>;
}

/**
 * Receive one whole datagram. Reply words: copied bytes, `NET_RECV_STOP`, the datagram's full
 * length and `NET_MSG_TRUNC` when it did not fit; the source address rides in the address region.
 * A pending error comes before queued records, as on Linux. A retired namespace fails the
 * receive with `ENETDOWN` instead of parking it.
 */
export async function receiveDatagram(
  ep: KernelSocketEndpoint,
  datagram: DatagramSocket,
  requested: number,
  flags: number,
  control: DatagramWait,
): Promise<LaneReply> {
  const cap = Math.min(requested, NET_LANE_PAYLOAD_BYTES);
  const peek = (flags & NET_MSG_PEEK) !== 0;
  for (;;) {
    const stop = parkedStop(ep, control);
    if (stop) return stop;
    const record = datagram.receive(cap, peek);
    if (record) {
      const truncated = record.bytes.byteLength < record.length ? NET_MSG_TRUNC : 0;
      const reply = doneReply(0, record.bytes.byteLength, NET_RECV_STOP, record.length, truncated);
      return { ...reply, payload: record.bytes, address: encodeWireSockAddr(record.source) };
    }
    if (ep.shutRd) return doneReply(0, 0, NET_RECV_STOP);
    if (datagram.down) return doneReply(ENETDOWN);
    if (control.nonBlock) return doneReply(EAGAIN);
    const woke = await control.wait();
    if (woke !== EndpointWake.Changed) return woke;
  }
}
