import { IpFamily, LookupFamily } from "./net-constants.js";
import type { PeerAddr } from "./protocol.js";

type TcpAddress = Omit<PeerAddr, "port">;

type RuntimeNetworkLookupFamily = 0 | 4 | 6;

export interface RuntimeNetworkLookupOptions {
  readonly family?: RuntimeNetworkLookupFamily;
  readonly hints?: number;
}

export interface RuntimeNetworkLookupResult {
  address: string;
  family: 4 | 6;
}

export type RuntimeNetworkLookupErrorCode = "ENOTFOUND" | "ENOTSUP";

export class RuntimeNetworkLookupError extends Error {
  readonly code: RuntimeNetworkLookupErrorCode;
  readonly syscall = "getaddrinfo";
  readonly hostname: string;

  constructor(code: RuntimeNetworkLookupErrorCode, hostname: string, message: string) {
    super(message);
    this.name = "RuntimeNetworkLookupError";
    this.code = code;
    this.hostname = hostname;
  }
}

const IPV4_LOOPBACK_RESULTS = [
  { address: "127.0.0.1", family: LookupFamily.V4 },
] as const satisfies readonly RuntimeNetworkLookupResult[];
const IPV6_LOOPBACK_RESULTS = [
  { address: "::1", family: LookupFamily.V6 },
] as const satisfies readonly RuntimeNetworkLookupResult[];

function addressesForHostname(hostname: string): readonly RuntimeNetworkLookupResult[] | undefined {
  switch (hostname) {
    case "localhost":
      return IPV4_LOOPBACK_RESULTS;
    case "127.0.0.1":
      return IPV4_LOOPBACK_RESULTS;
    case "::1":
      return IPV6_LOOPBACK_RESULTS;
    default:
      return undefined;
  }
}

function copyResults(results: readonly RuntimeNetworkLookupResult[]): RuntimeNetworkLookupResult[] {
  return results.map((result) => ({ ...result }));
}

function unsupported(hostname: string, reason: string): RuntimeNetworkLookupError {
  return new RuntimeNetworkLookupError("ENOTSUP", hostname, reason);
}

function missing(hostname: string, family: RuntimeNetworkLookupFamily): RuntimeNetworkLookupError {
  return new RuntimeNetworkLookupError(
    "ENOTFOUND",
    hostname,
    `No ${family === LookupFamily.V4 ? IpFamily.V4 : IpFamily.V6} address found for ${hostname}`,
  );
}

export function lookupAddress(
  hostname: string,
  options: RuntimeNetworkLookupOptions = {},
): RuntimeNetworkLookupResult[] {
  if (typeof hostname !== "string" || hostname.length === 0)
    throw new TypeError("Lookup hostname must be a nonempty string");
  const family = options.family ?? LookupFamily.Any;
  if (family !== LookupFamily.Any && family !== LookupFamily.V4 && family !== LookupFamily.V6)
    throw new TypeError("Lookup family must be 0, 4, or 6");
  const hints = options.hints ?? 0;
  if (hints !== 0) throw unsupported(hostname, "Lookup hints are not supported");

  const addresses = addressesForHostname(hostname);
  if (!addresses) throw unsupported(hostname, `Lookup is not supported for ${hostname}`);
  if (family === LookupFamily.Any) return copyResults(addresses);
  const filtered = addresses.filter((result) => result.family === family);
  if (filtered.length === 0) throw missing(hostname, family);
  return copyResults(filtered);
}

export function isPeerAddr(value: unknown, allowZeroPort = false): value is PeerAddr {
  if (!value || typeof value !== "object") return false;
  if (!("address" in value) || !("port" in value) || !("family" in value)) return false;
  const port = value.port;
  return (
    typeof value.address === "string" &&
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= (allowZeroPort ? 0 : 1) &&
    port <= 65535 &&
    (value.family === IpFamily.V4 || value.family === IpFamily.V6)
  );
}

/** The URL parser's serialization of an IPv4 host in 127.0.0.0/8. Domains never match. */
const IPV4_LOOPBACK = /^127(?:\.\d{1,3}){3}$/;
const IPV4_MAPPED_ANY = /^\[::ffff:[\da-f]{1,4}:[\da-f]{1,4}\]$/;
const IPV4_MAPPED_LOOPBACK = /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/;

function canonicalIpv6Host(host: string): string | undefined {
  const normalized = host.toLowerCase();
  const literal =
    normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized;
  if (!literal.includes(":") || !/^[\da-fx:.]+$/.test(literal)) return undefined;
  try {
    return new URL(`http://[${literal}]/`).hostname;
  } catch {
    return undefined;
  }
}

/** True when `host` parses as any IPv4-mapped IPv6 literal (`::ffff:0:0/96`, compressed or expanded). */
export function isIpv4MappedAddress(host: string): boolean {
  const canonical = canonicalIpv6Host(host);
  return canonical !== undefined && IPV4_MAPPED_ANY.test(canonical);
}

/**
 * The one rule for hosts that name this machine: `localhost` and `localhost.`, 127.0.0.0/8, ::1,
 * IPv4-mapped 127.0.0.0/8, and the unspecified 0.0.0.0 and ::. IP literals are read as the URL
 * parser reads them, so `127.1` and `0x7f.0.0.1` are loopback while the domain `127.cafe` is not.
 * It returns the canonical address a virtual socket uses, or undefined for any other host.
 * `listen`, `connect` and `fetch` all classify hosts here.
 */
export function tcpAddress(host: string): TcpAddress | undefined {
  const normalized = host.toLowerCase();
  if (normalized === "localhost" || normalized === "localhost.")
    return { address: "127.0.0.1", family: IpFamily.V4 };
  const literal =
    normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized;
  if (!/^[\da-fx:.]+$/.test(literal)) return undefined;
  try {
    const ipv6 = literal.includes(":");
    const address = new URL(`http://${ipv6 ? `[${literal}]` : literal}/`).hostname;
    if (address === "0.0.0.0") return { address, family: IpFamily.V4 };
    if (IPV4_LOOPBACK.test(address)) return { address: "127.0.0.1", family: IpFamily.V4 };
    if (address === "[::]" || address === "[::1]")
      return { address: address.slice(1, -1), family: IpFamily.V6 };
    if (IPV4_MAPPED_LOOPBACK.test(address)) return { address: "127.0.0.1", family: IpFamily.V4 };
  } catch {
    return undefined;
  }
  return undefined;
}

export function loopbackAddress(address: TcpAddress): TcpAddress {
  return { address: address.family === IpFamily.V6 ? "::1" : "127.0.0.1", family: address.family };
}

export function acceptedAddress(bind: TcpAddress, target: TcpAddress): TcpAddress | undefined {
  if (bind.family === target.family) return loopbackAddress(target);
  if (bind.address === "::") return { address: "::ffff:127.0.0.1", family: IpFamily.V6 };
  return undefined;
}

/** Decode the network module's 32-byte address of a virtual endpoint: always a loopback. */
export function moduleAddress(bytes: Uint8Array): PeerAddr {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const v4 = data.getUint32(0, true) === LookupFamily.V4;
  const mapped = !v4 && bytes[18] === 255 && bytes[19] === 255;
  const loopback = mapped ? "::ffff:127.0.0.1" : "::1";
  return {
    address: v4 ? "127.0.0.1" : loopback,
    family: v4 ? IpFamily.V4 : IpFamily.V6,
    port: data.getUint32(4, true),
  };
}
