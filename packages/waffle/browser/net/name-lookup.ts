// The runtime's own name lookup, behind `RuntimeNetwork.lookup` and `NetHost.lookupStart`. It takes
// the steps musl 1.2.6's `__lookup_name` (src/network/lookup_name.c) takes for a guest's
// `getaddrinfo`, over the same sources: an IP literal, then the runtime root's `/etc/hosts`, then
// A and AAAA queries through the kernel DNS forwarder under the caller's egress record. It loads
// with the first lookup. docs/network-lookup.md is the contract.
import { answerData, DnsRcode, DnsType, nameQuery, responseRcode } from "./dns-message.js";
import {
  LookupErrorCode,
  RuntimeNetworkLookupError,
  type LookupRequest,
  type RuntimeNetworkLookupErrorCode,
  type RuntimeNetworkLookupResult,
} from "./address.js";
import { LookupFamily } from "./net-constants.js";

/** The getaddrinfo(3) `ai_flags` bits a lookup honors, with musl's values. */
export const LookupHint = {
  NumericHost: 0x04,
  V4Mapped: 0x08,
  All: 0x10,
  /** Both loopback families always exist in the namespace, so this filters nothing. */
  AddrConfig: 0x20,
} as const;
const HONORED_HINTS =
  LookupHint.NumericHost | LookupHint.V4Mapped | LookupHint.All | LookupHint.AddrConfig;

/** musl's `MAXADDRS`: the most addresses one lookup returns. */
const MAX_ADDRESSES = 48;
/** musl rejects a name of 255 or more bytes before any backend sees it. */
const NAME_BYTES_MAX = 254;
/** A DNS header's flags end at this byte; a shorter reply is a failure (musl's `alens[i] < 4`). */
const HEADER_FLAGS_END = 4;
const IPV4_BYTES = 4;
const IPV6_BYTES = 16;
const IPV4_MAPPED_PREFIX = "::ffff:";
const BYTE_MAX = 0xff;
const WORD_MAX = 0xffff;
const IPV4_MAX = 0xffff_ffff;
const DOT = ".";
const HEX = 16;
const OCTAL = 8;
const DECIMAL = 10;

/** musl's gai_strerror(3) text for each failure. */
const LOOKUP_MESSAGES: Readonly<Record<RuntimeNetworkLookupErrorCode, string>> = {
  [LookupErrorCode.NoName]: "Name does not resolve",
  [LookupErrorCode.NoData]: "Name has no usable address",
  [LookupErrorCode.Again]: "Temporary failure in name resolution",
  [LookupErrorCode.Fail]: "Non-recoverable failure in name resolution",
  [LookupErrorCode.BadFlags]: "Invalid flags",
  [LookupErrorCode.System]: "System error",
};

/** Where a lookup's answers come from. */
export interface LookupSources {
  /** The runtime root's `/etc/hosts` as a guest open reads it. */
  hosts(signal: AbortSignal): Promise<string>;
  /** One DNS query through the kernel forwarder: its response, or a SERVFAIL reply. */
  exchange(query: Uint8Array, signal: AbortSignal): Promise<Uint8Array>;
}

type Address = RuntimeNetworkLookupResult;
/** What one backend found: addresses, a failure that ends the lookup, or nothing (try the next). */
type Found = Address[] | RuntimeNetworkLookupErrorCode | undefined;

const encoder = new TextEncoder();

/**
 * Resolve `request` as `getaddrinfo` would: fresh records, IPv4 before IPv6 from DNS and in file
 * order from `/etc/hosts`. Failures throw `RuntimeNetworkLookupError`; an aborted `signal` rejects
 * with its reason.
 */
export async function lookupName(
  request: LookupRequest,
  sources: LookupSources,
  signal: AbortSignal,
): Promise<RuntimeNetworkLookupResult[]> {
  const { hostname, hints } = request;
  if ((hints & ~HONORED_HINTS) !== 0) throw lookupFailure(LookupErrorCode.BadFlags, hostname);
  if (encoder.encode(hostname).byteLength > NAME_BYTES_MAX)
    throw lookupFailure(LookupErrorCode.NoName, hostname);
  // Like musl, a v4-mapped request for IPv6 asks for both families, then maps.
  const mapped = (hints & LookupHint.V4Mapped) !== 0 && request.family === LookupFamily.V6;
  const family = mapped ? LookupFamily.Any : request.family;
  const found = await findAddresses(hostname, family, hints, sources, signal);
  if (typeof found === "string") throw lookupFailure(found, hostname);
  if (found === undefined || found.length === 0)
    throw lookupFailure(LookupErrorCode.NoName, hostname);
  return mapped ? mapToIpv6(found, (hints & LookupHint.All) !== 0) : found;
}

function lookupFailure(
  code: RuntimeNetworkLookupErrorCode,
  hostname: string,
): RuntimeNetworkLookupError {
  return new RuntimeNetworkLookupError(code, hostname, `${LOOKUP_MESSAGES[code]}: ${hostname}`);
}

async function findAddresses(
  name: string,
  family: LookupRequest["family"],
  hints: number,
  sources: LookupSources,
  signal: AbortSignal,
): Promise<Found> {
  const literal = ipLiteral(name);
  if (literal) return inFamily(literal, family) ? [literal] : LookupErrorCode.NoData;
  if ((hints & LookupHint.NumericHost) !== 0) return undefined;
  let text: string;
  try {
    text = await sources.hosts(signal);
  } catch (error) {
    if (signal.aborted) throw error;
    return LookupErrorCode.System;
  }
  const hosts = fromHosts(text, name, family);
  if (hosts !== undefined) return hosts;
  return fromDns(name, family, sources, signal);
}

function inFamily(address: Address, family: LookupRequest["family"]): boolean {
  return family === LookupFamily.Any || address.family === family;
}

/**
 * musl's `name_from_hosts`: every line naming `name` after its address, in file order. A matching
 * line whose address is in the other family makes the result `EAI_NODATA` when none matches.
 */
function fromHosts(text: string, name: string, family: LookupRequest["family"]): Found {
  const found: Address[] = [];
  let otherFamily = false;
  for (const line of text.split("\n")) {
    if (found.length >= MAX_ADDRESSES) break;
    const fields = line.split("#", 1)[0]!.split(/[\t\v\f\r ]+/);
    if (!fields.includes(name, 1)) continue;
    const address = ipLiteral(fields[0]!);
    if (!address) continue;
    if (inFamily(address, family)) found.push(address);
    else otherFamily = true;
  }
  if (found.length > 0) return found;
  return otherFamily ? LookupErrorCode.NoData : undefined;
}

/**
 * musl's `name_from_dns_search` with no search domains, then `name_from_dns`: one trailing dot is
 * an absolute name, A is asked before AAAA, and the first reply that failed decides the failure.
 */
async function fromDns(
  name: string,
  family: LookupRequest["family"],
  sources: LookupSources,
  signal: AbortSignal,
): Promise<Found> {
  const absolute = name.endsWith(DOT) ? name.slice(0, -1) : name;
  if (absolute.length === 0 || absolute.endsWith(DOT)) return LookupErrorCode.NoName;
  const types: DnsType[] = [];
  if (family !== LookupFamily.V6) types.push(DnsType.A);
  if (family !== LookupFamily.V4) types.push(DnsType.AAAA);
  const queries = types.map((type) => nameQuery(absolute, type));
  if (queries.some((query) => query === undefined)) return undefined;
  const responses = await Promise.all(queries.map((query) => sources.exchange(query!, signal)));
  for (const response of responses) {
    const failure = replyFailure(response);
    if (failure !== null) return failure;
  }
  const found = answerAddresses(responses, types);
  return found.length > 0 ? found : LookupErrorCode.NoData;
}

/** The A and AAAA records of each reply for the type it answers, in query order, up to 48. */
function answerAddresses(responses: readonly Uint8Array[], types: readonly DnsType[]): Address[] {
  const records = responses.flatMap((response, i) => answerData(response, types[i]!));
  return records
    .map(recordAddress)
    .filter((address) => address !== undefined)
    .slice(0, MAX_ADDRESSES);
}

/** musl's reading of a reply's RCODE: null to use its answers, else what the lookup returns. */
function replyFailure(response: Uint8Array): Found | null {
  if (response.byteLength < HEADER_FLAGS_END) return LookupErrorCode.Again;
  switch (responseRcode(response)) {
    case DnsRcode.NoError:
      return null;
    case DnsRcode.ServFail:
      return LookupErrorCode.Again;
    case DnsRcode.NxDomain:
      return undefined;
    default:
      return LookupErrorCode.Fail;
  }
}

function recordAddress(data: Uint8Array): Address | undefined {
  if (data.byteLength === IPV4_BYTES) return { address: data.join(DOT), family: LookupFamily.V4 };
  if (data.byteLength === IPV6_BYTES) return { address: ipv6Text(data), family: LookupFamily.V6 };
  return undefined;
}

/**
 * Like musl without `AI_ALL`, IPv4 records go when any IPv6 record exists; the rest become
 * IPv4-mapped IPv6 addresses.
 */
function mapToIpv6(found: readonly Address[], all: boolean): Address[] {
  const hasIpv6 = found.some((address) => address.family === LookupFamily.V6);
  const kept = all || !hasIpv6 ? found : found.filter(({ family }) => family === LookupFamily.V6);
  return kept.map(({ address, family }) =>
    family === LookupFamily.V6
      ? { address, family }
      : { address: `${IPV4_MAPPED_PREFIX}${address}`, family: LookupFamily.V6 },
  );
}

/** An IP literal as musl's `__lookup_ipliteral` reads one (without scope IDs), or undefined. */
function ipLiteral(text: string): Address | undefined {
  const ipv4 = inetAton(text);
  if (ipv4) return { address: ipv4.join(DOT), family: LookupFamily.V4 };
  const ipv6 = ipv6Literal(text);
  return ipv6 === undefined ? undefined : { address: ipv6, family: LookupFamily.V6 };
}

const IPV4_PART = /^(?:0x[\da-f]+|0[0-7]*|[1-9]\d*)$/i;

function ipv4Part(text: string): number | undefined {
  if (!IPV4_PART.test(text)) return undefined;
  if (/^0x/i.test(text)) return Number.parseInt(text.slice(2), HEX);
  return Number.parseInt(text, text.startsWith("0") ? OCTAL : DECIMAL);
}

/**
 * inet_aton(3): one to four parts in decimal, octal (leading 0) or hex (leading 0x); the last part
 * fills the remaining bytes, so `127.1` is 127.0.0.1.
 */
function inetAton(text: string): number[] | undefined {
  const parts = text.split(DOT).map(ipv4Part);
  if (parts.length > IPV4_BYTES || parts.some((part) => part === undefined)) return undefined;
  const values = parts as number[];
  const head = values.slice(0, -1);
  const last = values.at(-1)!;
  const lastMax = [IPV4_MAX, 0xff_ffff, WORD_MAX, BYTE_MAX][head.length]!;
  if (head.some((value) => value > BYTE_MAX) || last > lastMax) return undefined;
  const bytes = head.slice();
  for (let shift = (IPV4_BYTES - 1 - head.length) * 8; shift >= 0; shift -= 8)
    bytes.push(Math.floor(last / 2 ** shift) & BYTE_MAX);
  return bytes;
}

const IPV6_TEXT = /^[\da-f:.]+$/i;
const MAPPED_URL_HOST = /^\[::ffff:([\da-f]{1,4}):([\da-f]{1,4})\]$/;

/** inet_pton(AF_INET6) through the URL parser, printed as musl's inet_ntop prints it. */
function ipv6Literal(text: string): string | undefined {
  if (!text.includes(":") || !IPV6_TEXT.test(text)) return undefined;
  let host: string;
  try {
    host = new URL(`http://[${text}]/`).hostname;
  } catch {
    return undefined;
  }
  const mapped = MAPPED_URL_HOST.exec(host);
  if (!mapped) return host.slice(1, -1);
  const high = Number.parseInt(mapped[1]!, HEX);
  const low = Number.parseInt(mapped[2]!, HEX);
  return `${IPV4_MAPPED_PREFIX}${high >> 8}.${high & BYTE_MAX}.${low >> 8}.${low & BYTE_MAX}`;
}

function ipv6Text(bytes: Uint8Array): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const groups = Array.from({ length: IPV6_BYTES / 2 }, (_, i) =>
    view.getUint16(i * 2).toString(HEX),
  );
  return ipv6Literal(groups.join(":"))!;
}
