/**
 * Hides `WebAssembly.Memory.prototype.toResizableBuffer` on one memory, the engine hook
 * `core/memory-views.ts` uses to obtain a resizable backing. Hosts without the hook expose only a
 * fixed `memory.buffer` that `memory.grow()` detaches.
 */
function replaceConversion(memory: WebAssembly.Memory, descriptor: PropertyDescriptor): void {
  // oxlint-disable-next-line eslint-js/no-restricted-syntax -- The engine hook is undeclared on the Memory type, and the forbidding form needs an accessor.
  Object.defineProperty(memory, "toResizableBuffer", descriptor);
}

/** Simulates a host without the conversion hook, so growth detaches the old buffer. */
export function withoutResizableBuffer(memory: WebAssembly.Memory): void {
  replaceConversion(memory, { value: undefined });
}

/** Makes reading the conversion hook throw, proving a caller never consults it. */
export function forbidResizableBuffer(memory: WebAssembly.Memory, message: string): void {
  replaceConversion(memory, {
    get() {
      throw new Error(message);
    },
  });
}
