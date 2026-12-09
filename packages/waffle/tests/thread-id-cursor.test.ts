import { expect, test } from "bun:test";
import { MAX_THREAD_ID, RuntimeThreadOwner, ThreadIdCursor } from "../thread/runtime-owner.js";

test("a thread id cursor gives the initial guest id 1 and continues only forward within range", () => {
  const tids = new ThreadIdCursor();
  expect(tids.last).toBe(0);
  expect(() => tids.skipTo(5)).toThrow(RangeError);
  expect(tids.take()).toBe(1);
  for (const last of [Number.NaN, 1.5, 0, -1, MAX_THREAD_ID + 1, Number.POSITIVE_INFINITY])
    expect(() => tids.skipTo(last)).toThrow(RangeError);
  expect(tids.last).toBe(1);
  tids.skipTo(MAX_THREAD_ID - 1);
  expect(() => tids.skipTo(MAX_THREAD_ID - 2)).toThrow(RangeError);
  expect(tids.exhausted).toBe(false);
  expect(tids.take()).toBe(MAX_THREAD_ID);
  expect(tids.exhausted).toBe(true);
});

test("a thread owner refuses a cursor that has already handed out an id", async () => {
  const tids = new ThreadIdCursor();
  tids.take();
  const options = { tids } as unknown as Parameters<typeof RuntimeThreadOwner.create>[0];
  await expect(RuntimeThreadOwner.create(options)).rejects.toThrow(/unused cursor/);
});
