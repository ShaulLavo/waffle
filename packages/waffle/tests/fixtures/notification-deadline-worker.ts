import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js";
import {
  NotificationWaitScope,
  type NotificationWaitSet,
} from "../../browser/notification-wait.js";
import type { NotificationConnection } from "../../browser/notification-relay.js";
import { NetHost } from "../../browser/net/host.js";

type Request =
  | {
      type: "init";
      filesystem: VfsConnection;
      ring: SharedArrayBuffer;
      connection: NotificationConnection;
      mode: "deadline" | "replacement";
    }
  | { type: "deadline" };

let fs: VfsRuntimeClient;
let network: NetHost;
let scope: NotificationWaitScope;
let waitSet: NotificationWaitSet;

const REAL_POLL_MS = 200;
const CONTROLLED_POLL_MS = 60_000;
const REQUIRED_CONTROLLED_WAKES = 2;
const clockPause = new Int32Array(new SharedArrayBuffer(4));

async function arm(connection: NotificationConnection): Promise<void> {
  scope = new NotificationWaitScope(connection, fs);
  waitSet = await scope.arm({ network });
  network.attachNotifications(waitSet, () => undefined);
  globalThis.postMessage({ type: "armed" });
}

function deadline(): void {
  const original = Date.now;
  const wait = waitSet.wait;
  try {
    globalThis.postMessage({ type: "waiting" });
    const real = runRealDeadlinePoll(wait);
    Date.now = original;
    const controlled = runControlledDeadlineWakes(wait);
    globalThis.postMessage({
      type: "deadline",
      elapsed: real.elapsed,
      calls: real.calls,
      deadlines: real.deadlines,
      controlledCalls: controlled.calls,
      controlledDeadlines: controlled.deadlines,
    });
  } finally {
    waitSet.wait = wait;
    Date.now = original;
  }
}

function runRealDeadlinePoll(wait: NotificationWaitSet["wait"]): {
  elapsed: number;
  calls: number;
  deadlines: number;
} {
  let calls = 0;
  let first: number | undefined;
  const before = waitSet.sample();
  const deadlines = new Set<number>();
  const hangCap = performance.now() + REAL_POLL_MS + 5000;
  waitSet.wait = (sample, limit) => {
    first ??= limit;
    calls++;
    Date.now = () => (calls % 2 ? 1e15 : -1e12);
    const result = completeIrrelevantWait(wait, sample, limit, deadlines);
    if (performance.now() >= hangCap)
      throw new Error("finite poll hung under irrelevant writes past its absolute deadline");
    return result;
  };
  const start = performance.now();
  if (network.poll(REAL_POLL_MS) !== 0)
    throw new Error("irrelevant filesystem wake became readiness");
  const finished = performance.now();
  const elapsed = finished - start;
  if (calls === 0) {
    // Contention before the first readiness check can consume the whole window before `wait` runs.
    if (finished < start + REAL_POLL_MS)
      throw new Error("finite operation changed or ignored its monotonic deadline");
    return { elapsed, calls, deadlines: 0 };
  }
  if (
    deadlines.size !== 1 ||
    first === undefined ||
    first < start + REAL_POLL_MS ||
    finished < first
  )
    throw new Error("finite operation changed or ignored its monotonic deadline");
  if (waitSet.sample().filesystem === before.filesystem)
    throw new Error(
      `finite operation did not observe irrelevant filesystem wakes: ${JSON.stringify({ calls, before, after: waitSet.sample(), elapsed })}`,
    );
  return { elapsed, calls, deadlines: deadlines.size };
}

function runControlledDeadlineWakes(wait: NotificationWaitSet["wait"]): {
  calls: number;
  deadlines: number;
} {
  let calls = 0;
  let first: number | undefined;
  const before = waitSet.sample();
  const deadlines = new Set<number>();
  waitSet.wait = (sample, limit) => {
    first ??= limit;
    calls++;
    Date.now = () => (calls % 2 ? -1e12 : 1e15);
    const entered = performance.now();
    const result = completeIrrelevantWait(wait, sample, limit, deadlines);
    if (calls >= REQUIRED_CONTROLLED_WAKES) return "closed";
    // Advance past `entered` so a per-call deadline cannot match inside one clock tick.
    advanceClock(entered);
    return result;
  };
  const start = performance.now();
  if (network.poll(CONTROLLED_POLL_MS) !== 0)
    throw new Error("irrelevant filesystem wake became readiness");
  if (deadlines.size !== 1 || first === undefined || first < start + CONTROLLED_POLL_MS)
    throw new Error("finite operation changed or ignored its monotonic deadline");
  if (calls < REQUIRED_CONTROLLED_WAKES || waitSet.sample().filesystem === before.filesystem)
    throw new Error(
      `finite operation did not observe multiple irrelevant wakes: ${JSON.stringify({ calls, before, after: waitSet.sample() })}`,
    );
  return { calls, deadlines: deadlines.size };
}

function completeIrrelevantWait(
  wait: NotificationWaitSet["wait"],
  sample: ReturnType<NotificationWaitSet["sample"]>,
  limit: number,
  deadlines: Set<number>,
): ReturnType<NotificationWaitSet["wait"]> {
  deadlines.add(limit);
  if (deadlines.size !== 1 || !Number.isFinite(limit))
    throw new Error("finite operation changed or ignored its monotonic deadline");
  // Complete a real FS write after the readiness sample. Every wait races
  // unrelated news, including after the original operation deadline.
  waitForFilesystemChange(sample.filesystem);
  const result = wait(sample, limit);
  if (result !== "not-equal")
    throw new Error(`finite wait ignored irrelevant filesystem write: ${result}`);
  return result;
}

function advanceClock(since: number): void {
  for (let attempt = 0; attempt < 50 && performance.now() <= since; attempt++) {
    Atomics.wait(clockPause, 0, 0, 1);
  }
}

function waitForFilesystemChange(seen: number): void {
  while (Atomics.load(fs.watches.cells, 3) === seen) {
    if (Atomics.wait(fs.watches.cells, 3, seen, 5000) === "timed-out")
      throw new Error("irrelevant write handshake missing");
  }
}

async function receive(request: Request): Promise<void> {
  if (request.type === "init") {
    fs = new VfsRuntimeClient(request.filesystem);
    fs.watches.open(fs.preopen("/"), true, 0);
    network = new NetHost(request.ring, () => {});
    if (network.fetch('{"url":"https://fairness.invalid"}') !== 1)
      throw new Error("network handle missing");
    await arm(request.connection);
    if (request.mode === "replacement") complete(request.connection);
    return;
  }
  if (request.type === "deadline") {
    deadline();
    scope.dispose();
    return;
  }
}

function complete(connection: NotificationConnection): void {
  globalThis.postMessage({ type: "replacement-waiting" });
  finalReadiness();
  if (Atomics.load(connection.state, 1)) throw new Error("stale scope closed replacement");
  scope.dispose();
  network.dispose();
  fs.dispose();
  globalThis.postMessage({ type: "complete" });
}

function finalReadiness(): void {
  const limit = performance.now() + 10_000;
  for (;;) {
    if (network.poll(Math.max(0, limit - performance.now())) !== 1)
      throw new Error("replacement poll lost final readiness");
    const payload = network.read(1, 1);
    if (payload instanceof Uint8Array && payload[0] === 81) return;
    if (performance.now() >= limit) throw new Error("replacement poll lost payload");
  }
}

globalThis.onmessage = ({ data }: MessageEvent<Request>) => {
  void receive(data).catch((error: unknown) =>
    globalThis.postMessage({ type: "error", message: String(error) }),
  );
};

globalThis.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
  globalThis.postMessage({ type: "error", message: String(event.reason) });
});
