import {
  atomicsCompareExchange,
  atomicsLoad,
  descriptor,
  objectFreeze,
  reflectApply as apply,
  objectGetPrototypeOf,
  Int32ArrayConstructor,
  BigInt64ArrayConstructor,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
} from "./core.ts";
export { MessageChannelConstructor } from "./channels.ts";
export const objectGetOwnPropertyDescriptor = descriptor;

const noArguments: readonly unknown[] = [];
const hostRealm = globalThis;
const nativeClone = hostRealm.structuredClone;
export function cloneStructured<T>(value: T): T {
  return apply(nativeClone<T>, hostRealm, [value]);
}
const portPrototype = globalThis.MessagePort?.prototype;
const nativePortPostMessage = portPrototype?.postMessage;
const nativePortClose = portPrototype?.close;
const nativePortOnmessageSet = portPrototype && descriptor(portPrototype, "onmessage")?.set;

export function postPortMessage(receiver: MessagePort, message: unknown): void {
  apply(nativePortPostMessage!, receiver, [message]);
}

export function setPortMessageHandler(
  receiver: MessagePort,
  handler: ((event: MessageEvent) => void) | null,
): void {
  apply(nativePortOnmessageSet!, receiver, [handler]);
}

/** The kick-armed words (`WORD_KICK_ARMED`, `WORD_REPLY_KICK_ARMED`, `WORD_WATCH_KICK_ARMED`,
 * the owner doorbell): armed while their owner waits to be kicked. */
export const KickFlag = objectFreeze({ DISARMED: 0, ARMED: 1 } as const);

export function postCoalescedPortKick(
  words: Int32Array,
  armedIndex: number,
  port?: MessagePort,
): void {
  if (
    !port ||
    atomicsCompareExchange(words, armedIndex, KickFlag.ARMED, KickFlag.DISARMED) !== KickFlag.ARMED
  )
    return;
  try {
    postPortMessage(port, 0);
  } catch {
    /* Port closed during teardown; owner retirement or lane loss rescans live lanes. */
  }
}

export function closePort(receiver: MessagePort): void {
  apply(nativePortClose!, receiver, []);
}

export const atomicsOr = Atomics.or;
export type WaitAsyncResult =
  | { async: false; value: string }
  | { async: true; value: Promise<string> };
export const atomicsWaitAsync = (
  Atomics as unknown as {
    waitAsync(array: Int32Array, index: number, value: number, timeout?: number): WaitAsyncResult;
  }
).waitAsync;
export const hasAtomicsWaitAsync = typeof atomicsWaitAsync === "function";
export function tryAtomicsWaitAsync(
  array: Int32Array,
  index: number,
  value: number,
  timeout?: number,
): WaitAsyncResult | null {
  return hasAtomicsWaitAsync ? atomicsWaitAsync(array, index, value, timeout) : null;
}

export const Uint8ArrayConstructor = Uint8Array;
export const Uint32ArrayConstructor = Uint32Array;
export const objectCreate = Object.create;
export const objectEntries = Object.entries;
export const objectValues = Object.values;
export const objectKeys = Object.keys;
export const arrayFrom = Array.from;
export const reflectGet = Reflect.get;
export const reflectSet = Reflect.set;
export const ProxyConstructor = Proxy;
export const StringConstructor = String;
const stringSliceMethod = String.prototype.slice;
const stringIncludesMethod = String.prototype.includes;
export function stringIncludes(value: string, search: string): boolean {
  return apply(stringIncludesMethod, value, [search]);
}
const utf8Encoder = new TextEncoder();
const utf8EncodeInto = TextEncoder.prototype.encodeInto;
const utf8Decoder = new TextDecoder();
const utf8DecodeMethod = TextDecoder.prototype.decode;
export function stringSlice(value: string, start: number, end: number): string {
  return apply(stringSliceMethod, value, [start, end]);
}
export function encodeUtf8Prefix(text: string, capacity: number): Uint8Array {
  const bytes = new Uint8ArrayConstructor(capacity);
  const result = apply(utf8EncodeInto, utf8Encoder, [text, bytes]) as ReturnType<TextEncoder["encodeInto"]>;
  return new Uint8ArrayConstructor(typedArrayBuffer(bytes), 0, result.written);
}
export function decodeUtf8(bytes: Uint8Array): string {
  return apply(utf8DecodeMethod, utf8Decoder, [bytes]);
}
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** Throws a TypeError on ill-formed UTF-8 instead of substituting U+FFFD. */
export function decodeUtf8Strict(bytes: Uint8Array): string {
  return apply(utf8DecodeMethod, strictUtf8Decoder, [bytes]);
}
const stringIsWellFormedMethod = (String.prototype as unknown as { isWellFormed(): boolean })
  .isWellFormed;
/** False for a string holding a lone surrogate, which has no UTF-8 encoding. */
export function stringIsWellFormed(value: string): boolean {
  return apply(stringIsWellFormedMethod, value, noArguments);
}
export const arrayIsArray = Array.isArray;

const prototype = objectGetPrototypeOf(Int32ArrayConstructor.prototype);
type TypedArray = Parameters<typeof typedArrayBuffer>[0];
const byteLengthGetter = descriptor(prototype, "byteLength")!.get!;
const tagGetter = descriptor(prototype, Symbol.toStringTag)!.get!;
const setMethod = prototype.set;
const fillMethod = prototype.fill;
export function typedArrayByteLength(view: TypedArray): number {
  return apply(byteLengthGetter, view, noArguments);
}
export function typedArrayFill(view: Uint8Array, value: number): void {
  apply(fillMethod, view, [value]);
}
export function typedArraySet(
  view: TypedArray,
  source: ArrayLike<number> | ArrayLike<bigint>,
  offset = 0,
): void {
  apply(setMethod, view, [source, offset]);
}
const trunc = Math.trunc,
  min = Math.min,
  max = Math.max;
/** Native subarray still consults the mutable .constructor/@@species chain.
 * These private views instead use their captured intrinsic constructor directly.
 * All callers supply integer bounds on one of these three internal view types. */
export function typedArraySubarray<T extends Int32Array | Uint8Array | BigInt64Array>(
  view: T,
  begin = 0,
  end = typedArrayLength(view),
): T {
  const length = typedArrayLength(view);
  const clamp = (index: number) =>
    index < 0 ? max(length + trunc(index), 0) : min(trunc(index) || 0, length);
  const start = clamp(begin),
    count = max(clamp(end) - start, 0);
  const buffer = typedArrayBuffer(view),
    offset = typedArrayByteOffset(view);
  switch (apply(tagGetter, view, noArguments)) {
    case "BigInt64Array":
      return new BigInt64ArrayConstructor(
        buffer,
        offset + start * BigInt64ArrayConstructor.BYTES_PER_ELEMENT,
        count,
      ) as T;
    case "Int32Array":
      return new Int32ArrayConstructor(
        buffer,
        offset + start * Int32ArrayConstructor.BYTES_PER_ELEMENT,
        count,
      ) as T;
    case "Uint8Array":
      return new Uint8ArrayConstructor(buffer, offset + start, count) as T;
    default:
      throw new TypeError("unsupported internal typed array");
  }
}
/** A named step boundary in pipe code. A no-op in production; the pipe interleaving harness
 * (tests/fixtures/pipe-interleave.ts) replaces it to run another party at that point. */
export function pipePause(_point: string): void {}
/** Copy source[begin, end) into target at offset. Short copies use indexed element access,
 * which never consults a prototype, so small pipe writes avoid creating a subarray view. */
export function typedArrayCopy(
  target: Uint8Array,
  offset: number,
  source: Uint8Array,
  begin: number,
  end: number,
): void {
  const count = end - begin;
  if (count <= 64) {
    for (let index = 0; index < count; index++) target[offset + index] = source[begin + index]!;
    return;
  }
  if (begin === 0 && end === typedArrayLength(source)) apply(setMethod, target, [source, offset]);
  else apply(setMethod, target, [typedArraySubarray(source, begin, end), offset]);
}

const mapClearMethod = Map.prototype.clear;
export function mapClear<K, V>(map: Map<K, V>): void {
  apply(mapClearMethod, map, noArguments);
}
export function isInt32Array(value: unknown): value is Int32Array {
  return apply(tagGetter, value, noArguments) === "Int32Array";
}
export function isBigInt64Array(value: unknown): value is BigInt64Array {
  return apply(tagGetter, value, noArguments) === "BigInt64Array";
}

const bigintToStringMethod = BigInt.prototype.toString;
export function bigintToString(value: bigint, radix = 10): string {
  return apply(bigintToStringMethod, value, [radix]);
}

export const DataViewConstructor = DataView;
// Importing the core is supported without cross-origin isolation. The captured
// constructor is unavailable there; only actual shared-state allocation needs it.
export const SharedArrayBufferConstructor = globalThis.SharedArrayBuffer;
const construct = Reflect.construct;
export function createGrowableSharedArrayBuffer(bytes: number, maximum: number): SharedArrayBuffer {
  const buffer: unknown = construct(SharedArrayBufferConstructor, [
    bytes,
    { __proto__: null, maxByteLength: maximum },
  ]);
  if (!isSharedArrayBuffer(buffer)) throw new TypeError("native shared buffer construction failed");
  return buffer;
}

const sharedPrototype = SharedArrayBufferConstructor?.prototype;
const sharedLength = sharedPrototype && descriptor(sharedPrototype, "byteLength")!.get!;
const sharedMaxLength = sharedPrototype && descriptor(sharedPrototype, "maxByteLength")?.get;
const sharedGrowable = sharedPrototype && descriptor(sharedPrototype, "growable")?.get;
const sharedGrow =
  sharedPrototype && (sharedPrototype as SharedArrayBuffer & { grow(length: number): void }).grow;
export function sharedArrayBufferByteLength(buffer: SharedArrayBuffer): number {
  return apply(sharedLength!, buffer, noArguments);
}
export function sharedArrayBufferMaxByteLength(buffer: SharedArrayBuffer): number {
  return apply(sharedMaxLength!, buffer, noArguments);
}
export function sharedArrayBufferGrow(buffer: SharedArrayBuffer, length: number): void {
  apply(sharedGrow!, buffer, [length]);
}

const getUint32 = DataView.prototype.getUint32;
const setUint32 = DataView.prototype.setUint32;
const getInt32 = DataView.prototype.getInt32;
const setInt32 = DataView.prototype.setInt32;
const getBigUint64 = DataView.prototype.getBigUint64;
const setBigUint64 = DataView.prototype.setBigUint64;
const getBigInt64 = DataView.prototype.getBigInt64;
const setBigInt64 = DataView.prototype.setBigInt64;
export function dataViewGetUint32(view: DataView, offset: number, littleEndian = false): number {
  return apply(getUint32, view, [offset, littleEndian]);
}
export function dataViewSetUint32(
  view: DataView,
  offset: number,
  value: number,
  littleEndian = false,
): void {
  apply(setUint32, view, [offset, value, littleEndian]);
}
export function dataViewGetInt32(view: DataView, offset: number, littleEndian = false): number {
  return apply(getInt32, view, [offset, littleEndian]);
}
export function dataViewSetInt32(
  view: DataView,
  offset: number,
  value: number,
  littleEndian = false,
): void {
  apply(setInt32, view, [offset, value, littleEndian]);
}
export function dataViewGetBigInt64(view: DataView, offset: number, littleEndian = false): bigint {
  return apply(getBigInt64, view, [offset, littleEndian]);
}
export function dataViewSetBigInt64(
  view: DataView,
  offset: number,
  value: bigint,
  littleEndian = false,
): void {
  apply(setBigInt64, view, [offset, value, littleEndian]);
}
const getFloat64 = DataView.prototype.getFloat64;
const setFloat64 = DataView.prototype.setFloat64;
export function dataViewGetFloat64(view: DataView, offset: number, littleEndian = false): number {
  return apply(getFloat64, view, [offset, littleEndian]);
}
export function dataViewSetFloat64(
  view: DataView,
  offset: number,
  value: number,
  littleEndian = false,
): void {
  apply(setFloat64, view, [offset, value, littleEndian]);
}
export function dataViewGetBigUint64(view: DataView, offset: number, littleEndian = false): bigint {
  return apply(getBigUint64, view, [offset, littleEndian]);
}
export function dataViewSetBigUint64(
  view: DataView,
  offset: number,
  value: bigint,
  littleEndian = false,
): void {
  apply(setBigUint64, view, [offset, value, littleEndian]);
}

const nativeCrypto = crypto;
export const cryptoGetRandomValues = nativeCrypto.getRandomValues.bind(nativeCrypto);
// Core imports also work outside secure contexts, where UUID allocation is absent.
// Capture without binding; only identity allocation needs this capability.
const randomUUID = nativeCrypto.randomUUID;
export function cryptoRandomUUID(): string {
  return apply(randomUUID, nativeCrypto, noArguments);
}
// Relay scheduling passes a closure over private pipe state to the native timer.
export const scheduleTimeout = globalThis.setTimeout.bind(globalThis);
export const cancelTimeout = globalThis.clearTimeout.bind(globalThis);
export const scheduleInterval = globalThis.setInterval.bind(globalThis);
export const cancelInterval = globalThis.clearInterval.bind(globalThis);

export const SetConstructor = Set;
export const WeakMapConstructor = WeakMap;
const setHasMethod = Set.prototype.has,
  setAddMethod = Set.prototype.add;
const setDeleteMethod = Set.prototype.delete,
  setForEachMethod = Set.prototype.forEach;
const weakMapGetMethod = WeakMap.prototype.get,
  weakMapSetMethod = WeakMap.prototype.set,
  weakMapHasMethod = WeakMap.prototype.has,
  weakMapDeleteMethod = WeakMap.prototype.delete;
export function weakMapGet<K extends object, V>(map: WeakMap<K, V>, key: K): V | undefined {
  return apply(weakMapGetMethod, map, [key]);
}
export function weakMapSet<K extends object, V>(map: WeakMap<K, V>, key: K, value: V): void {
  apply(weakMapSetMethod, map, [key, value]);
}
export function weakMapHas<K extends object, V>(map: WeakMap<K, V>, key: K): boolean {
  return apply(weakMapHasMethod, map, [key]);
}
export function weakMapDelete<K extends object, V>(map: WeakMap<K, V>, key: K): boolean {
  return apply(weakMapDeleteMethod, map, [key]);
}
export function setHas<T>(set: ReadonlySet<T>, value: T): boolean {
  return apply(setHasMethod, set, [value]);
}
export function setAdd<T>(set: Set<T>, value: T): void {
  apply(setAddMethod, set, [value]);
}
export function setDelete<T>(set: Set<T>, value: T): boolean {
  return apply(setDeleteMethod, set, [value]);
}
export function setForEach<T>(set: ReadonlySet<T>, callback: (value: T) => void): void {
  apply(setForEachMethod, set, [callback]);
}

export function isSharedArrayBuffer(value: unknown): value is SharedArrayBuffer {
  if (!sharedLength) return false;
  try {
    apply(sharedLength, value, noArguments);
    return true;
  } catch {
    return false;
  }
}

const wasmMemoryBufferGetter = descriptor(WebAssembly.Memory.prototype, "buffer")!.get!;
const arrayBufferByteLengthGetter = descriptor(ArrayBuffer.prototype, "byteLength")!.get!;
const arrayBufferByteLength = (buffer: ArrayBuffer): number =>
  apply(arrayBufferByteLengthGetter, buffer, noArguments);
export const ArrayBufferConstructor = ArrayBuffer;
export const RangeErrorConstructor = RangeError;
/** The native byte length of a genuine non-shared ArrayBuffer, or undefined for anything else. */
export function arrayBufferLength(value: unknown): number | undefined {
  try {
    return apply(arrayBufferByteLengthGetter, value, noArguments);
  } catch {
    return undefined;
  }
}
type WasmBufferReader =
  | { kind: "array"; buffer: ArrayBuffer; read: (buffer: ArrayBuffer) => number }
  | {
      kind: "shared";
      buffer: SharedArrayBuffer;
      read: (buffer: SharedArrayBuffer) => number;
      growable: boolean;
    };
function bufferReader(buffer: ArrayBuffer | SharedArrayBuffer): WasmBufferReader {
  if (isSharedArrayBuffer(buffer))
    return {
      kind: "shared",
      buffer,
      read: sharedArrayBufferByteLength,
      growable: sharedGrowable ? apply(sharedGrowable, buffer, noArguments) : false,
    };
  return { kind: "array", buffer, read: arrayBufferByteLength };
}
function readBuffer(reader: WasmBufferReader): number {
  if (reader.kind === "shared") return reader.read(reader.buffer);
  return reader.read(reader.buffer);
}
/** The memory's current buffer through the captured native getter. */
export function wasmMemoryBuffer(memory: WebAssembly.Memory): ArrayBuffer | SharedArrayBuffer {
  return apply(wasmMemoryBufferGetter, memory, noArguments);
}
/** Read the current buffer through captured natives, including after memory.grow. */
export function wasmMemoryByteLength(memory: WebAssembly.Memory): number {
  const buffer = apply(wasmMemoryBufferGetter, memory, noArguments);
  return isSharedArrayBuffer(buffer)
    ? sharedArrayBufferByteLength(buffer)
    : arrayBufferByteLength(buffer);
}
/** A kept growable shared buffer has a live length, including growth by another agent. */
export function wasmMemoryByteLengthReader(memory: WebAssembly.Memory): () => number {
  let reader: WasmBufferReader | undefined;
  return () => {
    if (reader?.kind === "shared" && reader.growable) return readBuffer(reader);
    const buffer = apply(wasmMemoryBufferGetter, memory, noArguments);
    if (!reader || reader.buffer !== buffer) reader = bufferReader(buffer);
    return readBuffer(reader);
  };
}

export const wasmModuleImports = WebAssembly.Module.imports;

export const PromiseConstructor = Promise;
const abortedGetter = descriptor(AbortSignal.prototype, "aborted")!.get!;
const reasonGetter = descriptor(AbortSignal.prototype, "reason")!.get!;
const messageEventDataGetter =
  typeof MessageEvent === "function" ? descriptor(MessageEvent.prototype, "data")?.get : undefined;
const eventAdd = EventTarget.prototype.addEventListener;
const eventRemove = EventTarget.prototype.removeEventListener;
export function abortSignalAborted(signal: AbortSignal): boolean {
  return apply(abortedGetter, signal, noArguments);
}
export function abortSignalReason(signal: AbortSignal): unknown {
  return apply(reasonGetter, signal, noArguments);
}
export function messageEventData(event: MessageEvent): unknown {
  return messageEventDataGetter ? apply(messageEventDataGetter, event, noArguments) : undefined;
}
export function listenAbort(signal: AbortSignal, listener: () => void): void {
  apply(eventAdd, signal, ["abort", listener]);
}
export function unlistenAbort(signal: AbortSignal, listener: () => void): void {
  apply(eventRemove, signal, ["abort", listener]);
}

const promiseThenMethod = Promise.prototype.then;
export function observeRejectedPromise(promise: Promise<unknown>): void {
  apply(promiseThenMethod, promise, [() => {}, () => {}]);
}

export const atomicsWaitAsyncBigInt = (
  Atomics as unknown as {
    waitAsync(
      array: BigInt64Array,
      index: number,
      value: bigint,
      timeout?: number,
    ): WaitAsyncResult;
  }
).waitAsync;

const LONGEST_TIMER_MS = 0x7fffffff;
// The backstop fires just after the native deadline, so the native timeout normally wins.
const BACKSTOP_GRACE_MS = 2;
/** A native timed Atomics.waitAsync whose promise always settles. WebKit (27.2 in Playwright)
 * can lose or delay the Worker wake for a waitAsync resolution or timeout, leaving the wait, and
 * the Worker's other async waits, pending until something else wakes the Worker. A host timer
 * registered by the Worker itself still fires: just after the native deadline it wakes the
 * Worker and yields one task so a native result already due is delivered first. If none is,
 * it reads the cell: a changed value settles "ok", an unchanged one "timed-out". A late native
 * "ok" for a notify that left the value unchanged therefore reads as "timed-out", so the result
 * is a hint: every caller rechecks its own state after any result. Each call is one fresh native
 * wait, so "ok" never reports a notify from before the call, a zero timeout is a synchronous
 * poll, and the native waiter leaves the list at its own deadline instead of lingering to take
 * later notifies. A deadline past the host timer limit gets no backstop, like an untimed wait.
 */
type TimedWaitAsync = (
  array: Int32Array,
  index: number,
  value: number,
  timeout: number,
) => WaitAsyncResult;
export function timedWaitAsync(native: TimedWaitAsync): TimedWaitAsync {
  return (array, index, value, timeout) => {
    const waiting = native(array, index, value, timeout);
    if (!waiting.async || !(timeout >= 0 && timeout <= LONGEST_TIMER_MS - BACKSTOP_GRACE_MS))
      return waiting;
    return { async: true, value: backstopped(waiting.value, timeout, array, index, value) };
  };
}
export const atomicsWaitAsyncFor = timedWaitAsync(atomicsWaitAsync);
function backstopped(
  native: Promise<string>,
  timeout: number,
  array: Int32Array,
  index: number,
  value: number,
): Promise<string> {
  return new PromiseConstructor<string>((resolve) => {
    let settled = false;
    let timer = scheduleTimeout(() => {
      timer = scheduleTimeout(() => {
        if (!settled) resolve(atomicsLoad(array, index) === value ? "timed-out" : "ok");
      }, 0);
    }, timeout + BACKSTOP_GRACE_MS);
    afterNativePromise(
      native,
      (result) => {
        settled = true;
        cancelTimeout(timer);
        resolve(result);
      },
      () => {},
    );
  });
}

export function afterNativePromise<T>(
  promise: Promise<T>,
  fulfilled: (value: T) => void,
  rejected: (cause: unknown) => void,
): void {
  apply(promiseThenMethod, promise, [fulfilled, rejected]);
}

/** Deferred void promise built from the captured Promise constructor without live Promise.withResolvers. */
export function createDeferredVoid(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new PromiseConstructor<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Race two native promises without consulting live Promise.race or Promise.prototype.then. */
export function raceNativePromises<T>(a: Promise<T>, b: Promise<T>): Promise<T> {
  return new PromiseConstructor<T>((resolve, reject) => {
    let settled = false;
    const onResolve = (value: T) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const onReject = (reason: unknown) => {
      if (settled) return;
      settled = true;
      reject(reason);
    };
    afterNativePromise(a, onResolve, onReject);
    afterNativePromise(b, onResolve, onReject);
  });
}

const settledPromise = Promise.resolve();
/** Run a private callback in a later microtask without a guest-replaceable scheduler. */
export function afterMicrotask(callback: () => void): void {
  apply(promiseThenMethod, settledPromise, [callback]);
}
