import { fileTimeNow, isFileTime, type FileHandle, type FileTime } from "../../core/filesystem.js";
import {
  MapConstructor,
  atomicsLoad,
  isInstance,
  mapDelete,
  mapGet,
  mapHas,
  mapSet,
  typedArrayLength,
} from "../../proc/intrinsics/core.ts";
import {
  SetConstructor,
  Uint8ArrayConstructor,
  mapClear,
  setAdd,
  setDelete,
  setHas,
  typedArraySet,
  typedArraySubarray,
} from "../../proc/intrinsics/host.ts";
import { DirtyCapacityError } from "../storage/dirty-admission.js";
import type { ResidentAttachment } from "../publication-attachment.js";
import {
  PAGE,
  State,
  FilesystemError,
  errno,
  type FilesystemConnection,
  type FilesystemSection,
} from "../protocol.js";
import type { MutationIntent, PublicationAdmission } from "../publication.js";
import {
  MissingDataError,
  MissingSegmentError,
  fixedWriteSources,
  type SharedFilesystemState,
} from "../shared.js";
import type { FilesystemCompletion } from "./requests.js";

const mathMin = Math.min;
const numberIsSafeInteger = Number.isSafeInteger;

export interface DirectDisabledIOControl {
  checkFatal(): void;
  pending(): boolean;
  wait(milliseconds: number, word: Int32Array, expected: number): void;
  commitWrite?(result: { written: number; offset: number } | number): void;
  deferWrite?(completion: FilesystemCompletion): void;
}

/** A write the owner is holding for this client. `bytes` is the client's own copy: a retry
 * commits the stage only when it still carries exactly these bytes for the same place. */
interface StagedPreparation {
  kind: "write";
  completion: FilesystemCompletion;
  offset: number;
  append: boolean;
  bytes: Uint8Array;
}
function chunkLength(chunks: readonly Uint8Array[]): number {
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += typedArrayLength(chunks[i]!);
  return total;
}
function copyWriteChunks(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const bytes = new Uint8ArrayConstructor(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}
function copyBoundedWriteChunks(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const limit = Math.min(length, 1024 * 1024);
  const bytes = new Uint8ArrayConstructor(limit);
  let at = 0;
  for (let i = 0; i < chunks.length && at < limit; i++) {
    const chunk = chunks[i]!;
    const count = Math.min(typedArrayLength(chunk), limit - at);
    if (count > 0) typedArraySet(bytes, typedArraySubarray(chunk, 0, count), at);
    at += count;
  }
  return bytes;
}
/** A private copy of the first bytes of a write, at most one transport page. */
function stagedBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (let i = 0; i < chunks.length; i++) length = Math.min(PAGE, length + chunks[i]!.length);
  const bytes = new Uint8ArrayConstructor(length);
  let at = 0;
  for (let i = 0; i < chunks.length && at < length; i++) {
    const chunk = chunks[i]!;
    const count = Math.min(chunk.length, length - at);
    typedArraySet(bytes, new Uint8ArrayConstructor(chunk.buffer, chunk.byteOffset, count), at);
    at += count;
  }
  return bytes;
}
function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  const length = typedArrayLength(left);
  if (length !== typedArrayLength(right)) return false;
  for (let index = 0; index < length; index++) if (left[index] !== right[index]) return false;
  return true;
}
/** Copies `bytes` into the iovecs, starting `skip` bytes into their combined range. */
function copyReadAt(chunks: readonly Uint8Array[], bytes: Uint8Array, skip: number): void {
  let source = 0;
  for (let i = 0; i < chunks.length && source < bytes.length; i++) {
    const chunk = chunks[i]!;
    const start = Math.min(skip, chunk.length);
    skip -= start;
    const count = Math.min(chunk.length - start, bytes.length - source);
    if (count > 0) typedArraySet(chunk, bytes.subarray(source, source + count), start);
    source += Math.max(0, count);
  }
}
function preparationFailed(completion: FilesystemCompletion | undefined): boolean {
  const state = completion?.cells[0];
  return state === State.Failed || state === State.Cancelled;
}
/** Blocking watch calls for a synchronous guest; each one is a service round trip. */

interface FileIOClient {
  readonly connection: FilesystemConnection;
  readonly shared: SharedFilesystemState;
  readonly signal: Int32Array;
  call(operation: string, args: unknown[], data?: Uint8Array): any;
  submit(
    operation: string,
    args: unknown[],
    data?: Uint8Array,
    capacity?: number,
    publication?: PublicationAdmission,
  ): FilesystemCompletion;
  tryRead(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number;
  tryWrite(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number;
  tryAppend(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number;
}

export class FilesystemFileIO {
  private reads = new Map<number, { offset: number; bytes: Uint8Array; epoch: number }>();
  // Shared slots of open regular files: a live handle never changes slot, and direct I/O
  // rechecks the slot's handle under its file lock.
  private fileSlots = new MapConstructor<number, number>();
  // Preparation owns no guest buffers and never writes file bytes. Only a successful try* retry
  // commits I/O; preparation selects cold bytes or reserves write capacity.
  private ioPreparations = new MapConstructor<
    number,
    | { kind: "prepare"; completion: FilesystemCompletion }
    | {
        kind: "read";
        completion: FilesystemCompletion;
        offset: number;
        length: number;
        revision: number | undefined;
      }
  >();
  // One staged write per handle, apart from ioPreparations: a read or a readiness probe on the
  // same handle consumes or replaces those, and must never withdraw a write waiting to commit.
  private stagedWrites = new MapConstructor<number, StagedPreparation>();
  // Handles whose last immediate write had to be staged. Right after such a write commits, the
  // file waits one owner turn for its apply. The next write then stages at once, instead of
  // first asking for growth and staging on the retry after that. Only a hint: a wrong one costs
  // a stage the direct path then makes unnecessary.
  private stagedHandles = new SetConstructor<number>();

  constructor(
    private readonly client: FileIOClient,
    private readonly section: FilesystemSection,
    private readonly epoch: Int32Array,
    private readonly revoked: () => boolean,
    private readonly resident: ResidentAttachment | undefined,
    private readonly isOpen: (handle: FileHandle) => boolean,
    private readonly version: () => number,
  ) {}

  clear(): void {
    mapClear(this.ioPreparations);
    mapClear(this.stagedWrites);
    this.stagedHandles = new SetConstructor();
    this.reads.clear();
    mapClear(this.fileSlots);
  }

  /** The shared slot of a regular file this connection holds open, or 0. */
  private directSlot(handle: FileHandle): number {
    if (this.client.shared.isDirectDisabled()) return 0;
    const cached = mapGet(this.fileSlots, handle);
    if (cached !== undefined) return cached;
    if (!this.isOpen(handle)) return 0;
    const slot = this.client.shared.fileSlot(handle);
    if (slot) mapSet(this.fileSlots, handle, slot);
    return slot;
  }
  private directFailure(handle: FileHandle, error: unknown): number {
    if (error instanceof FilesystemError && error.errno === 8) mapDelete(this.fileSlots, handle);
    return errno(error);
  }
  private cancelIO(handle: FileHandle): void {
    const pending = mapGet(this.ioPreparations, handle);
    if (!pending) return;
    mapDelete(this.ioPreparations, handle);
    pending.completion.release();
  }
  /** The last local reference to a handle is gone: nothing prepared for it may outlive it. */
  closeHandle(handle: FileHandle): void {
    mapDelete(this.fileSlots, handle);
    this.cancelIO(handle);
    this.cancelStage(handle);
    setDelete(this.stagedHandles, handle);
  }
  /** Withdraws an uncommitted staged write. The owner drops its copy and nothing changed. */
  private cancelStage(handle: FileHandle): void {
    const stage = mapGet(this.stagedWrites, handle);
    if (!stage) return;
    mapDelete(this.stagedWrites, handle);
    stage.completion.release();
  }
  private preparedIO(handle: FileHandle): boolean {
    const pending = mapGet(this.ioPreparations, handle);
    if (!pending) return true;
    if (pending.kind === "read") {
      this.cancelIO(handle);
      return true;
    }
    const completion = pending.completion;
    if (!completion.ready) return false;
    mapDelete(this.ioPreparations, handle);
    // Inspect shared completion state even while poll owns the worker, before the port callback
    // can run. No wait(), async continuation or overflow transfer is needed for preparation.
    completion.releaseReady();
    return true;
  }
  /** The writer's view of both preparations. False means one is still running: EAGAIN, and
   * nothing new is submitted. A staged write that finished stays for the retry to commit; one
   * that failed or was cancelled is cleared here and throws its errno once. */
  private preparedWrite(handle: FileHandle): boolean {
    if (!this.preparedIO(handle)) return false;
    const stage = mapGet(this.stagedWrites, handle);
    if (!stage) return true;
    if (!stage.completion.ready) return false;
    if (atomicsLoad(stage.completion.cells, 0) === State.Complete) return true;
    mapDelete(this.stagedWrites, handle);
    stage.completion.releaseReady();
    return true;
  }
  private submitStage(handle: FileHandle, offset: number, append: boolean, bytes: Uint8Array) {
    this.cancelStage(handle);
    const completion = this.client.submit("stageWrite", [handle, offset, append], bytes);
    mapSet(this.stagedWrites, handle, { kind: "write", completion, offset, append, bytes });
  }
  /** An immediate write whose target pages are in a segment this agent lacks. The first call
   * hands a private copy to the owner and returns EAGAIN with nothing changed and no iovec kept.
   * A retry that still carries the same bytes for the same place commits that stage itself, in
   * attached metadata, and returns its count. Anything else prepares again: other bytes, or a
   * commit that found the file waiting for the owner, not loaded, too small or reader-pinned. */
  private stagedIO(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    append: boolean,
    admission?: PublicationAdmission,
  ): { written: number; offset: number } | number {
    const bytes = stagedBytes(chunks);
    const stage = mapGet(this.stagedWrites, handle);
    const matches =
      stage !== undefined &&
      stage.append === append &&
      (append || stage.offset === offset) &&
      sameBytes(stage.bytes, bytes);
    const end = matches
      ? this.client.shared.commitStagedWrite(
          slot,
          handle,
          stage.completion.cells,
          stage.bytes,
          append,
          offset,
          this.epoch,
          this.revoked,
          this.client.connection.owner,
          admission,
        )
      : undefined;
    if (stage && end !== undefined) {
      mapDelete(this.stagedWrites, handle);
      stage.completion.releaseCommitted();
      return append ? { written: bytes.length, offset: end } : bytes.length;
    }
    setAdd(this.stagedHandles, handle);
    this.submitStage(handle, offset, append, bytes);
    return -6;
  }
  /** A direct immediate write found the file not resident or too small. With a staged write
   * outstanding the owner does both jobs in one preparation; otherwise capacity is reserved. */
  private prepareWriteIO(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    append: boolean,
    size: number,
  ): number {
    if (mapHas(this.stagedWrites, handle) || setHas(this.stagedHandles, handle))
      this.submitStage(handle, offset, append, stagedBytes(chunks));
    else this.prepareIO(handle, { kind: "grow", size });
    return -6;
  }
  /** A direct immediate write was accepted, so a stage for this handle is no longer needed. */
  private wroteDirectly(handle: FileHandle): void {
    this.cancelStage(handle);
    setDelete(this.stagedHandles, handle);
  }
  /** EAGAIN keeps a staged write for the next retry. Any other failure withdraws it. */
  private immediateFailure(handle: FileHandle, error: unknown): number {
    const code = this.directFailure(handle, error);
    if (code !== 6) this.cancelStage(handle);
    return code;
  }
  private prepareIO(handle: FileHandle, intent: { kind: "grow"; size: number }): void {
    if (mapHas(this.ioPreparations, handle)) return;
    const completion = this.client.submit("grow", [handle, intent.size]);
    mapSet(this.ioPreparations, handle, { kind: "prepare", completion });
  }
  private prepareReadIO(handle: FileHandle, offset: number, length: number): void {
    if (mapHas(this.ioPreparations, handle)) return;
    const revision = this.client.shared.revision(
      handle,
      true,
      this.revoked,
      this.client.connection.owner,
    );
    const completion = this.client.submit("read", [handle, Math.min(PAGE, length), offset]);
    mapSet(this.ioPreparations, handle, {
      kind: "read",
      completion,
      offset,
      length: Math.min(PAGE, length),
      revision,
    });
  }
  private preparedRead(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
  ): number | undefined {
    const pending = mapGet(this.ioPreparations, handle);
    if (pending?.kind !== "read") return;
    const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    if (pending.offset !== offset || pending.length < Math.min(PAGE, length)) {
      this.cancelIO(handle);
      return;
    }
    const completion = pending.completion;
    // While the reply is outstanding this touches no shared state. Sampling the revision enters
    // a counted section, and leaving one bumps the very signal an event-loop caller awaits: it
    // would wake at once, retry, and never let the reply be delivered.
    if (!completion.ready) return -6;
    if (
      pending.revision !==
      this.client.shared.revision(handle, true, this.revoked, this.client.connection.owner)
    ) {
      this.cancelIO(handle);
      return;
    }
    mapDelete(this.ioPreparations, handle);
    try {
      const count = completion.cells[2]!;
      if (completion.cells[0] !== State.Complete || !completion.cells[4] || count > pending.length)
        throw new FilesystemError(29);
      const bytes: Uint8Array = completion.wait();
      return this.copyReadResult(chunks, bytes.subarray(0, Math.min(count, length)));
    } finally {
      completion.release();
    }
  }
  private copyReadResult(chunks: readonly Uint8Array[], bytes: Uint8Array): number {
    let at = 0;
    const total = typedArrayLength(bytes);
    for (let i = 0; i < chunks.length && at < total; i++) {
      const chunk = chunks[i]!;
      const count = Math.min(typedArrayLength(chunk), total - at);
      if (count <= 0) continue;
      typedArraySet(chunk, typedArraySubarray(bytes, at, at + count));
      at += count;
    }
    return at;
  }
  /** Blocking read of bytes this agent cannot reach, in owner requests of one transport page.
   * The file's revision only moves forward, so a reply taken between two equal samples is that
   * revision's content. Only such a reply is copied out, which makes the returned prefix one
   * revision's bytes:
   * - a change before any progress asks again, so a race is never reported as end of file;
   * - a change or an error after progress returns the bytes already delivered;
   * - an error before progress returns that errno with every destination unchanged;
   * - a reply shorter than its request is the end of the file. */
  private readThroughOwner(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
  ): number {
    let wanted = 0;
    for (let i = 0; i < chunks.length; i++) wanted += chunks[i]!.length;
    let delivered = 0;
    try {
      let revision = this.client.shared.revision(
        handle,
        false,
        this.revoked,
        this.client.connection.owner,
      );
      while (delivered < wanted) {
        const requested = Math.min(PAGE, wanted - delivered);
        const bytes: Uint8Array = this.client.call("read", [handle, requested, offset + delivered]);
        const current = this.client.shared.revision(
          handle,
          false,
          this.revoked,
          this.client.connection.owner,
        );
        if (current !== revision && delivered) return delivered;
        if (current !== revision) {
          revision = current;
          continue;
        }
        copyReadAt(chunks, bytes, delivered);
        delivered += bytes.length;
        if (bytes.length < requested) return delivered;
      }
      return delivered;
    } catch (error) {
      return delivered || -errno(error);
    }
  }
  /** A file whose bytes are not resident: one bounded owner read, under one file lock at the
   * owner. A cold file is read as a range and is not loaded whole, so this stays a short read. */
  private readUnloaded(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    try {
      const requested = chunkLength(chunks);
      const bytes: Uint8Array = this.client.call("read", [
        handle,
        Math.min(PAGE, requested),
        offset,
      ]);
      return this.copyReadResult(chunks, bytes);
    } catch (failure) {
      return -errno(failure);
    }
  }
  private residentIO<T>(action: () => T): T | number {
    try {
      this.section.enter();
    } catch (error) {
      return -errno(error);
    }
    try {
      return action();
    } catch (error) {
      return -errno(error);
    } finally {
      this.section.exit();
    }
  }
  private submitDirectDisabledIO(
    operation: "read" | "write" | "append",
    handle: FileHandle,
    bytes: Uint8Array,
    offset: number,
    count: number,
  ): FilesystemCompletion {
    if (operation === "read") return this.client.submit("read", [handle, count, offset]);
    if (operation === "append")
      return this.client.submit("append", [handle], typedArraySubarray(bytes, 0, count));
    return this.client.submit("write", [handle, offset], typedArraySubarray(bytes, 0, count));
  }
  /** Bounded (<= PAGE) regular-file RPC used by ProcessABI when direct shared-memory I/O is
   * disabled. Yields immediately on pending signals before dispatch, interrupts in-flight reads on
   * handled signals, and checks fatal liveness on every wait slice. */
  directDisabledIO(
    operation: "read" | "write" | "append",
    handle: FileHandle,
    bytes: Uint8Array,
    offset: number,
    control: DirectDisabledIOControl,
  ): { written: number; offset: number } | number {
    if (operation !== "append" && (!numberIsSafeInteger(offset) || offset < 0)) return -28;
    control.checkFatal();
    if (control.pending()) return -6;
    const count = mathMin(PAGE, typedArrayLength(bytes));
    if (count === 0) return operation === "append" ? { written: 0, offset } : 0;
    const completion = this.submitDirectDisabledIO(operation, handle, bytes, offset, count);
    let handedOff = false;
    try {
      while (!completion.ready) {
        const observed = atomicsLoad(this.client.signal, 0);
        if (operation !== "read" && atomicsLoad(completion.cells, 0) === State.Complete) break;
        control.checkFatal();
        if (operation === "read" && control.pending()) {
          completion.cancel();
          return -6;
        }
        if (completion.ready) break;
        control.wait(10, this.client.signal, observed);
      }
      if (operation === "read") {
        control.checkFatal();
        const data = completion.consumeInline() as Uint8Array;
        typedArraySet(bytes, data, 0);
        return typedArrayLength(data);
      }
      const committed = completion.tryConsumeCommitted();
      if (committed !== undefined) return committed as { written: number; offset: number } | number;
      return completion.consumeInline() as { written: number; offset: number } | number;
    } catch (error) {
      if (operation !== "read") {
        const committed = completion.tryConsumeCommitted();
        if (committed !== undefined) {
          control.commitWrite?.(committed as { written: number; offset: number } | number);
        } else if (control.deferWrite) {
          handedOff = true;
          control.deferWrite(completion);
        }
      }
      if (isInstance(error, FilesystemError)) {
        control.checkFatal();
        return -error.errno;
      }
      throw error;
    } finally {
      if (!handedOff) completion.release();
    }
  }
  /** Nonblocking runtime_proc I/O. Never retain an iovec across an EAGAIN boundary. */
  tryRead(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    if (this.client.shared.isDirectDisabled()) return -58;
    if (this.resident)
      return this.residentIO(() => this.resident?.client?.tryRead(handle, chunks, offset) ?? -6);
    if (!Number.isSafeInteger(offset) || offset < 0) return -28;
    try {
      const prepared = this.preparedRead(handle, chunks, offset);
      if (prepared !== undefined) return prepared;
      if (!this.preparedIO(handle)) return -6;
      const slot = this.directSlot(handle);
      if (!slot) return -8;
      return this.client.shared.directRead(
        slot,
        handle,
        chunks,
        offset,
        this.revoked,
        this.client.connection.owner,
        true,
      );
    } catch (error) {
      if (error instanceof MissingDataError || error instanceof MissingSegmentError) {
        try {
          this.prepareReadIO(
            handle,
            offset,
            chunks.reduce((sum, chunk) => sum + chunk.length, 0),
          );
          return -6;
        } catch (failure) {
          return -errno(failure);
        }
      }
      return -this.directFailure(handle, error);
    }
  }
  tryWrite(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    if (this.client.shared.isDirectDisabled()) return -58;
    if (this.resident)
      return this.residentIO(() => this.resident?.client?.tryWrite(handle, chunks, offset) ?? -6);
    if (this.client.shared.publication) return this.publishedWrite(handle, chunks, offset, true);
    if (!Number.isSafeInteger(offset) || offset < 0) return -28;
    try {
      if (!this.preparedWrite(handle)) return -6;
      const slot = this.directSlot(handle);
      if (!slot) return -8;
      chunks = fixedWriteSources(chunks);
      const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
      const written = this.immediateWrite(slot, handle, chunks, offset, total);
      if (written === "missing")
        return this.stagedIO(slot, handle, chunks, offset, false) as number;
      if (written === undefined)
        return this.prepareWriteIO(handle, chunks, offset, false, offset + total);
      // The segment arrived in the meantime, so a stage for this write is no longer needed.
      this.wroteDirectly(handle);
      return written;
    } catch (error) {
      return -this.immediateFailure(handle, error);
    }
  }
  /** The direct attempt of an immediate write. "missing" means a target page is in a segment
   * this agent lacks and nothing changed; undefined asks for the owner, as directWrite does. */
  private immediateWrite(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    total: number,
  ): number | undefined | "missing" {
    try {
      return this.client.shared.directWrite(
        slot,
        handle,
        chunks,
        offset,
        total,
        this.epoch,
        this.revoked,
        this.client.connection.owner,
        true,
      );
    } catch (error) {
      if (error instanceof MissingSegmentError) return "missing";
      throw error;
    }
  }
  tryAppend(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number {
    if (this.client.shared.isDirectDisabled()) return -58;
    if (this.resident)
      return this.residentIO(() => this.resident?.client?.tryAppend(handle, chunks) ?? -6);
    if (this.client.shared.publication) return this.publishedAppend(handle, chunks, true);
    try {
      if (!this.preparedWrite(handle)) return -6;
      const slot = this.directSlot(handle);
      if (!slot) return -8;
      chunks = fixedWriteSources(chunks);
      const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
      const result = this.immediateAppend(slot, handle, chunks, total);
      if (result === "missing") return this.stagedIO(slot, handle, chunks, 0, true);
      if (typeof result === "number") return this.prepareWriteIO(handle, chunks, 0, true, result);
      this.wroteDirectly(handle);
      return result;
    } catch (error) {
      return -this.immediateFailure(handle, error);
    }
  }
  private immediateAppend(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    total: number,
  ): { written: number; offset: number } | number | "missing" {
    try {
      return this.client.shared.directAppend(
        slot,
        handle,
        chunks,
        total,
        this.epoch,
        this.revoked,
        this.client.connection.owner,
        true,
      );
    } catch (error) {
      if (error instanceof MissingSegmentError) return "missing";
      throw error;
    }
  }
  private publicationInput(chunks: readonly Uint8Array[], bound: number): Uint8Array {
    chunks = fixedWriteSources(chunks);
    let length = 0;
    for (const chunk of chunks) length = Math.min(bound, length + chunk.length);
    const bytes = new Uint8ArrayConstructor(length);
    let at = 0;
    for (const chunk of chunks) {
      const count = Math.min(chunk.length, length - at);
      if (!count) break;
      typedArraySet(bytes, new Uint8ArrayConstructor(chunk.buffer, chunk.byteOffset, count), at);
      at += count;
    }
    return bytes;
  }
  private publishedAppend(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    nonblocking: boolean,
  ): { written: number; offset: number } | number {
    const result = this.publicationIO(handle, chunks, 0, true, nonblocking);
    return result;
  }
  private publishedWrite(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    nonblocking: boolean,
  ): number {
    const result = this.publicationIO(handle, chunks, offset, false, nonblocking);
    return typeof result === "number" ? result : result.written;
  }
  private publicationIO(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    append: boolean,
    nonblocking: boolean,
  ): { written: number; offset: number } | number {
    const domain = this.client.shared.publication!,
      connection = this.client.connection.publication!;
    let admission: PublicationAdmission | undefined;
    try {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new FilesystemError(28);
      if (nonblocking && !this.preparedWrite(handle)) return -6;
      const slot = this.directSlot(handle);
      if (!slot && nonblocking) return -8;
      // The admission covers exactly the bytes that commit. A retry of a staged write commits
      // the staged prefix, so it admits no more than that.
      const staged = nonblocking && mapHas(this.stagedWrites, handle);
      const bytes = this.publicationInput(
        chunks,
        staged ? Math.min(PAGE, domain.limits.inputBytes) : domain.limits.inputBytes,
      );
      const intent = append
        ? ({ kind: "append", handle } as const)
        : ({ kind: "write", handle, offset } as const);
      const admitted = domain.admit(
        connection.session,
        domain.next(connection.session),
        intent,
        bytes,
      );
      if (admitted.kind !== "admitted") throw new FilesystemError(29);
      admission = admitted.admission;
      return this.executePublicationIO(
        slot,
        handle,
        admitted.input,
        offset,
        append,
        nonblocking,
        admission,
      );
    } catch (error) {
      return -(nonblocking
        ? this.immediateFailure(handle, error)
        : this.directFailure(handle, error));
    } finally {
      if (admission) domain.cancel(connection.session, admission);
    }
  }
  private executePublicationIO(
    slot: number,
    handle: FileHandle,
    input: Uint8Array,
    offset: number,
    append: boolean,
    nonblocking: boolean,
    admission: PublicationAdmission,
  ): { written: number; offset: number } | number {
    if (!slot) return this.publicationFallback(handle, input, offset, append, admission);
    for (;;) {
      const result = this.blockingPublicationAttempt(
        slot,
        handle,
        input,
        offset,
        append,
        nonblocking,
        admission,
      );
      if (result === "missing")
        return this.stagedIO(slot, handle, [input], offset, append, admission);
      if (typeof result !== "number" || result >= 0) {
        if (nonblocking) this.wroteDirectly(handle);
        return result;
      }
      const size = -result;
      if (nonblocking) return this.prepareWriteIO(handle, [input], offset, append, size);
      this.client.call("grow", [handle, size]);
    }
  }
  private blockingPublicationAttempt(
    slot: number,
    handle: FileHandle,
    input: Uint8Array,
    offset: number,
    append: boolean,
    nonblocking: boolean,
    admission: PublicationAdmission,
  ): { written: number; offset: number } | number | "missing" {
    try {
      return this.attemptPublicationIO(slot, handle, input, offset, append, nonblocking, admission);
    } catch (error) {
      // An immediate caller never waits for the owner here: it stages the write instead.
      if (nonblocking && error instanceof MissingSegmentError) return "missing";
      if (!(error instanceof DirtyCapacityError) || error.permanent || nonblocking) throw error;
      return this.publicationFallback(handle, input, offset, append, admission);
    }
  }
  private attemptPublicationIO(
    slot: number,
    handle: FileHandle,
    input: Uint8Array,
    offset: number,
    append: boolean,
    nonblocking: boolean,
    admission: PublicationAdmission,
  ): { written: number; offset: number } | number {
    try {
      if (append) {
        const result = this.client.shared.directAppend(
          slot,
          handle,
          [input],
          input.length,
          this.epoch,
          this.revoked,
          this.client.connection.owner,
          nonblocking,
          admission,
        );
        return typeof result === "number" ? -result : result;
      }
      const result = this.client.shared.directWrite(
        slot,
        handle,
        [input],
        offset,
        input.length,
        this.epoch,
        this.revoked,
        this.client.connection.owner,
        nonblocking,
        admission,
      );
      return result === undefined ? -Math.max(1, offset + input.length) : result;
    } catch (error) {
      if (!(error instanceof MissingSegmentError) || nonblocking) throw error;
      return this.publicationFallback(handle, input, offset, append, admission);
    }
  }
  private publicationFallback(
    handle: FileHandle,
    input: Uint8Array,
    offset: number,
    append: boolean,
    admission: PublicationAdmission,
  ): { written: number; offset: number } | number {
    const completion = this.client.submit(
      append ? "append" : "write",
      append ? [handle] : [handle, offset],
      input,
      1024,
      admission,
    );
    try {
      return completion.wait();
    } finally {
      completion.release();
    }
  }
  ioReadiness(
    handle: FileHandle,
    writing: boolean,
  ): { readable: boolean; writable: boolean; hangup: boolean } {
    const pending = mapGet(this.ioPreparations, handle);
    // Only a writer waits for a staged write. A reader of the same handle never sees it.
    const stage = writing ? mapGet(this.stagedWrites, handle) : undefined;
    // A failed preparation is ready too: retrying the syscall delivers its errno, rather than
    // leaving poll asleep forever. Preserve that completion until the syscall consumes it.
    if (this.revoked()) return { readable: true, writable: true, hangup: true };
    if (this.client.shared.isDirectDisabled())
      return { readable: !writing, writable: writing, hangup: false };
    if (pending?.kind === "read")
      return { readable: pending.completion.ready, writable: false, hangup: false };
    if ((pending && !pending.completion.ready) || (stage && !stage.completion.ready))
      return { readable: false, writable: false, hangup: false };
    if (preparationFailed(pending?.completion) || preparationFailed(stage?.completion))
      return { readable: true, writable: true, hangup: false };
    try {
      if (!this.preparedIO(handle)) return { readable: false, writable: false, hangup: false };
      const slot = this.directSlot(handle);
      if (!slot) return { readable: true, writable: true, hangup: false };
      const ready = this.client.shared.directReadiness(
        slot,
        handle,
        writing,
        this.revoked,
        this.client.connection.owner,
      );
      // A finished staged write is consumed by its retry, which also prepares again when the
      // file is not resident. Report it writable unless a lock is busy right now.
      if (stage) return { readable: false, writable: ready !== false, hangup: false };
      // Cold polling selects a bounded range. Only the next syscall consumes its bytes.
      if (ready === undefined && writing) this.prepareIO(handle, { kind: "grow", size: 0 });
      if (ready === undefined && !writing) this.prepareReadIO(handle, 0, PAGE);
      return {
        readable: !writing && ready === true,
        writable: writing && ready === true,
        hangup: false,
      };
    } catch {
      return { readable: true, writable: true, hangup: false };
    }
  }
  /** True while a nonblocking filesystem preparation or staged write is still in flight. */
  ioPending(handle: FileHandle, writing: boolean): boolean {
    if (this.client.shared.isDirectDisabled()) return false;
    const preparation = mapGet(this.ioPreparations, handle);
    if (preparation && !preparation.completion.ready)
      return preparation.kind === "read" ? !writing : true;
    if (!writing) return false;
    const stage = mapGet(this.stagedWrites, handle);
    return stage !== undefined && !stage.completion.ready;
  }
  private cachedRead(handle: FileHandle, position: number) {
    const epoch = this.version();
    const cacheable =
      !this.resident &&
      !this.client.shared.publication &&
      !this.client.shared.isClientCacheDisabled();
    let cached = cacheable ? this.reads.get(handle) : undefined;
    if (
      !cacheable ||
      epoch & 1 ||
      cached?.epoch !== epoch ||
      position < cached.offset ||
      position >= cached.offset + cached.bytes.length
    ) {
      const completion = this.client.submit("read", [handle, PAGE, position]);
      try {
        cached = { offset: position, bytes: completion.wait(), epoch: completion.epoch };
        if (!cacheable) return cached;
        if (this.reads.size >= 16) this.reads.clear();
        this.reads.set(handle, cached);
      } finally {
        completion.release();
      }
    }
    return cached;
  }
  private workspaceRead(handle: number, chunks: readonly Uint8Array[], offset: number): number {
    try {
      let requested = 0;
      for (const chunk of chunks) requested += chunk.length;
      if (requested > PAGE) throw new FilesystemError(6);
      const bytes: Uint8Array = this.client.call("read", [handle, requested, offset]);
      let at = 0;
      for (const chunk of chunks) {
        const count = Math.min(chunk.length, bytes.length - at);
        if (count > 0) typedArraySet(chunk, bytes.subarray(at, at + count));
        at += count;
      }
      return bytes.length;
    } catch (error) {
      return -errno(error);
    }
  }
  private workspaceWrite(
    handle: number,
    chunks: readonly Uint8Array[],
    offset: number,
    append: false,
  ): number;
  private workspaceWrite(
    handle: number,
    chunks: readonly Uint8Array[],
    offset: number,
    append: true,
  ): number | { written: number; offset: number };
  private workspaceWrite(
    handle: number,
    chunks: readonly Uint8Array[],
    offset: number,
    append: boolean,
  ): number | { written: number; offset: number } {
    try {
      chunks = fixedWriteSources(chunks);
      let length = 0;
      for (const chunk of chunks) length += typedArrayLength(chunk);
      if (length > PAGE) throw new FilesystemError(6);
      const bytes = new Uint8ArrayConstructor(length);
      let at = 0;
      for (const chunk of chunks) {
        typedArraySet(bytes, chunk, at);
        at += typedArrayLength(chunk);
      }
      return this.client.call(
        append ? "append" : "write",
        append ? [handle] : [handle, offset],
        bytes,
      );
    } catch (error) {
      return -errno(error);
    }
  }
  read(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    if (this.client.connection.residentPublication?.kind === "file")
      return this.client.tryRead(handle, chunks, offset);
    if (this.resident) return this.workspaceRead(handle, chunks, offset);
    if (!Number.isSafeInteger(offset) || offset < 0) return -28; // EINVAL: positions are never negative.
    if (this.client.shared.isDirectDisabled()) return this.readUnloaded(handle, chunks, offset);
    const slot = this.directSlot(handle);
    if (slot) {
      try {
        return this.client.shared.directRead(
          slot,
          handle,
          chunks,
          offset,
          this.revoked,
          this.client.connection.owner,
        );
      } catch (error) {
        // Either way the direct read refused before it changed any destination byte.
        if (error instanceof MissingSegmentError)
          return this.readThroughOwner(handle, chunks, offset);
        if (!(error instanceof MissingDataError)) return -this.directFailure(handle, error);
        return this.readUnloaded(handle, chunks, offset);
      }
    }
    const progress = { total: 0 };
    try {
      for (const chunk of chunks) {
        if (this.readCachedChunk(handle, chunk, offset, progress)) break;
      }
      return progress.total;
    } catch (error) {
      return progress.total || -errno(error);
    }
  }
  private readCachedChunk(
    handle: FileHandle,
    chunk: Uint8Array,
    offset: number,
    progress: { total: number },
  ): boolean {
    let at = 0;
    while (at < chunk.length) {
      const position = offset + progress.total;
      const cached = this.cachedRead(handle, position);
      const start = position - cached.offset;
      const count = Math.min(chunk.length - at, cached.bytes.length - start);
      if (this.version() !== cached.epoch) continue;
      chunk.set(cached.bytes.subarray(start, start + count), at);
      at += count;
      progress.total += count;
      if (!count || (cached.bytes.length < PAGE && start + count === cached.bytes.length))
        return true;
    }
    return false;
  }
  write(handle: FileHandle, chunks: readonly Uint8Array[], offset: number): number {
    if (this.client.connection.residentPublication?.kind === "file")
      return this.client.tryWrite(handle, chunks, offset);
    if (this.resident) return this.workspaceWrite(handle, chunks, offset, false);
    if (this.client.shared.publication) return this.publishedWrite(handle, chunks, offset, false);
    if (!Number.isSafeInteger(offset) || offset < 0) return -28; // EINVAL: positions are never negative.
    chunks = fixedWriteSources(chunks);
    if (this.client.shared.isDirectDisabled()) {
      try {
        const data = copyBoundedWriteChunks(chunks, chunkLength(chunks));
        return this.client.call("write", [handle, offset], data);
      } catch (error) {
        return -errno(error);
      }
    }
    const slot = this.directSlot(handle);
    if (slot) return this.writeToSlot(slot, handle, chunks, offset);
    let total = 0;
    try {
      for (const chunk of chunks)
        for (let at = 0; at < chunk.length; at += PAGE)
          total += this.client.call(
            "write",
            [handle, offset + total],
            chunk.subarray(at, at + PAGE),
          );
      return total;
    } catch (error) {
      return total || -errno(error);
    }
  }
  private writeToSlot(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
  ): number {
    let total = 0;
    for (let i = 0; i < chunks.length; i++) total += chunks[i]!.length;
    try {
      if (!total) {
        if (this.revoked()) throw new FilesystemError(11);
        return 0;
      }
      return this.blockingDirectWrite(slot, handle, chunks, offset, total);
    } catch (error) {
      if (!(error instanceof MissingSegmentError)) return -this.directFailure(handle, error);
      try {
        const data = copyWriteChunks(chunks, total);
        return this.client.call("write", [handle, offset], data);
      } catch (failure) {
        return -errno(failure);
      }
    }
  }
  private blockingDirectWrite(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    offset: number,
    total: number,
  ): number {
    for (;;) {
      // Capacity is rechecked under the file lock. A truncate can reclaim pages between
      // retries, so grow only after both locks exit.
      let written: number | undefined;
      const changed = this.client.shared.dirtyAdmission.change;
      try {
        written = this.client.shared.directWrite(
          slot,
          handle,
          chunks,
          offset,
          total,
          this.epoch,
          this.revoked,
          this.client.connection.owner,
        );
      } catch (error) {
        if (!(error instanceof DirtyCapacityError) || error.permanent) throw error;
        this.client.call("dirtyWait", [handle, changed]);
        continue;
      }
      if (written !== undefined) return written;
      this.client.call("grow", [handle, offset + total]);
    }
  }
  append(
    handle: FileHandle,
    chunks: readonly Uint8Array[],
  ): { written: number; offset: number } | number {
    if (this.client.connection.residentPublication?.kind === "file")
      return this.client.tryAppend(handle, chunks);
    if (this.resident) return this.workspaceWrite(handle, chunks, 0, true);
    if (this.client.shared.publication) return this.publishedAppend(handle, chunks, false);
    chunks = fixedWriteSources(chunks);
    let total = 0;
    for (let i = 0; i < chunks.length; i++) total += chunks[i]!.length;
    if (this.client.shared.isDirectDisabled()) {
      try {
        const data = copyBoundedWriteChunks(chunks, total);
        return this.client.call("append", [handle], data);
      } catch (error) {
        return -errno(error);
      }
    }
    const fallback = () => {
      const data = copyWriteChunks(chunks, total);
      return this.client.call("append", [handle], data);
    };
    const slot = this.directSlot(handle);
    try {
      if (!slot) return fallback();
      return this.blockingDirectAppend(slot, handle, chunks, total);
    } catch (error) {
      if (error instanceof MissingSegmentError) {
        try {
          return fallback();
        } catch (failure) {
          return -errno(failure);
        }
      }
      return -this.directFailure(handle, error);
    }
  }
  private blockingDirectAppend(
    slot: number,
    handle: FileHandle,
    chunks: readonly Uint8Array[],
    total: number,
  ): { written: number; offset: number } {
    for (;;) {
      let result: ReturnType<SharedFilesystemState["directAppend"]>;
      const changed = this.client.shared.dirtyAdmission.change;
      try {
        result = this.client.shared.directAppend(
          slot,
          handle,
          chunks,
          total,
          this.epoch,
          this.revoked,
          this.client.connection.owner,
        );
      } catch (error) {
        if (!(error instanceof DirtyCapacityError) || error.permanent) throw error;
        this.client.call("dirtyWait", [handle, changed]);
        continue;
      }
      if (typeof result !== "number") return result;
      this.client.call("grow", [handle, result]);
    }
  }
  private publishedMetadata(
    intent: Extract<MutationIntent, { kind: "resize" | "setTimes" }>,
  ): number {
    const domain = this.client.shared.publication!,
      session = this.client.connection.publication!.session;
    let admission: PublicationAdmission | undefined;
    try {
      if (intent.kind === "resize" && (!Number.isSafeInteger(intent.size) || intent.size < 0))
        throw new FilesystemError(28);
      const input = new Uint8ArrayConstructor();
      const admitted = domain.admit(session, domain.next(session), intent, input);
      if (admitted.kind !== "admitted") throw new FilesystemError(29);
      admission = admitted.admission;
      const result = this.attemptMetadata(intent, admission);
      if (result !== undefined) return result;
      const args =
        intent.kind === "resize"
          ? [intent.handle, intent.size, intent.truncate]
          : [intent.handle, intent.atime, intent.mtime];
      const completion = this.client.submit(intent.kind, args, input, 1024, admission);
      try {
        return completion.wait();
      } finally {
        completion.release();
      }
    } catch (error) {
      return errno(error);
    } finally {
      if (admission) domain.cancel(session, admission);
    }
  }
  private attemptMetadata(
    intent: Extract<MutationIntent, { kind: "resize" | "setTimes" }>,
    admission: PublicationAdmission,
  ): number | undefined {
    if (!this.isOpen(intent.handle) || !this.client.shared.hasFile(intent.handle)) return undefined;
    try {
      return this.client.shared.mutate(
        this.epoch,
        this.revoked,
        () => {
          if (intent.kind === "setTimes")
            return this.client.shared.setTimes(
              intent.handle,
              intent.atime,
              intent.mtime,
              fileTimeNow(),
              this.revoked,
              this.client.connection.owner,
              admission,
            );
          const info = this.client.shared.info(intent.handle, this.revoked);
          if (!info) throw new FilesystemError(8);
          if ((intent.truncate && intent.size < info.size) || intent.size > info.capacity)
            return undefined;
          return this.client.shared.resize(
            intent.handle,
            intent.size,
            intent.truncate,
            this.revoked,
            this.client.connection.owner,
            admission,
          );
        },
        this.client.connection.owner,
      );
    } catch (error) {
      if (
        error instanceof MissingSegmentError ||
        error instanceof MissingDataError ||
        error instanceof DirtyCapacityError
      )
        return undefined;
      throw error;
    }
  }
  private callMetadata(operation: "resize" | "setTimes", args: unknown[]): number {
    try {
      return this.client.call(operation, args);
    } catch (error) {
      return errno(error);
    }
  }
  resize(handle: FileHandle, size: number, truncate: boolean): number {
    if (this.client.shared.publication)
      return this.publishedMetadata({ kind: "resize", handle, size, truncate });
    if (
      !this.client.shared.publication &&
      !this.client.shared.isDirectDisabled() &&
      this.isOpen(handle) &&
      this.client.shared.hasFile(handle)
    ) {
      try {
        const result = this.client.shared.mutate(
          this.epoch,
          this.revoked,
          () => {
            const info = this.client.shared.info(handle, this.revoked);
            if (!info) throw new FilesystemError(8);
            if (info.mode !== undefined && !(info.mode & 0o200)) throw new FilesystemError(2);
            // Recheck under the global lock: an append may have turned this into a shrink,
            // or a service shrink may have reclaimed the capacity sampled by the caller.
            if ((truncate && size < info.size) || size > info.capacity) return undefined;
            return this.client.shared.resize(
              handle,
              size,
              truncate,
              this.revoked,
              this.client.connection.owner,
            );
          },
          this.client.connection.owner,
        );
        return result === undefined ? this.client.call("resize", [handle, size, truncate]) : result;
      } catch (error) {
        if (
          error instanceof DirtyCapacityError ||
          error instanceof MissingSegmentError ||
          error instanceof MissingDataError
        )
          return this.callMetadata("resize", [handle, size, truncate]);
        return errno(error);
      }
    }
    return this.callMetadata("resize", [handle, size, truncate]);
  }
  setTimes(handle: FileHandle, atime: FileTime | null, mtime: FileTime | null): number {
    if ((atime !== null && !isFileTime(atime)) || (mtime !== null && !isFileTime(mtime))) return 28;
    if (this.client.shared.publication)
      return this.publishedMetadata({ kind: "setTimes", handle, atime, mtime });
    if (
      !this.client.shared.publication &&
      !this.client.shared.isDirectDisabled() &&
      this.isOpen(handle) &&
      this.client.shared.hasFile(handle)
    ) {
      try {
        return this.client.shared.mutate(
          this.epoch,
          this.revoked,
          () =>
            this.client.shared.setTimes(
              handle,
              atime,
              mtime,
              fileTimeNow(),
              this.revoked,
              this.client.connection.owner,
            ),
          this.client.connection.owner,
        );
      } catch (error) {
        if (error instanceof DirtyCapacityError)
          return this.callMetadata("setTimes", [handle, atime, mtime]);
        return errno(error);
      }
    }
    return this.callMetadata("setTimes", [handle, atime, mtime]);
  }
}
