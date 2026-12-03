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
