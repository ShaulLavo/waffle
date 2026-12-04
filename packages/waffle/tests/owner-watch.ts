import { waitAsync } from "../memory/wait-async.js";
import { wakeDirectory } from "../proc/directory.js";
import { failStart, OWNER_START, publishOnce, readRecord } from "./owner-record.js";
import type { OwnerSpawnStep } from "../proc/owner/spawn.js";

/**
 * Watching a threaded harness owner, so that a blocking spawn it never answers fails with a
 * record of how far the owner got instead of hanging the test file. The owner thread counts
 * its progress in shared cells; a watchdog thread (`fixtures/owner-watchdog-worker.ts`) reads
 * them and the lanes. Both stay off the test thread, which is the one blocked in the spawn.
 */

/** Int32 cells the owner thread counts in. */
export const OWNER_PROGRESS = Object.freeze({
  /** Image registrations the owner handled. */
  IMAGES: 0,
  /** Spawn requests delivered to the owner's image ports. */
  DELIVERED: 1,
  /** Errors that escaped the owner's handlers. */
  ERRORS: 2,
  /** Watchdog probes the owner answered. */
  PROBES: 3,
  /**
   * The watchdog's acknowledgement: the id of the last request it judged after the cap passed
   * and left alone, because the owner had answered it, before or during the verdict.
   */
  SPARED: 4,
});
const PROGRESS_BYTES = 20;
const RECORD_BYTES = 4096;
/**
 * The hang cap: an unchanged PENDING or CLAIMED lane state this long counts as a hang. A guard
 * against waiting forever, not a timing assertion: a spawn takes milliseconds even on CI. It is
 * wall time, so an owner starved for a whole minute is cancelled and reported as hung too, on
 * purpose: the record's probe answer and counters tell a starved owner from a lost request.
 */
const OWNER_HANG_MS = 60_000;

export type OwnerWatchMessage =
  | {
      readonly type: "watch";
      readonly id: number;
      readonly deadline: number;
      readonly fault: SharedArrayBuffer;
      readonly progress: SharedArrayBuffer;
      readonly record: SharedArrayBuffer;
      readonly probe: MessagePort;
    }
  | {
      readonly type: "lane";
      readonly id: number;
      readonly lane: SharedArrayBuffer;
      readonly directory: SharedArrayBuffer;
      readonly label: string;
    }
  | { readonly type: "unwatch"; readonly id: number };

/** What the harness sends the owner thread before anything else. */
export interface OwnerWatchSetup {
  readonly type: "watch";
  readonly fault: SharedArrayBuffer;
  readonly progress: SharedArrayBuffer;
  /** Where the owner thread writes an error that escaped it, before it faults the harness. */
  readonly diagnostic: SharedArrayBuffer;
  readonly probe: MessagePort;
  /** The owner thread's start: see `OWNER_START`. */
  readonly ready: SharedArrayBuffer;
  /** The owner service module the thread's bootstrap loads. */
  readonly module: string;
  /** Test hook: hold each committed spawn until the watchdog probes the owner. */
  readonly holdUntilProbe: boolean;
}

export interface OwnerWatchOptions {
  readonly deadline?: number;
  readonly holdUntilProbe?: boolean;
  /** The owner service module; tests of a failed start substitute one. */
  readonly module?: URL;
}

const SERVICE = new URL("./fixtures/owner-harness-service.ts", import.meta.url);

/** One watchdog thread for the open watches of a test file; it ends with the last one. */
let watchdog: Worker | undefined;
let watches = 0;
let nextWatch = 1;

/** Whether a watchdog thread is running; tests check it ends with the last watch. */
export function watchdogRunning(): boolean {
  return watchdog !== undefined;
}

export interface OwnerWatch {
  /** What the owner thread receives first. */
  readonly setup: OwnerWatchSetup;
  lane(lane: SharedArrayBuffer, directory: SharedArrayBuffer, label: string): void;
  /** The watchdog's record once it declared a hang. */
  record(): string | undefined;
  /** The error that escaped the owner thread, if one did. */
  ownerError(): string | undefined;
  /**
   * An owner failure seen from outside its thread, such as the Worker's error event: published,
   * and a start still pending fails with it.
   */
  ownerFailed(error: string): void;
  /**
   * Before a guest may block on the owner: throws unless this thread awaited `started` and it
   * resolved. The start is awaited there, never here, because a blocked thread cannot receive
   * the owner Worker's error event.
   */
  requireStarted(): void;
  /** Resolves once the owner thread started; rejects with its start failure, or after `cap` ms. */
  started(cap: number): Promise<void>;
  /** The last request the watchdog judged past the cap and left alone as answered; 0 if none. */
  spared(): number;
  close(): void;
}

export function watchOwner(fault: SharedArrayBuffer, options: OwnerWatchOptions = {}): OwnerWatch {
  watchdog ??= startWatchdog();
  watches++;
  const worker = watchdog;
  const id = nextWatch++;
  const progress = new SharedArrayBuffer(PROGRESS_BYTES);
  const record = new SharedArrayBuffer(RECORD_BYTES);
  const diagnostic = new SharedArrayBuffer(RECORD_BYTES);
  const ready = new SharedArrayBuffer(4);
  const start = new Int32Array(ready);
  const failure = (cap: number) =>
    new Error(readRecord(diagnostic) ?? `owner thread did not start within ${cap / 1000} s`);
  const { port1, port2 } = new MessageChannel();
  const watch: OwnerWatchMessage = {
    type: "watch",
    id,
    deadline: options.deadline ?? OWNER_HANG_MS,
    fault,
    progress,
    record,
    probe: port1,
  };
  worker.postMessage(watch, [port1]);
  let open = true;
  /** This thread awaited the owner thread's start, and it succeeded. */
  let awaited = false;
  return {
    setup: {
      type: "watch",
      fault,
      progress,
      diagnostic,
      probe: port2,
      ready,
      module: (options.module ?? SERVICE).href,
      holdUntilProbe: options.holdUntilProbe ?? false,
    },
    lane(lane, directory, label) {
      worker.postMessage({ type: "lane", id, lane, directory, label } satisfies OwnerWatchMessage);
    },
    record: () => readRecord(record),
    ownerError: () => readRecord(diagnostic),
    ownerFailed(error) {
      if (Atomics.load(start, 0) === OWNER_START.PENDING) failStart(ready, diagnostic, error);
      else publishOnce(diagnostic, error);
    },
    requireStarted() {
      if (awaited) return;
      if (Atomics.load(start, 0) === OWNER_START.FAILED) throw new Error(readRecord(diagnostic));
      throw new Error("await the owner harness's ready() before its first channel()");
    },
    async started(cap) {
      await waitAsync(start, 0, OWNER_START.PENDING, cap).value;
      if (Atomics.load(start, 0) !== OWNER_START.READY) throw failure(cap);
      awaited = true;
    },
    spared: () => Atomics.load(new Int32Array(progress), OWNER_PROGRESS.SPARED),
    close() {
      if (!open) return;
      open = false;
      if (--watches) {
        worker.postMessage({ type: "unwatch", id } satisfies OwnerWatchMessage);
        return;
      }
      worker.terminate();
      watchdog = undefined;
    },
  };
}

function startWatchdog(): Worker {
  const worker = new Worker(new URL("./fixtures/owner-watchdog-worker.ts", import.meta.url), {
    type: "module",
  });
  // Bun's Worker: an idle watchdog never keeps the test process alive.
  (worker as Worker & { unref(): void }).unref();
  return worker;
}

/** Owner-thread side: count progress and turn an escaped error into an owner fault. */
export class OwnerProgress {
  private readonly cells: Int32Array;
  private readonly directories = new Set<SharedArrayBuffer>();
  private readonly probed = Promise.withResolvers<void>();

  constructor(private readonly setup: OwnerWatchSetup) {
    this.cells = new Int32Array(setup.progress);
    setup.probe.onmessage = () => {
      Atomics.add(this.cells, OWNER_PROGRESS.PROBES, 1);
      this.probed.resolve();
      // A held spawn finishes in the microtasks the release queues, before this answer.
      setTimeout(() => setup.probe.postMessage("alive"), 0);
    };
  }

  /** The owner's test barrier, when the harness asked to hold commits until a probe. */
  barrier(): ((step: OwnerSpawnStep) => Promise<void> | undefined) | undefined {
    if (!this.setup.holdUntilProbe) return undefined;
    return (step) => (step === "committed" ? this.probed.promise : undefined);
  }

  count(cell: number): void {
    Atomics.add(this.cells, cell, 1);
  }

  /** Directories whose waiters must see a fault. */
  directory(directory: SharedArrayBuffer): void {
    this.directories.add(directory);
  }

  /** The service is up: release whoever waits for the owner thread's start. */
  started(): void {
    const cell = new Int32Array(this.setup.ready);
    Atomics.store(cell, 0, OWNER_START.READY);
    Atomics.notify(cell, 0);
  }

  /** An error escaped the owner: publish it for the harness's teardown, then fault. */
  escaped(error: string): void {
    this.count(OWNER_PROGRESS.ERRORS);
    publishOnce(this.setup.diagnostic, error);
    this.fault();
  }

  /**
   * As the page does on an owner fault: set the fault cell, then wake every waiter. The page
   * cannot do it here, because in the harness it shares the thread a blocking spawn parks.
   */
  fault(): void {
    Atomics.store(new Int32Array(this.setup.fault), 0, 1);
    for (const directory of this.directories) wakeDirectory(directory);
  }
}
