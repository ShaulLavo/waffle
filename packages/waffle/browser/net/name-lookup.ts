// The runtime's own name lookup, behind `RuntimeNetwork.lookup` and `NetHost.lookupStart`. It
// ports musl 1.2.6's `__lookup_name` (src/network/lookup_name.c) as the pinned wasi-libc builds it
// for a guest's `getaddrinfo`, over the same sources: an IP literal, then the runtime root's
// `/etc/hosts`, then A and AAAA queries through the kernel DNS forwarder under the caller's egress
// record, then musl's destination order. It loads with the first lookup.
// docs/network-lookup.md is the contract.
import {
  LookupErrorCode,
  RuntimeNetworkLookupError,
  type LookupRequest,
  type RuntimeNetworkLookupErrorCode,
  type RuntimeNetworkLookupResult,
} from "./address.js";
import {
  MAX_ADDRESSES,
  orderAddresses,
  type ConnectSource,
  type LookupAddress,
} from "./address-order.js";
import { DnsRcode, DnsType, nameQuery, parsedAnswers, responseRcode } from "./dns-message.js";
import { sendQueries } from "./dns-send.js";
import { inetAton, inetNtop, inetPton6, IPV4_BYTES, IPV6_BYTES, mappedIpv6 } from "./inet-text.js";
import { LookupFamily } from "./net-constants.js";

/** The getaddrinfo(3) `ai_flags` bits, with musl's values. */
export const LookupHint = {
  /** Only changes a lookup without a name, which this API has no form for. */
  Passive: 0x01,
  /** Only fills `ai_canonname`, which results do not carry. */
  CanonName: 0x02,
  NumericHost: 0x04,
  V4Mapped: 0x08,
  All: 0x10,
  /** Both loopback families always exist in the namespace, so this filters nothing. */
  AddrConfig: 0x20,
  /** Only changes service lookup, which this API has no form for. */
  NumericServ: 0x400,
} as const;
/** Every bit `getaddrinfo` accepts; any other fails with `EAI_BADFLAGS`. */
const HINT_MASK = Object.values(LookupHint).reduce<number>((mask, bit) => mask | bit, 0);

/** musl rejects a name of 255 or more bytes before any backend sees it. */
const NAME_BYTES_MAX = 254;
/** A DNS header's flags end at this byte; a shorter reply is a failure (musl's `alens[i] < 4`). */
const HEADER_FLAGS_END = 4;
/** musl's `ABUF_SIZE`: `name_from_dns` parses at most this much of each reply. */
const ANSWER_BUFFER = 4800;
/** musl's `char line[512]` for `fgets`: a longer hosts line is read in pieces. */
const HOSTS_LINE_BUFFER = 512;
const NEWLINE = 0x0a;
const DOT = ".";
/** `lookup_ipliteral.c` copies the text before `%` only when it is shorter than this. */
const SCOPED_TEXT_MAX = 64;
/** `UINT_MAX`, the largest scope ID. */
const SCOPE_ID_MAX = 0xffff_ffff;
const SCOPE_DIGITS = /^\d+/;
/** `isspace` in the C locale. */
const SPACE = /[\t\n\v\f\r ]/;

/** musl's gai_strerror(3) text for each failure. */
const LOOKUP_MESSAGES: Readonly<Record<RuntimeNetworkLookupErrorCode, string>> = {
  [LookupErrorCode.NoName]: "Name does not resolve",
  [LookupErrorCode.NoData]: "Name has no usable address",
  [LookupErrorCode.Again]: "Temporary failure in name resolution",
  [LookupErrorCode.Fail]: "Non-recoverable failure in name resolution",
  [LookupErrorCode.BadFlags]: "Invalid flags",
  [LookupErrorCode.System]: "System error",
};

/** Where a lookup's answers come from, and what the kernel says about routes to them. */
export interface LookupSources {
  /** The bytes of the runtime root's `/etc/hosts` as a guest open reads them. */
  hosts(signal: AbortSignal): Promise<Uint8Array>;
  /**
   * One DNS query through the kernel forwarder: its response, or a SERVFAIL reply. It rejects only
   * when aborted or when the forwarder is gone.
   */
  exchange(query: Uint8Array, signal: AbortSignal): Promise<Uint8Array>;
  /** The source address for one destination, as musl's sort reads it from a UDP socket. */
  readonly source: ConnectSource;
  /** Throws once the owner of these sources is gone; checked as the lookup settles. */
  live(): void;
}

type Family = LookupRequest["family"];
/** What one backend found: addresses, a failure that ends the lookup, or nothing (try the next). */
type Found = LookupAddress[] | RuntimeNetworkLookupErrorCode | undefined;

const encoder = new TextEncoder();

/**
 * Resolve `request` as `getaddrinfo` would, into fresh records in musl's order. Failures throw
 * `RuntimeNetworkLookupError`. An aborted `signal` rejects with its reason, whether it aborted
 * before the call or at any point before the lookup settles, over any answer or error.
 */
export async function lookupName(
  request: LookupRequest,
  sources: LookupSources,
  signal: AbortSignal,
): Promise<RuntimeNetworkLookupResult[]> {
  signal.throwIfAborted();
  try {
    return await resolveName(request, sources, signal);
  } finally {
    // Every outcome settles here: a gone owner, then an abort, wins over answers and errors.
    sources.live();
    signal.throwIfAborted();
  }
}

async function resolveName(
  request: LookupRequest,
  sources: LookupSources,
  signal: AbortSignal,
): Promise<RuntimeNetworkLookupResult[]> {
  const { hostname, hints } = request;
  // Bound the value first: `&` reads only its low 32 bits.
  if (hints > HINT_MASK || (hints & ~HINT_MASK) !== 0)
    throw lookupFailure(LookupErrorCode.BadFlags, hostname);
  if (encoder.encode(hostname).byteLength > NAME_BYTES_MAX)
    throw lookupFailure(LookupErrorCode.NoName, hostname);
  // Like musl, a v4-mapped request for IPv6 asks for both families, then maps.
  const mapped = (hints & LookupHint.V4Mapped) !== 0 && request.family === LookupFamily.V6;
  const family = mapped ? LookupFamily.Any : request.family;
  const found = await findAddresses(hostname, family, hints, sources, signal);
  if (typeof found === "string") throw lookupFailure(found, hostname);
  if (found === undefined || found.length === 0)
    throw lookupFailure(LookupErrorCode.NoName, hostname);
  const answers = mapped ? mapToIpv6(found, (hints & LookupHint.All) !== 0) : found;
  return orderAddresses(answers, family, sources.source).map(lookupResult);
}

function lookupFailure(
  code: RuntimeNetworkLookupErrorCode,
  hostname: string,
): RuntimeNetworkLookupError {
  return new RuntimeNetworkLookupError(code, hostname, `${LOOKUP_MESSAGES[code]}: ${hostname}`);
}

function lookupResult({ family, bytes, scopeId }: LookupAddress): RuntimeNetworkLookupResult {
  const address = inetNtop(bytes);
  return scopeId === 0 ? { address, family } : { address, family, scopeId };
}

async function findAddresses(
  name: string,
  family: Family,
  hints: number,
  sources: LookupSources,
  signal: AbortSignal,
): Promise<Found> {
  const literal = ipLiteral(name, family);
  if (typeof literal === "string") return literal;
  if (literal) return [literal];
  if ((hints & LookupHint.NumericHost) !== 0) return undefined;
  let file: Uint8Array;
  try {
    file = await sources.hosts(signal);
  } catch {
    return LookupErrorCode.System;
  }
  const hosts = fromHosts(file, name, family);
  if (hosts !== undefined) return hosts;
  return fromDns(name, family, sources, signal);
}

/**
 * musl's `__lookup_ipliteral` as the pinned wasi-libc builds it: an address, undefined when `text`
 * is not a literal, or the failure that ends the lookup: the other family, or a scope other than
 * decimal digits up to `UINT_MAX`, since WASI has no interface names.
 */
function ipLiteral(
  text: string,
  family: Family,
): LookupAddress | RuntimeNetworkLookupErrorCode | undefined {
  const ipv4 = inetAton(text);
  if (ipv4) {
    if (family === LookupFamily.V6) return LookupErrorCode.NoData;
    return { family: LookupFamily.V4, bytes: ipv4, scopeId: 0 };
  }
  const percent = text.indexOf("%");
  const scoped = percent >= 0 && percent < SCOPED_TEXT_MAX;
  const ipv6 = inetPton6(scoped ? text.slice(0, percent) : text);
  if (!ipv6) return undefined;
  if (family === LookupFamily.V4) return LookupErrorCode.NoData;
  const scopeId = percent < 0 ? 0 : scopeOf(text.slice(percent + 1));
  if (scopeId === undefined) return LookupErrorCode.NoName;
  return { family: LookupFamily.V6, bytes: ipv6, scopeId };
}

/** `strtoull` of a scope that must be all decimal digits and at most `UINT_MAX`. */
function scopeOf(text: string): number | undefined {
  const digits = SCOPE_DIGITS.exec(text)?.[0];
  if (digits === undefined || digits.length !== text.length) return undefined;
  const value = Number(digits);
  return value > SCOPE_ID_MAX ? undefined : value;
}

/** `fgets(line, 512, f)` over the file: pieces of at most 511 bytes, each ending at a newline. */
function* hostsLines(file: Uint8Array): Generator<string, void, undefined> {
  for (let start = 0; start < file.byteLength;) {
    const newline = file.indexOf(NEWLINE, start);
    const lineEnd = newline < 0 ? file.byteLength : newline + 1;
    const end = Math.min(lineEnd, start + HOSTS_LINE_BUFFER - 1);
    yield String.fromCharCode(...file.subarray(start, end));
    start = end;
  }
}

/**
 * A line as musl's string calls see it: cut at its first NUL, and from its first `#` replaced by
 * a newline (`*p++='\n', *p=0`, lookup_name.c line 67).
 */
function hostsText(line: string): string {
  const nul = line.indexOf("\0");
  const text = nul < 0 ? line : line.slice(0, nul);
  const hash = text.indexOf("#");
  return hash < 0 ? text : `${text.slice(0, hash)}\n`;
}

/**
 * musl's match (lookup_name.c lines 68-69): `name` after the line's first byte, with whitespace
 * on both sides. The end of the line is not whitespace, so a last name with no newline after it
 * never matches.
 */
function namesHost(text: string, name: string): boolean {
  for (let at = text.indexOf(name, 1); at >= 0; at = text.indexOf(name, at + 1)) {
    if (SPACE.test(text[at - 1]!) && SPACE.test(text[at + name.length] ?? "")) return true;
  }
  return false;
}

/**
 * musl's `name_from_hosts`: each matching line's address, in file order, up to 48. A matching
 * line whose address is a literal that fails (the other family, a bad scope) makes the result
 * `EAI_NODATA` when no line gives an address.
 */
function fromHosts(file: Uint8Array, name: string, family: Family): Found {
  const wanted = String.fromCharCode(...encoder.encode(name));
  const found: LookupAddress[] = [];
  let failed = false;
  for (const line of hostsLines(file)) {
    if (found.length >= MAX_ADDRESSES) break;
    const text = hostsText(line);
    if (!namesHost(text, wanted)) continue;
    const space = text.search(SPACE);
    const address = ipLiteral(space < 0 ? text : text.slice(0, space), family);
    if (typeof address === "string") failed = true;
    else if (address) found.push(address);
  }
  if (found.length > 0) return found;
  return failed ? LookupErrorCode.NoData : undefined;
}

/**
 * musl's `name_from_dns_search` (the synthetic resolv.conf has no `search`), then `name_from_dns`:
 * A is asked before AAAA, both are sent and retried as `__res_msend_rc` does, the first reply that
 * failed decides the failure, and the replies are read last first, so AAAA answers come before A
 * answers under the 48-address cap.
 */
async function fromDns(
  name: string,
  family: Family,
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
  const exchange = (query: Uint8Array, sent: AbortSignal) => sources.exchange(query, sent);
  const responses = await sendQueries(queries as Uint8Array[], exchange, signal);
  for (const response of responses) {
    const failure = replyFailure(response);
    if (failure !== null) return failure;
  }
  const found: LookupAddress[] = [];
  for (let i = responses.length - 1; i >= 0; i--) collectAnswers(responses[i]!, types[i]!, found);
  return found.length > 0 ? found : LookupErrorCode.NoData;
}

/**
 * musl's reading of a reply (lookup_name.c lines 174-178): null to use its answers, else what the
 * lookup returns. `sendQueries` keeps only NOERROR and NXDOMAIN replies, so no reply by the
 * timeout is `EAI_AGAIN`.
 */
function replyFailure(response: Uint8Array | undefined): Found | null {
  if (response === undefined || response.byteLength < HEADER_FLAGS_END)
    return LookupErrorCode.Again;
  return responseRcode(response) === DnsRcode.NxDomain ? undefined : null;
}

/**
 * musl's `dns_parse_callback` over one reply: records of `type` until the cap, ending the reply
 * at the first one whose length does not fit its type.
 */
function collectAnswers(response: Uint8Array, type: DnsType, found: LookupAddress[]): void {
  const ipv4 = type === DnsType.A;
  const size = ipv4 ? IPV4_BYTES : IPV6_BYTES;
  const family = ipv4 ? LookupFamily.V4 : LookupFamily.V6;
  for (const record of parsedAnswers(response.subarray(0, ANSWER_BUFFER))) {
    if (record.type === DnsType.CNAME || found.length >= MAX_ADDRESSES) continue;
    if (record.type !== type) continue;
    if (record.data.byteLength !== size) return;
    found.push({ family, bytes: record.data.slice(), scopeId: 0 });
  }
}

/**
 * Like musl without `AI_ALL`, IPv4 answers go when any IPv6 answer exists; the rest become
 * IPv4-mapped IPv6 addresses.
 */
function mapToIpv6(found: readonly LookupAddress[], all: boolean): LookupAddress[] {
  const hasIpv6 = found.some((address) => address.family === LookupFamily.V6);
  const kept = all || !hasIpv6 ? found : found.filter(({ family }) => family === LookupFamily.V6);
  return kept.map((address) =>
    address.family === LookupFamily.V6
      ? address
      : { family: LookupFamily.V6, bytes: mappedIpv6(address.bytes), scopeId: address.scopeId },
  );
}
