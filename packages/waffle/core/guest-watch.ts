import {
  FilesystemError,
  type FileHandle,
  type WatchBatch,
  type WatchDrainResult,
  type WatchFileSystem,
} from "./filesystem.js";
import { EAGAIN, EBADF, ECANCELED, ENOTSUP } from "./control/errno.js";
import { pathByteLength, writePathBytes } from "./path-bytes.js";
import {
  arrayAppend,
  atomicsLoad,
  MapConstructor,
  mapDelete,
  mapFirst,
  mapForEach,
  mapGet,
  mapSet,
  mapSize,
  objectFreeze,
} from "../proc/intrinsics/core.js";
import { WatchBatchKind } from "./watch-batch-kind.js";

// Guest watch ids and their records: the runtime_fs watch_* contract in docs/host-abi.md.
const CHANGE = 1;
const RENAME = 2;
const OVERFLOW = 3;
const NULL_NAME = 0xffffffff;
const LAST_ID = 0xffffffff;
/** The root's watch cells: the word that moves on every committed record and revocation. */
const WATCH_COMMIT_WORD = 3;

/** What a guest's network wait needs to know about its filesystem watches. */
export interface GuestWatchReadiness {
  /** At least one open watch has not reached its end. */
  readonly active: boolean;
  /** The root's watch cells; index 3 moves on every committed watch record and revocation. */
  readonly word: Int32Array;
  /** Unrevoked, unended watches have queued records or an unobserved commit. */
  pending(): boolean;
}

/** What one guest watch read returns: records, a buffer too short for the next record, one
 * watch's own error, or a failure of the read itself. */
export const GuestWatchReadKind = objectFreeze({
  RECORDS: "records",
  SHORT: "short",
  WATCH_ERROR: "watch_error",
  ERROR: "error",
} as const);

export type GuestWatchRead =
  | {
      readonly kind: typeof GuestWatchReadKind.RECORDS;
      readonly records: readonly Uint8Array[];
      readonly length: number;
    }
  | { readonly kind: typeof GuestWatchReadKind.SHORT; readonly needed: number }
  | { readonly kind: typeof GuestWatchReadKind.ERROR; readonly errno: number };

export type GuestWatchNext =
  | {
      readonly kind: typeof GuestWatchReadKind.RECORDS;
      readonly id: number;
      readonly records: readonly Uint8Array[];
      readonly length: number;
    }
  | { readonly kind: typeof GuestWatchReadKind.SHORT; readonly id: number; readonly needed: number }
  | {
      readonly kind: typeof GuestWatchReadKind.WATCH_ERROR;
      readonly id: number;
      readonly errno: number;
    }
  | { readonly kind: typeof GuestWatchReadKind.ERROR; readonly errno: number };

interface Watch {
  readonly id: number;
  readonly service: number;
  observed: number;
  queue: Uint8Array[];
  head: number;
  ended: boolean;
  errno: number;
}

const END: GuestWatchRead = { kind: GuestWatchReadKind.RECORDS, records: [], length: 0 };

function failure(errno: number): {
  readonly kind: typeof GuestWatchReadKind.ERROR;
  readonly errno: number;
} {
  return { kind: GuestWatchReadKind.ERROR, errno };
}

function watchError(id: number, errno: number): GuestWatchNext {
  return { kind: GuestWatchReadKind.WATCH_ERROR, id, errno };
}

function nextOf(id: number, result: GuestWatchRead): GuestWatchNext {
  return result.kind === GuestWatchReadKind.ERROR
    ? watchError(id, result.errno)
    : { ...result, id };
}

function rotate(map: Map<number, Watch>, watch: Watch): void {
  mapDelete(map, watch.id);
  mapSet(map, watch.id, watch);
}

/** Process-local watch ids over the opener's filesystem session. Ids are never reused. */
export class GuestWatchTable implements GuestWatchReadiness {
  #fs: WatchFileSystem;
  /**
   * This table's drain group on the session, named by the service when the table opens a watch
   * with none open (0 otherwise). The service reclaims a group with its last watch. Tables sharing
   * a session drain only their own watches.
   */
  #group = 0;
  #watches!: Map<number, Watch>;
  #byService!: Map<number, Watch>;
  #buffered!: Map<number, Watch>;
  #errored!: Map<number, Watch>;
  #ended!: Map<number, Watch>;
  #nextId = 1;
  #revocationNotified = false;
  #activeCount = 0;
  #observedGen = 0;
  #observedCount = 0;
  #tableObserved: number | undefined;
  #drainMore = false;
  #noDrain = false;
  #flip = false;

  constructor(fs: WatchFileSystem) {
    this.#fs = fs;
    this.drop();
  }

  get word(): Int32Array {
    return this.#fs.cells;
  }

  get active(): boolean {
    return this.#activeCount > 0;
  }

  #useDrain(): boolean {
    if (typeof this.#fs.drain !== "function" || this.#noDrain) return false;
    if (this.#fs.canDrain === false) {
      this.#tableObserved = undefined;
      this.#drainMore = false;
      return false;
    }
    return true;
  }

  #allObserved(generation: number): boolean {
    return (
      (this.#observedCount === this.#activeCount && this.#observedGen === generation) ||
      (this.#useDrain() && !this.#drainMore && this.#tableObserved === generation)
    );
  }

  pending(): boolean {
    if (this.#fs.revoked)
      return !!this.#fs.remote && !this.#revocationNotified && this.#activeCount > 0;
    return (
      this.#activeCount > 0 &&
      (mapSize(this.#buffered) > 0 ||
        mapSize(this.#errored) > 0 ||
        !this.#allObserved(atomicsLoad(this.#fs.cells, WATCH_COMMIT_WORD)))
    );
  }

  /** A read may return records, end or an error; never consumes watch state. */
  ready(): boolean {
    if (!mapSize(this.#watches)) return false;
    return (
      this.#fs.revoked ||
      mapSize(this.#buffered) > 0 ||
      mapSize(this.#errored) > 0 ||
      mapSize(this.#ended) > 0 ||
      (this.#activeCount > 0 && !this.#allObserved(atomicsLoad(this.#fs.cells, WATCH_COMMIT_WORD)))
    );
  }

  #setObserved(watch: Watch, generation: number): void {
    if (watch.observed === generation) return;
    if (!watch.ended) {
      if (watch.observed === this.#observedGen) this.#observedCount--;
      if (generation !== this.#observedGen) {
        this.#observedGen = generation;
        this.#observedCount = 1;
      } else this.#observedCount++;
    }
    watch.observed = generation;
  }

  /** The watch may hold records the service has not returned, whatever the counter says. */
  #unobserve(watch: Watch): void {
    if (!watch.ended && watch.observed === this.#observedGen) this.#observedCount--;
    watch.observed = NaN;
  }

  #markEnded(watch: Watch): void {
    if (watch.ended) return;
    this.#closeService(watch);
    watch.ended = true;
    this.#released();
    if (watch.observed === this.#observedGen) this.#observedCount--;
    watch.errno = 0;
    mapDelete(this.#byService, watch.service);
    mapDelete(this.#buffered, watch.id);
    mapDelete(this.#errored, watch.id);
    mapSet(this.#ended, watch.id, watch);
  }

  /** Throws FilesystemError from the service. */
  open(handle: FileHandle, recursive: boolean): number {
    if (this.#nextId > LAST_ID) throw new FilesystemError(EAGAIN, "watch ids exhausted");
    const observed = atomicsLoad(this.#fs.cells, WATCH_COMMIT_WORD);
    const service = this.#fs.open(handle, recursive, this.#group);
    if (this.#group === 0) this.#group = service;
    const id = this.#nextId++;
    const watch: Watch = { id, service, observed: NaN, queue: [], head: 0, ended: false, errno: 0 };
    mapSet(this.#watches, id, watch);
    mapSet(this.#byService, service, watch);
    this.#activeCount++;
    this.#setObserved(watch, observed);
    return id;
  }

  /** Scoped to `id`; never drains other watches. Throws FilesystemError when the service read fails. */
  read(id: number, capacity: number): GuestWatchRead {
    const watch = mapGet(this.#watches, id);
    if (!watch) return failure(EBADF);
    if (watch.ended) return END;
    if (watch.head < watch.queue.length) return this.#takeFrom(watch, capacity);
    const force = watch.errno !== 0;
    if (force) {
      watch.errno = 0;
      mapDelete(this.#errored, id);
    }
    return this.#refillSingle(watch, force) ?? this.#takeFrom(watch, capacity);
  }

  /** Read the next ready watch without scanning idle ones. Returns EAGAIN when nothing is ready. */
  readNext(capacity: number): GuestWatchNext {
    if (!mapSize(this.#watches)) return failure(EAGAIN);
    if (this.#fs.revoked) {
      if (this.#fs.remote) this.#revocationNotified = true;
      const first = mapFirst(this.#watches)!;
      rotate(this.#watches, first);
      return watchError(first.id, ECANCELED);
    }
    if (
      this.#useDrain() &&
      (mapSize(this.#buffered) || mapSize(this.#errored) || !this.#drainService())
    )
      return this.#takeNextReady(capacity);
    return this.#readNextFallback(capacity);
  }

  #takeNextReady(capacity: number): GuestWatchNext {
    const buffered = mapFirst(this.#buffered);
    if (buffered) {
      const read = this.#takeFrom(buffered, capacity);
      if (buffered.head < buffered.queue.length) rotate(this.#buffered, buffered);
      return nextOf(buffered.id, read);
    }
    const ended = mapFirst(this.#ended);
    const errored = mapFirst(this.#errored);
    const pick = this.#flip ? (ended ?? errored) : (errored ?? ended);
    if (!pick) return failure(EAGAIN);
    this.#flip = !pick.ended;
    if (pick.ended) {
      rotate(this.#ended, pick);
      return nextOf(pick.id, END);
    }
    const errno = pick.errno;
    pick.errno = 0;
    this.#unobserve(pick);
    this.#drainMore = true;
    mapDelete(this.#errored, pick.id);
    return watchError(pick.id, errno);
  }

  #readNextFallback(capacity: number): GuestWatchNext {
    let result: GuestWatchNext | undefined;
    let reported: Watch | undefined;
    mapForEach(this.#watches, (watch) => {
      if (result) return;
      try {
        const read = this.read(watch.id, capacity);
        if (read.kind !== GuestWatchReadKind.ERROR || read.errno !== EAGAIN) {
          result = nextOf(watch.id, read);
          reported = watch;
        }
      } catch (error) {
        if (!(error instanceof FilesystemError)) throw error;
        result = watchError(watch.id, error.errno);
        reported = watch;
      }
    });
    if (reported) rotate(this.#watches, reported);
    return result ?? failure(EAGAIN);
  }

  /** Throws FilesystemError when the service close fails; the id then stays open for a retry. */
  close(id: number): number {
    const watch = mapGet(this.#watches, id);
    if (!watch) return EBADF;
    if (!watch.ended) {
      this.#closeService(watch);
      mapDelete(this.#byService, watch.service);
      this.#released();
      if (watch.observed === this.#observedGen) this.#observedCount--;
    }
    mapDelete(this.#buffered, id);
    mapDelete(this.#errored, id);
    mapDelete(this.#ended, id);
    mapDelete(this.#watches, id);
    if (!mapSize(this.#watches)) {
      this.#tableObserved = undefined;
      this.#drainMore = false;
    }
    return 0;
  }

  /** One service watch closed; the service reclaims the group with the last one. */
  #released(): void {
    if (--this.#activeCount === 0) this.#group = 0;
  }

  #closeService(watch: Watch): void {
    if (this.#fs.revoked) return;
    try {
      this.#fs.close(watch.service);
    } catch (error) {
      if (!(error instanceof FilesystemError) || error.errno !== ECANCELED) throw error;
    }
  }

  /** Forget every id without service calls; the session's close releases subscriptions. */
  drop(): void {
    this.#watches = new MapConstructor();
    this.#byService = new MapConstructor();
    this.#buffered = new MapConstructor();
    this.#errored = new MapConstructor();
    this.#ended = new MapConstructor();
    this.#activeCount = this.#observedCount = 0;
    this.#tableObserved = undefined;
    this.#drainMore = false;
    this.#group = 0;
  }

  /** `generation` is undefined when the service may still hold records for this watch. */
  #applyBatch(watch: Watch, batch: WatchBatch, generation: number | undefined): boolean {
    if (batch.kind === WatchBatchKind.closed) {
      this.#markEnded(watch);
      return true;
    }
    if (generation === undefined) this.#unobserve(watch);
    else this.#setObserved(watch, generation);
    watch.queue = encodeBatch(batch);
    watch.head = 0;
    if (watch.queue.length) mapSet(this.#buffered, watch.id, watch);
    return false;
  }

  /** Drain ready watches in one service RPC. Returns true if drain is unsupported. */
  #drainService(): boolean {
    const generation = atomicsLoad(this.#fs.cells, WATCH_COMMIT_WORD);
    if (!this.#drainMore && this.#allObserved(generation)) return false;
    const previous = this.#tableObserved;
    this.#tableObserved = generation;
    let drained: WatchDrainResult;
    try {
      drained = this.#fs.drain!(this.#group);
    } catch (error) {
      if (error instanceof FilesystemError && error.errno === ENOTSUP) {
        this.#tableObserved = undefined;
        this.#drainMore = false;
        if (this.#fs.canDrain === undefined) this.#noDrain = true;
        return true;
      }
      this.#tableObserved = previous;
      throw error;
    }
    this.#drainMore = drained.more;
    // A partial drain may have split a watch's records. Each watch in it stays unobserved, so it
    // reads as ready until its own read reaches the service; that read observes it again.
    const observed = drained.more ? undefined : generation;
    for (let index = 0; index < drained.entries.length; index++) {
      const entry = drained.entries[index]!;
      const watch = mapGet(this.#byService, entry.id);
      if (!watch || watch.ended) continue;
      if ("errno" in entry) {
        watch.errno = entry.errno;
        mapSet(this.#errored, watch.id, watch);
      } else {
        this.#applyBatch(watch, entry.batch, observed);
      }
    }
    return false;
  }

  #refillSingle(watch: Watch, force: boolean): GuestWatchRead | undefined {
    if (this.#fs.revoked) {
      if (this.#fs.remote) this.#revocationNotified = true;
      return failure(ECANCELED);
    }
    const generation = atomicsLoad(this.#fs.cells, WATCH_COMMIT_WORD);
    if (
      !force &&
      !this.#fs.remote &&
      (generation === watch.observed ||
        (this.#useDrain() && !this.#drainMore && generation === this.#tableObserved))
    )
      return failure(EAGAIN);
    if (this.#applyBatch(watch, this.#fs.read(watch.service), generation)) return END;
    if (!watch.queue.length) return failure(EAGAIN);
  }

  #takeFrom(watch: Watch, capacity: number): GuestWatchRead {
    const records: Uint8Array[] = [];
    let length = 0;
    while (watch.head < watch.queue.length) {
      const record = watch.queue[watch.head]!;
      if (length + record.length > capacity) break;
      if (record[0] === OVERFLOW) this.#markEnded(watch);
      arrayAppend(records, record);
      length += record.length;
      watch.head++;
    }
    if (!length) return { kind: GuestWatchReadKind.SHORT, needed: watch.queue[watch.head]!.length };
    if (watch.head === watch.queue.length) {
      watch.queue = [];
      watch.head = 0;
      mapDelete(this.#buffered, watch.id);
    }
    return { kind: GuestWatchReadKind.RECORDS, records, length };
  }
}

function encodeBatch(
  batch: Exclude<WatchBatch, { kind: typeof WatchBatchKind.closed }>,
): Uint8Array[] {
  if (batch.kind === WatchBatchKind.overflow) return [encodeRecord(OVERFLOW, null)];
  const records: Uint8Array[] = [];
  for (let index = 0; index < batch.events.length; index++) {
    const event = batch.events[index]!;
    arrayAppend(records, encodeRecord(event.type === "change" ? CHANGE : RENAME, event.name));
  }
  return records;
}

/** u8 type, three zero bytes, u32le name length or NULL_NAME, name bytes padded to 4. */
function encodeRecord(type: number, name: string | null): Uint8Array {
  const size = name === null ? 0 : pathByteLength(name);
  const record = new Uint8Array(8 + ((size + 3) & ~3));
  const length = name === null ? NULL_NAME : size;
  record[0] = type;
  record[4] = length & 0xff;
  record[5] = (length >>> 8) & 0xff;
  record[6] = (length >>> 16) & 0xff;
  record[7] = length >>> 24;
  if (name !== null) writePathBytes(name, record.subarray(8, 8 + size));
  return record;
}
