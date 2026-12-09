import type { WorkerMemoryObservation } from "./contracts.js";

/**
 * Stopped Workers whose exit proof has not arrived. The shared-memory ledger keeps a Worker's
 * reservations until that proof, so its observation must outlive the live process table.
 */
export class UnprovenWorkers<Row> {
  readonly #rows = new Map<number, Row>();

  retain(pid: number, row: Row, proven: Promise<void>): void {
    this.#rows.set(pid, row);
    void proven.finally(() => {
      if (this.#rows.get(pid) === row) this.#rows.delete(pid);
    });
  }

  /** The live rows, plus any unproven row whose process is no longer live. */
  with(live: ReadonlyMap<number, Row>): ReadonlyMap<number, Row> {
    const rows = new Map(this.#rows);
    for (const [pid, row] of live) rows.set(pid, row);
    return rows;
  }
}

/** A fresh, authority-free sample of each row's attribution and latest memory size. */
export function observeWorkerMemory(
  rows: Iterable<{
    readonly memory: BigInt64Array;
    readonly identity: Omit<WorkerMemoryObservation, "bytes">;
  }>,
): readonly WorkerMemoryObservation[] {
  return Array.from(rows, (row) => {
    const bytes = Atomics.load(row.memory, 0);
    return { ...row.identity, bytes: bytes < 0n ? null : Number(bytes) };
  });
}
