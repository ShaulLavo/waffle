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

test("forwarding objects and owned functions are rejected though their members resolve natively", () => {
  const forwarding: typeof Atomics = Object.create(Atomics);
  expect(() => replaceNativeProperty(forwarding, "waitAsync", { value: () => {} })).toThrow(
    TypeError,
  );
  expect(Object.hasOwn(forwarding, "waitAsync")).toBe(false);
  const owned = () => {};
  expect(() => replaceNativeProperty(owned, "call", { value: undefined })).toThrow(TypeError);
  expect(Object.hasOwn(owned, "call")).toBe(false);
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
