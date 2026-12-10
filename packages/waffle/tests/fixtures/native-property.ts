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

/** `target` is the global object or one of its own bindings, such as `Atomics` or `Promise`. */
function isGlobalBinding(target: object): boolean {
  if (target === globalThis) return true;
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    const binding = Object.getOwnPropertyDescriptor(globalThis, name);
    if (binding && Object.hasOwn(binding, "value") && binding.value === target) return true;
  }
  return false;
}

function readsWith(getter: (this: unknown) => unknown, receiver: object): boolean {
  try {
    Reflect.apply(getter, receiver, []);
    return true;
  } catch {
    return false;
  }
}

/** Proves an object is a real instance of one engine or host class, without running test code. */
type BrandCheck = (target: object) => boolean;

/**
 * The native getter `key` on an intrinsic `prototype`, captured when this module loads. It is
 * kept only if it refuses an object that merely inherits that prototype, so it checks its
 * receiver's internal slots rather than reading a property the receiver could supply.
 */
function slotCheck(prototype: object | undefined, key: string): BrandCheck | undefined {
  if (!prototype) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
  if (!descriptor || !Object.hasOwn(descriptor, "get")) return undefined;
  const getter: unknown = descriptor.get;
  if (!isNativeFunction(getter)) return undefined;
  const check = (target: object) => readsWith(getter as (this: unknown) => unknown, target);
  return check(Object.create(prototype) as object) ? undefined : check;
}

interface HostGlobals {
  readonly Response?: { readonly prototype: object };
  readonly GPUShaderModule?: { readonly prototype: object };
  readonly process?: { readonly getBuiltinModule?: (id: string) => unknown };
}

const host = globalThis as HostGlobals;

/**
 * `node:util`'s promise test reads only the internal slot: no `then`, `constructor` or
 * `Symbol.species` lookup, and no reaction on the promise. Browsers have no equivalent, so there
 * promises are not accepted as instances.
 */
const util = host.process?.getBuiltinModule?.("node:util") as
  | typeof import("node:util")
  | undefined;

/** Every engine or host class whose instances may be patched, each with its own brand check. */
const brandChecks = [
  slotCheck(WebAssembly.Memory.prototype, "buffer"),
  slotCheck(host.Response?.prototype, "url"),
  slotCheck(host.GPUShaderModule?.prototype, "label"),
  util?.types.isPromise,
].filter((check): check is BrandCheck => check !== undefined);

/**
 * The property belongs to the engine or host, judged by where the target came from, not by its
 * shape: a member of a native prototype, an own native member of the global object or one of its
 * bindings (`Atomics.waitAsync`, `Promise.resolve`), or a native member of a real instance of a
 * class in `brandChecks` (`memory.buffer`, `response.url`, `promise.then` under Bun). The brand is
 * proven before the key is looked up. Test-owned objects are rejected even when they copy a native
 * method, carry a native tag or getter, or inherit from a native prototype.
 */
function isHostProperty(target: object, key: PropertyKey): boolean {
  if (isNativePrototype(target)) return true;
  if (Object.hasOwn(target, key) && isGlobalBinding(target)) return resolvesToNative(target, key);
  return brandChecks.some((isInstance) => isInstance(target)) && resolvesToNative(target, key);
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
