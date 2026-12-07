// Counts the host timers an owner doorbell creates. The owner's intrinsics capture setTimeout
// and setInterval when they load, so this process counts from before that first import.
// Type-only, so erased: nothing loads before the counters are installed.
import type { OwnerRequestCopy } from "../../proc/owner/lane.ts";

const counts = { timeouts: 0, intervals: 0, ticks: 0 };
const nativeTimeout = globalThis.setTimeout;
const nativeInterval = globalThis.setInterval;
globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
  counts.timeouts++;
  return nativeTimeout(...args);
}) as typeof setTimeout;
globalThis.setInterval = ((handler: () => void, ms?: number) => {
  counts.intervals++;
  return nativeInterval(() => {
    counts.ticks++;
    handler();
  }, ms);
}) as typeof setInterval;

const { OwnerDoorbell } = await import("../../proc/owner/doorbell.ts");
const { WakeTick } = await import("../../proc/owner/wake.ts");
const { allocateOwnerRequestArea, OWNER_DOORBELL_BYTES, OwnerLaneView, OwnerRequestLane } =
  await import("../../proc/owner/lane.ts");

const PERIOD_MS = 10;
const IDLE_MS = 200;
const REQUESTS = 50;
const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
const area = allocateOwnerRequestArea();
const owner = new OwnerLaneView(area);
const guest = new OwnerRequestLane(area, doorbell);
let served = 0;
let wake = Promise.withResolvers<void>();
const scanner = new OwnerDoorbell(
  doorbell,
  (_key: number, request: OwnerRequestCopy) => {
    served++;
    owner.complete(request.id, 0);
    wake.resolve();
  },
  new WakeTick(PERIOD_MS),
);
scanner.add(1, owner);
const base = { ...counts };

// Idle: the armed doorbell takes the one interval's ticks and nothing else.
await Bun.sleep(IDLE_MS);
const idle = { ...counts };

// Busy: every request is served by a native wake, with no timer of its own.
for (let index = 0; index < REQUESTS; index++) {
  wake = Promise.withResolvers<void>();
  guest.publish(new Uint8Array(1));
  await wake.promise;
}
const busy = { ...counts };
scanner.stop();
console.log(
  JSON.stringify({
    served,
    idleTicks: idle.ticks - base.ticks,
    idleMaxTicks: Math.ceil(IDLE_MS / PERIOD_MS) + 1,
    intervals: busy.intervals,
    timeouts: busy.timeouts,
  }),
);
