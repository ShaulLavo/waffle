// Destination address order for name lookup: the RFC 3484/6724 subset musl 1.2.6's
// `__lookup_name` (src/network/lookup_name.c, `defpolicy` through the `qsort`) applies before
// `getaddrinfo` returns. Each address gets one 31-bit key from the policy table, its scope and,
// when a UDP socket can connect to it, the source address the kernel picks. Rules 3, 4 and 7 are
// left out, as in musl.
import { inetNtop, mappedIpv6 } from "./inet-text.js";
import type { LookupRequest } from "../address.js";
import { IPV6_BYTES, LookupFamily } from "../net-constants.js";

/** One lookup answer as musl's `struct address` holds it: 4 or 16 address bytes. */
export interface LookupAddress {
  readonly family: typeof LookupFamily.V4 | typeof LookupFamily.V6;
  readonly bytes: Uint8Array;
  /** The IPv6 zone index of a scoped literal; 0 otherwise. */
  readonly scopeId: number;
}

/**
 * The source address `getsockname` reports, as bytes of the same family, after a new UDP socket
 * of `family` connects to `address` (inet_ntop text, port 65535) as musl's sort does; undefined
 * when that `connect` fails.
 */
export type ConnectSource = (
  family: LookupAddress["family"],
  address: string,
) => Uint8Array | undefined;

/** musl's `MAXADDRS`: the most addresses one lookup returns. */
export const MAX_ADDRESSES = 48;

const Das = {
  Usable: 0x4000_0000,
  MatchingScope: 0x2000_0000,
  MatchingLabel: 0x1000_0000,
  PrecShift: 20,
  ScopeShift: 16,
  PrefixShift: 8,
} as const;

/** RFC 6724 scope values musl's `scopeof` returns. */
const Scope = { LinkLocal: 2, SiteLocal: 5, Global: 14, Max: 15 } as const;
const MULTICAST = 0xff;
const LINK_LOCAL = 0xfe;
const LOCAL_MASK = 0xc0;
const LINK_LOCAL_BITS = 0x80;
const SITE_LOCAL_BITS = 0xc0;
const MULTICAST_SCOPE_MASK = 0x0f;
const BITS_PER_BYTE = 8;
const TOP_BIT = 0x80;

interface Policy {
  /** Prefix bytes, zero-padded to 16. */
  readonly addr: Uint8Array;
  /** Whole bytes compared, then the next byte under `mask`. */
  readonly len: number;
  readonly mask: number;
  readonly prec: number;
  readonly label: number;
}

function policy(
  prefix: readonly number[],
  len: number,
  mask: number,
  prec: number,
  label: number,
): Policy {
  const addr = new Uint8Array(IPV6_BYTES);
  addr.set(prefix);
  return { addr, len, mask, prec, label };
}

/** musl's `defpolicy`, in order; the last entry matches every address. */
const POLICIES: readonly Policy[] = [
  policy([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], 15, 0xff, 50, 0),
  policy([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 11, 0xff, 35, 4),
  policy([0x20, 2], 1, 0xff, 30, 2),
  policy([0x20, 1], 3, 0xff, 5, 5),
  policy([0xfc], 0, 0xfe, 3, 13),
  policy([], 0, 0, 40, 1),
];

function policyOf(address: Uint8Array): Policy {
  return POLICIES.find(
    (entry) =>
      address.subarray(0, entry.len).every((byte, i) => byte === entry.addr[i]) &&
      (address[entry.len]! & entry.mask) === entry.addr[entry.len],
  )!;
}

function isLoopback(address: Uint8Array): boolean {
  return address.every((byte, i) => byte === (i === IPV6_BYTES - 1 ? 1 : 0));
}

function scopeOf(address: Uint8Array): number {
  if (address[0] === MULTICAST) return address[1]! & MULTICAST_SCOPE_MASK;
  const local = address[0] === LINK_LOCAL ? address[1]! & LOCAL_MASK : undefined;
  if (local === LINK_LOCAL_BITS || isLoopback(address)) return Scope.LinkLocal;
  if (local === SITE_LOCAL_BITS) return Scope.SiteLocal;
  return Scope.Global;
}

/** Leading bits two addresses share. */
function prefixMatch(source: Uint8Array, destination: Uint8Array): number {
  let bit = 0;
  while (bit < IPV6_BYTES * BITS_PER_BYTE) {
    const byte = bit >> 3;
    if ((source[byte]! ^ destination[byte]!) & (TOP_BIT >> (bit & 7))) break;
    bit++;
  }
  return bit;
}

/** An IPv4 address as the `::ffff:0:0/96` address musl's sort compares. */
function asIpv6(address: Uint8Array): Uint8Array {
  return address.byteLength === IPV6_BYTES ? address : mappedIpv6(address);
}

function sortKey(address: LookupAddress, index: number, source: ConnectSource): number {
  const destination = asIpv6(address.bytes);
  const { prec, label } = policyOf(destination);
  const scope = scopeOf(destination);
  const key =
    (prec << Das.PrecShift) | ((Scope.Max - scope) << Das.ScopeShift) | (MAX_ADDRESSES - index);
  const from = source(address.family, inetNtop(address.bytes));
  if (!from) return key;
  const local = asIpv6(from);
  let matched = Das.Usable | (prefixMatch(local, destination) << Das.PrefixShift);
  if (scopeOf(local) === scope) matched |= Das.MatchingScope;
  if (policyOf(local).label === label) matched |= Das.MatchingLabel;
  return key | matched;
}

/**
 * The order `__lookup_name` returns: unchanged for fewer than two answers, an IPv4 request or
 * IPv4-only answers; otherwise by descending key, ties impossible since the key ends in the
 * original position.
 */
export function orderAddresses(
  addresses: readonly LookupAddress[],
  family: LookupRequest["family"],
  source: ConnectSource,
): readonly LookupAddress[] {
  if (addresses.length < 2 || family === LookupFamily.V4) return addresses;
  if (addresses.every((address) => address.family === LookupFamily.V4)) return addresses;
  const keyed = addresses.map((address, i) => ({ address, key: sortKey(address, i, source) }));
  keyed.sort((a, b) => b.key - a.key);
  return keyed.map(({ address }) => address);
}
