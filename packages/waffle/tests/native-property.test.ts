import { expect, test } from "bun:test";
import { replaceNativeProperty } from "./fixtures/native-property.ts";
import { countThenReactions } from "./fixtures/promise-reactions.ts";

test("runtime-owned objects are rejected", () => {
  const owned = { send() {}, count: 1 };
  expect(() => replaceNativeProperty(owned, "send", { value: () => {} })).toThrow(TypeError);
  expect(() => replaceNativeProperty(owned, "count", { value: 2 })).toThrow(TypeError);
  expect(Object.hasOwn(owned, "send")).toBe(true);
  expect(owned.count).toBe(1);
});

test("test-owned objects are rejected whatever their shape", () => {
  const rejects = (target: object, key: PropertyKey) => {
    expect(() => replaceNativeProperty(target, key, { value: () => {} })).toThrow(TypeError);
    expect(Object.hasOwn(target, key)).toBe(false);
  };
  // Forwarding objects whose members resolve natively through their prototype.
  rejects(Object.create(Atomics), "waitAsync");
  rejects(Object.create(Promise.prototype), "then");
  rejects(Object.create(WebAssembly.Memory.prototype), "buffer");
  // A test-owned function inherits Function.prototype.call.
  rejects(() => {}, "call");
  // A plain object that copies a native method and carries a native tag.
  const tagged = { [Symbol.toStringTag]: "Atomics", waitAsync: Atomics.waitAsync };
  expect(() => replaceNativeProperty(tagged, "waitAsync", { value: () => {} })).toThrow(TypeError);
  expect(tagged.waitAsync).toBe(Atomics.waitAsync);
});

test("native statics, prototypes and engine-made instances are accepted", () => {
  const resolve = Promise.resolve;
  const restoreResolve = replaceNativeProperty(Promise, "resolve", { value: () => "replaced" });
  expect((Promise.resolve as () => unknown)()).toBe("replaced");
  restoreResolve();
  expect(Promise.resolve).toBe(resolve);

  const memory = new WebAssembly.Memory({ initial: 1 });
  const restoreBuffer = replaceNativeProperty(memory, "buffer", { get: () => "replaced" });
  expect(memory.buffer as unknown).toBe("replaced");
  restoreBuffer();
  expect(Object.hasOwn(memory, "buffer")).toBe(false);
  expect(memory.buffer.byteLength).toBe(65_536);

  const promise = Promise.resolve();
  const restoreThen = replaceNativeProperty(promise, "then", { value: () => "replaced" });
  expect(Object.hasOwn(promise, "then")).toBe(true);
  restoreThen();
  expect(Object.hasOwn(promise, "then")).toBe(false);
});

test("install and restore ignore inherited descriptor fields", () => {
  const original = Object.getOwnPropertyDescriptor(Promise.prototype, "then")!;
  const native = Promise.prototype.then;
  const replacement = function <T>(this: Promise<T>, ...args: Parameters<Promise<T>["then"]>) {
    return Reflect.apply(native, this, args);
  };
  let reads = 0;
  const canary = {
    get() {
      reads++;
      return undefined;
    },
  };
  let installed: unknown;
  // Install a distinct function while the poison is active, so a restore that did nothing fails.
  const restoreGet = replaceNativeProperty(Object.prototype, "get", canary);
  try {
    const restoreThen = replaceNativeProperty(Promise.prototype, "then", {
      writable: true,
      value: replacement,
    });
    installed = Object.getOwnPropertyDescriptor(Promise.prototype, "then")?.value;
    restoreThen();
  } finally {
    restoreGet();
  }
  expect(reads).toBe(0);
  expect(installed).toBe(replacement);
  expect(Object.getOwnPropertyDescriptor(Promise.prototype, "then")).toEqual(original);
  expect(Object.hasOwn(Object.prototype, "get")).toBe(false);
});

test("promise instrumentation installs fully or not at all", () => {
  const promise = Promise.resolve();
  // A non-native own constructor makes the second install step fail after `then` succeeded.
  (promise as { constructor: unknown }).constructor = {};
  expect(() => countThenReactions(promise, { foreignConstructor: true })).toThrow(TypeError);
  expect(Object.hasOwn(promise, "then")).toBe(false);
});

test("promise instrumentation counts reactions and restores both fields", async () => {
  const promise = Promise.resolve(1);
  const counted = countThenReactions(promise, { foreignConstructor: true });
  await promise;
  void promise.then(() => {});
  expect(counted.reactions()).toBe(2);
  counted.restore();
  expect(Object.hasOwn(promise, "then")).toBe(false);
  expect(Object.hasOwn(promise, "constructor")).toBe(false);
});
