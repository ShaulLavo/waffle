import { expect, test } from "bun:test";
import { relayedPipeWait } from "../browser/worker/relayed-pipe-wait.js";

function countingAllocator() {
  const lengths: number[] = [];
  return {
    lengths,
    allocate: (length: number) => {
      lengths.push(length);
      return new SharedArrayBuffer(length);
    },
  };
}

test("a process without a runtime allocates no wake word until an adopted end waits", () => {
  const shared = countingAllocator();
  const wait = relayedPipeWait(null, shared.allocate, () => {}, undefined);
  expect(shared.lengths).toEqual([]);
  const wake = wait.wake;
  expect(wake.length).toBe(1);
  expect(wait.wake).toBe(wake);
  expect(shared.lengths).toEqual([4]);
});

test("a process with a runtime waits on its directory's word and allocates none", () => {
  const shared = countingAllocator();
  const directory = new Int32Array(new SharedArrayBuffer(4));
  const wait = relayedPipeWait({ wake: directory }, shared.allocate, () => {}, undefined);
  expect(wait.wake).toBe(directory);
  expect(shared.lengths).toEqual([]);
  expect(wait.interrupted()).toBe(false);
});
