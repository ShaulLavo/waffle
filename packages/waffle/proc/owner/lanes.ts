import { waitAsyncAvailable, waitAsyncBigInt } from "../../memory/wait-async.js";
import type { WorkerProcessTransport } from "../worker-client.js";
import { OwnerLaneView, type OwnerClaim } from "./request.js";

/** An idle lane rechecks that its image is still current this often, so a retired image's
 * lane is released without a request; dispose releases every lane at once. */
const RECHECK_MS = 5000;

export interface OwnerLaneWaiterOptions {
  /** Whether `sender` is still the registered current image. */
  current(sender: WorkerProcessTransport): boolean;
  /** Serves one claimed request for `sender` and publishes its result. */
  serve(lane: OwnerLaneView, claim: OwnerClaim, sender: WorkerProcessTransport): void;
  report(error: unknown): void;
}

/**
 * Page-side waiters for armed request lanes (proc/owner/request.ts). Each lane bound to an
 * authenticated image gets one `Atomics.waitAsync` on its state word, so a guest's later
 * requests reach the owner without a postMessage. Each wait compares against the state the
 * waiter last read, so a request published before the waiter parks is never missed. A
 * cancelled request leaves no pending id, and the waiter parks on the new state. Engines
 * without `Atomics.waitAsync` never arm a lane, and their guests keep posting.
 */
export class OwnerLaneWaiters {
  private readonly parked = new WeakSet<SharedArrayBuffer>();
  private readonly waiting = new Set<OwnerLaneView>();
  private disposed = false;
  constructor(private readonly options: OwnerLaneWaiterOptions) {}

  /** Arms `lane` for `sender`, once per lane. */
  park(lane: OwnerLaneView, sender: WorkerProcessTransport): void {
    if (!waitAsyncAvailable || this.disposed || this.parked.has(lane.buffer)) return;
    this.parked.add(lane.buffer);
    this.waiting.add(lane);
    lane.setArmed(true);
    void this.watch(lane, sender)
      .catch((error) => this.options.report(error))
      .finally(() => {
        lane.setArmed(false);
        this.waiting.delete(lane);
      });
  }

  dispose(): void {
    this.disposed = true;
    for (const lane of this.waiting) lane.release();
  }

  private async watch(lane: OwnerLaneView, sender: WorkerProcessTransport): Promise<void> {
    while (!this.disposed && this.options.current(sender)) {
      const observed = Atomics.load(lane.state, 0);
      const id = OwnerLaneView.pendingId(observed);
      const claim = id === undefined ? undefined : lane.claim(id);
      if (claim) this.options.serve(lane, claim, sender);
      if (id !== undefined) continue;
      const waiting = waitAsyncBigInt(lane.state, 0, observed, RECHECK_MS);
      if (waiting.async) await waiting.value;
    }
  }
}
