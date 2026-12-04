import { wakeDirectory } from "../proc/directory.js";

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
});
const PROGRESS_BYTES = 16;
const RECORD_BYTES = 1024;
/**
 * The hang cap: an unchanged PENDING or CLAIMED lane state this long counts as a hang. A guard
 * against waiting forever, not a timing assertion: a spawn takes milliseconds even on CI.
 */
export const OWNER_HANG_MS = 60_000;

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
  readonly probe: MessagePort;
}

/** One watchdog thread per test file, shared by its harnesses; it never keeps the file alive. */
let watchdog: Worker | undefined;
let nextWatch = 1;

export interface OwnerWatch {
  /** What the owner thread receives first. */
  readonly setup: OwnerWatchSetup;
  lane(lane: SharedArrayBuffer, directory: SharedArrayBuffer, label: string): void;
  /** The watchdog's record once it declared a hang. */
  record(): string | undefined;
  close(): void;
}

export function watchOwner(fault: SharedArrayBuffer, deadline = OWNER_HANG_MS): OwnerWatch {
  watchdog ??= startWatchdog();
  const worker = watchdog;
  const id = nextWatch++;
  const progress = new SharedArrayBuffer(PROGRESS_BYTES);
  const record = new SharedArrayBuffer(RECORD_BYTES);
  const { port1, port2 } = new MessageChannel();
  const watch: OwnerWatchMessage = {
    type: "watch",
    id,
    deadline,
    fault,
    progress,
    record,
    probe: port1,
  };
  worker.postMessage(watch, [port1]);
  return {
    setup: { type: "watch", fault, progress, probe: port2 },
    lane(lane, directory, label) {
      worker.postMessage({ type: "lane", id, lane, directory, label } satisfies OwnerWatchMessage);
    },
    record() {
      const length = Atomics.load(new Int32Array(record, 0, 1), 0);
      if (!length) return undefined;
      return new TextDecoder().decode(new Uint8Array(record, 4, length).slice());
    },
    close() {
      worker.postMessage({ type: "unwatch", id } satisfies OwnerWatchMessage);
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

  constructor(private readonly setup: OwnerWatchSetup) {
    this.cells = new Int32Array(setup.progress);
    setup.probe.onmessage = () => {
      Atomics.add(this.cells, OWNER_PROGRESS.PROBES, 1);
      setup.probe.postMessage("alive");
    };
  }

  count(cell: number): void {
    Atomics.add(this.cells, cell, 1);
  }

  /** Directories whose waiters must see a fault. */
  directory(directory: SharedArrayBuffer): void {
    this.directories.add(directory);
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
