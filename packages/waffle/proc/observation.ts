import { allocateSharedControl } from "../memory/control.ts";
import {
  directoryObservationLocation,
  returnDirectoryProcess,
  type DirectoryHandle,
} from "./directory.js";
import { packedControl } from "./control.js";
import {
  OUTCOME_TAG_MASK,
  ObservationState,
  ObservationWord,
  RowPhase,
} from "./directory/admission.js";
import {
  decodeOutcome,
  OutcomeCell,
  OUTCOME_LIVE_FLAGS_MASK,
  reviveOutcome,
  serializeOutcome,
  readOutcome,
  type OutcomeWord,
  type OutcomeTransfer,
} from "./outcome.js";
import { ExecutionUnwind } from "../core/unwind.js";
import type { BootstrapClaimed } from "../core/control/bootstrap-claim.ts";
import { ProcessError, ProcessErrno, type ProcessExit, ObservationSourceKind } from "./types.js";
import {
  BigInt64ArrayConstructor,
  BigIntConstructor,
  NumberConstructor,
  numberIsSafeInteger,
  atomicsLoad,
  atomicsCompareExchange,
  isSharedArrayBuffer,
  sharedArrayBufferByteLength,
  WeakMapConstructor,
  weakMapSet,
  weakMapGet,
  isInstance,
  typedArrayByteOffset,
  typedArrayBuffer,
  Uint32ArrayConstructor,
  cryptoGetRandomValues,
  typedArraySet,
  atomicsStore,
  objectFreeze,
} from "./intrinsics.ts";

/** @public The process observation exposed by the adapter contract. */
export type ProcessObservation =
  | { readonly kind: "pending" }
  | { readonly kind: "selected"; readonly result: ProcessExit }
  | { readonly kind: "terminated" };
export type DirectoryPresetObservation = {
  readonly kind: "directory-preset";
  readonly pid: number;
  readonly directory: SharedArrayBuffer;
  readonly slot: number;
  /** Page-only non-cloneable brand: structuredClone and postMessage refuse serialization. */
  readonly pageOnly: () => void;
};
export type ProcessObservationTransfer = {
  readonly pid: number;
  readonly lifetime: SharedArrayBuffer;
} & (
  | { readonly kind: "directory"; readonly directory: SharedArrayBuffer; readonly slot: number }
  | { readonly kind: "standalone"; readonly domain: bigint; readonly source: OutcomeTransfer }
);
export type ProcessObservationSource = ProcessObservationTransfer | DirectoryPresetObservation;

function presetPageOnly(): void {}

/** Page-only 0-byte observation for preset-outcome and no-lifetime fallback directory rows. */
export function createPresetDirectoryObservation(
  handle: DirectoryHandle,
): DirectoryPresetObservation {
  const pid = handle.pid;
  if (!numberIsSafeInteger(pid) || pid < 1 || pid > 0x7fffffff)
    throw new TypeError("invalid process observation pid");
  directoryObservationLocation(handle);
  return objectFreeze({
    kind: ObservationSourceKind.DIRECTORY_PRESET,
    pid,
    directory: handle.directory,
    slot: handle.slot,
    pageOnly: presetPageOnly,
  });
}

function isValidPresetObservation(
  transfer: ProcessObservationSource,
): transfer is DirectoryPresetObservation {
  return (
    transfer.kind === ObservationSourceKind.DIRECTORY_PRESET && transfer.pageOnly === presetPageOnly
  );
}
/** Capture once before publishing a standalone record, or reuse its admitted association. */
export function admitProcessObservation(
  pid: number,
  outcome: OutcomeWord,
  existing?: ProcessObservationTransfer,
): ProcessObservationTransfer;
export function admitProcessObservation(
  pid: number,
  outcome: OutcomeWord,
  existing: DirectoryPresetObservation,
): DirectoryPresetObservation;
export function admitProcessObservation(
  pid: number,
  outcome: OutcomeWord,
  existing?: ProcessObservationSource,
): ProcessObservationSource {
  if (existing) {
    if (existing.pid !== pid) throw new TypeError("Process observation pid differs from admission");
    validateObservationOutcome(existing, outcome);
    if (existing.kind === ObservationSourceKind.DIRECTORY_PRESET) {
      if (!isValidPresetObservation(existing))
        throw new TypeError("directory-preset observation is page-only");
      return existing;
    }
    captureProcessObserver(existing);
    return observationOf(existing);
  }
  if (isInstance(outcome, OutcomeCell))
    throw new TypeError("Directory outcomes require their admitted process observation");
  const lifetime = allocateSharedControl(16);
  typedArraySet(
    new Uint32ArrayConstructor(lifetime, 0, 2),
    cryptoGetRandomValues(new Uint32ArrayConstructor(2)),
  );
  const token = new BigInt64ArrayConstructor(lifetime);
  atomicsStore(token, ObservationWord.STATE, packedControl(pid, ObservationState.ACTIVE));
  return {
    kind: ObservationSourceKind.STANDALONE,
    pid,
    lifetime,
    domain: atomicsLoad(token, ObservationWord.DOMAIN),
    source: objectFreeze(serializeOutcome(outcome)),
  };
}
/**
 * Only the observation's own fields: a directory association is often a whole worker transport,
 * and a supervisor record that kept it would hand its filesystem lane to every reader. A
 * standalone observation is already only that, so it stays the one admitted object.
 */
function observationOf(transfer: ProcessObservationTransfer): ProcessObservationTransfer {
  if (transfer.kind === ObservationSourceKind.STANDALONE) return transfer;
  const { pid, lifetime, directory, slot } = transfer;
  const claim = (transfer as BootstrapClaimed).bootstrapClaim;
  const claimed = claim === undefined ? {} : { bootstrapClaim: claim };
  return objectFreeze({
    kind: ObservationSourceKind.DIRECTORY,
    pid,
    lifetime,
    directory,
    slot,
    ...claimed,
  });
}
export interface ProcessObserver {
  read(): ProcessObservation;
}

function invalid(): never {
  throw new ProcessError(ProcessErrno.SRCH, "invalid process observation incarnation");
}
type CapturedSource =
  | {
      readonly kind: "directory";
      readonly location: ReturnType<typeof directoryObservationLocation>;
      readonly domain: bigint;
    }
  | { readonly kind: "standalone"; readonly word: BigInt64Array; readonly domain: bigint };
function captureSource(transfer: ProcessObservationTransfer): CapturedSource {
  if (transfer.kind === ObservationSourceKind.DIRECTORY) {
    const location = directoryObservationLocation(transfer);
    return { kind: ObservationSourceKind.DIRECTORY, location, domain: location.domain };
  }
  const word = reviveOutcome(transfer.source);
  if (isInstance(word, OutcomeCell))
    throw new TypeError("Standalone observation cannot use a recycled row");
  return { kind: ObservationSourceKind.STANDALONE, word, domain: transfer.domain };
}
function readDirectorySource(
  source: Extract<CapturedSource, { kind: "directory" }>,
  pid: number,
  expired: () => boolean,
): ProcessObservation {
  const before = atomicsLoad(source.location.identity, 0);
  const encoded = atomicsLoad(source.location.outcome, 0);
  const after = atomicsLoad(source.location.identity, 0);
  if (expired()) return { kind: "terminated" };
  if (NumberConstructor(before >> 32n) !== pid || NumberConstructor(after >> 32n) !== pid)
    return invalid();
  const phase = after & 0xffffffffn;
  const firstPhase = before & 0xffffffffn;
  if (
    firstPhase !== RowPhase.LIVE &&
    firstPhase !== RowPhase.RETIRING &&
    firstPhase !== RowPhase.COLLECTED
  )
    return invalid();
  if (phase !== RowPhase.LIVE && phase !== RowPhase.RETIRING && phase !== RowPhase.COLLECTED)
    return invalid();
  const tag = encoded & OUTCOME_TAG_MASK;
  if (tag === 0n) {
    if ((encoded & ~OUTCOME_LIVE_FLAGS_MASK) !== BigIntConstructor(pid) << 3n) return invalid();
    return { kind: "pending" };
  }
  return {
    kind: "selected",
    result: decodeOutcome(encoded),
  };
}
/** Read authority outlives logical collection, but never native termination return. */
export function captureProcessObserver(transfer: ProcessObservationTransfer): ProcessObserver {
  if ((transfer as ProcessObservationSource).kind === ObservationSourceKind.DIRECTORY_PRESET)
    throw new TypeError("directory-preset observation cannot create a cross-worker observer");
  const pid = transfer.pid;
  if (!numberIsSafeInteger(pid) || pid < 1 || pid > 0x7fffffff)
    throw new TypeError("invalid process observation pid");
  if (
    !isSharedArrayBuffer(transfer.lifetime) ||
    sharedArrayBufferByteLength(transfer.lifetime) !== 16
  )
    throw new TypeError("invalid process observation token");
  const source = captureSource(transfer);
  const token = new BigInt64ArrayConstructor(transfer.lifetime);
  const active = packedControl(pid, ObservationState.ACTIVE);
  const terminated = packedControl(pid, ObservationState.TERMINATED);
  function expired(): boolean {
    if (atomicsLoad(token, ObservationWord.DOMAIN) !== source.domain) return invalid();
    const state = atomicsLoad(token, ObservationWord.STATE);
    if (state === terminated) return true;
    if (state !== active) return invalid();
    return false;
  }
  function read(): ProcessObservation {
    if (expired()) return { kind: "terminated" };
    if (source.kind === ObservationSourceKind.DIRECTORY)
      return readDirectorySource(source, pid, expired);
    const selected = readOutcome(source.word);
    if (expired()) return { kind: "terminated" };
    return selected ? { kind: "selected", result: selected } : { kind: "pending" };
  }
  read();
  return objectFreeze({ read });
}

/** Capture before calling an embedding hook. Completion is idempotent and has no await. */
export function captureNativeReturn(transfer: ProcessObservationSource): () => void {
  if (transfer.kind === ObservationSourceKind.DIRECTORY_PRESET) {
    if (!isValidPresetObservation(transfer))
      throw new TypeError("directory-preset observation is page-only");
    directoryObservationLocation(transfer);
    const process = { directory: transfer.directory, slot: transfer.slot, pid: transfer.pid };
    let completed = false;
    return () => {
      if (completed) return;
      completed = true;
      returnDirectoryProcess(process);
    };
  }
  const process =
    transfer.kind === ObservationSourceKind.DIRECTORY
      ? { directory: transfer.directory, slot: transfer.slot, pid: transfer.pid }
      : undefined;
  const pid = transfer.pid;
  const observer = captureProcessObserver(transfer);
  const token = new BigInt64ArrayConstructor(transfer.lifetime);
  const active = packedControl(pid, ObservationState.ACTIVE);
  const terminated = packedControl(pid, ObservationState.TERMINATED);
  let completed = false;
  return () => {
    if (completed) return;
    observer.read();
    const previous = atomicsCompareExchange(token, ObservationWord.STATE, active, terminated);
    if (previous !== active && previous !== terminated) return invalid();
    if (process) returnDirectoryProcess(process);
    completed = true;
  };
}

const terminations = new WeakMapConstructor<object, ProcessObserver>();
class ProcessExecutionTerminated extends ExecutionUnwind {
  constructor(observer: ProcessObserver) {
    super("process execution terminated");
    weakMapSet(terminations, this, observer);
  }
}
export function isProcessExecutionTerminated(error: unknown, observer?: ProcessObserver): boolean {
  if (typeof error !== "object" || error === null) return false;
  const owner = weakMapGet(terminations, error);
  return owner !== undefined && (observer === undefined || owner === observer);
}
export function checkProcessObservation(observer: ProcessObserver): ProcessExit | null {
  const result = observer.read();
  if (result.kind === "terminated") throw new ProcessExecutionTerminated(observer);
  return result.kind === "selected" ? result.result : null;
}
/** Only runtime-owned authority acquisition belongs inside this recovery boundary. */
export function acquireObservedProcess<T>(observer: ProcessObserver, acquire: () => T): T {
  try {
    return acquire();
  } catch (error) {
    let observed: ProcessObservation;
    try {
      observed = observer.read();
    } catch {
      throw error;
    }
    if (observed.kind === "terminated") throw new ProcessExecutionTerminated(observer);
    if (observed.kind === "selected") throw new ObservedProcessExit(observer, observed.result);
    throw error;
  }
}
const observedExits = new WeakMapConstructor<
  object,
  { observer: ProcessObserver; result: ProcessExit }
>();
export function observedProcessExit(
  error: unknown,
  observer?: ProcessObserver,
): ProcessExit | null {
  if (typeof error !== "object" || error === null) return null;
  const observed = weakMapGet(observedExits, error);
  if (!observed || (observer !== undefined && observed.observer !== observer)) return null;
  return observed.result;
}
class ObservedProcessExit extends ExecutionUnwind {
  constructor(observer: ProcessObserver, result: ProcessExit) {
    super("process selected its terminal outcome");
    weakMapSet(observedExits, this, { observer, result });
  }
}

/** Same-version threaded transfers bind their producer and observer to one canonical word. */
export function validateObservationOutcome(
  transfer: ProcessObservationSource | null,
  outcome: OutcomeWord,
): void {
  if (!transfer) {
    if (isInstance(outcome, OutcomeCell))
      throw new TypeError("Recyclable outcomes require process observation");
    return;
  }
  if (transfer.kind === ObservationSourceKind.STANDALONE) {
    const source = reviveOutcome(transfer.source);
    if (isInstance(source, OutcomeCell) || isInstance(outcome, OutcomeCell))
      throw new TypeError("Standalone observation cannot use a recycled row");
    if (
      typedArrayBuffer(source) !== typedArrayBuffer(outcome) ||
      typedArrayByteOffset(source) !== typedArrayByteOffset(outcome)
    )
      throw new TypeError("Process observation differs from its canonical outcome");
    return;
  }
  if (!isInstance(outcome, OutcomeCell))
    throw new TypeError("Process observation requires a canonical outcome cell");
  const location = directoryObservationLocation(transfer);
  const buffer = typedArrayBuffer(outcome.cells);
  if (!isSharedArrayBuffer(buffer)) throw new TypeError("Canonical outcome must be shared");
  const domain = atomicsLoad(new BigInt64ArrayConstructor(buffer, 8, 1), 0);
  if (
    outcome.pid !== transfer.pid ||
    outcome.validity.id !== transfer.pid ||
    typedArrayByteOffset(outcome.cells) !== typedArrayByteOffset(location.outcome) ||
    outcome.validity.byteOffset !== typedArrayByteOffset(location.identity) ||
    sharedArrayBufferByteLength(buffer) !== sharedArrayBufferByteLength(transfer.directory) ||
    domain !== location.domain
  )
    throw new TypeError("Process observation differs from its canonical outcome");
}

/** Validate the admitted source without reacquiring an already collected producer. */
export function validateObservationDirectory(
  transfer: ProcessObservationTransfer,
  process: DirectoryHandle,
): void {
  if (
    transfer.kind !== ObservationSourceKind.DIRECTORY ||
    transfer.pid !== process.pid ||
    transfer.slot !== process.slot
  )
    throw new TypeError("Process observation differs from its canonical directory");
  if (
    directoryObservationLocation(transfer).domain !==
      directoryObservationLocation(process).domain ||
    sharedArrayBufferByteLength(transfer.directory) !==
      sharedArrayBufferByteLength(process.directory)
  )
    throw new TypeError("Process observation differs from its canonical directory");
}
