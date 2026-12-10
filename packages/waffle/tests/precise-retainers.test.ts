import { expect, test } from "bun:test";
import { RetentionProbe } from "./precise-retainers.ts";

class Target {
  readonly value = 1;
}

/** A target only a pending timer holds, and the probe that finds it. */
function timerHeld(): { readonly probe: RetentionProbe; readonly clear: () => void } {
  const target = new Target();
  const timer = setTimeout(() => console.log(target.value), 100_000);
  return { probe: new RetentionProbe(target), clear: () => clearTimeout(timer) };
}

// Exercises the snapshot format contract, so a Bun upgrade that changes it fails here.
test("the probe names a timer that holds its target", async () => {
  const { probe, clear } = timerHeld();
  try {
    expect(await probe.preciseRetainerPath()).toContain("Timeout -callback->");
  } finally {
    clear();
  }
});

/** A `WeakRef` to another object that also holds `target` in an ordinary property. */
function weakRefHolding(target: Target): WeakRef<Target> & { readonly held: Target } {
  return Object.assign(new WeakRef(new Target()), { held: target });
}

function probed(): [RetentionProbe, Target] {
  const target = new Target();
  return [new RetentionProbe(target), target];
}

test("the probe follows a WeakRef's ordinary properties", async () => {
  const [probe, target] = probed();
  const holder = weakRefHolding(target);
  expect(await probe.preciseRetainerPath()).toContain("WeakRef -held-> target");
  expect(holder.held.value).toBe(1);
});
