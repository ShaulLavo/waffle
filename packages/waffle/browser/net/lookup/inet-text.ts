// IP address text as a guest's libc reads and prints it: ports of musl 1.2.6's `inet_aton`,
// `inet_pton` and `inet_ntop` (src/network/inet_aton.c, inet_pton.c, inet_ntop.c) as vendored by
// the pinned wasi-libc. Name lookup uses them so a literal parses, and an answer prints, the way
// it does inside a guest. The port works on code units; the C code's bytes are the UTF-8 of the
// same text, and every byte outside ASCII fails these parsers either way.

import { IPV4_BYTES, IPV6_BYTES } from "../net-constants.js";

const IPV6_WORDS = 8;
const BYTE_MAX = 0xff;
/** `ULONG_MAX` on wasm32, where `strtoul` saturates. */
const ULONG_MAX = 0xffff_ffff;
const DOT = ".";
const COLON = 0x3a;
const DOT_CODE = 0x2e;
const DIGIT_0 = 0x30;
const LOWER_A = 0x61;
const CASE_BIT = 0x20;
const DECIMAL = 10;
const HEX = 16;
const OCTAL = 8;
const IPV4_DIGITS_MAX = 3;
const HEX_DIGITS_MAX = 4;
const LAST_WORD = 7;
const MAPPED_WORDS = 6;
const MAPPED_PREFIX_BYTES = 10;
/** `inet_ntop` prints `::` only for a run of at least four characters (`:0:0`). */
const ZERO_RUN_MIN = 4;
/** The length a run must pass to be chosen at all. */
const ZERO_RUN_START = 2;
/** Masks and shifts of `inet_aton`'s fall-through `switch`, by part index. */
const SPREAD_MASKS = [0xff_ffff, 0xffff, BYTE_MAX] as const;
const SPREAD_SHIFTS = [24, 16, 8] as const;

/** One part `strtoul(s, &z, 0)` reads after `inet_aton` checked that it starts with a digit. */
const IPV4_PART = /^(?:0x[\da-f]+|0[0-7]*|[1-9]\d*)$/i;

function atonPart(text: string): number | undefined {
  if (!IPV4_PART.test(text)) return undefined;
  const hex = /^0x/i.test(text);
  const digits = hex ? text.slice(2) : text;
  let radix = DECIMAL;
  if (hex) radix = HEX;
  else if (text.startsWith("0")) radix = OCTAL;
  return Math.min(Number.parseInt(digits, radix), ULONG_MAX);
}

/**
 * `inet_aton`: one to four parts in decimal, octal (leading 0) or hex (leading 0x), the last
 * filling the remaining bytes, so `127.1` is 127.0.0.1. A part past `ULONG_MAX` saturates, as
 * wasm32's `strtoul` does.
 */
export function inetAton(text: string): Uint8Array | undefined {
  const parts = text.split(DOT).map(atonPart);
  if (parts.length > IPV4_BYTES || parts.some((part) => part === undefined)) return undefined;
  const values = parts as number[];
  // musl's fall-through `switch (i)`: the last part spreads over the bytes after it.
  for (let i = values.length - 1; i < IPV4_BYTES - 1; i++) {
    values.push(values[i]! & SPREAD_MASKS[i]!);
    values[i] = values[i]! >>> SPREAD_SHIFTS[i]!;
  }
  if (values.some((value) => value > BYTE_MAX)) return undefined;
  return Uint8Array.from(values);
}

function code(text: string, at: number): number {
  return at < text.length ? text.charCodeAt(at) : 0;
}

function isDigit(unit: number): boolean {
  return unit >= DIGIT_0 && unit < DIGIT_0 + DECIMAL;
}

function hexValue(unit: number): number {
  if (isDigit(unit)) return unit - DIGIT_0;
  const lower = unit | CASE_BIT;
  if (lower >= LOWER_A && lower < LOWER_A + 6) return lower - LOWER_A + DECIMAL;
  return -1;
}

/** `inet_pton(AF_INET)`: exactly four decimal parts of up to three digits, no leading zeros. */
function inetPton4(text: string): Uint8Array | undefined {
  const out = new Uint8Array(IPV4_BYTES);
  let at = 0;
  for (let i = 0; i < IPV4_BYTES; i++) {
    let value = 0;
    let digits = 0;
    while (digits < IPV4_DIGITS_MAX && isDigit(code(text, at + digits)))
      value = DECIMAL * value + code(text, at + digits++) - DIGIT_0;
    const leadingZero = digits > 1 && code(text, at) === DIGIT_0;
    if (digits === 0 || leadingZero || value > BYTE_MAX) return undefined;
    out[i] = value;
    const next = code(text, at + digits);
    if (next === 0 && i === IPV4_BYTES - 1) return out;
    if (next !== DOT_CODE) return undefined;
    at += digits + 1;
  }
  return undefined;
}

/** The words `inet_pton(AF_INET6)` reads and where an embedded IPv4 tail starts, if any. */
interface Ipv6Words {
  readonly words: number[];
  /** Index of the last word read. */
  readonly last: number;
  /** Index of the `::` word, or -1. */
  readonly gap: number;
  readonly ipv4At: number | undefined;
}

/** Up to four hex digits at `at`: their value and how many there were. */
function hexGroup(text: string, at: number): { readonly value: number; readonly digits: number } {
  let value = 0;
  let digits = 0;
  for (; digits < HEX_DIGITS_MAX && hexValue(code(text, at + digits)) >= 0; digits++)
    value = HEX * value + hexValue(code(text, at + digits));
  return { value, digits };
}

/** What follows word `i` in musl's loop. */
const GroupEnd = { Done: 0, Next: 1, Ipv4: 2, Fail: 3 } as const;
type GroupEnd = (typeof GroupEnd)[keyof typeof GroupEnd];

function afterGroup(next: number, i: number, gap: number): GroupEnd {
  if (next === 0 && (gap >= 0 || i === LAST_WORD)) return GroupEnd.Done;
  if (i === LAST_WORD) return GroupEnd.Fail;
  if (next === COLON) return GroupEnd.Next;
  if (next !== DOT_CODE || (i < MAPPED_WORDS && gap < 0)) return GroupEnd.Fail;
  return GroupEnd.Ipv4;
}

/** musl's word loop for `inet_pton(AF_INET6)`. Words not yet read stay 0. */
function ipv6Words(text: string): Ipv6Words | undefined {
  const words: number[] = Array.from({ length: IPV6_WORDS }, () => 0);
  let at = 0;
  let gap = -1;
  if (code(text, at) === COLON && code(text, ++at) !== COLON) return undefined;
  for (let i = 0; ; i++) {
    if (code(text, at) === COLON && gap < 0) {
      gap = i;
      if (code(text, ++at) === 0) return { words, last: i, gap, ipv4At: undefined };
      if (i === LAST_WORD) return undefined;
      continue;
    }
    const { value, digits } = hexGroup(text, at);
    if (digits === 0) return undefined;
    words[i] = value;
    const end = afterGroup(code(text, at + digits), i, gap);
    if (end === GroupEnd.Fail) return undefined;
    if (end === GroupEnd.Done) return { words, last: i, gap, ipv4At: undefined };
    // The IPv4 tail fills the word after this one too.
    if (end === GroupEnd.Ipv4) return { words, last: i + 1, gap, ipv4At: at };
    at += digits + 1;
  }
}

/** `inet_pton(AF_INET6)`, including its embedded dotted IPv4 tail. */
export function inetPton6(text: string): Uint8Array | undefined {
  const read = ipv6Words(text);
  if (!read) return undefined;
  const { words, last, gap } = read;
  if (gap >= 0) {
    const moved = words.slice(gap, last + 1);
    words.fill(0, gap, gap + LAST_WORD - last);
    for (let i = 0; i < moved.length; i++) words[gap + LAST_WORD - last + i] = moved[i]!;
  }
  const out = new Uint8Array(IPV6_BYTES);
  words.forEach((word, i) => {
    out[i * 2] = word >> 8;
    out[i * 2 + 1] = word & BYTE_MAX;
  });
  if (read.ipv4At === undefined) return out;
  const ipv4 = inetPton4(text.slice(read.ipv4At));
  if (!ipv4) return undefined;
  out.set(ipv4, IPV6_BYTES - IPV4_BYTES);
  return out;
}

/** True for `::ffff:0:0/96`, which `inet_ntop` prints with a dotted IPv4 tail. */
function isMappedBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < MAPPED_PREFIX_BYTES; i++) if (bytes[i] !== 0) return false;
  return bytes[MAPPED_PREFIX_BYTES] === BYTE_MAX && bytes[MAPPED_PREFIX_BYTES + 1] === BYTE_MAX;
}

/** The `::ffff:a.b.c.d` address of an IPv4 address. */
export function mappedIpv6(ipv4: Uint8Array): Uint8Array {
  const out = new Uint8Array(IPV6_BYTES);
  out[MAPPED_PREFIX_BYTES] = BYTE_MAX;
  out[MAPPED_PREFIX_BYTES + 1] = BYTE_MAX;
  out.set(ipv4, IPV6_BYTES - IPV4_BYTES);
  return out;
}

function zeroSpan(text: string, from: number): number {
  let at = from;
  while (text[at] === ":" || text[at] === "0") at++;
  return at - from;
}

/** `inet_ntop`: dotted IPv4, or IPv6 with musl's choice of the zero run to print as `::`. */
export function inetNtop(bytes: Uint8Array): string {
  if (bytes.byteLength === IPV4_BYTES) return bytes.join(DOT);
  const word = (i: number) => ((bytes[i * 2]! << 8) | bytes[i * 2 + 1]!).toString(HEX);
  const mapped = isMappedBytes(bytes);
  const words = Array.from({ length: mapped ? MAPPED_WORDS : IPV6_WORDS }, (_, i) => word(i));
  const tail = mapped ? [bytes.subarray(IPV6_BYTES - IPV4_BYTES).join(DOT)] : [];
  const text = words.concat(tail).join(":");
  // Replace the longest /(^0|:)[:0]{2,}/ with "::"; a run at the start needs one more character
  // to lose to a later one, since it has no leading colon.
  let best = 0;
  let max = ZERO_RUN_START;
  for (let i = 0; i < text.length; i++) {
    if (i > 0 && text[i] !== ":") continue;
    const span = zeroSpan(text, i);
    if (span <= max + (best === 0 ? 1 : 0)) continue;
    best = i;
    max = span;
  }
  if (max < ZERO_RUN_MIN) return text;
  return `${text.slice(0, best)}::${text.slice(best + max)}`;
}
