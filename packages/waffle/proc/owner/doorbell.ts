import { atomicsLoad, atomicsWaitAsyncFor, Int32ArrayConstructor } from "../intrinsics.ts";
import { OWNER_DOORBELL_BYTES, type OwnerLaneView, type OwnerRequestCopy } from "./lane.ts";

/** The backstop for a lost WebKit wake; no protocol step relies on it. */
export const DOORBELL_RECHECK_MS = 250;

export interface DoorbellStats {
  /** Full scans of every registered lane. */
  scans: number;
  /** Backstop expiries after which the next scan found a request. */
  backstopFinds: number;
}

/** Test barriers between the scanner's steps; production passes none. */
export type DoorbellStep = "scanned";

/**
 * The owner's doorbell: one 32-bit sequence every image bumps after it publishes. The owner
 * reads the sequence, scans every registered lane and claims each pending request, then waits
 * for the sequence to move past what it read. A publication after the read changes the
 * sequence, so the wait returns at once and the loop scans again: no publication is missed.
 * Each claimed request is served as an independent task, so one request's fence or kernel wait
 * never delays the scan or another image.
 */
export class OwnerDoorbell {
  readonly stats: DoorbellStats = { scans: 0, backstopFinds: 0 };
  private readonly seq: Int32Array;
  private readonly lanes = new Map<number, OwnerLaneView>();
  private running = false;
  private stopped = false;

  constructor(
    doorbell: SharedArrayBuffer,
    private readonly serve: (key: number, request: OwnerRequestCopy) => void,
    private readonly recheckMs = DOORBELL_RECHECK_MS,
    private readonly barrier?: (step: DoorbellStep) => Promise<void> | void,
  ) {
    if (doorbell.byteLength !== OWNER_DOORBELL_BYTES) throw new TypeError("invalid owner doorbell");
    this.seq = new Int32ArrayConstructor(doorbell);
  }

  /** Scan this image as soon as it is registered: it may have published already. */
  add(key: number, lane: OwnerLaneView): void {
    this.lanes.set(key, lane);
    this.scanOne(key, lane);
    this.start();
  }

  delete(key: number): void {
    this.lanes.delete(key);
  }

  stop(): void {
    this.stopped = true;
  }

  private start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    void this.loop();
  }

  private async loop(): Promise<void> {
    let backstop = false;
    while (!this.stopped) {
      const observed = atomicsLoad(this.seq, 0);
      const found = this.scan();
      if (backstop && found) this.stats.backstopFinds++;
      await this.barrier?.("scanned");
      if (this.stopped) return;
      const armed = performance.now();
      const wait = atomicsWaitAsyncFor(this.seq, 0, observed, this.recheckMs);
      if (wait.async) await wait.value;
      // A wake that arrives only at the recheck deadline came from the backstop timer.
      backstop = performance.now() - armed >= this.recheckMs;
    }
  }

  /** Claim every pending request; true when any was found. */
  private scan(): boolean {
    this.stats.scans++;
    let found = false;
    for (const [key, lane] of this.lanes) found = this.scanOne(key, lane) || found;
    return found;
  }

  private scanOne(key: number, lane: OwnerLaneView): boolean {
    const request = lane.claim();
    if (!request) return false;
    this.serve(key, request);
    return true;
  }
}
