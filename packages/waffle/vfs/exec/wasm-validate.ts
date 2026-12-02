import { Errno, VfsErrnoError } from "../errno.js";
import type { ExecutableProfile } from "./admission.js";

const WASM_MAGIC_0 = 0x00;
const WASM_MAGIC_1 = 0x61; // 'a'
const WASM_MAGIC_2 = 0x73; // 's'
const WASM_MAGIC_3 = 0x6d; // 'm'
const WASM_VERSION_1 = 0x01;

/** Default Safari/iOS reservation ceiling: 4096 pages = 256 MiB maximum linear memory. */
export const DEFAULT_MAX_WASM_MEMORY_PAGES = 4096;

/** Standard Wasm binary section order (DataCount=12 appears before Code=10). */
const SECTION_ORDER: Readonly<Record<number, number>> = {
  1: 1, // Type
  2: 2, // Import
  3: 3, // Function
  4: 4, // Table
  5: 5, // Memory
  13: 6, // Tag (EH)
  6: 7, // Global
  7: 8, // Export
  8: 9, // Start
  9: 10, // Element
  12: 11, // DataCount
  10: 12, // Code
  11: 13, // Data
};

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

class WasmReader {
  pos: number;
  readonly end: number;

  constructor(
    readonly bytes: Uint8Array,
    start = 0,
    end = bytes.byteLength,
  ) {
    this.pos = start;
    this.end = end;
  }

  readByte(): number {
    if (this.pos >= this.end) {
      throw new VfsErrnoError(Errno.ENOEXEC, "Truncated WebAssembly binary");
    }
    return this.bytes[this.pos++]!;
  }

  readVarUint32(): number {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 5; i++) {
      const b = this.readByte();
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
    throw new VfsErrnoError(Errno.ENOEXEC, "Invalid LEB128 varuint32 in WebAssembly binary");
  }

  readName(): string {
    const len = this.readVarUint32();
    if (this.pos + len > this.end) {
      throw new VfsErrnoError(Errno.ENOEXEC, "Truncated UTF-8 name in WebAssembly binary");
    }
    const slice = this.bytes.subarray(this.pos, this.pos + len);
    this.pos += len;
    try {
      return utf8Decoder.decode(slice);
    } catch {
      throw new VfsErrnoError(Errno.ENOEXEC, "Invalid UTF-8 name in WebAssembly binary");
    }
  }

  skip(n: number): void {
    if (this.pos + n > this.end) {
      throw new VfsErrnoError(Errno.ENOEXEC, "Truncated WebAssembly section");
    }
    this.pos += n;
  }
}

export function isWasmBinaryHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === WASM_MAGIC_0 &&
    bytes[1] === WASM_MAGIC_1 &&
    bytes[2] === WASM_MAGIC_2 &&
    bytes[3] === WASM_MAGIC_3 &&
    bytes[4] === WASM_VERSION_1 &&
    bytes[5] === 0 &&
    bytes[6] === 0 &&
    bytes[7] === 0
  );
}

function validateMemoryLimits(reader: WasmReader, maxPages: number, allowShared: boolean): void {
  const flags = reader.readByte();
  const hasMax = (flags & 0x01) !== 0;
  const isShared = (flags & 0x02) !== 0;
  const isMemory64 = (flags & 0x04) !== 0;
  if (isMemory64) {
    throw new VfsErrnoError(Errno.ENOEXEC, "memory64 is unsupported by this profile");
  }
  if (isShared && !allowShared) {
    throw new VfsErrnoError(
      Errno.ENOEXEC,
      "Shared WebAssembly memory requires 'threads' feature in ExecutableProfile",
    );
  }
  const initial = reader.readVarUint32();
  const maximum = hasMax ? reader.readVarUint32() : undefined;
  if (maximum !== undefined && maximum < initial) {
    throw new VfsErrnoError(Errno.ENOEXEC, "WebAssembly memory maximum < initial");
  }
  const reserved = maximum ?? initial;
  if (reserved > maxPages) {
    throw new VfsErrnoError(
      Errno.ENOMEM,
      `WebAssembly memory reservation (${reserved} pages) exceeds profile ceiling (${maxPages})`,
    );
  }
}

function skipTableLimits(reader: WasmReader): void {
  reader.readByte(); // elemType
  const flags = reader.readByte();
  reader.readVarUint32();
  if ((flags & 0x01) !== 0) reader.readVarUint32();
}

function validateImportSection(
  reader: WasmReader,
  allowedModules: ReadonlySet<string>,
  maxPages: number,
  allowShared: boolean,
): void {
  const count = reader.readVarUint32();
  for (let i = 0; i < count; i++) {
    const modName = reader.readName();
    reader.readName(); // field name
    if (!allowedModules.has(modName)) {
      throw new VfsErrnoError(
        Errno.ENOEXEC,
        `WebAssembly import module '${modName}' is not permitted by ABI profile`,
      );
    }
    const kind = reader.readByte();
    if (kind === 0x00) {
      reader.readVarUint32(); // func typeIdx
    } else if (kind === 0x01) {
      skipTableLimits(reader);
    } else if (kind === 0x02) {
      validateMemoryLimits(reader, maxPages, allowShared);
    } else if (kind === 0x03) {
      reader.readByte(); // valType
      reader.readByte(); // mutability
    } else if (kind === 0x04) {
      reader.readByte(); // tag attribute
      reader.readVarUint32(); // typeIdx
    } else {
      throw new VfsErrnoError(Errno.ENOEXEC, `Unknown WebAssembly import kind ${kind}`);
    }
  }
}

function validateMemorySection(reader: WasmReader, maxPages: number, allowShared: boolean): void {
  const count = reader.readVarUint32();
  for (let i = 0; i < count; i++) {
    validateMemoryLimits(reader, maxPages, allowShared);
  }
}

/**
 * Mandatory built-in WebAssembly binary, ABI import, memory-ceiling, and Wafflify profile
 * admission gate (Spec §11.2). Runs before compilation on every uncached executable admission.
 */
export function validateWasmBinaryAndProfile(bytes: Uint8Array, profile: ExecutableProfile): void {
  if (!isWasmBinaryHeader(bytes)) {
    throw new VfsErrnoError(Errno.ENOEXEC, "Invalid WebAssembly binary header");
  }
  const maxPages = profile.maxMemoryPages ?? DEFAULT_MAX_WASM_MEMORY_PAGES;
  const features = new Set(profile.features ?? []);
  const allowShared = features.has("threads");
  const allowedModules = new Set<string>(
    profile.allowedImportModules ?? [profile.abi, "env", "waffle"],
  );

  const reader = new WasmReader(bytes, 8, bytes.byteLength);
  let lastOrder = 0;
  let hasWafflifySection = false;

  while (reader.pos < reader.end) {
    const sectionId = reader.readByte();
    const sectionSize = reader.readVarUint32();
    const sectionEnd = reader.pos + sectionSize;
    if (sectionEnd > reader.end) {
      throw new VfsErrnoError(Errno.ENOEXEC, "WebAssembly section extends past end of file");
    }
    const sub = new WasmReader(bytes, reader.pos, sectionEnd);
    if (sectionId === 0) {
      const name = sub.readName();
      if (name === "wafflify" || name.startsWith("wafflify.")) {
        hasWafflifySection = true;
      }
    } else {
      const order = SECTION_ORDER[sectionId];
      if (order === undefined || order <= lastOrder) {
        throw new VfsErrnoError(Errno.ENOEXEC, `Invalid or out-of-order Wasm section ${sectionId}`);
      }
      lastOrder = order;
      if (sectionId === 2) {
        validateImportSection(sub, allowedModules, maxPages, allowShared);
      } else if (sectionId === 5) {
        validateMemorySection(sub, maxPages, allowShared);
      }
    }
    reader.pos = sectionEnd;
  }

  const needsWafflify = profile.interruptible || profile.wafflifyProfile === "wafflify";
  if (needsWafflify && !hasWafflifySection) {
    throw new VfsErrnoError(
      Errno.ENOEXEC,
      "Executable lacks required 'wafflify' custom section for interruptible profile",
    );
  }
}
