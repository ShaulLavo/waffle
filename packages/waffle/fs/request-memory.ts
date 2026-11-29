import { FilesystemError } from "../core/filesystem.js";
import { FilesystemSection } from "../core/filesystem-section.js";
import type { FilesystemConnection, FilesystemIdentity } from "./protocol.js";
import type { ArenaSource, Headroom } from "../memory/reservations.js";
import {
  Int32ArrayConstructor,
  BigInt64ArrayConstructor,
  typedArrayLength,
  objectFreeze,
  atomicsLoad,
  atomicsStore,
  atomicsAdd,
  atomicsExchange,
  atomicsCompareExchange,
  atomicsNotify,
} from "../proc/intrinsics/core.js";
import {
  BigIntConstructor,
  Uint8ArrayConstructor,
  typedArrayFill,
  arrayBufferLength,
  RangeErrorConstructor,
  SharedArrayBufferConstructor,
  atomicsWaitAsyncFor,
  sharedArrayBufferByteLength,
  sharedArrayBufferMaxByteLength,
  sharedArrayBufferGrow,
  createGrowableSharedArrayBuffer,
  isSharedArrayBuffer,
  SetConstructor,
  setAdd,
  setDelete,
  WeakMapConstructor,
  weakMapGet,
  weakMapSet,
} from "../proc/intrinsics/host.js";

import { PAGE } from "./storage/shared-capacity.js";

export const REQUEST_HEADER = 32;
// Teardown loops recheck their state, so a bounded wait survives WebKit losing a waitAsync wake.
const TEARDOWN_RECHECK_MS = 50;
export const REQUEST_BUDGET_BYTES = 32;
export const REQUEST_CONTROL_BYTES = 72;
/** Inputs above this size travel as a transferred private buffer. */
export const REQUEST_INLINE_BYTES = PAGE;
/** First-fit proof for 1,024 live blocks of at most 65,584 bytes; memory/reservations.ts mirrors it. */
export const REQUEST_ARENA_BYTES = 134_316_032;
export const FALLBACK_REQUEST_CONNECTION_BYTES = 64 * 1024 * 1024;
/** @public Hard transport bounds; retained backing and live request counts are separate quotas. */
export const FILESYSTEM_REQUEST_LIMITS = objectFreeze({
  bytes: 8 * 2 ** 30,
  connectionBytes: 2 ** 31 - 4096,
  connections: 65536,
  outstanding: 1024,
  totalOutstanding: 4096,
} as const);
const PREFIX = 16;
const C = {
  generation: 0,
  closed: 1,
  used: 2,
  retired: 3,
  count: 4,
  bytes: 5,
  retirementError: 6,
  sections: 7,
  private: 8,
} as const;
const B = { generation: 4, probe: 5, pending: 7 } as const;
export const REQUEST_CLIENT = 1,
  REQUEST_SERVICE = 2;

export interface FilesystemRequestMemory {
  readonly budget: SharedArrayBuffer;
  readonly control: SharedArrayBuffer;
  readonly data: SharedArrayBuffer;
  readonly generation: number;
}
export interface FilesystemRequestBuffer {
  readonly memory: FilesystemRequestMemory;
  readonly id: number;
  readonly offset: number;
  readonly length: number;
  /** Private input length, zero when the input is inline. Never a reference to the payload. */
  readonly privateBytes: number;
}
export function captureRequestMemory(memory: unknown): FilesystemRequestMemory {
  if (
    !memory ||
    typeof memory !== "object" ||
    !("generation" in memory) ||
    !("control" in memory) ||
    !("budget" in memory) ||
    !("data" in memory)
  )
    throw new FilesystemError(28, "invalid filesystem request memory");
  const generation = memory.generation,
    state = memory.control,
    budget = memory.budget,
    data = memory.data;
  if (
    typeof generation !== "number" ||
    !Number.isInteger(generation) ||
    generation <= 0 ||
    generation > 65536 ||
    !isSharedArrayBuffer(state) ||
    sharedArrayBufferByteLength(state) !== REQUEST_CONTROL_BYTES ||
    !isSharedArrayBuffer(budget) ||
    sharedArrayBufferByteLength(budget) !== REQUEST_BUDGET_BYTES ||
    !isSharedArrayBuffer(data)
  )
    throw new FilesystemError(28, "invalid filesystem request memory");
  return objectFreeze({ budget, control: state, data, generation });
}

interface Construction {
  allocateShared(bytes: number, maximum?: number): SharedArrayBuffer;
}
export type RequestArenaAllocator = (bytes: number, maximum: number) => SharedArrayBuffer;
interface Arena {
  control: SharedArrayBuffer;
  readonly data: SharedArrayBuffer;
  revocation: SharedArrayBuffer;
  generation: number;
  stranded: boolean;
  formerServiceSender?: { readonly port: MessagePort; transferred: boolean };
}
function transportErrorMessage(reason: FilesystemTransportError["reason"]): string {
  if (reason === "messageerror") return "Filesystem connection could not deserialize a message";
  if (reason === "protocol") return "Filesystem connection received an invalid control message";
  return "Filesystem connection incarnation is closed";
}
export class FilesystemTransportError extends FilesystemError {
  readonly code = "CLOSED";
  constructor(readonly reason: "messageerror" | "stale" | "protocol") {
    super(29, transportErrorMessage(reason));
    this.name = "FilesystemTransportError";
  }
}
const MASK = 0xffffffffn;
function tagged(generation: number, value: number): bigint {
  return (BigIntConstructor(generation) << 32n) | BigIntConstructor(value);
}
interface ControlView {
  readonly words: BigInt64Array;
  /** The generation, as a word's high half reads after `>> 32n`. */
  readonly tag: bigint;
  /** The generation already shifted into place, ready to combine with a value. */
  readonly high: bigint;
}
/** Captured memory is frozen and its control buffer has a fixed length, so one view and one tag
 * serve its whole lifetime. A reused arena gets a new control buffer and so a new record. Every
 * request checks the control words several times; building them per check was most of the cost. */
const controlViews = new WeakMapConstructor<FilesystemRequestMemory, ControlView>();
function view(memory: FilesystemRequestMemory): ControlView {
  const cached = weakMapGet(controlViews, memory);
  if (cached) return cached;
  const created: ControlView = objectFreeze({
    words: new BigInt64ArrayConstructor(memory.control),
    tag: BigIntConstructor(memory.generation),
    high: tagged(memory.generation, 0),
  });
  weakMapSet(controlViews, memory, created);
  return created;
}
function control(memory: FilesystemRequestMemory): BigInt64Array {
  return view(memory).words;
}
function current(memory: FilesystemRequestMemory): boolean {
  const { words, tag } = view(memory);
  return atomicsLoad(words, C.generation) >> 32n === tag;
}
function readWord(words: BigInt64Array, generation: bigint, index: number): number {
  const word = atomicsLoad(words, index);
  if (word >> 32n !== generation) throw new FilesystemTransportError("stale");
  return Number(word & MASK);
}
function get(memory: FilesystemRequestMemory, index: number): number {
  const { words, tag } = view(memory);
  return readWord(words, tag, index);
}
/** Returns the stored value, or undefined when the generation has moved on and nothing changed. */
function update(
  memory: FilesystemRequestMemory,
  index: number,
  value: (previous: number) => number,
): number | undefined {
  const { words, tag, high } = view(memory);
  for (;;) {
    const previous = atomicsLoad(words, index);
    if (previous >> 32n !== tag) return;
    const stored = value(Number(previous & MASK));
    const next = high | BigIntConstructor(stored);
    if (atomicsCompareExchange(words, index, previous, next) === previous) return stored;
  }
}
/** Connection fault admission complements, and never replaces, the identity's native-stop fence. */
export class FilesystemTransportSection extends FilesystemSection {
  private readonly signal: Int32Array;
  constructor(
    connection: FilesystemIdentity,
    private readonly memory: FilesystemRequestMemory,
    revoked: () => boolean,
  ) {
    super(connection, revoked);
    this.signal = new Int32ArrayConstructor(connection.signal);
  }
  override enter(): void {
    update(this.memory, C.sections, (value) => value + 1);
    const failure = requestTransportError(this.memory);
    if (failure) {
      this.leaveTransport();
      throw failure;
    }
    super.enter();
  }
  override exit(): void {
    super.exit();
    this.leaveTransport();
  }
  /** Emptying the count wakes the shared signal. Teardown waits for that, and so does an
   * event-loop caller that got EAGAIN from a lock this section held: command stdio and its
   * consumer adaptations await the signal untimed, so the wake cannot depend on a teardown. */
  private leaveTransport(): void {
    const remaining = update(this.memory, C.sections, (value) => value - 1);
    if (remaining === undefined) throw new FilesystemTransportError("stale");
    if (remaining) return;
    atomicsAdd(this.signal, 0, 1);
    atomicsNotify(this.signal, 0);
  }
}
export async function waitForRequestQuiescence(
  connection: FilesystemIdentity,
  memory: FilesystemRequestMemory,
): Promise<void> {
  const signal = new Int32ArrayConstructor(connection.signal);
  for (;;) {
    const observed = atomicsLoad(signal, 0);
    if (
      !get(memory, C.sections) ||
      atomicsLoad(new Int32ArrayConstructor(connection.revocations[0]!), 0) === 2
    )
      return;
    const waiting = atomicsWaitAsyncFor(signal, 0, observed, TEARDOWN_RECHECK_MS);
    if (waiting.async) await waiting.value;
  }
}
export function requestTransportError(
  memory: FilesystemRequestMemory,
): FilesystemTransportError | undefined {
  const { words, tag: generation } = view(memory);
  if (atomicsLoad(words, C.generation) >> 32n !== generation)
    return new FilesystemTransportError("stale");
  const closed = readWord(words, generation, C.closed);
  if (!closed) return undefined;
  if (closed === 2) return new FilesystemTransportError("stale");
  return new FilesystemTransportError(closed === 3 ? "protocol" : "messageerror");
}
export function closeRequestMemory(
  memory: FilesystemRequestMemory,
  reason: "messageerror" | "protocol" = "messageerror",
): void {
  update(memory, C.closed, (previous) => previous || (reason === "protocol" ? 3 : 1));
}
/** A retirement with an errno cannot prove which private ownership ended, so it refunds nothing. */
export function retireRequestMemory(memory: FilesystemRequestMemory, errno = 0): void {
  update(memory, C.retirementError, () => errno);
  update(memory, C.retired, () => 1);
  if (!errno) settlePrivateBytes(memory);
}
function settlePrivateBytes(memory: FilesystemRequestMemory): void {
  const words = control(memory);
  for (;;) {
    const previous = atomicsLoad(words, C.private);
    if (previous >> 32n !== BigIntConstructor(memory.generation)) return;
    if (atomicsCompareExchange(words, C.private, previous, 0n) !== previous) continue;
    refund(memory.budget, Number(previous & MASK));
    return;
  }
}
export function createRequestBudget(
  construction?: Construction,
  maximum = FILESYSTEM_REQUEST_LIMITS.bytes,
): SharedArrayBuffer {
  const buffer =
    construction?.allocateShared(REQUEST_BUDGET_BYTES) ??
    new SharedArrayBufferConstructor(REQUEST_BUDGET_BYTES);
  if (
    !Number.isSafeInteger(maximum) ||
    maximum < REQUEST_CONTROL_BYTES ||
    maximum > FILESYSTEM_REQUEST_LIMITS.bytes
  )
    throw new FilesystemError(28);
  atomicsStore(new BigInt64ArrayConstructor(buffer), 1, BigIntConstructor(maximum));
  return buffer;
}
function charge(budget: SharedArrayBuffer, bytes: number): void {
  const state = new BigInt64ArrayConstructor(budget);
  for (;;) {
    const before = atomicsLoad(state, 0);
    const next = before + BigIntConstructor(bytes);
    if (next > atomicsLoad(state, 1))
      throw new FilesystemError(48, "filesystem request memory quota exhausted");
    if (atomicsCompareExchange(state, 0, before, next) === before) return;
  }
}
function refund(budget: SharedArrayBuffer, bytes: number): void {
  atomicsAdd(new BigInt64ArrayConstructor(budget), 0, -BigIntConstructor(bytes));
}
export function retainResponseBytes(memory: FilesystemRequestMemory, bytes: number): () => void {
  charge(memory.budget, bytes);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    refund(memory.budget, bytes);
  };
}
function reservePrivateBytes(memory: FilesystemRequestMemory, bytes: number): void {
  if (!bytes) return;
  charge(memory.budget, bytes);
  const words = control(memory);
  for (;;) {
    const previous = atomicsLoad(words, C.private);
    if (previous >> 32n !== BigIntConstructor(memory.generation)) {
      refund(memory.budget, bytes);
      throw new FilesystemTransportError("stale");
    }
    const next = tagged(memory.generation, Number(previous & MASK) + bytes);
    if (atomicsCompareExchange(words, C.private, previous, next) === previous) return;
  }
}
/** Retirement exchanges the tag away, so a late release cannot refund those bytes again. */
function releasePrivateBytes(memory: FilesystemRequestMemory, bytes: number): void {
  if (!bytes) return;
  const words = control(memory);
  for (;;) {
    const previous = atomicsLoad(words, C.private);
    if (previous >> 32n !== BigIntConstructor(memory.generation)) return;
    const next = tagged(memory.generation, Number(previous & MASK) - bytes);
    if (atomicsCompareExchange(words, C.private, previous, next) !== previous) continue;
    refund(memory.budget, bytes);
    return;
  }
}
function claimRequest(budget: SharedArrayBuffer): void {
  const words = new Int32ArrayConstructor(budget);
  for (;;) {
    const before = atomicsLoad(words, B.pending);
    if (before >= FILESYSTEM_REQUEST_LIMITS.totalOutstanding)
      throw new FilesystemError(6, "filesystem namespace outstanding request quota exhausted");
    if (atomicsCompareExchange(words, B.pending, before, before + 1) === before) return;
  }
}
function releaseCount(memory: FilesystemRequestMemory, bytes: number): void {
  const { words, tag, high } = view(memory);
  for (;;) {
    const previous = atomicsLoad(words, C.count);
    if (previous >> 32n !== tag) return;
    const count = Number(previous & MASK);
    const next = high | BigIntConstructor(count - 1);
    if (atomicsCompareExchange(words, C.count, previous, next) !== previous) continue;
    atomicsAdd(new Int32ArrayConstructor(memory.budget), B.pending, -1);
    update(memory, C.bytes, (value) => value - bytes);
    return;
  }
}
function nextGeneration(budget: SharedArrayBuffer): number {
  const state = new Int32ArrayConstructor(budget);
  for (;;) {
    const previous = atomicsLoad(state, B.generation);
    if (previous >= 65536)
      throw new FilesystemError(33, "filesystem connection generations exhausted");
    if (atomicsCompareExchange(state, B.generation, previous, previous + 1) === previous)
      return previous + 1;
  }
}
export function assertRequestBudget(
  expected: SharedArrayBuffer,
  incoming: SharedArrayBuffer,
): void {
  if (sharedArrayBufferByteLength(incoming) !== REQUEST_BUDGET_BYTES) throw new FilesystemError(2);
  const own = new Int32ArrayConstructor(expected),
    other = new Int32ArrayConstructor(incoming);
  const previous = atomicsLoad(own, 6);
  atomicsStore(own, 6, previous ^ -1);
  const same = atomicsLoad(other, 6) === (previous ^ -1);
  atomicsStore(own, 6, previous);
  if (!same) throw new FilesystemError(2, "filesystem service request namespace mismatch");
}
export function requestBudgetBytes(budget: SharedArrayBuffer): number {
  return Number(atomicsLoad(new BigInt64ArrayConstructor(budget), 0));
}
function arenaMemory(arena: Arena, budget: SharedArrayBuffer): FilesystemRequestMemory {
  return {
    budget,
    control: arena.control,
    data: arena.data,
    generation: arena.generation,
  };
}
function validateConnectionBytes(bytes: number): number {
  if (
    !Number.isSafeInteger(bytes) ||
    bytes < REQUEST_HEADER ||
    bytes > FILESYSTEM_REQUEST_LIMITS.connectionBytes
  )
    throw new FilesystemError(28, "invalid filesystem connection request memory cap");
  return bytes;
}
export function createRequestArenaData(allocate: RequestArenaAllocator): SharedArrayBuffer {
  try {
    return allocate(0, REQUEST_ARENA_BYTES);
  } catch (error) {
    if (!(error instanceof RangeErrorConstructor)) throw error;
    return allocate(0, FALLBACK_REQUEST_CONNECTION_BYTES);
  }
}
/** Trusted host owner. Releasing pool references never refunds backing charges. */
export class FilesystemRequestPool {
  // Bare wrappers only: uncertain owners may disappear without rooting their pool or tree.
  // Reachability does not prevent native asynchronous Disentangle.
  private static readonly formerServicePorts = new SetConstructor<MessagePort>();
  private readonly arenas: Arena[] = [];
  readonly connectionBytes: number;
  constructor(
    readonly budget: SharedArrayBuffer,
    connectionBytes = REQUEST_ARENA_BYTES,
    readonly source?: ArenaSource,
    readonly allocate?: RequestArenaAllocator,
  ) {
    this.connectionBytes = validateConnectionBytes(connectionBytes);
  }
  retainServiceSender(memory: FilesystemRequestMemory, port: MessagePort) {
    const arena = this.senderArena(memory);
    if (!arena || arena.formerServiceSender) throw new FilesystemTransportError("stale");
    const sender = { port, transferred: false };
    setAdd(FilesystemRequestPool.formerServicePorts, port);
    arena.formerServiceSender = sender;
    return sender;
  }
  cancelServiceSender(memory: FilesystemRequestMemory, port: MessagePort): void {
    const arena = this.senderArena(memory);
    if (!arena) return;
    const sender = arena.formerServiceSender;
    if (!sender || sender.port !== port || sender.transferred) return;
    setDelete(FilesystemRequestPool.formerServicePorts, port);
    arena.formerServiceSender = undefined;
  }
  private senderArena(memory: FilesystemRequestMemory): Arena | undefined {
    for (let i = 0; i < this.arenas.length; i++) {
      const arena = this.arenas[i]!;
      if (arena.control === memory.control && arena.generation === memory.generation) return arena;
    }
    return undefined;
  }
  /** Host connector probe; only that namespace's sole host connector writes word 3. */
  assertBudget(budget: SharedArrayBuffer): void {
    if (sharedArrayBufferByteLength(budget) !== REQUEST_BUDGET_BYTES) throw new FilesystemError(2);
    const own = new Int32ArrayConstructor(this.budget);
    const incoming = new Int32ArrayConstructor(budget);
    const previous = atomicsLoad(own, B.probe);
    atomicsStore(own, B.probe, previous ^ -1);
    const same = atomicsLoad(incoming, B.probe) === (previous ^ -1);
    atomicsStore(own, B.probe, previous);
    if (!same) throw new FilesystemError(2, "filesystem connector namespace mismatch");
  }
  take(
    revocation: SharedArrayBuffer,
    construction?: Construction,
    headroom: Headroom | null = null,
  ): FilesystemRequestMemory {
    const generation = nextGeneration(this.budget);
    let arena = this.sweep();
    if (!arena) arena = this.create(revocation, construction, headroom);
    else {
      typedArrayFill(new Uint8ArrayConstructor(arena.data), 0);
      arena.control = this.createControl();
    }
    arena.revocation = revocation;
    arena.generation = generation;
    const state = new BigInt64ArrayConstructor(arena.control);
    for (let i = 1; i < REQUEST_CONTROL_BYTES / 8; i++)
      atomicsStore(state, i, tagged(generation, 0));
    atomicsStore(state, C.generation, tagged(generation, 0));
    return captureRequestMemory({
      budget: this.budget,
      control: arena.control,
      data: arena.data,
      generation,
    });
  }
  /** Keep one safe arena for this take; release excess references without refunding backing.
   * A live owner observes remote retirement only on its next take. */
  private sweep(): Arena | undefined {
    let reusable: Arena | undefined;
    let retained = 0;
    for (let i = 0; i < this.arenas.length; i++) {
      const candidate = this.arenas[i]!;
      if (!this.reusable(candidate)) {
        this.arenas[retained++] = candidate;
        continue;
      }
      this.settle(candidate);
      if (reusable) continue;
      reusable = candidate;
      this.arenas[retained++] = candidate;
    }
    this.arenas.length = retained;
    return reusable;
  }
  /** A successfully stopped owner needs no idle cache. Unconfirmed and failed lifetimes stay. */
  releaseRetired(): void {
    let retained = 0;
    for (let i = 0; i < this.arenas.length; i++) {
      const arena = this.arenas[i]!;
      if (this.reusable(arena)) this.settle(arena);
      else this.arenas[retained++] = arena;
    }
    this.arenas.length = retained;
  }
  private reusable(arena: Arena): boolean {
    if (arena.stranded) return false;
    if (atomicsLoad(new Int32ArrayConstructor(arena.revocation), 0) !== 2) return false;
    const memory = arenaMemory(arena, this.budget);
    if (!get(memory, C.retired)) return false;
    // A reaped client can still be mid-copy. Neither a timeout nor terminate return replaces
    // observed zero sections. Keep the count intact and reconsider on a later take.
    if (get(memory, C.sections)) return false;
    if (!get(memory, C.retirementError)) return true;
    this.strand(arena);
    return false;
  }
  private settle(arena: Arena): void {
    const previous = arenaMemory(arena, this.budget);
    update(previous, C.closed, () => 2);
    const abandoned = atomicsExchange(control(previous), C.count, 0n);
    atomicsAdd(new Int32ArrayConstructor(this.budget), B.pending, -Number(abandoned & MASK));
    atomicsStore(control(previous), C.bytes, 0n);
    settlePrivateBytes(previous);
    if (arena.formerServiceSender) {
      setDelete(FilesystemRequestPool.formerServicePorts, arena.formerServiceSender.port);
      arena.formerServiceSender = undefined;
    }
  }
  private strand(arena: Arena): void {
    if (arena.stranded) return;
    arena.stranded = true;
    this.source?.strand(arena.data);
  }
  private create(
    revocation: SharedArrayBuffer,
    construction?: Construction,
    headroom: Headroom | null = null,
  ): Arena {
    const allocate: RequestArenaAllocator = construction
      ? (bytes, maximum) => construction.allocateShared(bytes, maximum)
      : (this.allocate ?? ((bytes, maximum) => createGrowableSharedArrayBuffer(bytes, maximum)));
    const control = this.createControl(construction);
    let data: SharedArrayBuffer;
    if (this.source) data = this.source.create(headroom);
    else if (this.connectionBytes === REQUEST_ARENA_BYTES) data = createRequestArenaData(allocate);
    else data = allocate(0, this.connectionBytes);
    const arena = { control, data, revocation, generation: 0, stranded: false };
    this.arenas[this.arenas.length] = arena;
    return arena;
  }
  /** The pool holds a control only through its arena; a replaced control stays with its old
   * peers. Its charge is kept, like every released reference's backing charge. */
  private createControl(construction?: Construction): SharedArrayBuffer {
    charge(this.budget, REQUEST_CONTROL_BYTES);
    try {
      return (
        construction?.allocateShared(REQUEST_CONTROL_BYTES) ??
        this.allocate?.(REQUEST_CONTROL_BYTES, REQUEST_CONTROL_BYTES) ??
        new SharedArrayBufferConstructor(REQUEST_CONTROL_BYTES)
      );
    } catch (error) {
      refund(this.budget, REQUEST_CONTROL_BYTES);
      throw error;
    }
  }
}
export function requestMemoryRetired(memory: FilesystemRequestMemory): boolean {
  return get(memory, C.retired) !== 0;
}
export function requestMemoryRetirementError(memory: FilesystemRequestMemory): number {
  return get(memory, C.retirementError);
}
/** Local cancellation is not a remote transport retirement receipt. */
export async function waitForFilesystemTransportRetirement(
  connection: Pick<FilesystemConnection, "requests" | "signal">,
): Promise<void> {
  const memory = connection.requests;
  const signal = new Int32ArrayConstructor(connection.signal);
  for (;;) {
    const observed = atomicsLoad(signal, 0);
    const failure = requestTransportError(memory);
    if (failure) throw failure;
    if (requestMemoryRetired(memory)) {
      const errno = requestMemoryRetirementError(memory);
      if (errno) throw new FilesystemError(errno, "filesystem transport retirement failed");
      return;
    }
    const waiting = atomicsWaitAsyncFor(signal, 0, observed, TEARDOWN_RECHECK_MS);
    if (waiting.async) await waiting.value;
  }
}

type RequestLocation = Pick<FilesystemRequestBuffer, "memory" | "offset">;
function prefix(buffer: RequestLocation): Int32Array {
  return new Int32ArrayConstructor(buffer.memory.data, buffer.offset - PREFIX, PREFIX / 4);
}
export function requestCells(buffer: RequestLocation): Int32Array {
  return new Int32ArrayConstructor(buffer.memory.data, buffer.offset, REQUEST_HEADER / 4);
}
function requestBlockBytes(capacity: number): number {
  return Math.ceil((PREFIX + REQUEST_HEADER + capacity) / 16) * 16;
}
function logicalRequestBytes(block: number, privateBytes: number): number {
  return privateBytes ? Math.max(block, requestBlockBytes(privateBytes)) : block;
}
export function requestMemoryExhausted(): FilesystemError {
  return new FilesystemError(48, "filesystem connection request memory exhausted");
}
export function requestBytes(buffer: FilesystemRequestBuffer): Uint8Array {
  return new Uint8ArrayConstructor(
    buffer.memory.data,
    buffer.offset + REQUEST_HEADER,
    buffer.length - REQUEST_HEADER,
  );
}
/** One client agent allocates; service agents only release their captured ownership bit. */
export class FilesystemRequestAllocator {
  private nextId = 1;
  readonly memory: FilesystemRequestMemory;
  constructor(
    memory: FilesystemRequestMemory,
    private readonly logicalLimit: number = FILESYSTEM_REQUEST_LIMITS.connectionBytes,
  ) {
    this.memory = captureRequestMemory(memory);
    const failure = requestTransportError(this.memory);
    if (failure) throw failure;
    const previous = tagged(this.memory.generation, 0);
    if (
      atomicsCompareExchange(control(this.memory), C.generation, previous, previous | 1n) !==
      previous
    )
      throw new FilesystemError(28, "filesystem connection already has a client");
  }
  /** Claims the count, logical bytes and full private charge before any payload exists. */
  allocate(capacity: number, privateLength = 0): FilesystemRequestBuffer {
    const failure = requestTransportError(this.memory);
    if (failure) throw failure;
    if (get(this.memory, C.retired)) throw new FilesystemTransportError("stale");
    if (
      !Number.isSafeInteger(capacity) ||
      capacity < 0 ||
      !Number.isSafeInteger(privateLength) ||
      privateLength < 0
    )
      throw new FilesystemError(28);
    if (this.nextId > 0x1fffffff) throw new FilesystemError(33);
    if (get(this.memory, C.count) >= FILESYSTEM_REQUEST_LIMITS.outstanding)
      throw new FilesystemError(6, "filesystem outstanding request quota exhausted");
    claimRequest(this.memory.budget);
    try {
      return this.admit(capacity, privateLength);
    } catch (error) {
      atomicsAdd(new Int32ArrayConstructor(this.memory.budget), B.pending, -1);
      throw error;
    }
  }
  private debitLogical(bytes: number): void {
    const words = control(this.memory);
    for (;;) {
      const previous = atomicsLoad(words, C.bytes);
      if (previous >> 32n !== BigIntConstructor(this.memory.generation))
        throw new FilesystemTransportError("stale");
      const value = Number(previous & MASK) + bytes;
      if (value > this.logicalLimit) throw requestMemoryExhausted();
      const next = tagged(this.memory.generation, value);
      if (atomicsCompareExchange(words, C.bytes, previous, next) === previous) return;
    }
  }
  private admit(capacity: number, privateLength: number): FilesystemRequestBuffer {
    const needed = requestBlockBytes(capacity);
    const logical = logicalRequestBytes(needed, privateLength);
    this.debitLogical(logical);
    try {
      return this.reserveAndPlace(capacity, needed, privateLength);
    } catch (error) {
      update(this.memory, C.bytes, (value) => value - logical);
      if (error instanceof RangeErrorConstructor) throw requestMemoryExhausted();
      throw error;
    }
  }
  private reserveAndPlace(
    capacity: number,
    needed: number,
    privateLength: number,
  ): FilesystemRequestBuffer {
    reservePrivateBytes(this.memory, privateLength);
    try {
      return this.place(capacity, needed, privateLength);
    } catch (error) {
      releasePrivateBytes(this.memory, privateLength);
      throw error;
    }
  }
  private place(capacity: number, needed: number, privateLength: number): FilesystemRequestBuffer {
    const used = get(this.memory, C.used);
    let at = 0;
    while (at < used) {
      const block = new Int32ArrayConstructor(this.memory.data, at, PREFIX / 4);
      const length = atomicsLoad(block, 1);
      if (!Number(atomicsLoad(new BigInt64ArrayConstructor(this.memory.data, at + 8, 1), 0) & 3n)) {
        const available = this.coalesce(at, length, used);
        if (available >= needed) return this.bind(at, needed, available, capacity, privateLength);
      }
      at += atomicsLoad(block, 1);
    }
    const maximum = sharedArrayBufferMaxByteLength(this.memory.data);
    if (needed > maximum - used) throw requestMemoryExhausted();
    this.grow(used + needed);
    update(this.memory, C.used, () => used + needed);
    return this.bind(used, needed, needed, capacity, privateLength);
  }
  private coalesce(at: number, length: number, used: number): number {
    let total = length;
    while (at + total < used) {
      const next = new Int32ArrayConstructor(this.memory.data, at + total, PREFIX / 4);
      if (atomicsLoad(new BigInt64ArrayConstructor(this.memory.data, at + total + 8, 1), 0) & 3n)
        break;
      total += atomicsLoad(next, 1);
    }
    atomicsStore(new Int32ArrayConstructor(this.memory.data, at, PREFIX / 4), 1, total);
    return total;
  }
  private grow(needed: number): void {
    const before = sharedArrayBufferByteLength(this.memory.data);
    if (needed <= before) return;
    const delta = needed - before;
    charge(this.memory.budget, delta);
    try {
      sharedArrayBufferGrow(this.memory.data, needed);
    } catch (error) {
      refund(this.memory.budget, delta);
      throw error;
    }
  }
  private bind(
    at: number,
    needed: number,
    available: number,
    capacity: number,
    privateLength: number,
  ): FilesystemRequestBuffer {
    const id = this.nextId++;
    const block = new Int32ArrayConstructor(this.memory.data, at, PREFIX / 4);
    if (available > needed) {
      const rest = new Int32ArrayConstructor(this.memory.data, at + needed, PREFIX / 4);
      for (let i = 0; i < PREFIX / 4; i++) atomicsStore(rest, i, 0);
      atomicsStore(rest, 1, available - needed);
    }
    atomicsStore(block, 0, id);
    atomicsStore(block, 1, needed);
    atomicsStore(
      new BigInt64ArrayConstructor(this.memory.data, at + 8, 1),
      0,
      ownership(this.memory.generation, id, REQUEST_CLIENT | REQUEST_SERVICE),
    );
    const buffer = objectFreeze({
      memory: this.memory,
      id,
      offset: at + PREFIX,
      length: REQUEST_HEADER + capacity,
      privateBytes: privateLength,
    });
    const cells = requestCells(buffer);
    for (let i = 0; i < REQUEST_HEADER / 4; i++) atomicsStore(cells, i, 0);
    atomicsStore(cells, 7, privateLength);
    update(this.memory, C.count, (value) => value + 1);
    return buffer;
  }
}
function requestPayloadBytes(cells: Int32Array, payload: unknown): number {
  const declared = atomicsLoad(cells, 7);
  if (payload === undefined) {
    if (declared) throw new FilesystemError(28, "missing filesystem request payload");
    return 0;
  }
  const actual = arrayBufferLength(payload);
  if (actual === undefined || actual <= REQUEST_INLINE_BYTES || actual !== declared)
    throw new FilesystemError(28, "invalid filesystem request payload");
  return actual;
}
export function receiveRequestBuffer(
  memory: FilesystemRequestMemory,
  id: number,
  generation: number,
  offset: number,
  length: number,
  payload?: unknown,
): FilesystemRequestBuffer {
  if (!current(memory) || generation !== memory.generation)
    throw new FilesystemTransportError("stale");
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    id > 0x1fffffff ||
    !Number.isSafeInteger(offset) ||
    offset < PREFIX ||
    offset % 16 ||
    !Number.isSafeInteger(length) ||
    length < REQUEST_HEADER ||
    offset + length > get(memory, C.used)
  )
    throw new FilesystemError(28, "invalid filesystem request descriptor");
  const location = { memory, offset };
  const meta = prefix(location);
  if (
    atomicsLoad(meta, 0) !== id ||
    atomicsLoad(meta, 1) < length + PREFIX ||
    atomicsLoad(new BigInt64ArrayConstructor(memory.data, offset - 8, 1), 0) >> 3n !==
      ownership(memory.generation, id, 0) >> 3n ||
    !(
      atomicsLoad(new BigInt64ArrayConstructor(memory.data, offset - 8, 1), 0) &
      BigIntConstructor(REQUEST_SERVICE)
    )
  )
    throw new FilesystemError(28, "stale filesystem request descriptor");
  const privateBytes = requestPayloadBytes(requestCells(location), payload);
  return objectFreeze({ memory, id, offset, length, privateBytes });
}
function ownership(generation: number, id: number, flags: number): bigint {
  return (
    (BigIntConstructor(generation) << 32n) |
    (BigIntConstructor(id) << 3n) |
    BigIntConstructor(flags)
  );
}
export function releaseRequestBuffer(
  buffer: FilesystemRequestBuffer,
  role: typeof REQUEST_CLIENT | typeof REQUEST_SERVICE,
): void {
  const words = new BigInt64ArrayConstructor(buffer.memory.data, buffer.offset - 8, 1);
  const identity = ownership(buffer.memory.generation, buffer.id, 0) >> 3n;
  const bytes = atomicsLoad(prefix(buffer), 1);
  for (;;) {
    const previous = atomicsLoad(words, 0);
    if (previous >> 3n !== identity || !(previous & BigIntConstructor(role))) return;
    const next = previous & ~BigIntConstructor(role);
    if (atomicsCompareExchange(words, 0, previous, next) !== previous) continue;
    if (role === REQUEST_SERVICE) releasePrivateBytes(buffer.memory, buffer.privateBytes);
    if (!(next & 3n)) releaseCount(buffer.memory, logicalRequestBytes(bytes, buffer.privateBytes));
    return;
  }
}
function livePrivateBytes(memory: FilesystemRequestMemory): number {
  const word = atomicsLoad(control(memory), C.private);
  return word >> 32n === BigIntConstructor(memory.generation) ? Number(word & MASK) : 0;
}
export function requestMemoryResources(memory: FilesystemRequestMemory) {
  const stale = get(memory, C.closed) === 2;
  return {
    retainedBytes: Number(atomicsLoad(new BigInt64ArrayConstructor(memory.budget), 0)),
    namespaceRequests: atomicsLoad(new Int32ArrayConstructor(memory.budget), B.pending),
    connectionBytes: sharedArrayBufferByteLength(memory.data) + REQUEST_CONTROL_BYTES,
    maximumBytes: sharedArrayBufferMaxByteLength(memory.data),
    requests: stale ? 0 : get(memory, C.count),
    pendingBytes: stale ? 0 : get(memory, C.bytes),
    privateBytes: livePrivateBytes(memory),
  };
}

export function requestCancelled(buffer: FilesystemRequestBuffer): boolean {
  const { words, tag: generation } = view(buffer.memory);
  const word = atomicsLoad(
    new BigInt64ArrayConstructor(buffer.memory.data, buffer.offset - 8, 1),
    0,
  );
  // Same identity as ownership(generation, id, 0) >> 3n, with one tag conversion.
  return (
    atomicsLoad(words, C.generation) >> 32n !== generation ||
    word >> 3n !== ((generation << 29n) | BigIntConstructor(buffer.id)) ||
    !!(word & 4n)
  );
}
export function cancelRequestBuffer(buffer: FilesystemRequestBuffer): void {
  const words = new BigInt64ArrayConstructor(buffer.memory.data, buffer.offset - 8, 1);
  const identity = ownership(buffer.memory.generation, buffer.id, 0) >> 3n;
  for (;;) {
    const previous = atomicsLoad(words, 0);
    if (previous >> 3n !== identity || previous & 4n) return;
    if (atomicsCompareExchange(words, 0, previous, previous | 4n) === previous) return;
  }
}

export function requestMemorySections(memory: FilesystemRequestMemory): number {
  return get(memory, C.sections);
}

export function requestLengths(
  buffer: FilesystemRequestBuffer,
  input: Uint8Array,
): {
  inputLength: number;
  dataLength: number;
} {
  const cells = requestCells(buffer);
  const inputLength = atomicsLoad(cells, 1),
    dataLength = atomicsLoad(cells, 2);
  if (inputLength < 0 || dataLength < 0 || inputLength + dataLength > typedArrayLength(input))
    throw new FilesystemError(28, "invalid filesystem request payload bounds");
  return { inputLength, dataLength };
}
