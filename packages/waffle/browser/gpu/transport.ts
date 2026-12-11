import {
  DataViewConstructor,
  dataViewGetUint32,
  dataViewSetUint32,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
  typedArraySet,
  Uint8ArrayConstructor,
} from "../../proc/intrinsics.js";
import { RingResultKind, type RecordRing, type RingWriter, type RingReadResult } from "./ring.js";
import {
  GPU_LIMITS,
  GPU_TERMINAL,
  GpuProtocolError,
  GpuResourceError,
  ServiceCredit,
} from "./protocol.js";
import {
  GPU_CHUNK_FINAL,
  GPU_CHUNK_LOGICAL_LENGTH_OFFSET,
  GPU_CHUNK_MORE,
  GPU_CHUNK_OFFSET_OFFSET,
  GPU_CHUNK_OPCODE,
  GPU_CHUNK_PAYLOAD_LENGTH_OFFSET,
  GPU_CHUNK_PAYLOAD_OFFSET,
  GPU_CHUNK_RESERVED_OFFSET,
  GPU_COMMAND_HEADER_BYTES,
  GPU_RECORD_ALIGN,
  GPU_RECORD_LENGTH_OFFSET,
} from "../display/generated/graphics-layout.js";

/** Smallest chunk record: the envelope plus one aligned payload unit. */
const CHUNK_MIN_BYTES = GPU_CHUNK_PAYLOAD_OFFSET + GPU_RECORD_ALIGN;
const minimum = Math.min;
const ceil = Math.ceil;
const integer = Number.isSafeInteger;
function view(bytes: Uint8Array): DataView {
  return new DataViewConstructor(
    typedArrayBuffer(bytes),
    typedArrayByteOffset(bytes),
    typedArrayLength(bytes),
  );
}
function slice(bytes: Uint8Array, start: number, length: number): Uint8Array {
  return new Uint8ArrayConstructor(
    typedArrayBuffer(bytes),
    typedArrayByteOffset(bytes) + start,
    length,
  );
}
function header(bytes: Uint8Array, at: number): number {
  if (typedArrayLength(bytes) - at < GPU_COMMAND_HEADER_BYTES)
    throw new GpuProtocolError("Truncated append record");
  const input = view(bytes);
  const prefix = dataViewGetUint32(input, at, true);
  const length = dataViewGetUint32(input, at + GPU_RECORD_LENGTH_OFFSET, true);
  if (!prefix || prefix >>> 16 !== 0 || (prefix & 0xffff) === GPU_CHUNK_OPCODE)
    throw new GpuProtocolError("Invalid source opcode or flags");
  if (
    length < GPU_COMMAND_HEADER_BYTES ||
    length % GPU_RECORD_ALIGN ||
    length > typedArrayLength(bytes) - at
  )
    throw new GpuProtocolError("Invalid append framing");
  return length;
}

export type AppendProgress = "done" | "progress" | "full" | "busy" | "terminal";
/** Guest-side publication cursor. Its caller owns waiting; this class never sleeps. */
export class LogicalAppend {
  #writer: RingWriter | undefined;
  #source: Uint8Array | undefined;
  #at = 0;
  #offset = 0;
  #chunk: Uint8Array | undefined;
  #chunkPayload = 0;
  readonly #chunkBytes: number;
  constructor(
    readonly ring: Pick<
      RecordRing,
      "capacity" | "recordHeaderBytes" | "tryAcquireWriter" | "terminal" | "terminate"
    >,
    bytes: Uint8Array,
    readonly maxLogical: number = GPU_LIMITS.logicalBytes,
  ) {
    if (
      ring.recordHeaderBytes !== GPU_COMMAND_HEADER_BYTES ||
      !integer(maxLogical) ||
      maxLogical < GPU_COMMAND_HEADER_BYTES ||
      maxLogical > GPU_LIMITS.logicalBytes
    )
      throw new RangeError("Invalid logical transport configuration");
    let at = 0;
    while (at < typedArrayLength(bytes)) {
      const length = header(bytes, at);
      if (length > maxLogical) throw new GpuResourceError("Logical record exceeds limit");
      at += length;
    }
    this.#source = bytes;
    this.#chunkBytes = minimum(ring.capacity / 2, GPU_LIMITS.copyBytes);
  }
  advance(budget: number = GPU_LIMITS.copyBytes): AppendProgress {
    if (!integer(budget) || budget < GPU_COMMAND_HEADER_BYTES)
      throw new RangeError("Invalid append budget");
    if (!this.#source) return this.ring.terminal() ? "terminal" : "done";
    if (this.ring.terminal()) return this.#finish("terminal");
    const acquired = this.#acquire();
    if (acquired) return acquired;
    let copied = 0;
    try {
      while (this.#source && copied < budget) {
        const next = this.#publishOne();
        if (typeof next === "string") return next;
        copied += next;
      }
    } catch (error) {
      this.ring.terminate(
        error instanceof GpuResourceError ? GPU_TERMINAL.resource : GPU_TERMINAL.protocol,
      );
      this.#finish("terminal");
      throw error;
    }
    return this.#source ? "progress" : "done";
  }
  cancel(reason: number = GPU_TERMINAL.revoked): void {
    this.ring.terminate(reason);
    this.#finish("terminal");
  }
  #acquire(): "busy" | "terminal" | undefined {
    if (this.#writer) return;
    const acquired = this.ring.tryAcquireWriter();
    if (acquired.kind === RingResultKind.busy) return "busy";
    if (acquired.kind === RingResultKind.terminal) return this.#finish("terminal");
    this.#writer = acquired.writer;
  }
  #finish<T extends "terminal" | "done">(result: T): T {
    this.#writer?.release();
    this.#writer = undefined;
    this.#source = undefined;
    this.#chunk = undefined;
    return result;
  }
  #publishOne(): number | "full" | "terminal" | "done" {
    const source = this.#source;
    if (!source || !this.#writer) return this.#finish("done");
    if (this.#at === typedArrayLength(source)) return this.#finish("done");
    const length = header(source, this.#at);
    const record = this.#record(source, length);
    const result = this.#writer.tryWrite(record);
    if (result.kind === RingResultKind.full) return "full";
    if (result.kind === RingResultKind.terminal) return this.#finish("terminal");
    const copied = typedArrayLength(record);
    this.#offset += this.#chunk ? this.#chunkPayload : length;
    this.#chunk = undefined;
    if (this.#offset === length) {
      this.#at += length;
      this.#offset = 0;
    }
    if (this.#at === typedArrayLength(source)) this.#finish("done");
    return copied;
  }
  #record(source: Uint8Array, length: number): Uint8Array {
    if (length <= this.#chunkBytes) return slice(source, this.#at, length);
    if (this.#chunk) return this.#chunk;
    if (this.#chunkBytes < CHUNK_MIN_BYTES)
      throw new GpuResourceError("Command ring cannot hold chunk envelope");
    const payload = minimum(length - this.#offset, this.#chunkBytes - GPU_CHUNK_PAYLOAD_OFFSET);
    const bytes = new Uint8ArrayConstructor(
      ceil((GPU_CHUNK_PAYLOAD_OFFSET + payload) / GPU_RECORD_ALIGN) * GPU_RECORD_ALIGN,
    );
    const output = view(bytes);
    const flags = payload + this.#offset === length ? GPU_CHUNK_FINAL : GPU_CHUNK_MORE;
    dataViewSetUint32(output, 0, GPU_CHUNK_OPCODE | (flags << 16), true);
    dataViewSetUint32(output, GPU_RECORD_LENGTH_OFFSET, typedArrayLength(bytes), true);
    dataViewSetUint32(output, GPU_CHUNK_LOGICAL_LENGTH_OFFSET, length, true);
    dataViewSetUint32(output, GPU_CHUNK_OFFSET_OFFSET, this.#offset, true);
    dataViewSetUint32(output, GPU_CHUNK_PAYLOAD_LENGTH_OFFSET, payload, true);
    typedArraySet(bytes, slice(source, this.#at + this.#offset, payload), GPU_CHUNK_PAYLOAD_OFFSET);
    this.#chunkPayload = payload;
    this.#chunk = bytes;
    return bytes;
  }
}

type Assembly = { bytes: Uint8Array; offset: number; release: () => void };
export interface LogicalRecord {
  readonly bytes: Uint8Array;
  release(): void;
}
export type CommandReadResult =
  | RingReadResult
  | { readonly kind: typeof RingResultKind.readerClosed };
export interface CommandReadSource extends Pick<
  RecordRing,
  "capacity" | "recordHeaderBytes" | "terminal" | "terminate"
> {
  readInto(destination: Uint8Array): CommandReadResult;
}

export type LogicalRead =
  | { readonly kind: typeof RingResultKind.readerClosed }
  | { kind: typeof RingResultKind.record; record: LogicalRecord }
  | { kind: typeof RingResultKind.progress }
  | { kind: typeof RingResultKind.empty }
  | { kind: typeof RingResultKind.terminal; reason: number };

/** Service-side bounded reassembly. One scratch and at most one charged logical record. */
export class LogicalReader {
  #assembly: Assembly | undefined;
  lastReadBytes = 0;
  #scratch: Uint8Array | undefined;
  #terminalReason: number | undefined;
  readonly #releaseScratch: () => void;
  constructor(
    readonly ring: CommandReadSource,
    readonly credit: ServiceCredit,
    readonly maxLogical: number = GPU_LIMITS.logicalBytes,
  ) {
    if (
      ring.recordHeaderBytes !== GPU_COMMAND_HEADER_BYTES ||
      !integer(maxLogical) ||
      maxLogical < GPU_COMMAND_HEADER_BYTES ||
      maxLogical > GPU_LIMITS.logicalBytes
    )
      throw new RangeError("Invalid logical reader configuration");
    const size = minimum(ring.capacity, GPU_LIMITS.copyBytes);
    this.#releaseScratch = credit.reserve(size);
    try {
      this.#scratch = new Uint8ArrayConstructor(size);
    } catch (error) {
      this.#releaseScratch();
      throw error;
    }
  }
  get assembling(): boolean {
    return this.#assembly !== undefined;
  }
  read(): LogicalRead {
    this.lastReadBytes = 0;
    if (!this.#scratch)
      return {
        kind: RingResultKind.terminal,
        reason: this.#terminalReason ?? this.ring.terminal()?.reason ?? GPU_TERMINAL.closed,
      };
    try {
      return this.#read();
    } catch (error) {
      const reason =
        error instanceof GpuResourceError ? GPU_TERMINAL.resource : GPU_TERMINAL.protocol;
      this.ring.terminate(reason);
      this.#terminalReason = this.ring.terminal()?.reason ?? reason;
      this.dispose();
      return { kind: RingResultKind.terminal, reason: this.#terminalReason };
    }
  }
  dispose(reason?: number): void {
    this.#terminalReason ??= reason;
    this.#assembly?.release();
    this.#assembly = undefined;
    this.#scratch = undefined;
    this.#releaseScratch();
  }
  #read(): LogicalRead {
    const scratch = this.#scratch;
    if (!scratch) throw new GpuProtocolError("Reader retired");
    const result = this.ring.readInto(scratch);
    if (result.kind === RingResultKind.short)
      throw new GpuResourceError("Physical record exceeds copy budget");
    if (result.kind === RingResultKind.empty || result.kind === RingResultKind.readerClosed)
      return result;
    if (result.kind === RingResultKind.terminal) {
      this.#terminalReason = result.reason;
      this.dispose();
      return result;
    }
    this.lastReadBytes = result.bytes;
    const bytes = slice(scratch, 0, result.bytes);
    const prefix = dataViewGetUint32(view(bytes), 0, true);
    if ((prefix & 0xffff) === GPU_CHUNK_OPCODE) return this.#chunk(bytes, prefix >>> 16);
    if (this.#assembly) throw new GpuProtocolError("Interleaved logical record");
    header(bytes, 0);
    return this.#copy(bytes);
  }
  #copy(bytes: Uint8Array): LogicalRead {
    const length = typedArrayLength(bytes);
    if (length > this.maxLogical) throw new GpuResourceError("Logical record exceeds limit");
    const release = this.credit.reserve(length);
    try {
      const copy = new Uint8ArrayConstructor(length);
      typedArraySet(copy, bytes);
      return { kind: RingResultKind.record, record: { bytes: copy, release } };
    } catch (error) {
      release();
      throw error;
    }
  }
  #chunk(bytes: Uint8Array, flags: number): LogicalRead {
    if (
      typedArrayLength(bytes) < CHUNK_MIN_BYTES ||
      (flags !== GPU_CHUNK_MORE && flags !== GPU_CHUNK_FINAL)
    )
      throw new GpuProtocolError("Invalid chunk header");
    const input = view(bytes);
    const total = dataViewGetUint32(input, GPU_CHUNK_LOGICAL_LENGTH_OFFSET, true);
    const offset = dataViewGetUint32(input, GPU_CHUNK_OFFSET_OFFSET, true);
    const length = dataViewGetUint32(input, GPU_CHUNK_PAYLOAD_LENGTH_OFFSET, true);
    if (
      dataViewGetUint32(input, GPU_CHUNK_RESERVED_OFFSET, true) ||
      total < GPU_COMMAND_HEADER_BYTES ||
      total % GPU_RECORD_ALIGN ||
      !length
    )
      throw new GpuProtocolError("Invalid chunk envelope");
    if (total > this.maxLogical) throw new GpuResourceError("Logical record exceeds limit");
    if (
      length > total - offset ||
      offset > total ||
      ceil((GPU_CHUNK_PAYLOAD_OFFSET + length) / GPU_RECORD_ALIGN) * GPU_RECORD_ALIGN !==
        typedArrayLength(bytes)
    )
      throw new GpuProtocolError("Invalid chunk span");
    if ((flags === GPU_CHUNK_FINAL) !== (offset + length === total))
      throw new GpuProtocolError("Missing or early final chunk");
    for (let at = GPU_CHUNK_PAYLOAD_OFFSET + length; at < typedArrayLength(bytes); at++)
      if (bytes[at] !== 0) throw new GpuProtocolError("Nonzero chunk padding");
    const assembly = this.#getAssembly(total, offset);
    typedArraySet(assembly.bytes, slice(bytes, GPU_CHUNK_PAYLOAD_OFFSET, length), offset);
    assembly.offset += length;
    if (flags === GPU_CHUNK_MORE) return { kind: RingResultKind.progress };
    header(assembly.bytes, 0);
    if (dataViewGetUint32(view(assembly.bytes), GPU_RECORD_LENGTH_OFFSET, true) !== total)
      throw new GpuProtocolError("Logical header length mismatch");
    this.#assembly = undefined;
    return {
      kind: RingResultKind.record,
      record: { bytes: assembly.bytes, release: assembly.release },
    };
  }
  #getAssembly(total: number, offset: number): Assembly {
    if (this.#assembly) {
      if (this.#assembly.offset !== offset || typedArrayLength(this.#assembly.bytes) !== total)
        throw new GpuProtocolError("Chunk gap, overlap or changed total");
      return this.#assembly;
    }
    if (offset !== 0) throw new GpuProtocolError("First chunk has nonzero offset");
    const release = this.credit.reserve(total);
    try {
      this.#assembly = { bytes: new Uint8ArrayConstructor(total), offset: 0, release };
    } catch (error) {
      release();
      throw error;
    }
    return this.#assembly;
  }
}
