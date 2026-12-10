// Which row owns a resource. A row's body runs inside its owner scope, so every server, target,
// socket, child process and cleanup it creates is recorded against that row, wherever in the
// helpers it is created. Teardown takes only its own row's resources. Code of a row that keeps
// running after the row ended is an anomaly: creators refuse before allocating (`refuseLate`) and
// report it to the row's owner, which ends the process (support/rows.ts `fatal`). Whatever exists
// then dies with the process group (conformance/run.ts).
import { AsyncLocalStorage } from "node:async_hooks";

export interface Owner {
  readonly id: string;
  /** Set when the row's teardown starts. */
  closed: boolean;
  /** Called for each resource created after `closed`. Ends the process. */
  late(what: string): never;
}

const scope = new AsyncLocalStorage<Owner>();

/** Runs `body` with `owner` as the owner of everything it creates. */
export function runOwned<T>(owner: Owner, body: () => T): T {
  return scope.run(owner, body);
}

export function currentOwner(): Owner | undefined {
  return scope.getStore();
}

/** Ends the process, reporting to the owner, when the current row has ended. Call before allocating. */
export function refuseLate(kind: string): void {
  const owner = currentOwner();
  if (owner?.closed) owner.late(`${kind} created after the row ended`);
}

/** A named harness await that has not settled yet. */
interface Wait {
  readonly label: string;
  readonly since: number;
  readonly detail: (() => string) | undefined;
}

const waits = new WeakMap<Owner, Set<Wait>>();

/**
 * Runs `work` as a named wait of the current row. While it is unsettled, `pendingWaits` lists it,
 * with `detail` (what the awaited process reported so far) when given, so a row stopped by its
 * hang cap names the await it was blocked on.
 */
export async function waitFor<T>(
  label: string,
  work: () => Promise<T>,
  detail?: () => string,
): Promise<T> {
  const owner = currentOwner();
  if (!owner) return work();
  let rowWaits = waits.get(owner);
  if (!rowWaits) waits.set(owner, (rowWaits = new Set()));
  const wait: Wait = { label, since: performance.now(), detail };
  rowWaits.add(wait);
  try {
    return await work();
  } finally {
    rowWaits.delete(wait);
  }
}

/** `owner`'s unsettled named waits, oldest first, each with how long it has waited. */
export function pendingWaits(owner: Owner): string[] {
  const now = performance.now();
  return Array.from(waits.get(owner) ?? [], (wait) => {
    const waited = `${wait.label} (${Math.round(now - wait.since)} ms)`;
    return wait.detail ? `${waited}, ${wait.detail()}` : waited;
  });
}

/** A set of live resources, each recorded with the row that created it (none outside rows). */
export class Tracked<T> {
  readonly #entries = new Map<T, Owner | undefined>();
  readonly #kind: string;

  constructor(kind: string) {
    this.#kind = kind;
  }

  add(value: T): void {
    const owner = currentOwner();
    if (owner?.closed) owner.late(`${this.#kind} created after the row ended`);
    this.#entries.set(value, owner);
  }

  delete(value: T): void {
    this.#entries.delete(value);
  }

  /** Removes and returns the entries `owner` created; every entry when `owner` is undefined. */
  take(owner: Owner | undefined): T[] {
    const taken = Array.from(this.#entries).filter(([, by]) => !owner || by === owner);
    for (const [value] of taken) this.#entries.delete(value);
    return taken.map(([value]) => value);
  }

  get size(): number {
    return this.#entries.size;
  }
}
