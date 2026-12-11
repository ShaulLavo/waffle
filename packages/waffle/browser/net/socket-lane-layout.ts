/**
 * Shared binary lane layout, wire constants, and address codecs for `runtime_net`.
 * Pure module with zero runtime dependencies so both `network` (Page) and `shim` (Worker)
 * can import it without crossing party boundaries.
 */

export const NET_LANE_HEADER_BYTES = 4096;
export const NET_LANE_PAYLOAD_BYTES = 65_536;
export const NET_LANE_BYTES = NET_LANE_HEADER_BYTES + NET_LANE_PAYLOAD_BYTES;
export const NET_WORD_BYTES = Int32Array.BYTES_PER_ELEMENT;
export const NET_LANE_HEADER_WORDS = NET_LANE_HEADER_BYTES / NET_WORD_BYTES;

/** Byte offset of lane header word `word`, for a one-word view that Atomics waits on alone. */
export function netWordByteOffset(word: number): number {
  return word * NET_WORD_BYTES;
}

/** Int32 word indices inside the 4 KiB lane header. Word 0 is the per-lane non-recycled park word. */
export const NET_WORD_PARK = 0;
export const NET_WORD_STATE = 1;
export const NET_WORD_CANCEL = 2;
/** Values of `NET_WORD_CANCEL`: the guest sets it for an op it abandons and clears it per request. */
export const NET_CANCEL_CLEAR = 0;
export const NET_CANCEL_SET = 1;
export const NET_WORD_SEQ = 3;
export const NET_WORD_OP = 4;
export const NET_WORD_FD = 5;
export const NET_WORD_DESC_ID = 6;
export const NET_WORD_INCARNATION = 7;
/** Request words published for an op that carries no descriptor grant. */
export const NET_NO_FD = -1;
export const NET_NO_GRANT = 0;
export const NET_WORD_ARG0 = 8;
export const NET_WORD_ARG1 = 9;
export const NET_WORD_ARG2 = 10;
export const NET_WORD_ARG3 = 11;
export const NET_WORD_PAYLOAD_LEN = 12;

export const NET_WORD_REPLY_KIND = 16;
export const NET_WORD_REPLY_ERRNO = 17;
export const NET_WORD_REPLY_VAL0 = 18;
export const NET_WORD_REPLY_VAL1 = 19;
export const NET_WORD_REPLY_VAL2 = 20;
export const NET_WORD_REPLY_VAL3 = 21;
export const NET_WORD_REPLY_LEN = 22;
/** Dedicated poll-readiness notification word (bumped on socket readiness transitions, not RPC replies). */
export const NET_WORD_POLL_NOTIFY = 24;
/** Monotonic terminal closed/failed lane errno (0 = live; non-zero = WASI errno published by Page). */
export const NET_WORD_CLOSED = 25;
/** `NET_WORD_CLOSED` value while the lane is live. */
export const NET_CLOSED_LIVE = 0;
/**
 * Byte length of the wire socket address in the reserved address region: the destination of a
 * `SENDTO` request, the source of a `RECVFROM` reply. 0 means no address.
 */
export const NET_WORD_ADDR_LEN = 32;
/** Byte offset and size of the reserved address region, inside the lane header after its length word. */
export const NET_ADDR_BYTE_OFFSET = netWordByteOffset(NET_WORD_ADDR_LEN + 1);
export const NET_ADDR_BYTES = 128;

export const NET_STATE_IDLE = 0;
export const NET_STATE_PENDING = 1;
export const NET_STATE_DONE = 2;

export const NET_REPLY_DONE = 0;
export const NET_REPLY_RESTART = 1;
export const NET_REPLY_RESTART_NOHAND = 2;

export const NET_RECV_CONTINUE_BLOCK = 0;
export const NET_RECV_STOP = 1;
export const NET_RECV_CONTINUE_NONBLOCK = 2;

export const NET_SEND_FLAG_NONBLOCK = 1;

export const NetOp = {
  SOCKET: 1,
  SOCKETPAIR: 2,
  BIND: 3,
  LISTEN: 4,
  CONNECT: 5,
  ACCEPT4: 6,
  GETSOCKNAME: 7,
  GETPEERNAME: 8,
  GETSOCKOPT: 9,
  SETSOCKOPT: 10,
  SEND: 11,
  RECV: 12,
  SHUTDOWN: 13,
  PEEK_NEXT: 14,
  POLL_READINESS: 15,
  /** One datagram (or stream frame) to the address in the reserved address region. */
  SENDTO: 16,
  /** RECV that also returns the source address in the reserved address region. */
  RECVFROM: 17,
} as const;

export type NetOpCode = (typeof NetOp)[keyof typeof NetOp];

/** One-byte wire address of `AF_UNSPEC`: `connect` with it dissolves a datagram association. */
export const NET_DOMAIN_UNSPEC = 0;
export const NET_DOMAIN_INET4 = 1;
export const NET_DOMAIN_INET6 = 2;
export const NET_DOMAIN_UNIX = 3;

export const NET_TYPE_MASK = 0xff;
export const NET_TYPE_STREAM = 1;
export const NET_TYPE_DGRAM = 2;
/** Largest datagram payload: 65,535 less the 8-byte UDP header, the IPv6 payload limit. */
export const NET_DATAGRAM_MAX = 65_527;
export const NET_SOCK_CLOEXEC = 0x2000;
export const NET_SOCK_NONBLOCK = 0x4000;
export const NET_SOCK_FLAGS_MASK = NET_SOCK_CLOEXEC | NET_SOCK_NONBLOCK;

export const NET_PROTO_DEFAULT = 0;
export const NET_PROTO_TCP = 6;
export const NET_PROTO_UDP = 17;

export const NET_SHUT_RD = 1;
export const NET_SHUT_WR = 2;
export const NET_SHUT_RDWR = 3;

export const NET_MSG_PEEK = 1;
export const NET_MSG_WAITALL = 2;
export const NET_MSG_DONTWAIT = 0x40;
export const NET_MSG_NOSIGNAL = 0x4000;
/** Input: report a datagram's full length. Output: the datagram did not fit. C `MSG_TRUNC`. */
export const NET_MSG_TRUNC = 0x20;
export const NET_MSG_KNOWN_MASK =
  NET_MSG_PEEK | NET_MSG_WAITALL | NET_MSG_DONTWAIT | NET_MSG_NOSIGNAL;
/** Datagram receives also accept `MSG_TRUNC`; stream sockets do not. */
export const NET_MSG_DATAGRAM_MASK = NET_MSG_KNOWN_MASK | NET_MSG_TRUNC;

export const NET_SOL_SOCKET = 1;
export const NET_SOL_TCP = 6;
export const NET_SOL_IPV6 = 41;

export const NET_SO_REUSEADDR = 2;
export const NET_SO_TYPE = 3;
export const NET_SO_ERROR = 4;
export const NET_SO_BROADCAST = 6;
export const NET_SO_SNDBUF = 7;
export const NET_SO_RCVBUF = 8;
export const NET_SO_KEEPALIVE = 9;
export const NET_SO_LINGER = 13;
export const NET_SO_RCVTIMEO = 20;
export const NET_SO_SNDTIMEO = 21;
export const NET_SO_ACCEPTCONN = 30;
export const NET_SO_PROTOCOL = 38;
export const NET_SO_DOMAIN = 39;

export const NET_TCP_NODELAY = 1;
export const NET_IPV6_V6ONLY = 26;

export const NET_POLL_READABLE = 1;
export const NET_POLL_WRITABLE = 2;
export const NET_POLL_HANGUP = 4;
export const NET_POLL_ERROR = 8;

export const NET_UNIX_PATH_MAX = 108;
export const NET_INET4_WIRE_LEN = 7;
export const NET_INET6_WIRE_LEN = 23;

export type WireSockAddr =
  | { readonly domain: 1; readonly address: string; readonly port: number }
  | {
      readonly domain: 2;
      readonly address: string;
      readonly port: number;
      readonly scopeId: number;
    }
  | {
      readonly domain: 3;
      readonly path: string;
      /** Exact raw `sun_path` wire bytes (`0..108` bytes), preserved losslessly across encode/decode. */
      readonly pathBytes?: Uint8Array;
      /** True when `pathBytes` is not valid UTF-8 (disallowed for VFS pathnames, bijective for abstract names). */
      readonly rawNonUtf8?: boolean;
    };

/** Messages sent from the guest Worker shim to the Page `KernelSocketRouter` over the lane port. */
export type SocketLaneMessage =
  | { readonly type: "request"; readonly seq: number }
  | { readonly type: "cancel"; readonly seq: number }
  | { readonly type: "poll-unwatch" }
  | { readonly type: "poll-wake"; readonly wake: SharedArrayBuffer; readonly byteOffset: number }
  | { readonly type: "poll-wake-clear" };

/** Bootstrap capability transferred into a guest Worker when a kernel socket lane is attached. */
export interface SocketLaneConnection {
  readonly lane: SharedArrayBuffer;
  readonly port: MessagePort;
}

/** Advance and wake a per-lane Int32 park or poll-notification word. */
export function wakeSocketWord(word: Int32Array): void {
  Atomics.add(word, 0, 1);
  Atomics.notify(word, 0);
}

export type SocketLaneCloseReason = "canceled" | "io" | "nobufs";

const NET_ERRNO_CANCELED = 11;
const NET_ERRNO_IO = 29;
const NET_ERRNO_NOBUFS = 42;

function closeReasonErrno(reason: SocketLaneCloseReason): number {
  if (reason === "nobufs") return NET_ERRNO_NOBUFS;
  if (reason === "io") return NET_ERRNO_IO;
  return NET_ERRNO_CANCELED;
}

/**
 * Permanently mark a socket lane closed/failed using pre-created typed views and wake both
 * `NET_WORD_PARK` and `NET_WORD_POLL_NOTIFY` so no guest wait can hang.
 */
export function closeSocketLaneViews(
  words: Int32Array,
  park: Int32Array,
  pollNotify: Int32Array,
  reason: SocketLaneCloseReason,
): void {
  Atomics.compareExchange(words, NET_WORD_CLOSED, NET_CLOSED_LIVE, closeReasonErrno(reason));
  wakeSocketWord(park);
  wakeSocketWord(pollNotify);
}

/**
 * Permanently mark a socket lane SAB closed/failed with `reason` and wake both park and poll words.
 */
export function closeSocketLane(lane: SharedArrayBuffer, reason: SocketLaneCloseReason): void {
  closeSocketLaneViews(
    new Int32Array(lane, 0, NET_LANE_HEADER_WORDS),
    new Int32Array(lane, netWordByteOffset(NET_WORD_PARK), 1),
    new Int32Array(lane, netWordByteOffset(NET_WORD_POLL_NOTIFY), 1),
    reason,
  );
}

const utf8Encoder = new TextEncoder();
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function bytesToBinaryString(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

export function parseIpv4Bytes(address: string): Uint8Array | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i]!;
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const value = Number(part);
    if (value < 0 || value > 255) return undefined;
    out[i] = value;
  }
  return out;
}

function parseIpv6Group(group: string): number | undefined {
  if (!/^[\da-fA-F]{1,4}$/.test(group)) return undefined;
  return Number.parseInt(group, 16);
}

function parseIpv6Halves(input: string):
  | {
      readonly left: number[];
      readonly right: number[];
      readonly hasCompress: boolean;
    }
  | undefined {
  const doubleIdx = input.indexOf("::");
  if (doubleIdx >= 0 && input.indexOf("::", doubleIdx + 2) >= 0) return undefined;
  const leftStr = doubleIdx >= 0 ? input.slice(0, doubleIdx) : input;
  const rightStr = doubleIdx >= 0 ? input.slice(doubleIdx + 2) : "";
  const left: number[] = [];
  const right: number[] = [];
  if (leftStr.length > 0) {
    for (const part of leftStr.split(":")) {
      const value = parseIpv6Group(part);
      if (value === undefined) return undefined;
      left.push(value);
    }
  }
  if (rightStr.length > 0) {
    for (const part of rightStr.split(":")) {
      const value = parseIpv6Group(part);
      if (value === undefined) return undefined;
      right.push(value);
    }
  }
  return { left, right, hasCompress: doubleIdx >= 0 };
}

export function parseIpv6Bytes(address: string): Uint8Array | undefined {
  let text = address;
  let trailingV4: Uint8Array | undefined;
  const lastColon = text.lastIndexOf(":");
  if (lastColon >= 0 && text.slice(lastColon + 1).includes(".")) {
    trailingV4 = parseIpv4Bytes(text.slice(lastColon + 1));
    if (!trailingV4) return undefined;
    const hi = (trailingV4[0]! << 8) | trailingV4[1]!;
    const lo = (trailingV4[2]! << 8) | trailingV4[3]!;
    text = `${text.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = parseIpv6Halves(text);
  if (!halves) return undefined;
  const total = halves.left.length + halves.right.length;
  if (halves.hasCompress ? total > 7 : total !== 8) return undefined;
  const groups = new Uint16Array(8);
  for (let i = 0; i < halves.left.length; i++) groups[i] = halves.left[i]!;
  const rightStart = 8 - halves.right.length;
  for (let i = 0; i < halves.right.length; i++) groups[rightStart + i] = halves.right[i]!;
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    out[i * 2] = (groups[i]! >>> 8) & 0xff;
    out[i * 2 + 1] = groups[i]! & 0xff;
  }
  return out;
}

export function formatIpv6Bytes(bytes: Uint8Array): string {
  const groups: number[] = [];
  for (let i = 0; i < 8; i++) {
    groups.push((bytes[i * 2]! << 8) | bytes[i * 2 + 1]!);
  }
  const isV4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (isV4Mapped) {
    return `::ffff:${bytes[12]!}.${bytes[13]!}.${bytes[14]!}.${bytes[15]!}`;
  }
  let bestStart = -1;
  let bestLen = 1;
  let runStart = -1;
  for (let i = 0; i <= 8; i++) {
    if (i < 8 && groups[i] === 0) {
      if (runStart < 0) runStart = i;
      continue;
    }
    if (runStart >= 0) {
      const runLen = i - runStart;
      if (runLen > bestLen) {
        bestStart = runStart;
        bestLen = runLen;
      }
      runStart = -1;
    }
  }
  if (bestStart < 0) return groups.map((g) => g.toString(16)).join(":");
  const before = groups
    .slice(0, bestStart)
    .map((g) => g.toString(16))
    .join(":");
  const after = groups
    .slice(bestStart + bestLen)
    .map((g) => g.toString(16))
    .join(":");
  return `${before}::${after}`;
}

/** Encode a `WireSockAddr` into the ABI-neutral wire format (`N1-DESIGN.md` §4.7). */
export function encodeWireSockAddr(addr: WireSockAddr): Uint8Array | undefined {
  if (addr.domain === NET_DOMAIN_INET4) {
    const ip = parseIpv4Bytes(addr.address);
    if (!ip || !Number.isInteger(addr.port) || addr.port < 0 || addr.port > 65535) return undefined;
    const out = new Uint8Array(NET_INET4_WIRE_LEN);
    out[0] = NET_DOMAIN_INET4;
    out[1] = (addr.port >>> 8) & 0xff;
    out[2] = addr.port & 0xff;
    out.set(ip, 3);
    return out;
  }
  if (addr.domain === NET_DOMAIN_INET6) {
    const ip = parseIpv6Bytes(addr.address);
    if (!ip || !Number.isInteger(addr.port) || addr.port < 0 || addr.port > 65535) return undefined;
    const out = new Uint8Array(NET_INET6_WIRE_LEN);
    out[0] = NET_DOMAIN_INET6;
    out[1] = (addr.port >>> 8) & 0xff;
    out[2] = addr.port & 0xff;
    out.set(ip, 3);
    new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(
      19,
      addr.scopeId >>> 0,
      true,
    );
    return out;
  }
  const raw = addr.pathBytes ?? utf8Encoder.encode(addr.path);
  if (raw.byteLength > NET_UNIX_PATH_MAX) return undefined;
  const out = new Uint8Array(1 + raw.byteLength);
  out[0] = NET_DOMAIN_UNIX;
  out.set(raw, 1);
  return out;
}

/** Decode an ABI-neutral wire socket address buffer (`N1-DESIGN.md` §4.7). */
export function decodeWireSockAddr(bytes: Uint8Array): WireSockAddr | undefined {
  if (bytes.byteLength < 1) return undefined;
  const domain = bytes[0]!;
  if (domain === NET_DOMAIN_INET4) {
    if (bytes.byteLength !== NET_INET4_WIRE_LEN) return undefined;
    const port = (bytes[1]! << 8) | bytes[2]!;
    const address = `${bytes[3]!}.${bytes[4]!}.${bytes[5]!}.${bytes[6]!}`;
    return { domain: 1, address, port };
  }
  if (domain === NET_DOMAIN_INET6) {
    if (bytes.byteLength !== NET_INET6_WIRE_LEN) return undefined;
    const port = (bytes[1]! << 8) | bytes[2]!;
    const address = formatIpv6Bytes(bytes.subarray(3, 19));
    const scopeId = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
      19,
      true,
    );
    return { domain: 2, address, port, scopeId };
  }
  if (domain === NET_DOMAIN_UNIX) {
    const pathBytes = bytes.slice(1);
    if (pathBytes.byteLength > NET_UNIX_PATH_MAX) return undefined;
    const isAbstract = pathBytes.byteLength > 0 && pathBytes[0] === 0;
    try {
      return { domain: 3, path: utf8FatalDecoder.decode(pathBytes), pathBytes };
    } catch {
      // Non-UTF-8 raw bytes: prefix abstract keys with \0\ud800 so they never collide with valid UTF-8,
      // and non-abstract keys with \ud800 (never \0) so first-byte classification stays exact.
      const prefix = isAbstract ? "\0\ud800" : "\ud800";
      return {
        domain: 3,
        path: `${prefix}${bytesToBinaryString(pathBytes)}`,
        pathBytes,
        rawNonUtf8: true,
      };
    }
  }
  return undefined;
}
