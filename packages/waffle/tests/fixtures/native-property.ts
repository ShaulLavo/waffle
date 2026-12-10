const nativeSource = /\{\s*\[native code\]\s*\}\s*$/;

/**
 * Copies `descriptor`'s own fields onto a null prototype, so a patched `Object.prototype.get`,
 * `set` or `value` cannot leak into `Object.defineProperty`'s descriptor conversion. Spread reads
 * own enumerable fields only, which is every field a descriptor literal or
 * `getOwnPropertyDescriptor` result carries.
 */
function ownDescriptor(descriptor: PropertyDescriptor): PropertyDescriptor {
  const own = { __proto__: null, ...descriptor };
  return own;
}

function isNativeFunction(value: unknown): boolean {
  return typeof value === "function" && nativeSource.test(Function.prototype.toString.call(value));
}

/** The function a descriptor exposes, read through own fields only. */
function describedFunction(descriptor: PropertyDescriptor): unknown {
  if (Object.hasOwn(descriptor, "value")) return descriptor.value;
  if (Object.hasOwn(descriptor, "get")) return descriptor.get;
  return Object.hasOwn(descriptor, "set") ? descriptor.set : undefined;
}

/** `target` is the `prototype` of a native constructor, such as `Object.prototype`. */
function isNativePrototype(target: object): boolean {
  const constructor = Object.getOwnPropertyDescriptor(target, "constructor");
  if (!constructor || !Object.hasOwn(constructor, "value")) return false;
  const value: unknown = constructor.value;
  return isNativeFunction(value) && (value as { prototype?: unknown }).prototype === target;
}

/** `key` currently resolves, on `target` or its prototype chain, to an engine-provided
 * method, accessor or constructor. */
function resolvesToNative(target: object, key: PropertyKey): boolean {
  for (let owner: object | null = target; owner; owner = Object.getPrototypeOf(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    if (descriptor) return isNativeFunction(describedFunction(descriptor));
  }
  return false;
}

/** The global object, or a namespace of engine members such as `Atomics` or `WebAssembly`. */
function isNativeNamespace(target: object): boolean {
  return target === globalThis || Object.hasOwn(target, Symbol.toStringTag);
}

/**
 * `target` is an instance of an engine class, such as a `WebAssembly.Memory`, `Response` or
 * `Promise`. Plain objects and functions are not: the test that made them owns them.
 */
function isNativeInstance(target: object): boolean {
  const prototype: object | null = Object.getPrototypeOf(target);
  if (prototype === null || prototype === Object.prototype || prototype === Function.prototype)
    return false;
  return isNativePrototype(prototype);
}

/**
 * The property belongs to the engine or host: a member of a native prototype, an own native
 * member of a native namespace, or a native member that an engine-class instance inherits. A
 * forwarding object such as `Object.create(Atomics)` and a test-owned function only inherit
 * theirs, so they are rejected.
 */
function isHostProperty(target: object, key: PropertyKey): boolean {
  if (isNativePrototype(target)) return true;
  if (isNativeNamespace(target) && Object.hasOwn(target, key)) return resolvesToNative(target, key);
  return isNativeInstance(target) && resolvesToNative(target, key);
}

/**
 * Replaces one property of a native built-in or host object: a property on a native
 * constructor's prototype (`%TypedArray%.prototype.buffer`, `MessageChannel.prototype.port1`),
 * or an engine-provided method, accessor or constructor reached from a host object or global
 * (`memory.buffer`, `response.url`, `Atomics.waitAsync`). These are accessors or non-writable data
 * owned by the engine, so a typed assignment cannot install them.
 *
 * Runtime-owned and test-owned objects are rejected with a TypeError: replace their methods with
 * `spyOn(...).mockImplementation(...)` and assign their fields through a typed value.
 *
 * Installation is a single `defineProperty`, so it either fully applies or throws with nothing
 * changed. The returned restore reinstates the original own descriptor, or removes the
 * replacement when the property was inherited. Both use null-prototype descriptors.
 */
export function replaceNativeProperty(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor,
): () => void {
  if (!isHostProperty(target, key))
    throw new TypeError(`replaceNativeProperty: ${String(key)} is not a native or host property`);
  const original = Object.getOwnPropertyDescriptor(target, key);
  const restored = original && ownDescriptor(original);
  Object.defineProperty(target, key, ownDescriptor({ configurable: true, ...descriptor }));
  return () => {
    if (restored) Object.defineProperty(target, key, restored);
    else Reflect.deleteProperty(target, key);
  };
}
