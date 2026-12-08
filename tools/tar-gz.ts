import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export interface TarEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly mode: number;
  readonly linkname?: string;
}

export interface ParsedTarArchive {
  readonly files: Map<string, Buffer>;
  readonly symlinks: Map<string, string>;
  readonly directories: Set<string>;
}

const TAR_BLOCK_SIZE = 512;
const TAR_NAME_LIMIT = 100;
const TAR_SIZE_START = 124;
const TAR_SIZE_END = 136;
const TAR_CHECKSUM_START = 148;
const TAR_CHECKSUM_END = 156;
const TAR_TYPEFLAG_OFFSET = 156;
const TAR_LINKNAME_START = 157;
const TAR_LINKNAME_END = 257;
const TAR_PREFIX_START = 345;
const TAR_PREFIX_END = 500;
const TAR_EOF_BLOCKS_SIZE = 1024;
const GZIP_OS_UNIX = 3;
const STRICT_OCTAL_SIZE_FIELD = /^ *[0-7]+[ \0]*$/;

const TAR_TYPE = {
  REGULAR: "0",
  REGULAR_LEGACY: "\0",
  SYMLINK: "2",
  DIRECTORY: "5",
  PAX: "x",
  GNU_LONGNAME: "L",
} as const;

interface PaxFields {
  readonly path?: string;
  readonly linkpath?: string;
}

interface WalkedTarRecord {
  readonly fullPath: string;
  readonly typeflag: string;
  readonly size: number;
  readonly linkTarget: string;
  readonly payload: Buffer;
}

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function lexCompare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const digits = value.toString(8).padStart(length - 1, "0");
  assert.ok(digits.length <= length - 1, `Tar field overflow: ${value}`);
  buffer.write(`${digits}\0`, offset, length, "ascii");
}

function tarHeader(
  name: string,
  size: number,
  mode: number,
  typeflag: string,
  linkname = "",
): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE);
  const nameBytes = Buffer.from(name, "utf8");
  assert.ok(nameBytes.length <= TAR_NAME_LIMIT, `Tar header name exceeds 100 bytes: ${name}`);
  nameBytes.copy(header, 0);
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, TAR_CHECKSUM_START, TAR_CHECKSUM_END);
  header.write(typeflag, TAR_TYPEFLAG_OFFSET, 1, "ascii");
  if (linkname.length > 0) {
    const linkBytes = Buffer.from(linkname, "utf8");
    assert.ok(linkBytes.length <= TAR_NAME_LIMIT, `Tar header linkname exceeds 100 bytes: ${linkname}`);
    linkBytes.copy(header, 157);
  }
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) checksum += header[i] ?? 0;
  const sum = checksum.toString(8).padStart(6, "0");
  header.write(`${sum}\0 `, TAR_CHECKSUM_START, 8, "ascii");
  return header;
}

function paxRecord(key: string, value: string): Buffer {
  const payload = ` ${key}=${value}\n`;
  let total = Buffer.byteLength(payload) + 1;
  while (String(total).length + Buffer.byteLength(payload) !== total) {
    total = String(total).length + Buffer.byteLength(payload);
  }
  return Buffer.from(`${total}${payload}`, "utf8");
}

function padTarBlock(bytes: Uint8Array): Buffer {
  const remainder = bytes.byteLength % TAR_BLOCK_SIZE;
  if (remainder === 0) return Buffer.from(bytes);
  return Buffer.concat([bytes, Buffer.alloc(TAR_BLOCK_SIZE - remainder)]);
}

function assertSafeArchiveEntryPath(
  entryPath: string,
  label: string,
  allowTrailingSlash = false,
): void {
  const normalized = allowTrailingSlash ? entryPath.replace(/\/+$/, "") : entryPath;
  assert.ok(
    normalized.length > 0 && !normalized.startsWith("/"),
    `${label}: unsafe path ${entryPath}`,
  );
  const segments = normalized.split("/");
  assert.ok(
    !segments.some((segment) => segment === ".." || segment === "." || segment === ""),
    `${label}: invalid path segment in ${entryPath}`,
  );
}

export function assertInternalRelativeSymlink(entryPath: string, linkname: string, label: string): void {
  assert.ok(
    linkname.length > 0 && !linkname.startsWith("/"),
    `${label}: unsafe symlink target '${linkname}' for ${entryPath}`,
  );
  const slash = entryPath.indexOf("/");
  assert.ok(slash > 0, `${label}: symlink outside root prefix: ${entryPath}`);
  const rootPrefix = entryPath.slice(0, slash);
  const resolvedTarget = posix.normalize(posix.join(posix.dirname(entryPath), linkname));
  assert.ok(
    resolvedTarget === rootPrefix || resolvedTarget.startsWith(`${rootPrefix}/`),
    `${label}: symlink '${linkname}' at ${entryPath} escapes ${rootPrefix}`,
  );
}

function encodeTarEntry(entry: TarEntry): Buffer[] {
  assertSafeArchiveEntryPath(entry.path, "Tar entry");
  const chunks: Buffer[] = [];
  const paxChunks: Buffer[] = [];
  const pathBytes = Buffer.from(entry.path, "utf8");
  let shortName = entry.path;
  if (pathBytes.length > TAR_NAME_LIMIT) {
    paxChunks.push(paxRecord("path", entry.path));
    shortName = `longpath/${sha256(pathBytes).slice(0, 32)}`;
  }
  let shortLink = entry.linkname ?? "";
  if (shortLink.length > 0) {
    assert.ok(!shortLink.startsWith("/"), `Unsafe absolute tar symlink target: ${shortLink}`);
    if (Buffer.byteLength(shortLink, "utf8") > TAR_NAME_LIMIT) {
      paxChunks.push(paxRecord("linkpath", shortLink));
      shortLink = `longlink/${sha256(shortLink).slice(0, 32)}`;
    }
  }
  if (paxChunks.length > 0) {
    const paxData = Buffer.concat(paxChunks);
    const paxName = `PaxHeader/${sha256(pathBytes).slice(0, 24)}`;
    chunks.push(tarHeader(paxName, paxData.length, 0o644, TAR_TYPE.PAX));
    chunks.push(padTarBlock(paxData));
  }
  if (entry.linkname !== undefined) {
    chunks.push(tarHeader(shortName, 0, entry.mode, TAR_TYPE.SYMLINK, shortLink));
    return chunks;
  }
  chunks.push(tarHeader(shortName, entry.bytes.byteLength, entry.mode, TAR_TYPE.REGULAR));
  if (entry.bytes.byteLength > 0) chunks.push(padTarBlock(entry.bytes));
  return chunks;
}

/** Deterministic POSIX tar+gzip bytes: sorted entries, zero mtime/uid/gid, fixed Unix OS byte. */
export function createDeterministicTarGz(entries: readonly TarEntry[]): Buffer {
  const sorted = entries.toSorted((a, b) => lexCompare(a.path, b.path));
  const seen = new Set<string>();
  const chunks: Buffer[] = [];
  for (const entry of sorted) {
    assert.ok(!seen.has(entry.path), `Duplicate tar entry: ${entry.path}`);
    seen.add(entry.path);
    chunks.push(...encodeTarEntry(entry));
  }
  chunks.push(Buffer.alloc(TAR_EOF_BLOCKS_SIZE));
  const gz = Buffer.from(gzipSync(Buffer.concat(chunks), { level: 6 }));
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[9] = GZIP_OS_UNIX;
  return gz;
}

function readTarString(buffer: Buffer, start: number, end: number): string {
  const slice = buffer.subarray(start, end);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString("utf8");
}

function verifyTarHeaderChecksum(header: Buffer, label: string): void {
  const expectedText = readTarString(header, TAR_CHECKSUM_START, TAR_CHECKSUM_END).trim();
  assert.match(expectedText, /^[0-7]+$/, `${label}: invalid tar checksum field`);
  const expected = Number.parseInt(expectedText, 8);
  let actual = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
    actual += i >= TAR_CHECKSUM_START && i < TAR_CHECKSUM_END ? 0x20 : (header[i] ?? 0);
  }
  assert.equal(actual, expected, `${label}: tar header checksum mismatch`);
}

function parsePaxHeaders(payload: Buffer): PaxFields {
  let offset = 0;
  let path: string | undefined;
  let linkpath: string | undefined;
  while (offset < payload.length) {
    const space = payload.indexOf(0x20, offset);
    assert.ok(space > offset, "Invalid PAX header record length");
    const lengthText = payload.subarray(offset, space).toString("ascii");
    assert.match(lengthText, /^\d+$/, "Invalid PAX header record length");
    const length = Number.parseInt(lengthText, 10);
    assert.ok(
      Number.isFinite(length) && length > space - offset + 1 && offset + length <= payload.length,
      "Invalid PAX header record length",
    );
    assert.equal(payload[offset + length - 1], 0x0a, "Invalid PAX header record terminator");
    const recordText = payload.subarray(space + 1, offset + length - 1).toString("utf8");
    offset += length;
    if (recordText.startsWith("path=")) path = recordText.slice(5);
    if (recordText.startsWith("linkpath=")) linkpath = recordText.slice(9);
  }
  return { path, linkpath };
}

function isAllZero(buffer: Uint8Array, start: number, end = buffer.length): boolean {
  for (let i = start; i < end; i++) {
    if (buffer[i] !== 0) return false;
  }
  return true;
}

function parseTarEntrySize(header: Buffer, label: string, strictFraming: boolean): number {
  if (strictFraming) {
    const rawField = header.subarray(TAR_SIZE_START, TAR_SIZE_END).toString("latin1");
    assert.match(rawField, STRICT_OCTAL_SIZE_FIELD, `${label}: invalid tar entry size`);
    const digits = rawField.replace(/[ \0]+$/g, "").trim();
    const size = Number.parseInt(digits, 8);
    assert.ok(Number.isSafeInteger(size) && size >= 0, `${label}: invalid tar entry size`);
    return size;
  }
  const sizeText = readTarString(header, TAR_SIZE_START, TAR_SIZE_END).trim();
  const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
  assert.ok(Number.isSafeInteger(size) && size >= 0, `${label}: invalid tar entry size`);
  return size;
}

function verifyStrictEndOfArchive(
  tar: Buffer,
  offset: number,
  hasPendingPaxRecord: boolean,
  label: string,
): void {
  assert.ok(!hasPendingPaxRecord, `${label}: unconsumed PAX metadata before end of archive`);
  assert.ok(
    offset + TAR_EOF_BLOCKS_SIZE <= tar.length,
    `${label}: incomplete end-of-archive zero blocks`,
  );
  assert.ok(isAllZero(tar, offset), `${label}: non-zero trailing data after end-of-archive block`);
}

/** Shared tar.gz block walker handling ustar headers, PAX headers, and optional GNU L longnames. */
function walkTarGzRecords(
  bytes: Uint8Array,
  label: string,
  options: { readonly allowGnuLongname: boolean; readonly strictFraming: boolean },
  onRecord: (record: WalkedTarRecord) => boolean | void,
): void {
  const tar = gunzipSync(bytes);
  if (options.strictFraming) {
    assert.ok(
      tar.length >= TAR_EOF_BLOCKS_SIZE && tar.length % TAR_BLOCK_SIZE === 0,
      `${label}: invalid tar stream length`,
    );
  }
  let offset = 0;
  let pendingPax: PaxFields = {};
  let hasPendingPaxRecord = false;
  let sawEof = false;

  while (offset + TAR_BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE);
    if (isAllZero(header, 0)) {
      sawEof = true;
      if (options.strictFraming) verifyStrictEndOfArchive(tar, offset, hasPendingPaxRecord, label);
      break;
    }
    verifyTarHeaderChecksum(header, label);
    const size = parseTarEntrySize(header, label, options.strictFraming);
    const typeflag = String.fromCharCode(header[TAR_TYPEFLAG_OFFSET] ?? 0);
    const payloadStart = offset + TAR_BLOCK_SIZE;
    const payloadEnd = payloadStart + size;
    const paddedEnd = payloadStart + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    assert.ok(payloadEnd <= tar.length, `${label}: truncated tar entry`);
    if (options.strictFraming) {
      assert.ok(paddedEnd <= tar.length, `${label}: truncated tar entry padding`);
      assert.ok(isAllZero(tar, payloadEnd, paddedEnd), `${label}: non-zero tar entry padding`);
    }
    const payload = Buffer.from(tar.subarray(payloadStart, payloadEnd));
    offset = paddedEnd;

    if (typeflag === TAR_TYPE.PAX) {
      if (options.strictFraming) {
        assert.ok(!hasPendingPaxRecord, `${label}: duplicate unconsumed PAX metadata`);
      }
      pendingPax = parsePaxHeaders(payload);
      hasPendingPaxRecord = true;
      continue;
    }
    if (options.allowGnuLongname && typeflag === TAR_TYPE.GNU_LONGNAME) {
      pendingPax = { path: readTarString(payload, 0, payload.length) };
      hasPendingPaxRecord = true;
      continue;
    }
    const rawName = readTarString(header, 0, TAR_NAME_LIMIT);
    const prefix = readTarString(header, TAR_PREFIX_START, TAR_PREFIX_END);
    const fullPath = pendingPax.path ?? (prefix ? `${prefix}/${rawName}` : rawName);
    const linkTarget =
      pendingPax.linkpath ?? readTarString(header, TAR_LINKNAME_START, TAR_LINKNAME_END);
    pendingPax = {};
    hasPendingPaxRecord = false;
    if (onRecord({ fullPath, typeflag, size, linkTarget, payload }) === true) return;
  }

  if (options.strictFraming) {
    assert.ok(sawEof, `${label}: missing end-of-archive zero blocks`);
    assert.ok(!hasPendingPaxRecord, `${label}: unconsumed PAX metadata at end of archive`);
  }
}

export function readDeterministicTarGzEntries(
  bytes: Uint8Array,
  label = "archive",
  allowInternalSymlinks = false,
): ParsedTarArchive {
  const files = new Map<string, Buffer>();
  const symlinks = new Map<string, string>();
  const directories = new Set<string>();

  walkTarGzRecords(
    bytes,
    label,
    { allowGnuLongname: false, strictFraming: true },
    ({ fullPath, typeflag, size, linkTarget, payload }) => {
      if (typeflag === TAR_TYPE.DIRECTORY) {
        assertSafeArchiveEntryPath(fullPath, label, true);
        assert.equal(size, 0, `${label}: directory entry has non-zero size ${fullPath}`);
        const normalized = fullPath.replace(/\/+$/, "");
        assert.ok(
          !directories.has(normalized) && !files.has(normalized) && !symlinks.has(normalized),
          `${label}: duplicate tar entry ${normalized}`,
        );
        directories.add(normalized);
        return;
      }
      assertSafeArchiveEntryPath(fullPath, label);
      assert.ok(
        !files.has(fullPath) && !symlinks.has(fullPath) && !directories.has(fullPath),
        `${label}: duplicate tar entry ${fullPath}`,
      );
      if (typeflag === TAR_TYPE.SYMLINK && allowInternalSymlinks) {
        assert.equal(size, 0, `${label}: symlink entry has non-zero size ${fullPath}`);
        assertInternalRelativeSymlink(fullPath, linkTarget, label);
        symlinks.set(fullPath, linkTarget);
        return;
      }
      assert.ok(
        typeflag === TAR_TYPE.REGULAR || typeflag === TAR_TYPE.REGULAR_LEGACY,
        `${label}: unsupported non-regular tar entry type '${typeflag}'`,
      );
      files.set(fullPath, payload);
    },
  );

  return { files, symlinks, directories };
}

/** Strictly parses a POSIX ustar/PAX .tar.gz archive into a regular-file map in memory. */
export function readDeterministicTarGz(bytes: Uint8Array, label = "archive"): Map<string, Buffer> {
  return readDeterministicTarGzEntries(bytes, label, false).files;
}

/** Reads a single top-level file `<topDir>/<fileName>` from a pinned upstream `.tar.gz` archive. */
export function readUpstreamTarGzRootFile(
  bytes: Uint8Array,
  fileName: string,
  label: string,
): Buffer | undefined {
  let matched: Buffer | undefined;
  walkTarGzRecords(
    bytes,
    label,
    { allowGnuLongname: true, strictFraming: false },
    ({ fullPath, typeflag, payload }) => {
      if (typeflag !== TAR_TYPE.REGULAR && typeflag !== TAR_TYPE.REGULAR_LEGACY) return;
      const clean = fullPath.replace(/^\.\//, "");
      const parts = clean.split("/");
      if (parts.length !== 2 || parts[1] !== fileName) return;
      matched = payload;
      return true;
    },
  );
  return matched;
}
