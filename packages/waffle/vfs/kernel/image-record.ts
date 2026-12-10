import { Errno, VfsErrnoError } from "../errno.js";

/** Linux `TASK_COMM_LEN` less its terminator: the longest `comm` a process has. */
export const COMM_BYTES = 15;
/**
 * The longest `cmdline` a context keeps for `/proc`: one page, as Linux served it before 4.2. A
 * longer argv is cut there, so `/proc/<pid>/cmdline` and `pgrep -f` see only its first 4096 bytes.
 */
export const CMDLINE_RECORD_BYTES = 4096;
/** The `comm` length field: one byte, since `comm` is at most `COMM_BYTES`. */
const COMM_LENGTH_BYTES = 1;
/** The `cmdline` length field: a little-endian 32-bit count. */
const CMDLINE_LENGTH_BYTES = 4;
/** Bytes an image frame takes besides its `comm` and `cmdline`. */
const FRAME_HEADER_BYTES = COMM_LENGTH_BYTES + CMDLINE_LENGTH_BYTES;

const utf8Encoder = new TextEncoder();
const SLASH = 0x2f;

/**
 * The program a context runs, as `/proc` shows it. A spawn or exec stages the requested image;
 * the page replaces it once with the resolved one, which adds the executable's path.
 */
export interface ImageRecord {
  /** The requested executable's basename, cut at `COMM_BYTES`, as Linux sets `comm` at exec. */
  readonly comm: Uint8Array;
  /** argv, each argument NUL-terminated, cut at `CMDLINE_RECORD_BYTES`. */
  readonly cmdline: Uint8Array;
  /** The resolved executable's path; absent until the image resolves, or for a host command. */
  readonly exePath?: Uint8Array;
}

/** A program as an embedder names it to the kernel: the executable it runs and its argv. */
export interface ProgramRequest {
  readonly executable: string;
  readonly argv: readonly string[];
}

/** The image a spawn or exec asks for: `comm` from the executable's name, `cmdline` from argv. */
export function requestedImage(executable: string, argv: readonly string[]): ImageRecord {
  const name = utf8Encoder.encode(executable);
  const base = name.subarray(name.lastIndexOf(SLASH) + 1);
  return { comm: base.slice(0, COMM_BYTES), cmdline: encodeCmdline(argv) };
}

/**
 * The resolved image: the argv admission produced (a script's interpreter argv) and the path of
 * the file it leased. `comm` stays the requested name, as Linux keeps a script's name.
 */
export function resolvedImage(
  requested: ImageRecord,
  argv: readonly string[],
  exePath: string | undefined,
): ImageRecord {
  return {
    comm: requested.comm,
    cmdline: encodeCmdline(argv),
    ...(exePath === undefined ? {} : { exePath: utf8Encoder.encode(exePath) }),
  };
}

/** argv as `/proc/<pid>/cmdline` holds it: each argument NUL-terminated, cut at one page. */
function encodeCmdline(argv: readonly string[]): Uint8Array {
  const parts = argv.map((arg) => utf8Encoder.encode(arg));
  let total = 0;
  for (const part of parts) total += part.byteLength + 1;
  const out = new Uint8Array(Math.min(total, CMDLINE_RECORD_BYTES));
  let offset = 0;
  for (const part of parts) {
    if (offset >= out.byteLength) break;
    out.set(part.subarray(0, out.byteLength - offset), offset);
    offset += part.byteLength + 1;
  }
  return out;
}

/** The bytes `writeImageFrame` takes for `image`. */
function imageFrameBytes(image: ImageRecord): number {
  return FRAME_HEADER_BYTES + image.comm.byteLength + image.cmdline.byteLength;
}

/** `offset` rounded up to a 32-bit word: where fd words start after an image frame. */
export function wordAligned(offset: number): number {
  return (offset + 3) & ~3;
}

/** Write `image`'s `comm` and `cmdline` at `offset` in `out`; returns the offset after them. */
export function writeImageFrame(image: ImageRecord, out: Uint8Array, offset: number): number {
  const end = offset + imageFrameBytes(image);
  if (end > out.byteLength) throw new VfsErrnoError(Errno.E2BIG, "Image frame exceeds payload");
  out[offset] = image.comm.byteLength;
  out.set(image.comm, offset + COMM_LENGTH_BYTES);
  const cmdlineAt = offset + COMM_LENGTH_BYTES + image.comm.byteLength;
  new DataView(out.buffer, out.byteOffset).setUint32(cmdlineAt, image.cmdline.byteLength, true);
  out.set(image.cmdline, cmdlineAt + CMDLINE_LENGTH_BYTES);
  return end;
}

/**
 * Read an image frame at `offset` in `bytes`. A frame whose lengths overrun the payload or the
 * record limits, or whose `comm` holds a NUL, is refused before anything changes.
 */
export function readImageFrame(
  bytes: Uint8Array,
  offset: number,
): { readonly image: ImageRecord; readonly offset: number } {
  const malformed = () => new VfsErrnoError(Errno.EINVAL, "Malformed image frame");
  if (offset + FRAME_HEADER_BYTES > bytes.byteLength) throw malformed();
  const commBytes = bytes[offset]!;
  const cmdlineAt = offset + COMM_LENGTH_BYTES + commBytes;
  const cmdlineStart = cmdlineAt + CMDLINE_LENGTH_BYTES;
  if (commBytes > COMM_BYTES || cmdlineStart > bytes.byteLength) throw malformed();
  const cmdlineBytes = new DataView(bytes.buffer, bytes.byteOffset).getUint32(cmdlineAt, true);
  const end = cmdlineStart + cmdlineBytes;
  if (cmdlineBytes > CMDLINE_RECORD_BYTES || end > bytes.byteLength) throw malformed();
  const comm = bytes.slice(offset + COMM_LENGTH_BYTES, cmdlineAt);
  if (comm.includes(0)) throw malformed();
  return { image: { comm, cmdline: bytes.slice(cmdlineStart, end) }, offset: end };
}
