import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { GroupOp, PAGE_BYTES } from "../../group/protocol.js";
import { MemoryGroups } from "../../group/state.js";
import type { LifetimeNodeRequest } from "./lifetime-node-worker.js";

// A group member's Worker holds its lifetime locks, grows, and is stopped the way the broker stops
// it. Node never grants the stopped thread's exit lock to the page and its re-check does not keep
// Node alive, so the member's pages come back before the event loop drains only if the thread's
// reported end prompts the proof.

const groups = new MemoryGroups({ stackBytes: 64 * 1024, maximumPages: 16 });
const leader = groups.admit(1, "d", "new");
leader.launch().request.port.close();
const owner = groups.owner(leader.group)!;
const lease = groups.admit(2, "d", leader.group);
const { request, transfer } = lease.launch();

const worker = new Worker(new URL(process.argv[2]!));
worker.postMessage({ member: request } satisfies LifetimeNodeRequest, transfer as never);
const [reply] = (await once(worker, "message")) as [{ held?: boolean }];
if (!reply.held) throw new Error("the member did not hold its lifetime");
const [page] = owner.request(lease, GroupOp.GROW, 2);
const free = owner.snapshot().freeBytes;

let terminated: Promise<number> | undefined;
try {
  terminated = worker.terminate();
} finally {
  lease.stopRequested(terminated);
}
await terminated;
lease.stopped();
const stopped = owner.snapshot();

process.once("beforeExit", () => {
  const { exiting, quarantinedBytes, freeBytes } = owner.snapshot();
  console.log(
    JSON.stringify({
      quarantinedAtStop: stopped.quarantinedBytes / PAGE_BYTES,
      exiting,
      quarantinedBytes,
      returnedPages: (freeBytes - free) / PAGE_BYTES,
      grewPage: typeof page === "number",
    }),
  );
});
