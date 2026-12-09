import type { WorkerMemoryObservation } from "./contracts.js";

/** What one observation reads: a launch's own sample cell and the attribution captured with it. */
export interface WorkerSample {
  readonly memory: BigInt64Array;
  readonly identity: Omit<WorkerMemoryObservation, "bytes">;
}

/**
 * Samples of stopped Workers whose exit proof is still pending. The shared-memory ledger holds a
 * Worker's reservations until that proof settles its ticket, so the observation stays until the
 * same settlement. Each launch is its own entry (an exec successor reuses the PID), and an entry
 * holds only the sample and identity, never the stopped image.
 */
export class UnprovenWorkers {
  readonly #pending = new Set<WorkerSample>();

  retain(worker: WorkerSample, settled: Promise<void>): void {
    const pending: WorkerSample = { memory: worker.memory, identity: worker.identity };
    this.#pending.add(pending);
    void settled.finally(() => this.#pending.delete(pending));
  }

  /** Broker disposal: nothing outlives it, whether or not the proof ever arrived. */
  clear(): void {
    this.#pending.clear();
  }

  /** The live Workers' samples, then each pending one that is not already live. */
  observe(live: Iterable<WorkerSample>): readonly WorkerMemoryObservation[] {
    const rows = Array.from(live);
    if (this.#pending.size) {
      const cells = new Set(rows.map((row) => row.memory));
      for (const worker of this.#pending) if (!cells.has(worker.memory)) rows.push(worker);
    }
    return rows.map((row) => {
      const bytes = Atomics.load(row.memory, 0);
      return { ...row.identity, bytes: bytes < 0n ? null : Number(bytes) };
    });
  }
}
