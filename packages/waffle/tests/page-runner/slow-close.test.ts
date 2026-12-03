import { expect, test } from "bun:test";
import { slowClose, type SlowCloseClock } from "./slow-close.js";
import {
  stopBrowserResource,
  type BrowserResourceOwner,
} from "../../testing/process-recycling-browser-runner-control.js";

/** A clock the test advances by hand; each sleep stays pending until the test releases it. */
function controlledClock() {
  let time = 0;
  const sleeps: { ms: number; release: () => void }[] = [];
  const requested = Promise.withResolvers<"sleep">();
  const clock: SlowCloseClock = {
    now: () => time,
    sleep(ms) {
      const pending = Promise.withResolvers<void>();
      sleeps.push({ ms, release: pending.resolve });
      requested.resolve("sleep");
      return pending.promise;
    },
  };
  return { clock, sleeps, requested: requested.promise, advance: (ms: number) => (time += ms) };
}
/** Runs every queued microtask, so a close chain with nothing pending finishes first. */
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

function ownedResource(close: () => Promise<void>) {
  const owner: BrowserResourceOwner = { creation: Promise.resolve({ close }), stopped: false };
  return { owner, owners: new Set([owner]) };
}

test("slow close pads only the remainder and teardown keeps ownership until the padding ends", async () => {
  const { clock, sleeps, requested, advance } = controlledClock();
  const real = Promise.withResolvers<void>();
  const started = Promise.withResolvers<"close">();
  const close = slowClose(
    () => {
      started.resolve("close");
      return real.promise;
    },
    1500,
    clock,
  );
  const { owner, owners } = ownedResource(close);
  // The 60 s bound is only a hang cap; nothing here waits on wall-clock time.
  const stopping = stopBrowserResource(owners, owner, 60_000);

  expect(await Promise.race([started.promise, requested])).toBe("close");
  advance(1000);
  real.resolve();
  await drain();
  expect(sleeps.map(({ ms }) => ms)).toEqual([500]);
  expect(owner.stopped).toBe(false);
  expect(owners.has(owner)).toBe(true);

  sleeps[0]!.release();
  await stopping;
  expect(owner.stopped).toBe(true);
  expect(owners.size).toBe(0);
});

test("a real close that already took the minimum adds no padding", async () => {
  const { clock, sleeps, advance } = controlledClock();
  const close = slowClose(
    async () => {
      advance(1700);
    },
    1500,
    clock,
  );
  const { owner, owners } = ownedResource(close);
  await stopBrowserResource(owners, owner, 60_000);
  expect(sleeps).toEqual([]);
  expect(owners.size).toBe(0);
});
