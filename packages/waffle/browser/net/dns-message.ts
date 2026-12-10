// The DNS message facts the kernel forwarder checks (RFC 1035 §4.1, RFC 6891 §6.1): the header,
// the one question and a query's EDNS payload size, the replies it writes itself, and the
// addresses an answer gives its question's name. Every read stays inside the message, and a
// compression pointer may only point backwards.
import type { AddressAnswer } from "./name-hints.js";
import { formatIpv6Bytes } from "./socket-lane-layout.js";

/** Header RCODE values (RFC 1035 §4.1.1). */
export const DnsRcode = {
  NoError: 0,
  FormErr: 1,
  ServFail: 2,
  NxDomain: 3,
  NotImp: 4,
} as const;
type DnsRcode = (typeof DnsRcode)[keyof typeof DnsRcode];

/** The only header OPCODE the forwarder serves: a standard query. */
const OPCODE_QUERY = 0;
/** QCLASS IN. */
const CLASS_IN = 1;
/** The record types a name lookup asks for (RFC 1035 §3.2.2, RFC 3596 §2.1). */
export const DnsType = {
  A: 1,
  CNAME: 5,
  AAAA: 28,
} as const;
export type DnsType = (typeof DnsType)[keyof typeof DnsType];
/** The EDNS pseudo-record (RFC 6891). */
const TYPE_OPT = 41;
const TYPE_A = 1;
const TYPE_CNAME = 5;
const TYPE_AAAA = 28;
const IPV4_BYTES = 4;
const IPV6_BYTES = 16;
/** The most CNAME hops one answer may hold from the question name, as the relay allows. */
const MAX_CHAIN = 8;
/** RFC 2181 §8: a TTL with its top bit set is read as zero. */
const TTL_MAX = 0x7fffffff;
const RCODE_MASK = 0xf;
/** A hostname label (RFC 1123), as the relay accepts in a grant. */
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_NAME = /^[0-9.]+$/;

const HeaderFlag = {
  Response: 0x8000,
  Truncated: 0x0200,
  RecursionDesired: 0x0100,
  RecursionAvailable: 0x0080,
} as const;
const OPCODE_SHIFT = 11;
const OPCODE_MASK = 0xf;
const RCODE_MASK = 0xf;

/** Byte offsets of the header's 16-bit fields. */
const Header = {
  Id: 0,
  Flags: 2,
  Questions: 4,
  Answers: 6,
  Authorities: 8,
  Additionals: 10,
} as const;
const DNS_HEADER_BYTES = 12;
/** A reply over UDP to a query without EDNS (RFC 1035 §4.2.1). */
const DNS_UDP_CLASSIC = 512;
/** The largest EDNS payload size the forwarder honors, and the one it advertises. */
export const DNS_UDP_MAX = 4096;
/** A DNS message's largest size: a TCP message's two-byte length. */
const DNS_MESSAGE_MAX = 65_535;

/** Label length byte: the top two bits mark a compression pointer. */
const POINTER = 0xc0;
const POINTER_OFFSET = 0x3fff;
const NAME_MAX = 255;
/** A label's longest length (RFC 1035 §2.3.4). */
const LABEL_MAX = 63;
const DOT = ".";
const encoder = new TextEncoder();
/** Type, class, TTL and RDLENGTH after a record's owner name. */
const RECORD_FIXED = 10;
const RECORD_CLASS = 2;
const RECORD_TTL = 4;
const RECORD_RDLENGTH = 8;
/** Type and class after the question name. */
const QUESTION_FIXED = 4;
/** An OPT record with an empty name and no options. */
const OPT_RECORD_BYTES = 11;
const ASCII_UPPER_A = 0x41;
const ASCII_UPPER_Z = 0x5a;
const ASCII_CASE = 0x20;

/** The question of a message: its bytes as sent and a canonical form for comparisons. */
export interface DnsQuestion {
  /** The question section exactly as it appeared, uncompressed in a query. */
  readonly bytes: Uint8Array;
  /** Lowercased, uncompressed name, then type and class. */
  readonly key: string;
}

/** A query the forwarder serves. */
export interface DnsQuery {
  readonly id: number;
  readonly flags: number;
  readonly question: DnsQuestion;
  /** Whether the query carried an OPT record. */
  readonly edns: boolean;
  /** The largest reply that may go back over UDP: 512 without EDNS, else the advertised size. */
  readonly udpLimit: number;
}

/** What a query reads as: one to serve, an error to answer at once, or nothing to answer. */
export type QueryReading =
  | { readonly query: DnsQuery; readonly reply?: undefined }
  | { readonly query?: undefined; readonly reply: Uint8Array };

const u16 = (bytes: Uint8Array, at: number): number => (bytes[at]! << 8) | bytes[at + 1]!;
const u32 = (bytes: Uint8Array, at: number): number =>
  u16(bytes, at) * 0x10000 + u16(bytes, at + 2);

function setU16(bytes: Uint8Array, at: number, value: number): void {
  bytes[at] = value >> 8;
  bytes[at + 1] = value & 0xff;
}

const lower = (byte: number): number =>
  byte >= ASCII_UPPER_A && byte <= ASCII_UPPER_Z ? byte | ASCII_CASE : byte;

/**
 * Read the name at `start`: its canonical bytes and where the name ends in the message. Only
 * backward pointers are followed, so the walk always terminates.
 */
function readName(
  bytes: Uint8Array,
  start: number,
): { readonly canonical: number[]; readonly end: number } | undefined {
  const canonical: number[] = [];
  let at = start;
  let end: number | undefined;
  let floor = start;
  for (;;) {
    const length = bytes[at];
    if (length === undefined) return undefined;
    if ((length & POINTER) === POINTER) {
      const target = u16(bytes, at) & POINTER_OFFSET;
      if (at + 1 >= bytes.byteLength || target >= floor) return undefined;
      end ??= at + 2;
      at = floor = target;
      continue;
    }
    if (length & POINTER) return undefined;
    canonical.push(length);
    if (length === 0) return { canonical, end: end ?? at + 1 };
    // The label, then at least the root's zero byte, must fit the name's 255 bytes.
    if (at + 1 + length > bytes.byteLength || canonical.length + length + 1 > NAME_MAX)
      return undefined;
    for (let i = at + 1; i <= at + length; i++) canonical.push(lower(bytes[i]!));
    at += 1 + length;
  }
}

/** The question at the header's end and where it stops, if the header names exactly one. */
function readQuestion(
  bytes: Uint8Array,
): { readonly question: DnsQuestion; readonly end: number } | undefined {
  if (u16(bytes, Header.Questions) !== 1) return undefined;
  const name = readName(bytes, DNS_HEADER_BYTES);
  if (!name) return undefined;
  const end = name.end + QUESTION_FIXED;
  if (end > bytes.byteLength) return undefined;
  const key = String.fromCharCode(...name.canonical, ...bytes.subarray(name.end, end));
  return { question: { bytes: bytes.slice(DNS_HEADER_BYTES, end), key }, end };
}

/**
 * The query's EDNS payload size: undefined without OPT, or null when its records do not parse or
 * it has more than one OPT (RFC 6891 §6.1.1).
 */
function readEdnsSize(bytes: Uint8Array, start: number): number | undefined | null {
  const records =
    u16(bytes, Header.Answers) + u16(bytes, Header.Authorities) + u16(bytes, Header.Additionals);
  let size: number | undefined;
  let at = start;
  for (let i = 0; i < records; i++) {
    const name = readName(bytes, at);
    if (!name || name.end + RECORD_FIXED > bytes.byteLength) return null;
    const fixed = name.end;
    const next = fixed + RECORD_FIXED + u16(bytes, fixed + RECORD_RDLENGTH);
    if (next > bytes.byteLength) return null;
    if (u16(bytes, fixed) === TYPE_OPT) {
      if (size !== undefined) return null;
      size = u16(bytes, fixed + RECORD_CLASS);
    }
    at = next;
  }
  return size;
}

function writeHeader(
  id: number,
  flags: number,
  questions: number,
  additionals: number,
  length: number,
): Uint8Array {
  const bytes = new Uint8Array(length);
  setU16(bytes, Header.Id, id);
  setU16(bytes, Header.Flags, flags);
  setU16(bytes, Header.Questions, questions);
  setU16(bytes, Header.Additionals, additionals);
  return bytes;
}

/** An OPT record advertising the forwarder's own payload size, at `at`. */
function writeOpt(bytes: Uint8Array, at: number): void {
  // Empty owner name, then TYPE, CLASS (the payload size), TTL and RDLENGTH.
  setU16(bytes, at + 1, TYPE_OPT);
  setU16(bytes, at + 3, DNS_UDP_MAX);
}

/** Response flags for a reply to a query with `flags`: its opcode and RD, then RA and `rcode`. */
function replyFlags(flags: number, rcode: DnsRcode): number {
  const kept = flags & ((OPCODE_MASK << OPCODE_SHIFT) | HeaderFlag.RecursionDesired);
  return HeaderFlag.Response | kept | HeaderFlag.RecursionAvailable | rcode;
}

/** A reply that is only a header: for a query whose question could not be read. */
function headerReply(bytes: Uint8Array, rcode: DnsRcode): Uint8Array {
  const flags = replyFlags(u16(bytes, Header.Flags), rcode);
  return writeHeader(u16(bytes, Header.Id), flags, 0, 0, DNS_HEADER_BYTES);
}

/**
 * Read a query that arrived over UDP (`udp`) or TCP. A message too short for a header, or one
 * that is itself a response, gets no reply. One the forwarder does not serve gets FORMERR or
 * NOTIMP.
 */
export function readQuery(bytes: Uint8Array, udp: boolean): QueryReading | undefined {
  if (bytes.byteLength < DNS_HEADER_BYTES) return undefined;
  const flags = u16(bytes, Header.Flags);
  if (flags & HeaderFlag.Response) return undefined;
  if (((flags >> OPCODE_SHIFT) & OPCODE_MASK) !== OPCODE_QUERY)
    return { reply: headerReply(bytes, DnsRcode.NotImp) };
  const read = readQuestion(bytes);
  if (!read) return { reply: headerReply(bytes, DnsRcode.FormErr) };
  const size = readEdnsSize(bytes, read.end);
  if (size === null) return { reply: headerReply(bytes, DnsRcode.FormErr) };
  const edns = size !== undefined;
  const udpLimit = edns ? Math.min(Math.max(size, DNS_UDP_CLASSIC), DNS_UDP_MAX) : DNS_UDP_CLASSIC;
  const id = u16(bytes, Header.Id);
  const query: DnsQuery = { id, flags, question: read.question, edns, udpLimit };
  if (udp && bytes.byteLength > udpLimit) return { reply: errorReply(query, DnsRcode.FormErr) };
  const type = u16(read.question.bytes, read.question.bytes.byteLength - QUESTION_FIXED);
  const qclass = u16(read.question.bytes, read.question.bytes.byteLength - RECORD_CLASS);
  if (qclass !== CLASS_IN || type === TYPE_OPT)
    return { reply: errorReply(query, DnsRcode.NotImp) };
  return { query };
}

/** A response's ID and question, if it is a response with exactly one readable question. */
export function readResponse(
  bytes: Uint8Array,
): { readonly id: number; readonly question: DnsQuestion } | undefined {
  if (bytes.byteLength < DNS_HEADER_BYTES || bytes.byteLength > DNS_MESSAGE_MAX) return undefined;
  if (!(u16(bytes, Header.Flags) & HeaderFlag.Response)) return undefined;
  const read = readQuestion(bytes);
  return read && { id: u16(bytes, Header.Id), question: read.question };
}

/** A reply with `rcode` that repeats the query's question, and an OPT if the query had one. */
export function errorReply(query: DnsQuery, rcode: DnsRcode): Uint8Array {
  return questionReply(query, replyFlags(query.flags, rcode));
}

function questionReply(query: DnsQuery, flags: number): Uint8Array {
  const question = query.question.bytes;
  const opt = query.edns ? OPT_RECORD_BYTES : 0;
  const length = DNS_HEADER_BYTES + question.byteLength + opt;
  const bytes = writeHeader(query.id, flags, 1, opt ? 1 : 0, length);
  bytes.set(question, DNS_HEADER_BYTES);
  if (opt) writeOpt(bytes, DNS_HEADER_BYTES + question.byteLength);
  return bytes;
}

/**
 * The UDP reply to `query` for a `response` larger than its limit: the header with TC set, the
 * question and an OPT if the query had one (RFC 2181 §9), so the client retries over TCP.
 */
export function truncatedReply(query: DnsQuery, response: Uint8Array): Uint8Array {
  return questionReply(query, u16(response, Header.Flags) | HeaderFlag.Truncated);
}

/**
 * A standard query with RD set for `name` (without a trailing dot) and `type`, as musl's
 * `res_mkquery` writes it, or undefined when `name` has an empty or over-long label or does not
 * fit a name's 255 bytes.
 */
export function nameQuery(name: string, type: DnsType): Uint8Array | undefined {
  const labels = Array.from(name.split(DOT), (label) => encoder.encode(label));
  let length = 1;
  for (const label of labels) {
    if (label.byteLength === 0 || label.byteLength > LABEL_MAX) return undefined;
    length += 1 + label.byteLength;
  }
  if (length > NAME_MAX) return undefined;
  const bytes = writeHeader(
    0,
    HeaderFlag.RecursionDesired,
    1,
    0,
    DNS_HEADER_BYTES + length + QUESTION_FIXED,
  );
  let at = DNS_HEADER_BYTES;
  for (const label of labels) {
    bytes[at] = label.byteLength;
    bytes.set(label, at + 1);
    at += 1 + label.byteLength;
  }
  // `at` is the root label's zero byte; QTYPE and QCLASS follow it.
  setU16(bytes, at + 1, type);
  setU16(bytes, at + 1 + RECORD_CLASS, CLASS_IN);
  return bytes;
}

/** A response's header RCODE. */
export function responseRcode(response: Uint8Array): number {
  return u16(response, Header.Flags) & RCODE_MASK;
}

/** One Answer-section record as musl's `__dns_parse` hands it to its callback. */
export interface ParsedRecord {
  /** The low byte of TYPE: musl passes `p[1]`. */
  readonly type: number;
  readonly data: Uint8Array;
}

/** Bytes a question needs after its name, and an answer record after its name, in musl's checks. */
const PARSE_QUESTION_TAIL = 6;
const PARSE_RECORD_TAIL = 12;
/** Bytes after a name's last byte: the root label or the second byte of a pointer. */
const PARSE_QUESTION_SKIP = 5;
const LABEL_BYTE_MAX = 127;
const TYPE_LOW = 1;
const RDLENGTH_HIGH = 8;
const RDLENGTH_LOW = 9;
const BYTE_BITS = 8;

/** musl's name skip: past every byte from 1 to 127, stopping at a root or pointer byte. */
function skipParsedName(response: Uint8Array, from: number): number {
  let at = from;
  while (at < response.byteLength && (response[at]! - 1) >>> 0 < LABEL_BYTE_MAX) at++;
  return at;
}

/**
 * Each Answer-section record of `response` in order, read exactly as musl 1.2.6's `__dns_parse`
 * (src/network/dns_parse.c) reads them for `getaddrinfo`: owner names and classes are not checked,
 * and reading stops where musl's would return -1. A reply with a nonzero RCODE has none.
 */
export function* parsedAnswers(response: Uint8Array): Generator<ParsedRecord, void, undefined> {
  const length = response.byteLength;
  if (length < DNS_HEADER_BYTES || responseRcode(response) !== DnsRcode.NoError) return;
  let at = DNS_HEADER_BYTES;
  for (let questions = u16(response, Header.Questions); questions > 0; questions--) {
    at = skipParsedName(response, at);
    if (at > length - PARSE_QUESTION_TAIL) return;
    at += PARSE_QUESTION_SKIP + (response[at] === 0 ? 0 : 1);
  }
  for (let answers = u16(response, Header.Answers); answers > 0; answers--) {
    at = skipParsedName(response, at);
    if (at > length - PARSE_RECORD_TAIL) return;
    at += response[at] === 0 ? 1 : 2;
    const rdlength = (response[at + RDLENGTH_HIGH]! << BYTE_BITS) | response[at + RDLENGTH_LOW]!;
    if (rdlength + RECORD_FIXED > length - at) return;
    const data = at + RECORD_FIXED;
    yield { type: response[at + TYPE_LOW]!, data: response.subarray(data, data + rdlength) };
    at = data + rdlength;
  }
}

/** A copy of `message` carrying transaction ID `id`. */
export function withId(message: Uint8Array, id: number): Uint8Array {
  const copy = message.slice();
  setU16(copy, Header.Id, id);
  return copy;
}

/** The addresses a response gives its question's name, for the kernel's name hints. */
export interface NamedAnswers {
  /** The question name: lowercase, dotted, without the root's trailing dot. */
  readonly name: string;
  readonly answers: readonly AddressAnswer[];
}

/** One Answer-section record, as far as a CNAME chain and its addresses need it. */
interface AnswerRecord {
  /** Canonical owner name. */
  readonly owner: string;
  readonly type: number;
  readonly qclass: number;
  readonly ttl: number;
  /** A CNAME's canonical target. */
  readonly target?: string;
  /** An A or AAAA record's address. */
  readonly address?: string;
}

const nameKey = (canonical: readonly number[]): string => String.fromCharCode(...canonical);

/** The dotted hostname of a canonical name, or undefined if a relay grant could not name it. */
function hostName(canonical: readonly number[]): string | undefined {
  const labels: string[] = [];
  for (let at = 0; canonical[at]! > 0; at += canonical[at]! + 1)
    labels.push(String.fromCharCode(...canonical.slice(at + 1, at + 1 + canonical[at]!)));
  const name = labels.join(".");
  if (labels.length === 0 || NUMERIC_NAME.test(name)) return undefined;
  return labels.every((label) => HOST_LABEL.test(label)) ? name : undefined;
}

function addressText(bytes: Uint8Array, type: number): string | undefined {
  if (type === TYPE_A && bytes.byteLength === IPV4_BYTES) return bytes.join(".");
  if (type === TYPE_AAAA && bytes.byteLength === IPV6_BYTES) return formatIpv6Bytes(bytes);
  return undefined;
}

/** One record at `at` and where the next starts; undefined if it does not parse. */
function readRecord(
  bytes: Uint8Array,
  at: number,
): { readonly record: AnswerRecord; readonly next: number } | undefined {
  const owner = readName(bytes, at);
  if (!owner || owner.end + RECORD_FIXED > bytes.byteLength) return undefined;
  const fixed = owner.end;
  const data = fixed + RECORD_FIXED;
  const next = data + u16(bytes, fixed + RECORD_RDLENGTH);
  if (next > bytes.byteLength) return undefined;
  const type = u16(bytes, fixed);
  const ttl = u32(bytes, fixed + RECORD_TTL);
  const record = {
    owner: nameKey(owner.canonical),
    type,
    qclass: u16(bytes, fixed + RECORD_CLASS),
    ttl: ttl > TTL_MAX ? 0 : ttl,
  };
  if (type === TYPE_CNAME) {
    const target = readName(bytes, data);
    if (!target || target.end > next) return undefined;
    return { record: { ...record, target: nameKey(target.canonical) }, next };
  }
  if (type !== TYPE_A && type !== TYPE_AAAA) return { record, next };
  const address = addressText(bytes.subarray(data, next), type);
  return address === undefined ? undefined : { record: { ...record, address }, next };
}

function readAnswerRecords(bytes: Uint8Array, start: number): AnswerRecord[] | undefined {
  const records: AnswerRecord[] = [];
  let at = start;
  for (let i = u16(bytes, Header.Answers); i > 0; i--) {
    const read = readRecord(bytes, at);
    if (!read) return undefined;
    records.push(read.record);
    at = read.next;
  }
  return records;
}

/**
 * The CNAME chain from `question`: each name on it owns at most one CNAME, of class IN, to a name
 * not yet on it, for at most `MAX_CHAIN` hops. Returns the name it ends at and the shortest TTL
 * along it, or undefined for any other shape.
 */
function followChain(
  question: string,
  records: readonly AnswerRecord[],
): { readonly end: string; readonly ttl: number } | undefined {
  const visited = new Set([question]);
  let name = question;
  let ttl = TTL_MAX;
  for (;;) {
    const links = records.filter((record) => record.type === TYPE_CNAME && record.owner === name);
    const link = links[0];
    if (!link) return { end: name, ttl };
    const target = link.target!;
    const valid =
      links.length === 1 &&
      link.qclass === CLASS_IN &&
      !visited.has(target) &&
      visited.size <= MAX_CHAIN;
    if (!valid) return undefined;
    visited.add(target);
    ttl = Math.min(ttl, link.ttl);
    name = target;
  }
}

/**
 * The A or AAAA answers a complete NOERROR response gives its question's name: the records of the
 * question's type and class IN owned by the end of its validated CNAME chain, each with the
 * shortest TTL along that path. Undefined for a truncated response (RFC 2181 §9: its RRsets may be
 * partial, and the client retries), another question type, a name no relay grant can hold, an
 * invalid chain or a record that does not parse.
 */
export function readAddressAnswers(bytes: Uint8Array): NamedAnswers | undefined {
  if (!readResponse(bytes)) return undefined;
  const flags = u16(bytes, Header.Flags);
  if ((flags & HeaderFlag.Truncated) !== 0 || (flags & RCODE_MASK) !== DnsRcode.NoError)
    return undefined;
  const question = readName(bytes, DNS_HEADER_BYTES)!;
  const type = u16(bytes, question.end);
  if (type !== TYPE_A && type !== TYPE_AAAA) return undefined;
  if (u16(bytes, question.end + RECORD_CLASS) !== CLASS_IN) return undefined;
  const name = hostName(question.canonical);
  if (!name) return undefined;
  const records = readAnswerRecords(bytes, question.end + QUESTION_FIXED);
  if (!records) return undefined;
  const chain = followChain(nameKey(question.canonical), records);
  if (!chain) return undefined;
  const answers = records
    .filter((record) => record.owner === chain.end && record.type === type)
    .filter((record) => record.qclass === CLASS_IN)
    .map((record) => ({ address: record.address!, ttlSeconds: Math.min(chain.ttl, record.ttl) }));
  return { name, answers };
}
