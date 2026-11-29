import { utf8ByteLength } from "./utf8-size.js";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const loneSurrogate = /\p{Surrogate}/u;
const unsupportedSurrogate = /[\uD800-\uDC7F\uDD00-\uDFFF]/u;

export function snapshotPathBytes(bytes: Uint8Array): Uint8Array {
  // Decode and scan the same fixed snapshot when guest memory can be shared or resized.
  const buffer = bytes.buffer;
  if (buffer instanceof ArrayBuffer && !("resizable" in buffer && buffer.resizable)) return bytes;
  return new Uint8Array(bytes);
}

function continuation(byte: number | undefined): byte is number {
  return byte !== undefined && byte >= 0x80 && byte <= 0xbf;
}

function sequenceWidth(bytes: Uint8Array, at: number, first: number): number {
  if (first < 0x80) return 1;
  if (first < 0xc2 || first > 0xf4) return 0;
  const second = bytes[at + 1];
  if (!continuation(second)) return 0;
  if (first < 0xe0) return 2;
  if (first === 0xe0 && second < 0xa0) return 0;
  if (first === 0xed && second >= 0xa0) return 0;
  if (!continuation(bytes[at + 2])) return 0;
  if (first < 0xf0) return 3;
  if (first === 0xf0 && second < 0x90) return 0;
  if (first === 0xf4 && second >= 0x90) return 0;
  return continuation(bytes[at + 3]) ? 4 : 0;
}

function decodeMixed(bytes: Uint8Array): string {
  let result = "";
  for (let at = 0; at < bytes.length;) {
    const first = bytes[at]!;
    const width = sequenceWidth(bytes, at, first);
    if (width === 0) {
      result += String.fromCharCode(0xdc00 + first);
      at++;
      continue;
    }
    let point = width === 1 ? first : first & (0x7f >> width);
    for (let offset = 1; offset < width; offset++)
      point = (point << 6) | (bytes[at + offset]! & 0x3f);
    result += String.fromCodePoint(point);
    at += width;
  }
  return result;
}

/** Decode Unicode scalars normally and escape each invalid byte as U+DC80..U+DCFF. */
export function decodePathBytes(bytes: Uint8Array): string {
  const input = snapshotPathBytes(bytes);
  try {
    return utf8.decode(input);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return decodeMixed(input);
  }
}

function encodedWidth(point: number): number {
  if (point < 0x80 || (point >= 0xdc80 && point <= 0xdcff)) return 1;
  if (point < 0x800) return 2;
  return point < 0x10000 ? 3 : 4;
}

export function pathByteLength(path: string): number {
  let bytes = 0;
  for (let at = 0; at < path.length; at++) {
    const point = path.codePointAt(at)!;
    bytes += encodedWidth(point);
    if (point >= 0x10000) at++;
  }
  return bytes;
}

/** Write a canonical string's byte prefix, including partial UTF-8 sequences on truncation. */
export function writePathBytes(path: string, output: Uint8Array): number {
  let written = 0;
  for (let at = 0; at < path.length && written < output.length; at++) {
    const point = path.codePointAt(at)!;
    const width = encodedWidth(point);
    if (width === 1) {
      output[written++] = point & 0xff;
      continue;
    }
    const shift = (width - 1) * 6;
    output[written++] = ((0xff << (8 - width)) & 0xff) | (point >> shift);
    for (let bits = shift - 6; bits >= 0 && written < output.length; bits -= 6)
      output[written++] = 0x80 | ((point >> bits) & 0x3f);
    if (width === 4) at++;
  }
  return written;
}

export function encodePathBytes(path: string): Uint8Array<ArrayBuffer> {
  const output = new Uint8Array(pathByteLength(path));
  writePathBytes(path, output);
  return output;
}

/** Escapes that together spell valid UTF-8 are alternate spellings of that Unicode scalar. */
export function isCanonicalPath(path: string): boolean {
  if (!loneSurrogate.test(path)) return true;
  if (unsupportedSurrogate.test(path)) return false;
  return decodePathBytes(encodePathBytes(path)) === path;
}

export function hasLoneSurrogate(text: string): boolean {
  return loneSurrogate.test(text);
}

/** Lossless WTF-8 byte length of any JS string (lone surrogates take 3 bytes, pairs take 4). */
export { utf8ByteLength as wtf8ByteLength } from "./utf8-size.js";

function surrogatePairCodePointAt(text: string, index: number, unit: number): number {
  if (unit < 0xd800 || unit > 0xdbff) return -1;
  const next = text.charCodeAt(index + 1);
  if (!(next >= 0xdc00 && next <= 0xdfff)) return -1;
  return 0x10000 + ((unit - 0xd800) << 10) + (next - 0xdc00);
}

/** Lossless WTF-8 encoding of any JS string, preserving unpaired surrogates as 3-byte sequences. */
function encodeWtf8(text: string): Uint8Array<ArrayBuffer> {
  const output = new Uint8Array(utf8ByteLength(text));
  let at = 0;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit < 0x80) {
      output[at++] = unit;
      continue;
    }
    if (unit < 0x800) {
      output[at++] = 0xc0 | (unit >> 6);
      output[at++] = 0x80 | (unit & 0x3f);
      continue;
    }
    const point = surrogatePairCodePointAt(text, index, unit);
    if (point >= 0) {
      output[at++] = 0xf0 | (point >> 18);
      output[at++] = 0x80 | ((point >> 12) & 0x3f);
      output[at++] = 0x80 | ((point >> 6) & 0x3f);
      output[at++] = 0x80 | (point & 0x3f);
      index++;
      continue;
    }
    output[at++] = 0xe0 | (unit >> 12);
    output[at++] = 0x80 | ((unit >> 6) & 0x3f);
    output[at++] = 0x80 | (unit & 0x3f);
  }
  return output;
}

/** Injectively project a legacy JS string into the canonical raw-byte namespace via WTF-8. */
export function projectLegacyPath(text: string): string {
  if (!loneSurrogate.test(text)) return text;
  return decodePathBytes(encodeWtf8(text));
}

function isWtf8SurrogateEscapeAt(path: string, at: number): boolean {
  if (at + 2 >= path.length) return false;
  const second = path.charCodeAt(at + 1);
  if (second < 0xdca0 || second > 0xdcbf) return false;
  const third = path.charCodeAt(at + 2);
  return third >= 0xdc80 && third <= 0xdcbf;
}

/**
 * Logical UTF-16 pathname units under a WTF-8 view of canonical bytes.
 * A migrated legacy surrogate (3 escapes ED A0..BF 80..BF) counts as 1 logical unit.
 */
export function pathLogicalUnits(path: string): number {
  let units = 0;
  for (let at = 0; at < path.length; at++) {
    const unit = path.charCodeAt(at);
    if (surrogatePairCodePointAt(path, at, unit) >= 0) {
      units += 2;
      at++;
      continue;
    }
    if (unit === 0xdced && isWtf8SurrogateEscapeAt(path, at)) at += 2;
    units++;
  }
  return units;
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64_DECODE = new Int8Array(128).fill(-1);
for (let index = 0; index < B64_ALPHABET.length; index++) {
  B64_DECODE[B64_ALPHABET.charCodeAt(index)] = index;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let result = "";
  let index = 0;
  const full = bytes.length - (bytes.length % 3);
  while (index < full) {
    const triple = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    result +=
      B64_ALPHABET[(triple >> 18) & 63]! +
      B64_ALPHABET[(triple >> 12) & 63]! +
      B64_ALPHABET[(triple >> 6) & 63]! +
      B64_ALPHABET[triple & 63]!;
    index += 3;
  }
  const rem = bytes.length - full;
  if (rem === 1) {
    const byte = bytes[full]!;
    result += B64_ALPHABET[(byte >> 2) & 63]! + B64_ALPHABET[(byte << 4) & 63]!;
  } else if (rem === 2) {
    const pair = (bytes[full]! << 8) | bytes[full + 1]!;
    result +=
      B64_ALPHABET[(pair >> 10) & 63]! +
      B64_ALPHABET[(pair >> 4) & 63]! +
      B64_ALPHABET[(pair << 2) & 63]!;
  }
  return result;
}

function decodeBase64Digit(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return code < 128 ? B64_DECODE[code]! : -1;
}

/** Strict canonical unpadded base64url decoder. Rejects padding, whitespace, and non-zero trailing bits. */
export function decodeBase64Url(text: string): Uint8Array<ArrayBuffer> | undefined {
  const rem = text.length & 3;
  if (rem === 1) return undefined;
  const fullGroups = text.length >>> 2;
  const extraBytes = rem === 0 ? 0 : rem - 1;
  const output = new Uint8Array(fullGroups * 3 + extraBytes);
  let out = 0;
  for (let at = 0; at < fullGroups * 4; at += 4) {
    const a = decodeBase64Digit(text, at);
    const b = decodeBase64Digit(text, at + 1);
    const c = decodeBase64Digit(text, at + 2);
    const d = decodeBase64Digit(text, at + 3);
    if ((a | b | c | d) < 0) return undefined;
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    output[out++] = (triple >> 16) & 0xff;
    output[out++] = (triple >> 8) & 0xff;
    output[out++] = triple & 0xff;
  }
  if (rem === 2) {
    const a = decodeBase64Digit(text, fullGroups * 4);
    const b = decodeBase64Digit(text, fullGroups * 4 + 1);
    if ((a | b) < 0 || (b & 0x0f) !== 0) return undefined;
    output[out] = (a << 2) | (b >> 4);
  } else if (rem === 3) {
    const a = decodeBase64Digit(text, fullGroups * 4);
    const b = decodeBase64Digit(text, fullGroups * 4 + 1);
    const c = decodeBase64Digit(text, fullGroups * 4 + 2);
    if ((a | b | c) < 0 || (c & 0x03) !== 0) return undefined;
    output[out++] = (a << 2) | (b >> 4);
    output[out] = ((b & 0x0f) << 4) | (c >> 2);
  }
  return output;
}

export function encodePathBase64Url(path: string): string {
  return encodeBase64Url(encodePathBytes(path));
}

export function decodePathBase64Url(text: string): string | undefined {
  const bytes = decodeBase64Url(text);
  return bytes === undefined ? undefined : decodePathBytes(bytes);
}
