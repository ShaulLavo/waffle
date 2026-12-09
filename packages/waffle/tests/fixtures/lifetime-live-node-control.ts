import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { LifetimeAnchors, lifetimeLocks, useLifetimeRecheckClock } from "../../core/lifetime.js";
import type { LifetimeNodeRequest } from "./lifetime-node-worker.js";

// Node's `query()` lists only the calling thread's locks, so the page never sees a running
// Worker's queued anchor requests. The re-check runs many times while the Worker still runs, and
// must not report it exited; once `terminate()` reports the thread ended, the exit is proven.

const RECHECKS = 25;
const locks = lifetimeLocks()!;
let rechecks = 0;
const rechecked = Promise.withResolvers<void>();
useLifetimeRecheckClock(locks, {
  schedule(run) {
    const timer = setImmediate(async () => {
      await run();
      if (++rechecks === RECHECKS) rechecked.resolve();
    });
    return () => clearImmediate(timer);
  },
});

const worker = new Worker(new URL(process.argv[2]!));
const send = (request: LifetimeNodeRequest) => worker.postMessage(request);
const anchors = new LifetimeAnchors(locks, "waffle-node-live");
send({ arm: anchors.arm });
const [{ client }] = (await once(worker, "message")) as [{ client?: string }];
if (!client) throw new Error("the Worker did not hold its lifetime arm");
anchors.identify(client);

let outcome = "pending";
const proven = Promise.withResolvers<void>();
const settle = (reported: string) => {
  outcome = reported;
  proven.resolve();
  // An ended wait schedules no more re-checks.
  rechecked.resolve();
};
anchors.awaitExit(
  () => settle("exited"),
  () => settle("lost"),
);
// The stop was requested, but nothing reported the thread's end yet.
anchors.expectExit();
await rechecked.promise;
const whileRunning = outcome;
send({ ping: true });
const [pong] = (await once(worker, "message")) as [{ pong?: boolean }];

const stopped = worker.terminate();
anchors.expectExit(stopped);
await stopped;
await proven.promise;
console.log(JSON.stringify({ whileRunning, running: pong.pong === true, afterStop: outcome }));
