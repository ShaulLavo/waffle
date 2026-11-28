import { PAGE } from "../fs/shared-capacity.js";
import { ProcessErrno, ProcessError } from "./types.js";

export const EXECUTABLE_CHUNK_BYTES = PAGE;

export const MAX_SHEBANG_DEPTH = 4;
const MAX_SHEBANG_BYTES = 256;
/** Maximum prefix read needed to decide between `#!`, Wasm magic, or invalid format. */
export const MAX_SHEBANG_HEADER_BYTES = 2 + MAX_SHEBANG_BYTES + 1;
export const MAX_REVISION_RETRIES = 4;

export interface ExecutableAdmissionLimits {
  readonly maxSourceBytes: number;
  readonly maxStagingBytes: number;
  readonly maxInFlight: number;
  readonly chunkBytes: number;
}

export const DEFAULT_EXECUTABLE_LIMITS: ExecutableAdmissionLimits = Object.freeze({
  maxSourceBytes: 192 * 1024 * 1024,
  maxStagingBytes: 192 * 1024 * 1024,
  maxInFlight: 32,
  chunkBytes: EXECUTABLE_CHUNK_BYTES,
});

export interface Shebang {
  readonly interpreter: string;
  readonly argument?: string;
}

export interface CanonicalExecutableFile {
  readonly path: string;
  readonly kind: "file";
  readonly mode: number;
  readonly size: number;
  readonly id: bigint;
  readonly version: bigint;
}

export type ExecutableChunkReader = (
  path: string,
  id: bigint,
  version: bigint,
  offset: number,
  length: number,
) => Uint8Array | undefined | Promise<Uint8Array | undefined>;

export type ExecutableSnapshotResult =
  | { readonly kind: "changed" }
  | { readonly kind: "invalid" }
  | { readonly kind: "shebang"; readonly shebang: Shebang }
  | {
      readonly kind: "wasm";
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly release: () => void;
    };

export function resolveExecutableLimits(
  overrides?: Partial<ExecutableAdmissionLimits>,
): ExecutableAdmissionLimits {
  if (!overrides) return DEFAULT_EXECUTABLE_LIMITS;
  const resolved: ExecutableAdmissionLimits = Object.freeze({
    maxSourceBytes: overrides.maxSourceBytes ?? DEFAULT_EXECUTABLE_LIMITS.maxSourceBytes,
    maxStagingBytes: overrides.maxStagingBytes ?? DEFAULT_EXECUTABLE_LIMITS.maxStagingBytes,
    maxInFlight: overrides.maxInFlight ?? DEFAULT_EXECUTABLE_LIMITS.maxInFlight,
    chunkBytes: overrides.chunkBytes ?? DEFAULT_EXECUTABLE_LIMITS.chunkBytes,
  });
  for (const value of Object.values(resolved)) {
    if (!Number.isSafeInteger(value) || value < 1)
      throw new RangeError("executable admission limits must be positive integers");
  }
  if (resolved.chunkBytes > EXECUTABLE_CHUNK_BYTES)
    throw new RangeError(`executable chunk size exceeds ${EXECUTABLE_CHUNK_BYTES} bytes`);
  return resolved;
}

/** Per-runtime bounded staging budget reserved before any full copy, hash, or cold hydration. */
export class ExecutableStagingBudget {
  private activeSlots = 0;
  private stagedBytes = 0;
  constructor(readonly limits: ExecutableAdmissionLimits) {}
  reserve(size: number, path: string): () => void {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.limits.maxSourceBytes)
      throw new RangeError(
        `executable source exceeds ${this.limits.maxSourceBytes} byte limit: ${path}`,
      );
    if (
      this.activeSlots >= this.limits.maxInFlight ||
      size > this.limits.maxStagingBytes - this.stagedBytes
    )
      throw new ProcessError(
        ProcessErrno.AGAIN,
        `executable staging budget exhausted while admitting ${path}`,
      );
    this.activeSlots++;
    this.stagedBytes += size;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.activeSlots--;
      this.stagedBytes -= size;
    };
  }
  snapshot(): { readonly activeSlots: number; readonly stagedBytes: number } {
    return { activeSlots: this.activeSlots, stagedBytes: this.stagedBytes };
  }
}

function isShebangPrefix(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 35 && bytes[1] === 33;
}

function hasWasmHeader(bytes: Uint8Array, fileSize: number): boolean {
  return (
    fileSize >= 8 &&
    bytes.length >= 4 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x73 &&
    bytes[3] === 0x6d
  );
}

export function parseShebang(bytes: Uint8Array): Shebang | undefined {
  if (!isShebangPrefix(bytes)) return undefined;
  const end = bytes.indexOf(10, 2);
  if (end < 0 && bytes.length - 2 > MAX_SHEBANG_BYTES) return undefined;
  if (end >= 0 && end - 2 > MAX_SHEBANG_BYTES) return undefined;
  const lineEnd = end < 0 ? bytes.length : end;
  let line: string;
  try {
    line = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(2, lineEnd));
  } catch {
    return undefined;
  }
  const match = /^[ \t]*([^ \t]+)(?:[ \t]+([\s\S]*))?$/.exec(line.replace(/[ \t]+$/, ""));
  if (!match) return undefined;
  const interpreter = match[1];
  if (!interpreter) return undefined;
  if (match[2] === undefined) return { interpreter };
  return { interpreter, argument: match[2] || undefined };
}

/** Inspect at most the shebang-header limit first, then reserve staging and copy body chunks
 * bound to the exact same inode identity and content revision. */
export async function readExecutableSnapshot(
  file: CanonicalExecutableFile,
  readChunk: ExecutableChunkReader,
  staging: ExecutableStagingBudget,
  assertActive: () => void,
): Promise<ExecutableSnapshotResult> {
  assertActive();
  if (file.size === 0) return { kind: "invalid" };
  const headerLength = Math.min(file.size, MAX_SHEBANG_HEADER_BYTES);
  const header = await readChunk(file.path, file.id, file.version, 0, headerLength);
  assertActive();
  if (!header || header.byteLength !== headerLength) return { kind: "changed" };
  if (isShebangPrefix(header)) {
    const shebang = parseShebang(header);
    return shebang ? { kind: "shebang", shebang } : { kind: "invalid" };
  }
  if (!hasWasmHeader(header, file.size)) return { kind: "invalid" };
  const release = staging.reserve(file.size, file.path);
  try {
    const bytes = await copyRemainingChunks(
      file,
      header,
      readChunk,
      staging.limits.chunkBytes,
      assertActive,
    );
    if (!bytes) {
      release();
      return { kind: "changed" };
    }
    return { kind: "wasm", bytes, release };
  } catch (error) {
    release();
    throw error;
  }
}

async function copyRemainingChunks(
  file: CanonicalExecutableFile,
  header: Uint8Array,
  readChunk: ExecutableChunkReader,
  chunkBytes: number,
  assertActive: () => void,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const bytes = new Uint8Array(file.size);
  bytes.set(header, 0);
  for (let offset = header.byteLength; offset < file.size; offset += chunkBytes) {
    assertActive();
    const count = Math.min(chunkBytes, file.size - offset);
    const chunk = await readChunk(file.path, file.id, file.version, offset, count);
    assertActive();
    if (!chunk || chunk.byteLength !== count) return undefined;
    bytes.set(chunk, offset);
  }
  return bytes;
}
