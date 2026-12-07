import { expect, test } from "bun:test";
import { ExitDeadline } from "../browser/exit-deadline.js";

const OVERDUE = "Kernel Worker exit is unproven";

/** A promise that counts the reactions attached to it. */
function observed<T>() {
  const settled = Promise.withResolvers<T>();
  let reactions = 0;
  const then = settled.promise.then;
  Reflect.set(settled.promise, "then", function (this: Promise<T>, ...args: unknown[]) {
    reactions++;
    return Reflect.apply(then, this, args);
  });
  return { ...settled, reactions: () => reactions };
}

test("expired waits leave one reaction on the operation and no timers", async () => {
  const deadline = new ExitDeadline(1, OVERDUE);
  const operation = observed<string>();
  deadline.start();
  for (let attempt = 0; attempt < 20; attempt++) {
    const wait = deadline.wait(operation.promise);
    expect(deadline.wait(operation.promise)).toBe(wait);
    await expect(wait).rejects.toThrow(OVERDUE);
    expect(deadline.pending).toBe(0);
  }
  expect(operation.reactions()).toBe(1);

  const late = deadline.wait(operation.promise);
  deadline.settled();
  operation.resolve("done");
  expect(await late).toBe("done");
  expect(deadline.wait(operation.promise)).toBe(late);
  expect(operation.reactions()).toBe(1);
});

test("a wait only times out once the proof is due, and never after it settled", async () => {
  const deadline = new ExitDeadline(1, OVERDUE);
  const operation = Promise.withResolvers<string>();
  const early = deadline.wait(operation.promise);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(deadline.pending).toBe(1);

  deadline.start();
  await expect(early).rejects.toThrow(OVERDUE);

  deadline.settled();
  const after = deadline.wait(operation.promise);
  expect(deadline.pending).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  operation.resolve("proven");
  expect(await after).toBe("proven");
});

test("an operation that fails rejects its current wait with that failure", async () => {
  const deadline = new ExitDeadline(60_000, OVERDUE);
  const operation = Promise.withResolvers<void>();
  deadline.start();
  const wait = deadline.wait(operation.promise);
  operation.reject(new Error("stop failed"));
  await expect(wait).rejects.toThrow("stop failed");
  expect(deadline.pending).toBe(0);
});
