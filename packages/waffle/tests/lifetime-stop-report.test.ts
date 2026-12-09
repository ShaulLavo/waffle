import { afterEach, beforeEach, expect, test } from "bun:test";
import { holdLifetimeArm, LifetimeAnchors, useLifetimeRecheckClock } from "../core/lifetime.js";
import { FakeLocks } from "./fixtures/fake-locks.js";

// A host whose `terminate()` fulfills once the thread ended, as Node's `worker_threads` does,
// prompts the anchors' check. A guest keeps the exit lock in each case, so no grant prompts it,
// as Node never grants a terminated thread's lock to the page, and the backstop never runs.

let locks: FakeLocks;
let restoreClock: () => void;
const waits: LifetimeAnchors[] = [];
const keeps: (() => void)[] = [];
const initialLocks = Object.getOwnPropertyDescriptor(globalThis.navigator, "locks");

beforeEach(() => {
  locks = new FakeLocks();
  Object.defineProperty(globalThis.navigator, "locks", { value: locks, configurable: true });
  restoreClock = useLifetimeRecheckClock(locks, { schedule: () => () => {} });
});

afterEach(() => {
  for (const wait of waits.splice(0)) wait.release();
  for (const keep of keeps.splice(0)) keep();
  restoreClock();
  if (initialLocks) Object.defineProperty(globalThis.navigator, "locks", initialLocks);
  else Reflect.deleteProperty(globalThis.navigator, "locks");
});

interface Outcome {
  value: "pending" | "exited" | "lost";
}

/** A running agent on fresh anchors, whose exit lock a guest then keeps. */
async function runningAgent(): Promise<{ anchors: LifetimeAnchors; agent: string }> {
  const anchors = new LifetimeAnchors(locks, "stop-report");
  waits.push(anchors);
  const agent = await locks.as("agent", () => holdLifetimeArm(anchors.arm, () => false));
  if (!agent) throw new Error("the agent did not hold its lifetime arm");
  anchors.identify(agent);
  const kept = Promise.withResolvers<void>();
  keeps.push(() => kept.resolve());
  void locks
    .as("guest", () => locks.request(anchors.arm.exit, { steal: true }, () => kept.promise))
    .catch(() => {});
  return { anchors, agent };
}

function awaitOutcome(anchors: LifetimeAnchors): Outcome {
  const outcome: Outcome = { value: "pending" };
  anchors.awaitExit(
    () => (outcome.value = "exited"),
    () => (outcome.value = "lost"),
    false,
  );
  return outcome;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

test("a terminate() that fulfills after the thread ended proves the exit without a grant", async () => {
  const { anchors, agent } = await runningAgent();
  const outcome = awaitOutcome(anchors);
  const ended = Promise.withResolvers<void>();
  anchors.expectExit(ended.promise);
  await settle();
  expect(outcome.value).toBe("pending");
  locks.exit(agent);
  ended.resolve();
  await settle();
  expect(outcome.value).toBe("exited");
});

test("a terminate() that rejects prompts no check of a thread still running", async () => {
  const { anchors } = await runningAgent();
  const outcome = awaitOutcome(anchors);
  const queries = locks.queries;
  anchors.expectExit(Promise.reject(new Error("terminate failed")));
  await settle();
  expect(locks.queries).toBe(queries);
  expect(outcome.value).toBe("pending");
});

test("a thread's end reported before the wait was armed is checked once it is", async () => {
  const { anchors, agent } = await runningAgent();
  locks.exit(agent);
  anchors.expectExit(Promise.resolve());
  await settle();
  const outcome = awaitOutcome(anchors);
  await settle();
  expect(outcome.value).toBe("exited");
});
