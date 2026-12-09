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

test("install and restore ignore inherited descriptor fields", () => {
  const native = Promise.prototype.then;
  const restoreThen = replaceNativeProperty(Promise.prototype, "then", {
    writable: true,
    value: native,
  });
  let reads = 0;
  const canary = {
    get() {
      reads++;
      return undefined;
    },
  };
  const restoreGet = replaceNativeProperty(Object.prototype, "get", canary);
  try {
    restoreThen();
    expect(Object.getOwnPropertyDescriptor(Promise.prototype, "then")?.value).toBe(native);
    expect(reads).toBe(0);
  } finally {
    restoreGet();
  }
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
