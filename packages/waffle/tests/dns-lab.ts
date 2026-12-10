// A scripted DNS lab: builds queries, answers them from a zone table and reads replies. The
// forwarder tests use it directly; the libc suites serve it as a DNS server (Bun, host UDP) or
// call it in the page (browsers) behind a `resolve` egress.

/** RR TYPE values the lab serves (RFC 1035 §3.2.2, RFC 3596). */
export const RrType = { A: 1, CNAME: 5, PTR: 12, MX: 15, TXT: 16, AAAA: 28, OPT: 41 } as const;
export type RrType = (typeof RrType)[keyof typeof RrType];
export const Rcode = {
  NoError: 0,
  FormErr: 1,
  ServFail: 2,
  NxDomain: 3,
  NotImp: 4,
  Refused: 5,
} as const;
const CLASS_IN = 1;
const HEADER_BYTES = 12;
const FLAG_RESPONSE = 0x8000;
const FLAG_AUTHORITATIVE = 0x0400;
const FLAG_TRUNCATED = 0x0200;
const FLAG_RD = 0x0100;
const FLAG_RA = 0x0080;
const RCODE_MASK = 0xf;
const OPCODE_SHIFT = 11;
const COMPRESSED_QNAME = 0xc00c;
const TTL = 60;
const TXT_CHUNK = 255;

/** One name's records and how the lab behaves for it. */
interface ZoneEntry {
  readonly A?: readonly string[];
  readonly AAAA?: readonly string[];
  readonly MX?: readonly { readonly preference: number; readonly exchange: string }[];
  /** Each entry is one TXT record; strings longer than 255 bytes are split. */
  readonly TXT?: readonly string[];
  readonly PTR?: readonly string[];
  /** Answer this long after the query. */
  readonly delayMs?: number;
  /** Answer with another question. */
  readonly mismatch?: boolean;
  /** Never answer. */
  readonly hold?: boolean;
  /** Answer every question with this RCODE and no records. */
  readonly rcode?: number;
  /** Answer the first this many questions of each type with SERVFAIL, then normally. */
  readonly servfail?: number;
}
export type Zone = Readonly<Record<string, ZoneEntry>>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function u16(value: number): number[] {
  return [value >> 8, value & 0xff];
}

function u32(value: number): number[] {
  return [value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

export function encodeName(name: string): number[] {
  const labels = name.replace(/\.$/, "").split(".").filter(Boolean);
  return labels
    .flatMap((label) => {
      const bytes = Array.from(encoder.encode(label));
      return [bytes.length].concat(bytes);
    })
    .concat([0]);
}

export function ipv4(address: string): number[] {
  return address.split(".").map(Number);
}

export function ipv6(address: string): number[] {
  const [head = "", tail = ""] = address.split("::");
  const groups = (text: string) => (text ? text.split(":").map((part) => parseInt(part, 16)) : []);
  const left = groups(head);
  const right = address.includes("::") ? groups(tail) : [];
  const words = left.concat(
    Array.from({ length: 8 - left.length - right.length }, () => 0),
    right,
  );
  return words.flatMap(u16);
}

export interface QueryOptions {
  readonly id?: number;
  /** Advertise this EDNS payload size with an OPT record. */
  readonly edns?: number;
  readonly flags?: number;
  readonly opcode?: number;
  readonly qclass?: number;
}

/** A standard recursive query for `name` and `type`. */
export function query(name: string, type: number, options: QueryOptions = {}): Uint8Array {
  const flags = (options.flags ?? FLAG_RD) | ((options.opcode ?? 0) << OPCODE_SHIFT);
  const header = u16(options.id ?? 0x1234).concat(
    u16(flags),
    u16(1),
    u16(0),
    u16(0),
    u16(options.edns === undefined ? 0 : 1),
  );
  const question = encodeName(name).concat(u16(type), u16(options.qclass ?? CLASS_IN));
  const opt =
    options.edns === undefined
      ? []
      : [0].concat(u16(RrType.OPT), u16(options.edns), u32(0), u16(0));
  return new Uint8Array(header.concat(question, opt));
}

/** The question a message names: lowercased name, type, and where the question ends. */
export function questionOf(message: Uint8Array): { name: string; type: number; end: number } {
  const labels: string[] = [];
  let at = HEADER_BYTES;
  while (message[at]! !== 0) {
    const length = message[at]!;
    labels.push(decoder.decode(message.subarray(at + 1, at + 1 + length)));
    at += length + 1;
  }
  const type = (message[at + 1]! << 8) | message[at + 2]!;
  return { name: labels.join(".").toLowerCase(), type, end: at + 5 };
}

/** The header facts a test checks. */
export function header(message: Uint8Array) {
  const flags = (message[2]! << 8) | message[3]!;
  return {
    id: (message[0]! << 8) | message[1]!,
    response: (flags & FLAG_RESPONSE) !== 0,
    truncated: (flags & FLAG_TRUNCATED) !== 0,
    rcode: flags & RCODE_MASK,
    questions: (message[4]! << 8) | message[5]!,
    answers: (message[6]! << 8) | message[7]!,
    additionals: (message[10]! << 8) | message[11]!,
  };
}

function txtData(text: string): number[] {
  const bytes = Array.from(encoder.encode(text));
  const out: number[] = [];
  let at = 0;
  do {
    const chunk = bytes.slice(at, at + TXT_CHUNK);
    out.push(chunk.length, ...chunk);
    at += TXT_CHUNK;
  } while (at < bytes.length);
  return out;
}

function recordData(type: number, entry: ZoneEntry): number[][] {
  switch (type) {
    case RrType.A:
      return (entry.A ?? []).map(ipv4);
    case RrType.AAAA:
      return (entry.AAAA ?? []).map(ipv6);
    case RrType.MX:
      return (entry.MX ?? []).map((mx) => u16(mx.preference).concat(encodeName(mx.exchange)));
    case RrType.TXT:
      return (entry.TXT ?? []).map(txtData);
    case RrType.PTR:
      return (entry.PTR ?? []).map(encodeName);
    default:
      return [];
  }
}

/** A response to `request`: `rcode`, the records, and optionally another question. */
export function response(
  request: Uint8Array,
  rcode: number,
  records: readonly number[][] = [],
  options: { readonly id?: number; readonly question?: string } = {},
): Uint8Array {
  const asked = questionOf(request);
  const id = options.id ?? (request[0]! << 8) | request[1]!;
  const rd = ((request[2]! << 8) | request[3]!) & FLAG_RD;
  const flags = FLAG_RESPONSE | FLAG_AUTHORITATIVE | rd | FLAG_RA | rcode;
  const question =
    options.question === undefined
      ? Array.from(request.subarray(HEADER_BYTES, asked.end))
      : encodeName(options.question).concat(u16(asked.type), u16(CLASS_IN));
  const head = u16(id).concat(u16(flags), u16(1), u16(records.length), u16(0), u16(0));
  const answers = records.flatMap((data) =>
    u16(COMPRESSED_QNAME).concat(u16(asked.type), u16(CLASS_IN), u32(TTL), u16(data.length), data),
  );
  return new Uint8Array(head.concat(question, answers));
}

/** One Answer-section record with its own owner name, for responses `response` cannot shape. */
export interface Rr {
  readonly name: string;
  readonly type: number;
  readonly ttl: number;
  readonly data: readonly number[];
  readonly qclass?: number;
}

/** A NOERROR (or `rcode`) response to `request` whose Answer section is exactly `records`. */
export function responseWith(
  request: Uint8Array,
  records: readonly Rr[],
  rcode: number = Rcode.NoError,
): Uint8Array {
  const asked = questionOf(request);
  const rd = ((request[2]! << 8) | request[3]!) & FLAG_RD;
  const flags = FLAG_RESPONSE | FLAG_AUTHORITATIVE | rd | FLAG_RA | rcode;
  const head = Array.from(request.subarray(0, 2)).concat(
    u16(flags),
    u16(1),
    u16(records.length),
    u16(0),
    u16(0),
  );
  const answers = records.flatMap((record) =>
    encodeName(record.name).concat(
      u16(record.type),
      u16(record.qclass ?? CLASS_IN),
      u32(record.ttl),
      u16(record.data.length),
      record.data,
    ),
  );
  return new Uint8Array(
    head.concat(Array.from(request.subarray(HEADER_BYTES, asked.end)), answers),
  );
}

/** A copy of `message` with TC set, as an upstream marks a reply it cut short. */
export function truncated(message: Uint8Array): Uint8Array {
  const copy = message.slice();
  copy[2] = copy[2]! | (FLAG_TRUNCATED >> 8);
  return copy;
}

/** SERVFAIL replies each entry has sent per question type: an entry belongs to one zone. */
const servfailsSent = new WeakMap<ZoneEntry, Map<number, number>>();

/** Whether `entry` answers this question of `type` with SERVFAIL, counting it if so. */
function failsAgain(entry: ZoneEntry, type: number): boolean {
  const sent = servfailsSent.get(entry) ?? new Map<number, number>();
  servfailsSent.set(entry, sent);
  const count = sent.get(type) ?? 0;
  if (count >= (entry.servfail ?? 0)) return false;
  sent.set(type, count + 1);
  return true;
}

/** The lab's answer to `request` and when to send it, or null to stay silent. */
export function answer(
  zone: Zone,
  request: Uint8Array,
): { readonly delayMs: number; readonly message: Uint8Array } | null {
  const { name, type } = questionOf(request);
  const entry = zone[name];
  if (!entry) return { delayMs: 0, message: response(request, Rcode.NxDomain) };
  if (entry.hold) return null;
  if (entry.rcode !== undefined) return { delayMs: 0, message: response(request, entry.rcode) };
  if (failsAgain(entry, type)) return { delayMs: 0, message: response(request, Rcode.ServFail) };
  const records = recordData(type, entry);
  const options = entry.mismatch ? { question: `not-${name}` } : {};
  return {
    delayMs: entry.delayMs ?? 0,
    message: response(request, Rcode.NoError, records, options),
  };
}

/** The lab's zone for the libc DNS rows. */
export function libcZone(who: string): Zone {
  return {
    "a.test": { A: ["192.0.2.10"], AAAA: ["2001:db8::10"] },
    "v4.test": { A: ["192.0.2.11"] },
    "who.test": { A: [who] },
    "mx.test": { MX: [{ preference: 10, exchange: "mail.mx.test" }], TXT: ["hello world"] },
    // About 6 KiB of TXT: past UDP's limits, so it comes over TCP. Late, so TCP waits.
    "big.test": { TXT: [bigText(6000)], delayMs: 200 },
    // About 1.5 KiB: fits an EDNS reply, not a 600-byte receive buffer.
    "medium.test": { TXT: [bigText(1500)] },
    "mismatch.test": { mismatch: true },
    "slow.test": { hold: true },
    "10.2.0.192.in-addr.arpa": { PTR: ["a.test"] },
    // musl's 48-address cap: one AAAA past 48 A records, and 49 A records.
    "many.test": { A: labAddresses(CAP), AAAA: ["2001:db8::30"] },
    "wide.test": { A: labAddresses(CAP + 1) },
    "refused.test": { rcode: Rcode.Refused },
    "servfail.test": { rcode: Rcode.ServFail },
    // musl resends a SERVFAIL query at once, twice per query per round, and every unanswered
    // query again halfway through its 5 s timeout: flaky3.test is answered by that second round.
    "flaky1.test": { A: ["192.0.2.33"], servfail: 1 },
    "flaky2.test": { A: ["192.0.2.34"], servfail: 2 },
    "flaky3.test": { A: ["192.0.2.35"], servfail: 3 },
  };
}

/** musl's `MAXADDRS`. */
export const CAP = 48;

/** `count` addresses 192.0.2.100, 192.0.2.101, and so on. */
export function labAddresses(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `192.0.2.${100 + i}`);
}

/** `length` bytes of printable text whose sum the C fixture checks. */
export function bigText(length: number): string {
  return Array.from({ length }, (_, i) => String.fromCharCode(0x61 + (i % 26))).join("");
}

/** The two-byte length DNS over TCP puts before each message. */
export function framed(message: Uint8Array): Uint8Array {
  return new Uint8Array(u16(message.byteLength).concat(Array.from(message)));
}
