// UDP protocol v1 over `GET /v1/udp` (ADR 008): the open, its reply and the datagram frames.
// Every multi-byte integer is big-endian.
import { canonicalOpenTarget } from "./tcp-destination.js";
import {
  MAX_PIN_NAMES,
  RelayConnectError,
  TcpFailure,
  connectError,
  parseHeader,
  type TcpErrorCode,
} from "./tcp-protocol.js";

export const UDP_PATH = "/v1/udp";
/** The largest UDP payload: an IPv6 datagram's 65,535-byte length less its 8-byte header. */
export const MAX_PAYLOAD_BYTES = 65527;
/** IPv4's 65,535-byte total length also counts its 20-byte header, leaving 65,507 bytes. */
export const MAX_IPV4_PAYLOAD_BYTES = 65507;
/** The longest candidate name: one hostname without its trailing dot. */
export const MAX_NAME_BYTES = 253;
const V4_BYTES = 4;
const V6_BYTES = 16;
/** type, port, family, the largest address, name count, then two names with their lengths. */
export const MAX_OUTBOUND_HEADER = 1 + 2 + 1 + V6_BYTES + 1 + MAX_PIN_NAMES * (1 + MAX_NAME_BYTES);
/** type, family, port and the largest address. */
export const MAX_INBOUND_HEADER = 1 + 1 + 2 + V6_BYTES;
/** The route's message cap in both directions: 66,056 bytes. */
export const MAX_MESSAGE_BYTES = MAX_PAYLOAD_BYTES + MAX_OUTBOUND_HEADER;
/** The only frame type in either direction. */
const DATAGRAM = 0;
const BYTE = 0xff;
const GROUP_BITS = 16;
const IPV6_GROUPS = 8;

/** An association's address family, and a frame's. */
export const UdpFamily = { V4: 4, V6: 6 } as const;
export type UdpFamily = (typeof UdpFamily)[keyof typeof UdpFamily];
/** Address length by frame family byte. */
const ADDRESS_BYTES = new Map<number, number>([
  [UdpFamily.V4, V4_BYTES],
  [UdpFamily.V6, V6_BYTES],
]);

/** The largest payload a datagram to or from an address of `length` bytes can carry. */
function maxPayload(length: number): number {
  return length === V4_BYTES ? MAX_IPV4_PAYLOAD_BYTES : MAX_PAYLOAD_BYTES;
}

/** Where one outbound datagram goes: a numeric peer, with up to two names that may admit it. */
export interface UdpTarget {
  readonly host: string;
  readonly port: number;
  /** Hostnames whose current answers may contain `host`; they authorize it, never redirect it. */
  readonly names?: readonly string[];
}

/** The peer an inbound datagram came from. */
export interface UdpPeer {
  readonly address: string;
  readonly port: number;
  readonly family: "IPv4" | "IPv6";
}

export interface UdpOpenRequest {
  readonly v: 1;
  readonly token: string;
  readonly family: UdpFamily;
}

/** The open reply: success, or a refusal with an open error code. */
export function parseUdpReply(text: string): void {
  const value = parseHeader(text);
  if (value.ok === true) return;
  if (value.ok === false && typeof value.code === "string")
    throw connectError(value.code as TcpErrorCode);
  throw new TcpFailure("protocol");
}

/**
 * One outbound frame on an association of `family`. The target is canonicalized as a TCP open
 * target is (an IPv4-mapped address becomes IPv4). A host that is not an IP literal, an IPv6 peer
 * on an IPv4 association, a bad name or a payload over the peer family's UDP maximum (65,507 bytes
 * to IPv4, 65,527 to IPv6) is refused with `EACCES`, as the relay would.
 */
export function encodeDatagram(
  family: UdpFamily,
  target: UdpTarget,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const canonical = checkedTarget(target);
  const address = addressBytes(canonical.host);
  if (family === UdpFamily.V4 && address.length !== V4_BYTES) throw new RelayConnectError("EACCES");
  if (payload.byteLength > maxPayload(address.length)) throw new RelayConnectError("EACCES");
  const names = (canonical.names ?? []).map((name) => new TextEncoder().encode(name));
  const header = 1 + 2 + 1 + address.length + 1 + names.reduce((sum, n) => sum + 1 + n.length, 0);
  const frame = new Uint8Array(header + payload.byteLength);
  const view = new DataView(frame.buffer);
  let offset = 0;
  frame[offset++] = DATAGRAM;
  view.setUint16(offset, canonical.port);
  offset += 2;
  frame[offset++] = address.length === V4_BYTES ? UdpFamily.V4 : UdpFamily.V6;
  frame.set(address, offset);
  offset += address.length;
  frame[offset++] = names.length;
  for (const name of names) {
    frame[offset++] = name.length;
    frame.set(name, offset);
    offset += name.length;
  }
  frame.set(payload, offset);
  return frame;
}

function checkedTarget(target: UdpTarget): UdpTarget {
  let canonical: UdpTarget;
  try {
    canonical = canonicalOpenTarget(target);
  } catch {
    throw new RelayConnectError("EACCES");
  }
  if (!parseIpv4(canonical.host) && !canonical.host.includes(":"))
    throw new RelayConnectError("EACCES");
  return canonical;
}

/**
 * One inbound frame: its source and payload (a view of `frame`), or a protocol failure, such as a
 * payload over its source family's UDP maximum.
 */
export function parseInbound(frame: Uint8Array): {
  from: UdpPeer;
  payload: Uint8Array;
} {
  if (frame.byteLength > MAX_MESSAGE_BYTES || frame.byteLength < 1 + 1 + 2 + V4_BYTES)
    throw new TcpFailure("protocol");
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const family = frame[1];
  const port = view.getUint16(2);
  const length = ADDRESS_BYTES.get(family ?? 0) ?? 0;
  const header = 1 + 1 + 2 + length;
  if (frame[0] !== DATAGRAM || length === 0 || port === 0 || frame.byteLength < header)
    throw new TcpFailure("protocol");
  const raw = frame.subarray(4, header);
  const payload = frame.subarray(header);
  if (payload.byteLength > maxPayload(length)) throw new TcpFailure("protocol");
  const from: UdpPeer =
    length === V4_BYTES
      ? { address: Array.from(raw).join("."), port, family: "IPv4" }
      : { address: formatIpv6(raw), port, family: "IPv6" };
  return { from, payload };
}

function addressBytes(host: string): Uint8Array {
  return parseIpv4(host) ?? parseIpv6(host);
}

function parseIpv4(host: string): Uint8Array | undefined {
  const parts = host.split(".");
  if (parts.length !== V4_BYTES || !parts.every((part) => /^\d{1,3}$/.test(part))) return undefined;
  const octets = parts.map(Number);
  return octets.every((octet) => octet <= BYTE) ? Uint8Array.from(octets) : undefined;
}

/** A canonical (compressed, hex-only) IPv6 literal, as `canonicalOpenTarget` produces it. */
function parseIpv6(host: string): Uint8Array {
  const halves = host.split("::");
  const groups = (text: string | undefined) => (text ? text.split(":") : []);
  const head = groups(halves[0]);
  const tail = groups(halves[1]);
  const missing = IPV6_GROUPS - head.length - tail.length;
  const valid = halves.length <= 2 && (halves.length === 2 ? missing > 0 : missing === 0);
  if (!valid) throw new RelayConnectError("EACCES");
  const all = head.concat(
    Array.from({ length: missing }, () => "0"),
    tail,
  );
  const bytes = new Uint8Array(V6_BYTES);
  all.forEach((group, index) => {
    if (!/^[0-9a-f]{1,4}$/.test(group)) throw new RelayConnectError("EACCES");
    const value = parseInt(group, 16);
    bytes[index * 2] = value >> 8;
    bytes[index * 2 + 1] = value & BYTE;
  });
  return bytes;
}

function formatIpv6(raw: Uint8Array): string {
  const groups = Array.from({ length: IPV6_GROUPS }, (_, index) =>
    ((raw[index * 2]! << 8) | raw[index * 2 + 1]!).toString(GROUP_BITS),
  );
  return new URL(`http://[${groups.join(":")}]/`).hostname.slice(1, -1);
}
