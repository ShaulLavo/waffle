import type { TerminalInputObservation } from "../terminal-input.js";
import { allocateSharedControl } from "../../memory/control.js";
import { directoryProcesses, directoryState, isCollectedProcess } from "../../proc/directory.js";
import { readOutcome } from "../../proc/outcome.js";
import { enterTerminalSection, leaveTerminalSection } from "../../proc/terminal-lifetime.js";
import {
  terminalPolicyActive,
  withTerminalControl,
  withTerminalPolicy,
} from "../../proc/terminal-turn.js";
import { ProcessError, ProcessErrno, Signal } from "../../proc/types.js";
import {
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessTransport,
} from "../../proc/worker-client.js";
import {
  abortSignalAborted,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  BigInt64ArrayConstructor,
  BigIntConstructor,
  cryptoGetRandomValues,
  Int32ArrayConstructor,
  isInstance,
  isSharedArrayBuffer,
  MapConstructor,
  mapClear,
  mapDelete,
  mapForEach,
  mapGet,
  mapSet,
  objectFreeze,
  observeRejectedPromise,
  PromiseConstructor,
  reflectApply,
  sharedArrayBufferByteLength,
  Uint32ArrayConstructor,
  WeakMapConstructor,
  weakMapGet,
  weakMapSet,
} from "../../proc/intrinsics.ts";
import {
  contextBrand,
  identityBrand,
  turnBrand,
  type TerminalChange,
  type TerminalContext,
  type TerminalControlReceipt,
  type TerminalControlTurn,
  type TerminalDisplay,
  type TerminalFailure,
  type TerminalGeometry,
  type TerminalGeometrySnapshot,
  type TerminalIdentity,
  type TerminalMode,
  type TerminalPolicy,
  type TerminalReason,
  type TerminalResult,
  type TerminalSelection,
  type TerminalSnapshot,
  type TerminalTurn,
} from "./types.js";

export const TERMINAL_SESSION_LIMITS = objectFreeze({
  controlBytes: 20736,
  groups: 64,
  memberships: 256,
  wrappersPerAttachment: 256,
  geometrySubscriptionsPerAttachment: 64,
  inputBytesPerTurn: 4096,
  maximumDimension: 65535,
  maximumGeneration: 2147483647,
} as const);
const integer = Number.isInteger;
const generatorNext = (function* () {})().next;
export const H = objectFreeze({
  closed: 0,
  claimed: 1,
  rootSlot: 2,
  rootPid: 3,
  nonce0: 4,
  nonce1: 5,
  contended: 6,
  selected: 8,
  selection: 9,
  mode: 10,
  modeRevision: 11,
  columns: 12,
  rows: 13,
  geometry: 14,
  wake: 15,
  gate: 16,
  inputNonce: 18,
  inputToken: 20,
  pageWaiting: 22,
});
export const GROUPS = 64,
  MEMBERS = GROUPS + 64 * 16;
export const FREE = 0,
  PREPARING = 1,
  RUNNING = 2,
  RETIRED = 3;
export const PENDING = 1,
  BOUND = 2,
  REMOVED = 3;
const pageOwner = -9223372036854775808n;
const turns = new WeakMapConstructor<TerminalTurn, Session>();

export interface TerminalSignalTarget {
  readonly slot: number;
  readonly pid: number;
}
export type TerminalSignalDelivery = (
  targets: readonly TerminalSignalTarget[],
  signal: number,
) => void | Promise<void>;

const directorySignals = new MapConstructor<string, TerminalSignalDelivery>();

function terminalSignalKey(
  directory: SharedArrayBuffer,
  rootSlot: number,
  rootPid: number,
): string {
  const header = new Uint32ArrayConstructor(directory, 0, 8);
  return `${header[2]}:${header[3]}:${rootSlot}:${rootPid}`;
}

/** Bind page-side terminal SIGWINCH fanout for a root directory incarnation to its process owner. */
export function registerTerminalSignalDelivery(
  root: { readonly directory: SharedArrayBuffer; readonly slot: number; readonly pid: number },
  deliver: TerminalSignalDelivery,
): () => void {
  const key = terminalSignalKey(root.directory, root.slot, root.pid);
  mapSet(directorySignals, key, deliver);
  return () => {
    if (mapGet(directorySignals, key) === deliver) mapDelete(directorySignals, key);
  };
}

export type ProcessState = ReturnType<typeof workerProcessState>;
interface IdentityRecord extends TerminalIdentity {
  readonly kind: "waffle-terminal";
  readonly buffer: SharedArrayBuffer;
  readonly directory: SharedArrayBuffer;
  readonly directoryId: string;
  readonly nonce0: number;
  readonly nonce1: number;
  readonly rootSlot: number;
  readonly rootPid: number;
}
export interface ContextRecord extends TerminalContext {
  readonly identity: IdentityRecord;
  readonly memberSlot: number;
  readonly memberGeneration: number;
}
export function ok<T>(value: T): TerminalResult<T> {
  const result = { __proto__: null, kind: "ok" as const, value };
  return result;
}
export function error(code: TerminalFailure): { kind: "error"; code: TerminalFailure } {
  const result = { __proto__: null, kind: "error" as const, code };
  return result;
}
function captureGeometry(geometry: TerminalGeometry): TerminalGeometry {
  return { columns: geometry.columns, rows: geometry.rows };
}
function validGeometry(size: TerminalGeometry): boolean {
  return (
    integer(size.columns) &&
    integer(size.rows) &&
    size.columns > 0 &&
    size.rows > 0 &&
    size.columns <= TERMINAL_SESSION_LIMITS.maximumDimension &&
    size.rows <= TERMINAL_SESSION_LIMITS.maximumDimension
  );
}
function isIdentity(value: unknown): value is IdentityRecord {
  if (typeof value !== "object" || value === null) return false;
  if (!("kind" in value) || value.kind !== "waffle-terminal") return false;
  if (!("buffer" in value) || !isSharedArrayBuffer(value.buffer)) return false;
  if (!("directory" in value) || !isSharedArrayBuffer(value.directory)) return false;
  if (!("directoryId" in value) || typeof value.directoryId !== "string") return false;
  if (!("nonce0" in value) || typeof value.nonce0 !== "number") return false;
  if (!("nonce1" in value) || typeof value.nonce1 !== "number") return false;
  if (!("rootSlot" in value) || typeof value.rootSlot !== "number" || !integer(value.rootSlot))
    return false;
  return (
    "rootPid" in value &&
    typeof value.rootPid === "number" &&
    integer(value.rootPid) &&
    value.rootPid > 0
  );
}
export function parseIdentity(value: unknown): IdentityRecord {
  if (
    !isIdentity(value) ||
    sharedArrayBufferByteLength(value.buffer) !== TERMINAL_SESSION_LIMITS.controlBytes
  )
    throw new TypeError("invalid terminal identity");
  const words = new Int32ArrayConstructor(value.buffer);
  if (
    atomicsLoad(words, H.rootSlot) !== value.rootSlot ||
    atomicsLoad(words, H.rootPid) !== value.rootPid ||
    atomicsLoad(words, H.nonce0) !== value.nonce0 ||
    atomicsLoad(words, H.nonce1) !== value.nonce1
  )
    throw new TypeError("terminal identity does not match control block");
  const directoryHeader = new Uint32ArrayConstructor(value.directory, 0, 8);
  if (`${directoryHeader[2]}:${directoryHeader[3]}` !== value.directoryId)
    throw new TypeError("terminal directory identity does not match");
  return value;
}
export function parseContext(value: unknown): ContextRecord {
  if (typeof value !== "object" || value === null || !("identity" in value))
    throw new TypeError("invalid terminal context");
  parseIdentity(value.identity);
  if (
    !("memberSlot" in value) ||
    typeof value.memberSlot !== "number" ||
    !integer(value.memberSlot) ||
    value.memberSlot < -1 ||
    value.memberSlot >= TERMINAL_SESSION_LIMITS.memberships
  )
    throw new TypeError("invalid terminal membership slot");
  if (
    !("memberGeneration" in value) ||
    typeof value.memberGeneration !== "number" ||
    !integer(value.memberGeneration) ||
    value.memberGeneration < 0 ||
    value.memberGeneration > TERMINAL_SESSION_LIMITS.maximumGeneration ||
    (value.memberSlot === -1) !== (value.memberGeneration === 0)
  )
    throw new TypeError("invalid terminal membership generation");
  return value as ContextRecord;
}
export function context(
  identity: IdentityRecord,
  memberSlot = -1,
  memberGeneration = 0,
): ContextRecord {
  return objectFreeze({ [contextBrand]: true as const, identity, memberSlot, memberGeneration });
}
export function live(state: ProcessState): boolean {
  return readOutcome(state.signals.outcome) === null;
}
export function findProcess(identity: IdentityRecord, pid: number): ProcessState | undefined {
  const processes = directoryProcesses(identity.directory);
  for (;;) {
    const step: IteratorResult<ProcessState> = reflectApply(generatorNext, processes, []);
    if (step.done) return undefined;
    if (step.value.pid === pid) return step.value;
  }
}
export function alive(
  identity: IdentityRecord,
  slot: number,
  pid: number,
): ProcessState | undefined {
  try {
    const state = directoryState({ directory: identity.directory, slot, pid });
    return live(state) ? state : undefined;
  } catch (cause) {
    if (!isCollectedProcess(cause)) throw cause;
    return undefined;
  }
}
export function mode(value: number): TerminalMode {
  return value === 1 ? "raw" : "cooked";
}
export function modeWord(value: TerminalMode): number {
  return value === "raw" ? 1 : 0;
}

interface Publication {
  readonly operation: (receipt: TerminalControlReceipt) => undefined;
  next?: Publication;
}
export interface ControlFrame {
  readonly session: Session;
  readonly owner: ProcessState;
  readonly writes: Map<number, number>;
  state: "executing" | "committed" | "aborted";
  firstPublication?: Publication;
  lastPublication?: Publication;
  signalSelected?: boolean;
}
export let activeControl: ControlFrame | undefined;
export type CaptureReceipt = (phase: "rolled-back" | "committed") => TerminalControlReceipt;

/** Acquisition contention is "busy"; an operation's own result, including AGAIN, is "done". */
export type ControlAttempt<T> = { kind: "busy" } | { kind: "done"; result: TerminalResult<T> };
export function done<T>(result: TerminalResult<T>): ControlAttempt<T> {
  return { kind: "done", result };
}
export function settledAttempt<T>(attempt: ControlAttempt<T>): TerminalResult<T> {
  return attempt.kind === "busy" ? error("AGAIN") : attempt.result;
}
export type FlushAttempt = ControlAttempt<void> | { kind: "input-busy" };

/** Private to the built-in input policy: one input lock acquisition around a channel cut. */
export interface InputFlushBinding {
  observe(): TerminalInputObservation;
  /** Busy means another Session holds the input lock and nothing was read or written. */
  withLock(turn: TerminalTurn, work: (cut: InputCut) => TerminalResult<void>): ControlAttempt<void>;
}
export interface InputCut {
  /** CLOSED when poisoned, CANCELED when cancelled; no stores. */
  check(): TerminalResult<void>;
  /** The consuming cut; read = write is its linearization point. */
  commit(): void;
}

function rollbackControl(frame: ControlFrame): void {
  // Only provisional handles/allocations are invalidated; no shared word is rewound.
  frame.state = "aborted";
}
function commitControl(frame: ControlFrame, captureReceipt: CaptureReceipt): void {
  mapForEach(frame.writes, (value, index) => atomicsStore(frame.session.words, index, value));
  frame.state = "committed";
  if (frame.signalSelected) frame.session.signalSelected();
  const receipt = captureReceipt("committed");
  for (let publication = frame.firstPublication; publication; publication = publication.next)
    syncNotification(publication.operation(receipt), "terminal publication");
}
export function controlTurn(frame: ControlFrame): TerminalControlTurn {
  return objectFreeze({
    publish(operation: (receipt: TerminalControlReceipt) => undefined) {
      if (activeControl !== frame || frame.state !== "executing")
        throw new TypeError("terminal control turn expired");
      const publication: Publication = { operation };
      if (frame.lastPublication) frame.lastPublication.next = publication;
      else frame.firstPublication = publication;
      frame.lastPublication = publication;
    },
  });
}
export function syncNotification(result: unknown, name: string): void {
  if (result === undefined) return;
  if (isInstance(result, PromiseConstructor)) observeRejectedPromise(result);
  throw new TypeError(`${name} must return undefined synchronously`);
}
function syncControlResult<T>(result: TerminalResult<T>): TerminalResult<T> {
  if (typeof result !== "object" || result === null)
    throw new TypeError("terminal control must return a synchronous TerminalResult");
  if ("then" in result && typeof result.then === "function") {
    if (isInstance(result, PromiseConstructor)) observeRejectedPromise(result);
    throw new TypeError("terminal control must return a synchronous TerminalResult");
  }
  if (result.kind === "ok") return ok(result.value);
  if (result.kind === "error") return error(result.code);
  throw new TypeError("terminal control must return a synchronous TerminalResult");
}

export class Session {
  private dirty = false;
  private pendingWinch?: TerminalSignalTarget[];
  readonly words: Int32Array;
  readonly gate: BigInt64Array;
  readonly wake: Int32Array;
  readonly commonWake: Int32Array;
  constructor(readonly identity: IdentityRecord) {
    this.words = new Int32ArrayConstructor(identity.buffer);
    this.gate = new BigInt64ArrayConstructor(identity.buffer, H.gate * 4, 1);
    this.wake = new Int32ArrayConstructor(identity.buffer, H.wake * 4, 1);
    this.commonWake = new Int32ArrayConstructor(identity.directory, 4, 1);
  }
  get(index: number): number {
    const frame = activeControl;
    if (frame?.session.identity.buffer === this.identity.buffer && frame.state === "executing") {
      const staged = mapGet(frame.writes, index);
      if (staged !== undefined) return staged;
    }
    return atomicsLoad(this.words, index);
  }
  put(index: number, value: number): void {
    if (this.get(index) !== value) this.dirty = true;
    const frame = activeControl;
    if (frame?.session.identity.buffer === this.identity.buffer && frame.state === "executing") {
      mapSet(frame.writes, index, value);
      return;
    }
    atomicsStore(this.words, index, value);
  }
  closed(): boolean {
    return this.get(H.closed) !== 0;
  }
  close(): void {
    atomicsCompareExchange(this.words, H.closed, 0, 1);
    this.notify();
  }
  notify(): void {
    atomicsAdd(this.wake, 0, 1);
    atomicsNotify(this.wake, 0);
    atomicsAdd(this.commonWake, 0, 1);
    atomicsNotify(this.commonWake, 0);
  }
  rootLive(): boolean {
    return alive(this.identity, this.identity.rootSlot, this.identity.rootPid) !== undefined;
  }
  transact<T>(
    owner: ProcessState | typeof pageOwner,
    operation: () => TerminalResult<T>,
  ): TerminalResult<T> {
    return settledAttempt(this.attempt(owner, operation));
  }
  /** One acquisition attempt. Busy means a page reservation or another holder; nothing ran. */
  attempt<T>(
    owner: ProcessState | typeof pageOwner,
    operation: () => TerminalResult<T>,
  ): ControlAttempt<T> {
    if (this.closed()) return done(error("CLOSED"));
    if (!this.rootLive()) {
      this.close();
      return done(error("PROCESS_GONE"));
    }
    if (activeControl) return done(this.reenter(owner, operation));
    if (typeof owner === "bigint") {
      const result = this.lock(owner, operation);
      this.flushSignals();
      return result;
    }
    if (!enterTerminalSection(owner)) return done(error("CANCELED"));
    let result: ControlAttempt<T>;
    try {
      result = this.lock(BigIntConstructor(owner.pid), operation);
    } finally {
      leaveTerminalSection(owner, this.identity.directory);
    }
    this.flushSignals();
    return result;
  }
  private reenter<T>(
    owner: ProcessState | typeof pageOwner,
    operation: () => TerminalResult<T>,
  ): TerminalResult<T> {
    const frame = activeControl!;
    if (
      terminalPolicyActive() ||
      frame.state !== "executing" ||
      frame.session.identity.buffer !== this.identity.buffer
    )
      return error("INVALID");
    if (
      typeof owner !== "bigint" &&
      (owner.pid !== frame.owner.pid || owner.slot !== frame.owner.slot)
    )
      return error("DENIED");
    return operation();
  }
  private lock<T>(owner: bigint, operation: () => TerminalResult<T>): ControlAttempt<T> {
    if (this.get(H.pageWaiting) !== 0) return this.contend(true);
    if (atomicsCompareExchange(this.gate, 0, 0n, owner) !== 0n) return this.contend();
    this.dirty = false;
    try {
      if (this.closed()) return done(error("CLOSED"));
      return done(operation());
    } finally {
      atomicsStore(this.gate, 0, 0n);
      const contended = atomicsExchange(this.words, H.contended, 0);
      if (this.dirty || contended !== 0) this.notify();
    }
  }
  private contend(reserved = false): { kind: "busy" } {
    atomicsStore(this.words, H.contended, 1);
    // Either the holder sees our hint after unlocking, or it already released and we wake
    // the scan ourselves. A fully notified poll observed its sequence before losing this CAS.
    if (!reserved && atomicsLoad(this.gate, 0) === 0n) this.notify();
    return { kind: "busy" };
  }
  control<T>(
    state: ProcessState,
    work: (turn: TerminalControlTurn) => TerminalResult<T>,
    signal: AbortSignal | undefined,
    check: (() => TerminalFailure | undefined) | undefined,
    captureReceipt: CaptureReceipt,
    receipt: (value: TerminalControlReceipt) => void,
  ): ControlAttempt<T> {
    return this.granted(state, signal, () =>
      done(this.runControl(state, work, signal, check, captureReceipt, receipt)),
    );
  }
  flush(
    state: ProcessState,
    binding: InputFlushBinding,
    signal: AbortSignal | undefined,
    captureReceipt: CaptureReceipt,
    receipt: (value: TerminalControlReceipt) => void,
  ): FlushAttempt {
    return this.granted(state, signal, () =>
      this.turn((turn) => this.cut(turn, binding, signal, captureReceipt, receipt)),
    );
  }
  /** The page lane's grant: entry checks, H1 section and the Session gate around `locked`. */
  private granted<R>(
    state: ProcessState,
    signal: AbortSignal | undefined,
    locked: () => R,
  ): R | ControlAttempt<never> {
    if (signal && abortSignalAborted(signal)) return done(error("CANCELED"));
    if (this.closed()) return done(error("CLOSED"));
    if (!this.rootLive()) return done(error("PROCESS_GONE"));
    if (!enterTerminalSection(state)) return done(error("CANCELED"));
    try {
      if (atomicsCompareExchange(this.gate, 0, 0n, BigIntConstructor(state.pid)) !== 0n)
        return this.contend();
      this.dirty = false;
      try {
        return locked();
      } finally {
        atomicsStore(this.gate, 0, 0n);
        atomicsExchange(this.words, H.contended, 0);
        this.notify();
      }
    } finally {
      leaveTerminalSection(state, this.identity.directory);
    }
  }
  /** Both locks held: final checks, then the cut. The receipt is captured with the gate held. */
  private cut(
    turn: TerminalTurn,
    binding: InputFlushBinding,
    signal: AbortSignal | undefined,
    captureReceipt: CaptureReceipt,
    receipt: (value: TerminalControlReceipt) => void,
  ): FlushAttempt {
    let committed = false;
    const attempt = binding.withLock(turn, (input) => {
      const failure = this.cutFailure(signal);
      if (failure) return error(failure);
      const checked = input.check();
      if (checked.kind === "error") return checked;
      input.commit();
      committed = true;
      return ok(undefined);
    });
    if (attempt.kind === "busy") return { kind: "input-busy" };
    receipt(captureReceipt(committed ? "committed" : "rolled-back"));
    return attempt;
  }
  private cutFailure(signal: AbortSignal | undefined): TerminalFailure | undefined {
    if (signal && abortSignalAborted(signal)) return "CANCELED";
    if (!this.rootLive()) return "PROCESS_GONE";
    if (this.closed()) return "CLOSED";
    return undefined;
  }
  private runControl<T>(
    state: ProcessState,
    work: (turn: TerminalControlTurn) => TerminalResult<T>,
    signal: AbortSignal | undefined,
    check: (() => TerminalFailure | undefined) | undefined,
    captureReceipt: CaptureReceipt,
    receipt: (value: TerminalControlReceipt) => void,
  ): TerminalResult<T> {
    const frame: ControlFrame = {
      session: this,
      owner: state,
      writes: new MapConstructor(),
      state: "executing",
    };
    activeControl = frame;
    try {
      return withTerminalControl(() =>
        this.completeControl(frame, work, signal, check, captureReceipt),
      );
    } finally {
      activeControl = undefined;
      receipt(captureReceipt(frame.state === "committed" ? "committed" : "rolled-back"));
      mapClear(frame.writes);
      frame.firstPublication = undefined;
      frame.lastPublication = undefined;
    }
  }
  private completeControl<T>(
    frame: ControlFrame,
    work: (turn: TerminalControlTurn) => TerminalResult<T>,
    signal: AbortSignal | undefined,
    check: (() => TerminalFailure | undefined) | undefined,
    captureReceipt: CaptureReceipt,
  ): TerminalResult<T> {
    try {
      const denied = check?.();
      if (denied) {
        rollbackControl(frame);
        return error(denied);
      }
      const result = syncControlResult(work(controlTurn(frame)));
      const failure = (signal && abortSignalAborted(signal) ? "CANCELED" : undefined) ?? check?.();
      if (result.kind === "error" || failure || !this.rootLive() || this.closed())
        rollbackControl(frame);
      if (failure) return error(failure);
      if (!this.rootLive()) return error("PROCESS_GONE");
      if (this.closed() && result.kind === "ok") return error("CLOSED");
      if (result.kind === "ok") commitControl(frame, captureReceipt);
      return result;
    } catch (cause) {
      if (frame.state === "committed") this.close();
      else rollbackControl(frame);
      throw cause;
    }
  }
  next(index: number): TerminalResult<number> {
    const previous = this.get(index);
    if (previous >= TERMINAL_SESSION_LIMITS.maximumGeneration) {
      this.close();
      return error("EXHAUSTED");
    }
    return ok(previous + 1);
  }
  selection(): TerminalSelection | null {
    return this.get(H.selected) === 0 ? null : (this.get(H.selection) as TerminalSelection);
  }
  geometry(): TerminalGeometrySnapshot {
    return { columns: this.get(H.columns), rows: this.get(H.rows), revision: this.get(H.geometry) };
  }
  snapshot(): TerminalSnapshot {
    return {
      mode: mode(this.get(H.mode)),
      modeRevision: this.get(H.modeRevision),
      geometry: this.geometry(),
      selection: this.selection(),
    };
  }
  turn<T>(callback: (turn: TerminalTurn) => T): T {
    let valid = true;
    const snapshot = this.snapshot();
    const read = <K extends keyof TerminalSnapshot>(key: K): TerminalSnapshot[K] => {
      if (!valid) throw new TypeError("terminal turn expired");
      return snapshot[key];
    };
    const turn: TerminalTurn = objectFreeze({
      [turnBrand]: true as const,
      get mode() {
        return read("mode");
      },
      get modeRevision() {
        return read("modeRevision");
      },
      get geometry() {
        return read("geometry");
      },
      get selection() {
        return read("selection");
      },
    });
    weakMapSet(turns, turn, this);
    try {
      return withTerminalPolicy(() => callback(turn));
    } catch (cause) {
      this.close();
      throw cause;
    } finally {
      valid = false;
    }
  }
  transition(policy: TerminalPolicy, change: TerminalChange): TerminalResult<void> {
    const accepted = this.turn((turn) => policy.transition(turn, change).kind === "ok");
    if (accepted && !this.closed() && this.rootLive()) return ok(undefined);
    this.close();
    return error("CLOSED");
  }
  /** Capture selected member identities inside the terminal turn; delivery runs after unlock. */
  signalSelected(): void {
    const frame = activeControl;
    if (frame?.session.identity.buffer === this.identity.buffer && frame.state === "executing") {
      frame.signalSelected = true;
      return;
    }
    const selected = this.get(H.selected) - 1;
    if (selected < 0) return;
    for (let slot = 0; slot < TERMINAL_SESSION_LIMITS.memberships; slot++)
      this.captureMember(slot, selected);
  }
  private captureMember(slot: number, selected: number): void {
    const row = MEMBERS + slot * 16;
    if (this.get(row + 1) !== BOUND || this.get(row + 2) !== selected) return;
    const memberSlot = this.get(row + 4);
    const memberPid = this.get(row + 5);
    if (!alive(this.identity, memberSlot, memberPid)) return;
    const targets = (this.pendingWinch ??= []);
    targets[targets.length] = { slot: memberSlot, pid: memberPid };
  }
  /** Deliver captured SIGWINCH targets outside the terminal gate through the process owner. */
  flushSignals(): Promise<void> | undefined {
    const targets = this.pendingWinch;
    this.pendingWinch = undefined;
    if (!targets?.length) return undefined;
    const deliver = mapGet(
      directorySignals,
      terminalSignalKey(this.identity.directory, this.identity.rootSlot, this.identity.rootPid),
    );
    if (!deliver) return undefined;
    const pending = deliver(targets, Signal.SIGWINCH);
    if (!isInstance(pending, PromiseConstructor)) return undefined;
    observeRejectedPromise(pending);
    return pending;
  }
}

/** Internal lock publication precedes the input CAS, while this turn owns the Session gate. */
export function terminalInputSection<T>(
  turn: TerminalTurn,
  nonce: bigint,
  token: bigint,
  operation: () => T,
): T {
  const session = weakMapGet(turns, turn);
  if (!session) return operation(); // Direct policy calls have no Session lifetime to fence.
  void turn.mode; // The frozen turn getter rejects a retained, expired turn before publication.
  const record = new BigInt64ArrayConstructor(session.identity.buffer, H.inputNonce * 4, 2);
  atomicsStore(record, 0, nonce);
  atomicsStore(record, 1, token);
  try {
    return operation();
  } finally {
    atomicsStore(record, 1, 0n);
    atomicsStore(record, 0, 0n);
  }
}

/** Trusted stop capture. Physical death closes an interrupted session without unlocking it. */
export function terminalStopCapture(identity: TerminalIdentity, process: WorkerProcessTransport) {
  const parsed = parseIdentity(identity);
  const state = workerProcessState(process);
  if (workerProcessDirectoryId(process) !== parsed.directoryId || state.rootPid !== parsed.rootPid)
    throw new TypeError("terminal stop capture belongs to another process root");
  const root = directoryState({
    directory: parsed.directory,
    slot: parsed.rootSlot,
    pid: parsed.rootPid,
  });
  if (root.pid !== state.rootPid) throw new TypeError("terminal root incarnation does not match");
  const session = new Session(parsed);
  const record = new BigInt64ArrayConstructor(parsed.buffer, H.inputNonce * 4, 2);
  return (poisonInput: (nonce: bigint, token: bigint) => void): void => {
    if (atomicsLoad(session.gate, 0) !== BigIntConstructor(state.pid)) return;
    session.close();
    const nonce = atomicsLoad(record, 0),
      token = atomicsLoad(record, 1);
    if (nonce !== 0n && token !== 0n) poisonInput(nonce, token);
  };
}

export function createTerminalSession(options: {
  readonly controller: WorkerProcessTransport;
  readonly geometry: TerminalGeometry;
}): TerminalDisplay {
  const controller = options.controller,
    geometry = captureGeometry(options.geometry);
  if (!validGeometry(geometry)) throw new RangeError("invalid terminal geometry");
  const state = workerProcessState(controller);
  if (!live(state) || state.rootPid !== state.pid)
    throw new ProcessError(ProcessErrno.SRCH, "terminal root is not live");
  const buffer = allocateSharedControl(TERMINAL_SESSION_LIMITS.controlBytes);
  const random = cryptoGetRandomValues(new Uint32ArrayConstructor(2));
  const identity: IdentityRecord = objectFreeze({
    [identityBrand]: true as const,
    kind: "waffle-terminal",
    buffer,
    directory: controller.directory,
    directoryId: workerProcessDirectoryId(controller),
    nonce0: random[0]! | 0,
    nonce1: random[1]! | 0,
    rootSlot: state.slot,
    rootPid: state.pid,
  });
  const session = new Session(identity);
  session.put(H.rootSlot, state.slot);
  session.put(H.rootPid, state.pid);
  session.put(H.nonce0, identity.nonce0);
  session.put(H.nonce1, identity.nonce1);
  session.put(H.columns, geometry.columns);
  session.put(H.rows, geometry.rows);
  session.put(H.geometry, 1);
  session.put(H.modeRevision, 1);
  return new Display(session);
}
class Display implements TerminalDisplay {
  readonly identity: TerminalIdentity;
  constructor(private readonly session: Session) {
    this.identity = session.identity;
  }
  inherit(): TerminalContext {
    return context(this.session.identity);
  }
  snapshot(): TerminalResult<TerminalSnapshot> {
    return this.session.transact(pageOwner, () => ok(this.session.snapshot()));
  }
  input(accept: (turn: TerminalTurn) => number): TerminalResult<number> {
    return this.session.transact(pageOwner, () => this.accept(accept));
  }
  private accept(callback: (turn: TerminalTurn) => number): TerminalResult<number> {
    const count = this.session.turn(callback);
    if (count === -ProcessErrno.AGAIN) return error("AGAIN");
    if (!integer(count) || count < 0 || count > TERMINAL_SESSION_LIMITS.inputBytesPerTurn) {
      this.session.close();
      return error("INVALID");
    }
    if (!this.session.rootLive()) this.session.close();
    if (count >= 0) this.session.notify();
    return this.session.closed() ? error("CLOSED") : ok(count);
  }
  resize(geometry: TerminalGeometry): TerminalResult<TerminalGeometrySnapshot> {
    const captured = captureGeometry(geometry);
    if (!validGeometry(captured)) return error("INVALID");
    return this.session.transact(pageOwner, () => this.publishGeometry(captured));
  }
  private publishGeometry(geometry: TerminalGeometry): TerminalResult<TerminalGeometrySnapshot> {
    const s = this.session;
    if (s.get(H.columns) === geometry.columns && s.get(H.rows) === geometry.rows)
      return ok(s.geometry());
    const next = s.next(H.geometry);
    if (next.kind === "error") return next;
    s.put(H.columns, geometry.columns);
    s.put(H.rows, geometry.rows);
    s.put(H.geometry, next.value);
    s.signalSelected();
    return ok(s.geometry());
  }
  outputDrained(): void {
    this.session.notify();
  }
  close(_reason: TerminalReason): void {
    this.session.close();
  }
}
