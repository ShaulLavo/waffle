import type { MemoryBudget } from "./shared/memory-budget.js";
import { TOTAL_DATA_PAGES } from "./storage/storage-geometry.js";
import { withPublicationMemory } from "./publication/memory-budget.js";
import type { CheckpointPublication } from "./storage.js";
import { typedArraySet } from "../proc/intrinsics/host.js";
import type { FilesystemSection } from "./protocol.js";
import { FilesystemError } from "../core/filesystem.js";
import type {
  PublicationBuffers,
  PublicationConnection,
  PublicationDiagnostics,
  PublicationLimits,
  PublicationSession,
} from "./publication-internal.js";
import {
  CONTROL_WORDS,
  LOG_WORDS,
  MAX_COUNTER,
  OP_WORDS,
  PIN_WORDS,
  SESSION_WORDS,
  VERSION_SLOTS,
  VERSION_WORDS,
  bounded,
  decodeEffects,
  encodeEffects,
  encodeIntent,
  encodeResultBytes,
  number,
  parseResult,
  same,
  sameLimits,
  snapshotPublicationCheckpoint,
  validatePublicationLimits,
  words,
  type AdmissionResult,
  type ChangePage,
  type FileKey,
  type MutationId,
  type MutationIntent,
  type MutationResult,
  type PreparedPublication,
  type Publication,
  type PublicationAdmission,
  type PublicationCut,
  type PublicationEffect,
  type PublicationPin,
  type PublicationReceipt,
  type ReceiptLookup,
} from "./publication/codec.js";

export {
  decodeEffects,
  encodeEffects,
  mapPublicationFiles,
  mutationIntent,
  mutationValue,
  publicationAdmission,
  publicationCut,
  snapshotPublicationCheckpoint,
  validatePublicationLimits,
  type AdmissionResult,
  type ChangePage,
  type FileKey,
  type MutationId,
  type MutationIntent,
  type MutationResult,
  type PreparedPublication,
  type PublicationAdmission,
  type PublicationCut,
  type PublicationEffect,
  type PublicationFile,
  type PublicationPin,
  type PublicationReceipt,
  type ReceiptLookup,
} from "./publication/codec.js";

const enum Control {
  Stopped,
  ArenaLock,
  Serial,
  GenerationLow,
  GenerationHigh,
  LogNext,
  LogCount,
  PinSerial,
  OperationSerial,
  ResidentGrant,
  DirectExcluded,
}
const enum Session {
  Serial,
  Next,
  Retired,
  Open,
}
const enum Op {
  State,
  Session,
  Sequence,
  Arguments,
  Input,
  Result,
  GenerationLow,
  GenerationHigh,
  Reserved,
}
const enum Status {
  Free,
  Pending,
  Committing,
  Committed,
  Cancelling,
}
const SESSION_RESERVATION = 65536;
const STATUS_MASK = 7;
const MAX_OPERATION = Math.floor(MAX_COUNTER / 8);
interface PublicationBufferConstruction {
  allocateShared(bytes: number, maximum?: number): SharedArrayBuffer;
}
export interface PublicationBufferOptions {
  readonly checkpoint?: CheckpointPublication;
  readonly backing?:
    | { readonly kind: "budget"; readonly budget: MemoryBudget }
    | { readonly kind: "construction"; readonly construction: PublicationBufferConstruction };
}
export function publicationBufferPlan(limits: PublicationLimits, observe = false) {
  limits = validatePublicationLimits(limits);
  const sizes = {
    ...(observe
      ? {
          pageReaders: TOTAL_DATA_PAGES * Int32Array.BYTES_PER_ELEMENT,
          readerLifetimes: limits.sessions * 8,
        }
      : {}),
    control: CONTROL_WORDS * 4,
    sessions: limits.sessions * SESSION_WORDS * 4,
    operations: limits.operations * OP_WORDS * 4,
    inputs: limits.operations * (limits.argumentBytes + limits.inputBytes),
    results: limits.operations * limits.resultBytes,
    log: limits.logRecords * LOG_WORDS * 4,
    logData: limits.logBytes,
    pins: limits.pins * PIN_WORDS * 4,
    pinData: limits.pinBytes,
    versions: VERSION_SLOTS * VERSION_WORDS * 4,
  };
  const values = Object.values(sizes);
  const bytes = values.reduce((total, size) => total + size, 0);
  if (
    values.some((size) => !Number.isSafeInteger(size) || size < 1) ||
    !Number.isSafeInteger(bytes) ||
    bytes > MAX_COUNTER
  )
    throw new RangeError("publication arena is too large");
  return { limits, sizes, bytes, allocations: values.length };
}
export function createPublicationBuffers(
  limits: PublicationLimits,
  observe = false,
  options: PublicationBufferOptions = {},
): PublicationBuffers {
  const plan = publicationBufferPlan(limits, observe);
  limits = plan.limits;
  const saved =
    options.checkpoint === undefined
      ? undefined
      : snapshotPublicationCheckpoint(options.checkpoint);
  if (saved && !sameLimits(limits, saved.limits))
    throw new FilesystemError(28, "checkpoint publication limits differ");
  const sessionLimit = saved
    ? Math.min(MAX_COUNTER, saved.sessionSerial + SESSION_RESERVATION)
    : MAX_COUNTER;
  if (sessionLimit === saved?.sessionSerial)
    throw new FilesystemError(33, "publication session frontier exhausted");
  const sizes = plan.sizes;
  const history = saved?.cut.history ?? crypto.randomUUID();
  const construct = (allocate: (bytes: number) => SharedArrayBuffer): PublicationBuffers => {
    const buffers: PublicationBuffers = {
      sessionLimit,
      history,
      ...(sizes.pageReaders !== undefined && sizes.readerLifetimes !== undefined
        ? {
            pageReaders: allocate(sizes.pageReaders),
            readerLifetimes: allocate(sizes.readerLifetimes),
          }
        : {}),
      limits: plan.limits,
      control: allocate(sizes.control),
      sessions: allocate(sizes.sessions),
      operations: allocate(sizes.operations),
      inputs: allocate(sizes.inputs),
      results: allocate(sizes.results),
      log: allocate(sizes.log),
      logData: allocate(sizes.logData),
      pins: allocate(sizes.pins),
      pinData: allocate(sizes.pinData),
      versions: allocate(sizes.versions),
    };
    if (saved) new PublicationDomain(buffers, 0x7fffffff, undefined, saved);
    return Object.freeze(buffers);
  };
  const backing = options.backing;
  if (backing?.kind === "budget")
    return withPublicationMemory(
      backing.budget,
      { bytes: plan.bytes, allocations: plan.allocations, references: plan.allocations, leases: 0 },
      construct,
    );
  return construct((bytes) =>
    backing?.kind === "construction"
      ? backing.construction.allocateShared(bytes)
      : new SharedArrayBuffer(bytes),
  );
}
/** Fixed arenas shared by the service and actual direct clients. The filesystem global lock
 * protects prepare/commit/cut/log/pin calls. Admission uses a separate immediate arena CAS,
 * never held across a filesystem lock or await. Private byte copies use captured intrinsics. */
export class PublicationDomain {
  private readonly control: Int32Array;
  private residentActive = false;
  private readonly sessions: Int32Array;
  private readonly operations: Int32Array;
  private readonly inputs: Uint8Array;
  private readonly results: Uint8Array;
  private readonly log: Int32Array;
  private readonly logData: Uint8Array;
  private readonly pins: Int32Array;
  private readonly pinData: Uint8Array;
  private readonly versions: Int32Array;
  readonly limits: PublicationLimits;
  constructor(
    readonly buffers: PublicationBuffers,
    private readonly owner = 0x7fffffff,
    private readonly section?: Pick<FilesystemSection, "enter" | "exit">,
    checkpoint?: CheckpointPublication,
  ) {
    this.limits = buffers.limits;
    this.control = new Int32Array(buffers.control);
    this.sessions = new Int32Array(buffers.sessions);
    this.operations = new Int32Array(buffers.operations);
    this.inputs = new Uint8Array(buffers.inputs);
    this.results = new Uint8Array(buffers.results);
    this.log = new Int32Array(buffers.log);
    this.logData = new Uint8Array(buffers.logData);
    this.pins = new Int32Array(buffers.pins);
    this.pinData = new Uint8Array(buffers.pinData);
    this.versions = new Int32Array(buffers.versions);
    if (checkpoint) this.restore(checkpoint);
  }
  private restore(checkpoint: CheckpointPublication): void {
    const [low, high] = words(checkpoint.cut.generation);
    this.control[Control.GenerationLow] = low;
    this.control[Control.GenerationHigh] = high;
    this.control[Control.Serial] = checkpoint.sessionSerial;
    checkpoint.receipts.forEach((receipt, slot) => {
      const base = slot * OP_WORDS,
        result = encodeResultBytes(receipt.result, this.limits.resultBytes);
      const [receiptLow, receiptHigh] = words(receipt.cut.generation);
      this.operations[base + Op.State] = (slot + 1) * 8 + Status.Committed;
      this.operations[base + Op.Session] = receipt.id.session;
      this.operations[base + Op.Sequence] = receipt.id.sequence;
      this.operations[base + Op.GenerationLow] = receiptLow;
      this.operations[base + Op.GenerationHigh] = receiptHigh;
      this.operations[base + Op.Result] = result.length;
      this.operations[base + Op.Reserved] = 2;
      typedArraySet(this.results, result, slot * this.limits.resultBytes);
    });
    this.control[Control.OperationSerial] = checkpoint.receipts.length;
    for (const bytes of checkpoint.changes) {
      const cut = decodeEffects(bytes).receipt.cut;
      const [changeLow, changeHigh] = words(cut.generation);
      this.appendLog(bytes, changeLow, changeHigh);
    }
    checkpoint.contentVersions.forEach((entry, slot) => {
      const [versionLow, versionHigh] = words(entry.version);
      this.versions[slot * VERSION_WORDS] = entry.ino;
      this.versions[slot * VERSION_WORDS + 1] = versionLow;
      this.versions[slot * VERSION_WORDS + 2] = versionHigh;
    });
  }
  private checkpointFixedMetadataBytes(): number {
    let bytes = 1024 + this.buffers.history.length * 2;
    for (let slot = 0; slot < this.limits.operations; slot++) {
      const base = slot * OP_WORDS;
      if (
        (this.operations[base + Op.State]! & STATUS_MASK) !== Status.Committed ||
        this.operations[base + Op.Reserved] === 1
      )
        continue;
      bytes += 512 + this.operations[base + Op.Result]! * 2;
    }
    bytes += this.limits.logRecords * 64;
    for (let slot = 0; slot < VERSION_SLOTS; slot++)
      if (this.versions[slot * VERSION_WORDS]) bytes += 128;
    return bytes;
  }
  private checkpointLogCount(remaining: number): number {
    let count = 0;
    for (; count < this.control[Control.LogCount]!; count++) {
      const slot =
        (this.control[Control.LogNext]! + this.limits.logRecords - 1 - count) %
        this.limits.logRecords;
      remaining -= this.log[slot * LOG_WORDS]! * 16;
      if (remaining < 0) break;
    }
    return count;
  }
  /** Conservative units include capture, typed bytes, JSON arrays and adapter copies. */
  checkpointMetadataBytes(maxMetadataBytes = Infinity): number {
    let bytes = this.checkpointFixedMetadataBytes();
    const count = this.checkpointLogCount(maxMetadataBytes - bytes);
    for (let index = 0; index < count; index++) {
      const slot =
        (this.control[Control.LogNext]! + this.limits.logRecords - 1 - index) %
        this.limits.logRecords;
      bytes += this.log[slot * LOG_WORDS]! * 16;
    }
    return bytes;
  }
  /** Capture under the filesystem mutation lock, never across a native storage await. */
  checkpoint(maxMetadataBytes = Infinity): CheckpointPublication {
    const cut = this.cut();
    const receipts: PublicationReceipt[] = [],
      changes: Uint8Array[] = [];
    const contentVersions: { ino: number; version: number }[] = [];
    for (let slot = 0; slot < this.limits.operations; slot++) {
      const base = slot * OP_WORDS;
      if (
        (this.operations[base + Op.State]! & STATUS_MASK) !== Status.Committed ||
        this.operations[base + Op.Reserved] === 1
      )
        continue;
      receipts.push(this.receiptAt(slot));
    }
    receipts.sort(
      (left, right) =>
        left.cut.generation - right.cut.generation ||
        left.id.session - right.id.session ||
        left.id.sequence - right.id.sequence,
    );
    const count = this.checkpointLogCount(maxMetadataBytes - this.checkpointFixedMetadataBytes()),
      stride = Math.floor(this.limits.logBytes / this.limits.logRecords);
    const first =
      (this.control[Control.LogNext]! + this.limits.logRecords - count) % this.limits.logRecords;
    for (let index = 0; index < count; index++) {
      const slot = (first + index) % this.limits.logRecords;
      changes.push(this.logData.slice(slot * stride, slot * stride + this.log[slot * LOG_WORDS]!));
    }
    for (let slot = 0; slot < VERSION_SLOTS; slot++) {
      const ino = this.versions[slot * VERSION_WORDS]!;
      if (ino)
        contentVersions.push({
          ino,
          version: number(
            this.versions[slot * VERSION_WORDS + 1]!,
            this.versions[slot * VERSION_WORDS + 2]!,
          ),
        });
    }
    return {
      kind: "settled-publication-v1",
      cut,
      sessionSerial: this.buffers.sessionLimit,
      limits: this.limits,
      receipts,
      changes,
      contentVersions,
    };
  }
  get stopped(): boolean {
    return Atomics.load(this.control, Control.Stopped) !== 0;
  }
  assertLive(): void {
    if (this.stopped) throw new FilesystemError(11);
  }
  /** Caller holds the filesystem global lock, including every prior direct operation. */
  excludeDirect(): void {
    this.assertLive();
    Atomics.store(this.control, Control.DirectExcluded, 1);
  }
  activateResident(): void {
    this.assertLive();
    if (!Atomics.load(this.control, Control.DirectExcluded)) throw new FilesystemError(28);
    this.residentActive = true;
  }
  assertAccess(): void {
    if (!Atomics.load(this.control, Control.DirectExcluded)) return;
    this.assertLive();
    if (!this.residentActive) throw new FilesystemError(6);
  }
  /** A remote publication owns exclusion, never the filesystem lock, while away. */
  assertCurrent(grant = 0): void {
    this.assertLive();
    const outstanding = Atomics.load(this.control, Control.ResidentGrant);
    if (outstanding !== 0 && outstanding !== grant) throw new FilesystemError(6);
  }
  reserveResidentGrant(grant: number): void {
    this.assertLive();
    if (Atomics.compareExchange(this.control, Control.ResidentGrant, 0, grant) !== 0)
      throw new FilesystemError(6);
  }
  releaseResidentGrant(grant: number): void {
    if (Atomics.compareExchange(this.control, Control.ResidentGrant, grant, 0) !== grant)
      throw new FilesystemError(29);
  }
  /** The authority reserved this operation's full input arena before issuing READY. */
  finishResidentInput(admission: PublicationAdmission, input: Uint8Array): void {
    const base = this.checkAdmission(admission);
    if (input.length > this.operations[base + Op.Input]!) throw new FilesystemError(28);
    typedArraySet(this.inputs, input, this.inputAt(admission.slot) + this.limits.argumentBytes);
    this.operations[base + Op.Input] = input.length;
  }
  private admitted<T>(action: () => T): T {
    this.section?.enter();
    try {
      return action();
    } finally {
      this.section?.exit();
    }
  }
  private arena<T>(action: () => T): T {
    return this.admitted(() => this.lockedArena(action));
  }
  private lockedArena<T>(action: () => T): T {
    this.assertLive();
    if (Atomics.compareExchange(this.control, Control.ArenaLock, 0, this.owner) !== 0)
      throw new FilesystemError(6, "publication admission is contended");
    try {
      this.assertLive();
      return action();
    } finally {
      Atomics.compareExchange(this.control, Control.ArenaLock, this.owner, 0);
    }
  }
  /** Invoked by the filesystem authority only for its already proven-reaped owner. */
  revokeOwner(owner: number): void {
    if (!owner || owner === 0x7fffffff) return;
    Atomics.compareExchange(this.control, Control.ArenaLock, owner, 0);
  }
  private session(session: PublicationSession): number {
    this.assertLive();
    const base = session.slot * SESSION_WORDS;
    if (
      this.sessions[base + Session.Serial] !== session.serial ||
      Atomics.load(this.sessions, base + Session.Open) !== session.serial
    )
      throw new FilesystemError(11, "publication session is closed");
    return base;
  }
  openSession(): PublicationSession {
    return this.arena(() => {
      const serial = this.control[Control.Serial]! + 1;
      if (serial > this.buffers.sessionLimit) throw new FilesystemError(33);
      const slot = this.findSession();
      this.control[Control.Serial] = serial;
      const base = slot * SESSION_WORDS;
      this.clearSession(this.sessions[base + Session.Serial]!);
      this.sessions[base + Session.Serial] = serial;
      this.sessions[base + Session.Next] = 0;
      this.sessions[base + Session.Retired] = 0;
      Atomics.store(this.sessions, base + Session.Open, serial);
      return { slot, serial };
    });
  }
  private findSession(): number {
    for (let slot = 0; slot < this.limits.sessions; slot++)
      if (Atomics.load(this.sessions, slot * SESSION_WORDS + Session.Open) <= 0) return slot;
    throw new FilesystemError(6, "publication session bound exceeded");
  }
  next(session: PublicationSession): MutationId {
    return this.admitted(() => this.nextAdmitted(session));
  }
  private nextAdmitted(session: PublicationSession): MutationId {
    this.session(session);
    const sequence = Atomics.add(this.sessions, session.slot * SESSION_WORDS + Session.Next, 1) + 1;
    if (sequence > MAX_COUNTER) {
      this.stop();
      throw new FilesystemError(33);
    }
    return { session: session.serial, sequence };
  }
  private operation(id: MutationId): number {
    for (let slot = 0; slot < this.limits.operations; slot++) {
      const base = slot * OP_WORDS;
      if (
        this.operations[base + Op.State] &&
        this.operations[base + Op.Session] === id.session &&
        this.operations[base + Op.Sequence] === id.sequence
      )
        return slot;
    }
    return -1;
  }
  private inputAt(slot: number): number {
    return slot * (this.limits.argumentBytes + this.limits.inputBytes);
  }
  private receiptAt(slot: number): PublicationReceipt {
    const base = slot * OP_WORDS;
    return {
      id: {
        session: this.operations[base + Op.Session]!,
        sequence: this.operations[base + Op.Sequence]!,
      },
      cut: {
        history: this.buffers.history,
        generation: number(
          this.operations[base + Op.GenerationLow]!,
          this.operations[base + Op.GenerationHigh]!,
        ),
      },
      result: parseResult(
        this.results.slice(
          slot * this.limits.resultBytes,
          slot * this.limits.resultBytes + this.operations[base + Op.Result]!,
        ),
      ),
      durability: { kind: "untracked" },
    };
  }
  admit(
    session: PublicationSession,
    id: MutationId,
    intent: MutationIntent,
    input: Uint8Array,
  ): AdmissionResult {
    if (input.length > this.limits.inputBytes)
      throw new FilesystemError(6, "publication input bound exceeded");
    const argumentsBytes = encodeIntent(intent, this.limits.argumentBytes);
    return this.arena(() => this.admitLocked(session, id, argumentsBytes, input));
  }
  private admitLocked(
    session: PublicationSession,
    id: MutationId,
    args: Uint8Array,
    input: Uint8Array,
  ): AdmissionResult {
    const sessionBase = this.session(session);
    if (
      id.session !== session.serial ||
      !Number.isInteger(id.sequence) ||
      id.sequence <= 0 ||
      id.sequence > this.sessions[sessionBase + Session.Next]!
    )
      throw new FilesystemError(28);
    if (id.sequence <= this.sessions[sessionBase + Session.Retired]!)
      throw new FilesystemError(11, "publication identity retired");
    const previous = this.operation(id);
    if (previous >= 0) return this.duplicate(previous, args, input);
    const serial = this.control[Control.OperationSerial]! + 1;
    if (serial > MAX_OPERATION) {
      this.stop();
      throw new FilesystemError(33);
    }
    const slot = this.available(session);
    this.control[Control.OperationSerial] = serial;
    const ticket = serial * 8;
    const base = slot * OP_WORDS;
    const at = this.inputAt(slot);
    typedArraySet(this.inputs, args, at);
    typedArraySet(this.inputs, input, at + this.limits.argumentBytes);
    this.operations[base + Op.Session] = id.session;
    this.operations[base + Op.Sequence] = id.sequence;
    this.operations[base + Op.Arguments] = args.length;
    this.operations[base + Op.Input] = input.length;
    this.operations[base + Op.Reserved] = 0;
    Atomics.store(this.operations, base + Op.State, ticket + Status.Pending);
    return {
      kind: "admitted",
      admission: { slot, ticket, id },
      input: this.inputs.slice(
        at + this.limits.argumentBytes,
        at + this.limits.argumentBytes + input.length,
      ),
    };
  }
  private duplicate(slot: number, args: Uint8Array, input: Uint8Array): AdmissionResult {
    const base = slot * OP_WORDS,
      at = this.inputAt(slot);
    if (this.operations[base + Op.Reserved])
      throw new FilesystemError(11, "publication identity retired");
    if (
      !same(this.inputs.subarray(at, at + this.operations[base + Op.Arguments]!), args) ||
      !same(
        this.inputs.subarray(
          at + this.limits.argumentBytes,
          at + this.limits.argumentBytes + this.operations[base + Op.Input]!,
        ),
        input,
      )
    )
      throw new FilesystemError(28, "conflicting publication identity");
    if ((this.operations[base + Op.State]! & STATUS_MASK) !== Status.Committed)
      throw new FilesystemError(6, "publication identity is pending");
    return { kind: "duplicate", receipt: this.receiptAt(slot) };
  }
  verify(
    session: PublicationSession,
    admission: PublicationAdmission,
    intent: MutationIntent,
    input: Uint8Array,
  ): void {
    this.admitted(() => {
      this.session(session);
      if (admission.id.session !== session.serial) throw new FilesystemError(11);
      this.verifyAdmission(admission, intent, input);
    });
  }
  verifyAdmission(
    admission: PublicationAdmission,
    intent: MutationIntent,
    input: Uint8Array,
  ): void {
    const base = this.checkAdmission(admission),
      at = this.inputAt(admission.slot);
    if (
      !same(
        encodeIntent(intent, this.limits.argumentBytes),
        this.inputs.subarray(at, at + this.operations[base + Op.Arguments]!),
      ) ||
      !same(
        input,
        this.inputs.subarray(
          at + this.limits.argumentBytes,
          at + this.limits.argumentBytes + this.operations[base + Op.Input]!,
        ),
      )
    )
      throw new FilesystemError(28, "conflicting publication intent");
  }
  lookupAny(id: MutationId): ReceiptLookup {
    this.assertLive();
    const recovered = this.operation(id);
    if (recovered >= 0 && this.operations[recovered * OP_WORDS + Op.Reserved] === 2)
      return { kind: "committed", receipt: this.receiptAt(recovered) };
    for (let slot = 0; slot < this.limits.sessions; slot++)
      if (
        this.sessions[slot * SESSION_WORDS + Session.Serial] === id.session &&
        Atomics.load(this.sessions, slot * SESSION_WORDS + Session.Open) === id.session
      )
        return this.lookup({ slot, serial: id.session }, id);
    return { kind: "unknown" };
  }
  private available(session: PublicationSession): number {
    let oldest = -1,
      empty = -1,
      recovered = -1,
      own = 0;
    let sequence = MAX_COUNTER + 1;
    for (let slot = 0; slot < this.limits.operations; slot++) {
      const base = slot * OP_WORDS;
      if (!this.operations[base + Op.State]) {
        empty = empty < 0 ? slot : empty;
        continue;
      }
      if (this.operations[base + Op.Reserved] === 2) {
        if (
          recovered < 0 ||
          this.operations[base + Op.State]! < this.operations[recovered * OP_WORDS + Op.State]!
        )
          recovered = slot;
        continue;
      }
      if (this.operations[base + Op.Session] !== session.serial) continue;
      own++;
      if (this.operations[base + Op.Sequence]! >= sequence) continue;
      sequence = this.operations[base + Op.Sequence]!;
      oldest = slot;
    }
    if (empty >= 0 && own < (this.limits.operationsPerSession ?? this.limits.operations))
      return empty;
    if (recovered >= 0 && own < (this.limits.operationsPerSession ?? this.limits.operations)) {
      this.clearOperation(recovered);
      return recovered;
    }
    if (
      oldest < 0 ||
      (this.operations[oldest * OP_WORDS + Op.State]! & STATUS_MASK) !== Status.Committed
    )
      throw new FilesystemError(6, "publication operation bound exceeded");
    this.sessions[session.slot * SESSION_WORDS + Session.Retired] = sequence;
    this.clearOperation(oldest);
    return oldest;
  }
  private clearOperation(slot: number): void {
    const at = this.inputAt(slot);
    this.inputs.fill(0, at, at + this.limits.argumentBytes + this.limits.inputBytes);
    this.results.fill(0, slot * this.limits.resultBytes, (slot + 1) * this.limits.resultBytes);
    this.operations.fill(0, slot * OP_WORDS, (slot + 1) * OP_WORDS);
  }
  cut(): PublicationCut {
    this.assertLive();
    return {
      history: this.buffers.history,
      generation: number(
        this.control[Control.GenerationLow]!,
        this.control[Control.GenerationHigh]!,
      ),
    };
  }
  private checkAdmission(admission: PublicationAdmission, state = Status.Pending): number {
    this.assertLive();
    if (
      !Number.isInteger(admission.slot) ||
      admission.slot < 0 ||
      admission.slot >= this.limits.operations
    )
      throw new FilesystemError(28);
    const base = admission.slot * OP_WORDS;
    if (
      this.operations[base + Op.State] !== admission.ticket + state ||
      this.operations[base + Op.Session] !== admission.id.session ||
      this.operations[base + Op.Sequence] !== admission.id.sequence
    )
      throw new FilesystemError(11);
    return base;
  }
  private versionSlot(ino: number, create: boolean): number {
    let free = -1;
    for (let slot = 0; slot < VERSION_SLOTS; slot++) {
      const current = this.versions[slot * VERSION_WORDS];
      if (current === ino) return slot;
      if (!current && free < 0) free = slot;
    }
    if (!create) return -1;
    if (free < 0) throw new FilesystemError(6, "publication content identity bound exceeded");
    this.versions[free * VERSION_WORDS] = ino;
    return free;
  }
  contentVersion(ino: number): number {
    this.assertLive();
    const slot = this.versionSlot(ino, false);
    return slot < 0
      ? 0
      : number(this.versions[slot * VERSION_WORDS + 1]!, this.versions[slot * VERSION_WORDS + 2]!);
  }
  nextContentVersion(ino: number): number {
    const next = this.contentVersion(ino) + 1;
    if (!Number.isSafeInteger(next)) {
      this.stop();
      throw new FilesystemError(33);
    }
    return next;
  }
  forgetContent(ino: number): void {
    const slot = this.versionSlot(ino, false);
    if (slot >= 0) this.versions.fill(0, slot * VERSION_WORDS, (slot + 1) * VERSION_WORDS);
  }
  private prepareVersions(
    changes: readonly PublicationEffect[],
  ): { slot: number; version: number }[] {
    const versions: { slot: number; version: number }[] = [];
    for (const change of changes) {
      if (change.kind !== "bytes" && change.kind !== "resize") continue;
      if (
        change.file.birthHistory !== this.buffers.history ||
        change.version !== this.nextContentVersion(change.file.ino)
      )
        throw new FilesystemError(29, "invalid content version");
      const slot = this.versionSlot(change.file.ino, true);
      if (!versions.some((entry) => entry.slot === slot))
        versions.push({ slot, version: change.version });
    }
    return versions;
  }
  reserveResidentCapacity(
    admission: PublicationAdmission,
    result: MutationResult,
    changes: readonly PublicationEffect[],
  ): void {
    this.prepareData(admission, result, changes);
  }
  private prepareData(
    admission: PublicationAdmission,
    result: MutationResult,
    changes: readonly PublicationEffect[],
  ): PreparedPublication {
    this.checkAdmission(admission);
    if (changes.length > this.limits.effects)
      throw new FilesystemError(6, "publication effect count exceeded");
    const cut = this.cut();
    const generation = cut.generation + (changes.length ? 1 : 0);
    if (!Number.isSafeInteger(generation)) {
      this.stop();
      throw new FilesystemError(33);
    }
    const receipt: PublicationReceipt = {
      id: admission.id,
      cut: { ...cut, generation },
      result,
      durability: { kind: "untracked" },
    };
    return {
      admission,
      receipt,
      result: encodeResultBytes(result, this.limits.resultBytes),
      effects: encodeEffects(receipt, changes, this.limits.effectBytes),
      changed: changes.length > 0,
      versions: this.prepareVersions(changes),
    };
  }
  prepare(
    admission: PublicationAdmission,
    result: MutationResult,
    changes: readonly PublicationEffect[],
  ): PreparedPublication {
    const prepared = this.prepareData(admission, result, changes);
    const base = this.checkAdmission(admission);
    if (
      Atomics.compareExchange(
        this.operations,
        base + Op.State,
        admission.ticket + Status.Pending,
        admission.ticket + Status.Committing,
      ) !==
      admission.ticket + Status.Pending
    )
      throw new FilesystemError(11);
    return prepared;
  }
  /** All potentially failing work is in prepare. Invoke immediately after synchronous effects,
   * before releasing the same filesystem global lock. Byte copies use captured intrinsics;
   * result and effect encoding is already complete. */
  commit(prepared: PreparedPublication): PublicationReceipt {
    const base = this.checkAdmission(prepared.admission, Status.Committing);
    const generation = prepared.receipt.cut.generation;
    const current = this.cut().generation;
    if (generation !== current + (prepared.changed ? 1 : 0)) {
      this.stop();
      throw new FilesystemError(29);
    }
    const [low, high] = words(generation);
    for (const entry of prepared.versions) {
      const [versionLow, versionHigh] = words(entry.version);
      this.versions[entry.slot * VERSION_WORDS + 1] = versionLow;
      this.versions[entry.slot * VERSION_WORDS + 2] = versionHigh;
    }
    typedArraySet(this.results, prepared.result, prepared.admission.slot * this.limits.resultBytes);
    this.operations[base + Op.Result] = prepared.result.length;
    this.operations[base + Op.GenerationLow] = low;
    this.operations[base + Op.GenerationHigh] = high;
    if (prepared.changed) this.appendLog(prepared.effects, low, high);
    this.control[Control.GenerationLow] = low;
    this.control[Control.GenerationHigh] = high;
    Atomics.store(this.operations, base + Op.State, prepared.admission.ticket + Status.Committed);
    return prepared.receipt;
  }
  private appendLog(effects: Uint8Array, low: number, high: number): void {
    const slot = this.control[Control.LogNext]!;
    const stride = Math.floor(this.limits.logBytes / this.limits.logRecords);
    typedArraySet(this.logData, effects, slot * stride);
    this.log[slot * LOG_WORDS] = effects.length;
    this.log[slot * LOG_WORDS + 1] = low;
    this.log[slot * LOG_WORDS + 2] = high;
    this.control[Control.LogNext] = (slot + 1) % this.limits.logRecords;
    this.control[Control.LogCount] = Math.min(
      this.limits.logRecords,
      this.control[Control.LogCount]! + 1,
    );
  }
  cancel(session: PublicationSession, admission: PublicationAdmission): void {
    try {
      this.section?.enter();
    } catch (error) {
      if (error instanceof FilesystemError && error.errno === 11) return;
      throw error;
    }
    try {
      this.cancelAdmitted(session, admission);
    } finally {
      this.section?.exit();
    }
  }
  private cancelAdmitted(session: PublicationSession, admission: PublicationAdmission): void {
    const base = admission.slot * OP_WORDS;
    if (
      admission.id.session !== session.serial ||
      this.operations[base + Op.Session] !== session.serial ||
      this.operations[base + Op.Sequence] !== admission.id.sequence
    )
      return;
    if (
      Atomics.compareExchange(
        this.operations,
        base + Op.State,
        admission.ticket + Status.Pending,
        admission.ticket + Status.Cancelling,
      ) !==
      admission.ticket + Status.Pending
    )
      return;
    const at = this.inputAt(admission.slot);
    this.inputs.fill(0, at, at + this.limits.argumentBytes + this.limits.inputBytes);
    this.operations[base + Op.Input] = 0;
    this.operations[base + Op.Arguments] = 0;
    this.operations[base + Op.Result] = 0;
    this.operations[base + Op.Reserved] = 1;
    Atomics.store(this.operations, base + Op.State, admission.ticket + Status.Committed);
  }
  lookup(session: PublicationSession, id: MutationId): ReceiptLookup {
    return this.arena(() => {
      const base = this.session(session);
      if (id.session !== session.serial) return { kind: "unknown" };
      if (id.sequence <= this.sessions[base + Session.Retired]!) return { kind: "retired" };
      const slot = this.operation(id);
      if (slot < 0) return { kind: "unknown" };
      if (this.operations[slot * OP_WORDS + Op.Reserved]) return { kind: "retired" };
      return (this.operations[slot * OP_WORDS + Op.State]! & STATUS_MASK) === Status.Committed
        ? { kind: "committed", receipt: this.receiptAt(slot) }
        : { kind: "pending" };
    });
  }
  availability(): { current: PublicationCut; oldestAvailable: PublicationCut } {
    const current = this.cut();
    const count = this.control[Control.LogCount]!;
    const first =
      (this.control[Control.LogNext]! + this.limits.logRecords - count) % this.limits.logRecords;
    const generation = count
      ? number(this.log[first * LOG_WORDS + 1]!, this.log[first * LOG_WORDS + 2]!)
      : current.generation + 1;
    return { current, oldestAvailable: { history: current.history, generation } };
  }
  changes(after: PublicationCut, limitBytes: number): ChangePage {
    bounded(limitBytes);
    const { current, oldestAvailable } = this.availability();
    if (
      after.history !== current.history ||
      after.generation < oldestAvailable.generation - 1 ||
      after.generation > current.generation
    )
      return { kind: "gap", current };
    const count = this.control[Control.LogCount]!;
    const first =
      (this.control[Control.LogNext]! + this.limits.logRecords - count) % this.limits.logRecords;
    return this.readChanges(after, limitBytes, first, count);
  }
  private readChanges(
    after: PublicationCut,
    limit: number,
    first: number,
    count: number,
  ): ChangePage {
    const publications: Publication[] = [];
    const stride = Math.floor(this.limits.logBytes / this.limits.logRecords);
    let used = 0,
      next = after;
    for (let index = 0; index < count; index++) {
      const slot = (first + index) % this.limits.logRecords;
      const generation = number(this.log[slot * LOG_WORDS + 1]!, this.log[slot * LOG_WORDS + 2]!);
      if (generation <= after.generation) continue;
      const length = this.log[slot * LOG_WORDS]!;
      if (used + length > limit) break;
      const publication = decodeEffects(this.logData.slice(slot * stride, slot * stride + length));
      publications.push(publication);
      next = publication.receipt.cut;
      used += length;
    }
    return { kind: "changes", publications, next };
  }
  /** Reap calls only after this exact identity has quiesced or physically stopped.
   * The serial-tagged tombstone cannot revoke a newer occupant or acquire a living peer's arena. */
  retireSession(session: PublicationSession): void {
    Atomics.compareExchange(
      this.sessions,
      session.slot * SESSION_WORDS + Session.Open,
      session.serial,
      -session.serial,
    );
  }
  closeSession(session: PublicationSession): void {
    this.arena(() => {
      if (this.sessions[session.slot * SESSION_WORDS + Session.Serial] !== session.serial) return;
      this.retireSession(session);
      this.clearSession(session.serial);
    });
  }
  private clearSession(serial: number): void {
    if (!serial) return;
    for (let slot = 0; slot < this.limits.operations; slot++) {
      const base = slot * OP_WORDS;
      if (this.operations[base + Op.Session] !== serial) continue;
      if (
        (this.operations[base + Op.State]! & STATUS_MASK) === Status.Committed &&
        this.operations[base + Op.Reserved] !== 1
      ) {
        const at = this.inputAt(slot);
        this.inputs.fill(0, at, at + this.limits.argumentBytes + this.limits.inputBytes);
        this.operations[base + Op.Arguments] = 0;
        this.operations[base + Op.Input] = 0;
        this.operations[base + Op.Reserved] = 2;
        continue;
      }
      this.clearOperation(slot);
    }
  }
  pin(file: FileKey, version: number, bytes: Uint8Array): PublicationPin {
    const cut = this.cut();
    const stride = Math.floor(this.limits.pinBytes / this.limits.pins);
    if (bytes.length > stride) throw new FilesystemError(6, "publication pin byte bound exceeded");
    const slot = this.freePin();
    const id = this.control[Control.PinSerial]! + 1;
    if (id > MAX_COUNTER) {
      this.stop();
      throw new FilesystemError(33);
    }
    const owned = bytes.slice();
    typedArraySet(this.pinData, owned, slot * stride);
    this.pins[slot * PIN_WORDS] = id;
    this.pins[slot * PIN_WORDS + 2] = bytes.length;
    this.control[Control.PinSerial] = id;
    return { id, cut, file: { ...file }, version, bytes: owned };
  }
  private freePin(): number {
    for (let slot = 0; slot < this.limits.pins; slot++)
      if (!this.pins[slot * PIN_WORDS]) return slot;
    throw new FilesystemError(6, "publication pin count exceeded");
  }
  releasePin(id: number): void {
    const stride = Math.floor(this.limits.pinBytes / this.limits.pins);
    for (let slot = 0; slot < this.limits.pins; slot++) {
      if (this.pins[slot * PIN_WORDS] !== id) continue;
      this.pinData.fill(0, slot * stride, (slot + 1) * stride);
      this.pins.fill(0, slot * PIN_WORDS, (slot + 1) * PIN_WORDS);
      return;
    }
  }
  stop(): void {
    Atomics.store(this.control, Control.Stopped, 1);
  }
  /** Authority calls only after every real filesystem section has quiesced. */
  releaseStopped(): void {
    if (!this.stopped) throw new FilesystemError(28);
    this.sessions.fill(0);
    this.operations.fill(0);
    this.inputs.fill(0);
    this.results.fill(0);
    this.pins.fill(0);
    this.pinData.fill(0);
    this.versions.fill(0);
  }
  diagnostics(): PublicationDiagnostics {
    let sessions = 0,
      pending = 0,
      receipts = 0,
      inputBytes = 0,
      pins = 0,
      pinBytes = 0;
    for (let slot = 0; slot < this.limits.sessions; slot++)
      if (Atomics.load(this.sessions, slot * SESSION_WORDS + Session.Open) > 0) sessions++;
    for (let slot = 0; slot < this.limits.operations; slot++) {
      const state = this.operations[slot * OP_WORDS + Op.State]! & STATUS_MASK;
      if (state === Status.Pending || state === Status.Committing) pending++;
      if (state === Status.Committed && !this.operations[slot * OP_WORDS + Op.Reserved]) receipts++;
      if (state) inputBytes += this.operations[slot * OP_WORDS + Op.Input]!;
    }
    for (let slot = 0; slot < this.limits.pins; slot++) {
      if (!this.pins[slot * PIN_WORDS]) continue;
      pins++;
      pinBytes += this.pins[slot * PIN_WORDS + 2]!;
    }
    const allocatedBytes = Object.values(this.buffers).reduce<number>(
      (sum, value) => sum + (value instanceof SharedArrayBuffer ? value.byteLength : 0),
      0,
    );
    return {
      stopped: this.stopped,
      sessions,
      pending,
      receipts,
      inputBytes,
      pins,
      pinBytes,
      allocatedBytes,
    };
  }
}

export function forkPublication(
  connection: PublicationConnection,
  owner = 0x7fffffff,
  section?: Pick<FilesystemSection, "enter" | "exit">,
): PublicationConnection {
  const domain = new PublicationDomain(connection.buffers, owner, section);
  return { buffers: connection.buffers, session: domain.openSession() };
}
