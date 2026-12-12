/* Process host intrinsics must be captured before an executor can run guest
 * JavaScript in the same worker realm. Never pass private shared views through
 * a later global/prototype lookup, even when that lookup normally names a native. */

export const atomicsLoad = Atomics.load
export const atomicsStore = Atomics.store
export const atomicsCompareExchange = Atomics.compareExchange
export const atomicsAdd = Atomics.add
export const atomicsAnd = Atomics.and
export const atomicsExchange = Atomics.exchange
export const atomicsNotify = Atomics.notify
const nativeWait = Atomics.wait as (
  view: Int32Array | BigInt64Array,
  index: number,
  expected: number | bigint,
  timeout?: number,
) => ReturnType<typeof Atomics.wait>

interface ParkObserver {
  park(): void
  resume(): void
}

let parks: ParkObserver | undefined

/** A guest realm executes one image. Observers see no wait arguments or private cells. */
export function observeWorkerParks(observer: ParkObserver | undefined): void {
  parks = observer
}

export const atomicsWait: typeof Atomics.wait = (
  view: Int32Array | BigInt64Array,
  index: number,
  expected: number | bigint,
  timeout?: number,
) => {
  const observer = parks
  if (!observer) return nativeWait(view, index, expected, timeout)
  observer.park()
  try {
    return nativeWait(view, index, expected, timeout)
  } finally {
    observer.resume()
  }
}

export const BigInt64ArrayConstructor = BigInt64Array
export const BigIntConstructor = BigInt
export const bigIntAsIntN = BigInt.asIntN
export const NumberConstructor = Number
export const numberIsInteger = Number.isInteger
export const numberIsSafeInteger = Number.isSafeInteger
export const Int32ArrayConstructor = Int32Array
export const objectFreeze = Object.freeze
export const objectGetPrototypeOf = Object.getPrototypeOf
export const reflectApply = Reflect.apply
const apply = reflectApply
export const descriptor = Object.getOwnPropertyDescriptor
export const objectHasOwn = Object.hasOwn
const prototype = objectGetPrototypeOf(Int32Array.prototype)
const bufferGetter = descriptor(prototype, "buffer")!.get!
const offsetGetter = descriptor(prototype, "byteOffset")!.get!
const lengthGetter = descriptor(prototype, "length")!.get!

type TypedArray = Int32Array | Uint8Array | Uint32Array | BigInt64Array
export function typedArrayBuffer(view: TypedArray): ArrayBufferLike {
  return apply(bufferGetter, view, [])
}
export function typedArrayByteOffset(view: TypedArray): number {
  return apply(offsetGetter, view, [])
}
export function typedArrayLength(view: TypedArray): number {
  return apply(lengthGetter, view, [])
}
// Private collections must not pass their receiver or entries through guest methods.
export const MapConstructor = Map
const mapGetMethod = Map.prototype.get,
  mapSetMethod = Map.prototype.set
const mapHasMethod = Map.prototype.has,
  mapDeleteMethod = Map.prototype.delete
const mapForEachMethod = Map.prototype.forEach
const mapValuesMethod = Map.prototype.values
const mapIteratorNext = objectGetPrototypeOf(new MapConstructor().values()).next as (
  this: MapIterator<unknown>,
) => IteratorResult<unknown>
const mapSizeGetter = descriptor(Map.prototype, "size")!.get!
export function mapFirst<V>(map: ReadonlyMap<unknown, V>): V | undefined {
  return apply(mapIteratorNext, apply(mapValuesMethod, map, []), []).value as V | undefined
}
export function mapGet<K, V>(map: ReadonlyMap<K, V>, key: K): V | undefined {
  return apply(mapGetMethod, map, [key])
}
export function mapSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  apply(mapSetMethod, map, [key, value])
}
export function mapHas<K, V>(map: ReadonlyMap<K, V>, key: K): boolean {
  return apply(mapHasMethod, map, [key])
}
export function mapDelete<K, V>(map: Map<K, V>, key: K): boolean {
  return apply(mapDeleteMethod, map, [key])
}
export function mapSize(map: ReadonlyMap<unknown, unknown>): number {
  return apply(mapSizeGetter, map, [])
}
export function mapForEach<K, V>(
  map: ReadonlyMap<K, V>,
  callback: (value: V, key: K) => void,
): void {
  apply(mapForEachMethod, map, [callback])
}
export const objectDefineProperty = Object.defineProperty
export const ErrorConstructor = Error
const AggregateErrorConstructor = AggregateError
export const symbolIterator: typeof Symbol.iterator = Symbol.iterator
const functionHasInstance = Function.prototype[Symbol.hasInstance]
export function isInstance<T>(
  value: unknown,
  constructor: abstract new (...args: never[]) => T,
): value is T {
  return reflectApply(functionHasInstance, constructor, [value])
}
const arraySortMethod = Array.prototype.sort
/** Sort an array in place through the captured intrinsic without consulting `Array.prototype.sort`. */
export function arraySort<T>(array: T[], compare: (a: T, b: T) => number): T[] {
  return apply(arraySortMethod, array, [compare]) as T[]
}
/** Define an own array entry without dispatching an inherited indexed setter. */
export function arrayAppend<T>(array: T[], value: T): void {
  const descriptor = {
    __proto__: null,
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  }
  objectDefineProperty(array, array.length, descriptor)
}
function errorIterator(errors: readonly unknown[], length: number) {
  let index = 0
  return {
    __proto__: null,
    next() {
      if (index >= length) return { __proto__: null, done: true as const, value: undefined }
      return { __proto__: null, done: false as const, value: errors[index++] }
    },
  }
}
/** Construct an AggregateError without consulting mutable error globals,
 * Array.prototype[Symbol.iterator], or Object.prototype iteration properties. */
export function createAggregateError(errors: readonly unknown[], message: string): AggregateError {
  const length = errors.length
  const iterable = {
    __proto__: null,
    [symbolIterator]() {
      return errorIterator(errors, length)
    },
  }
  return new AggregateErrorConstructor(iterable, message)
}
