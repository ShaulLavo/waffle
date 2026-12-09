/**
 * Replaces one property of a native built-in or host object, such as a prototype accessor
 * (`%TypedArray%.prototype.buffer`, `MessageChannel.prototype.port1`) or an engine-owned
 * instance property. Such properties are accessors or non-writable data owned by the engine, so
 * a typed assignment cannot install them. Runtime-owned objects take typed assignments instead.
 *
 * Returns a restore that reinstates the original own descriptor, or removes the replacement when
 * the property was inherited.
 */
export function replaceNativeProperty(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor,
): () => void {
  const original = Object.getOwnPropertyDescriptor(target, key);
  // A null prototype keeps a patched `Object.prototype.get` or `set` out of the descriptor.
  const replacement = { __proto__: null, configurable: true, ...descriptor };
  Object.defineProperty(target, key, replacement);
  return () => {
    if (original) Object.defineProperty(target, key, original);
    else Reflect.deleteProperty(target, key);
  };
}
