// Which row owns a resource. A row's body runs inside its owner scope, so every server, target,
// socket, child process and cleanup it creates is recorded against that row, wherever in the
// helpers it is created. Teardown takes only its own row's resources. Code of a row that keeps
// running after the row ended creates nothing that outlives it: creators refuse before allocating
// (`refuseLate`), anything allocated anyway is destroyed at once, the arrival is reported to the
// row that made it (support/rows.ts decides what that costs), and the creating call throws.
import { AsyncLocalStorage } from "node:async_hooks";

export interface Owner {
  readonly id: string;
  /** Set when the row's teardown starts. */
  closed: boolean;
  /** Called for each resource created after `closed`. */
  late(what: string): void;
}

const scope = new AsyncLocalStorage<Owner>();

/** Runs `body` with `owner` as the owner of everything it creates. */
export function runOwned<T>(owner: Owner, body: () => T): T {
  return scope.run(owner, body);
}

export function currentOwner(): Owner | undefined {
  return scope.getStore();
}

/** Throws, reporting to the owner, when the current row has ended. Call before allocating. */
export function refuseLate(kind: string): void {
  const owner = currentOwner();
  if (!owner?.closed) return;
  owner.late(`${kind} created after the row ended`);
  throw new Error(`row ${owner.id}: ${kind} created after the row ended`);
}

const aborts = new Set<() => unknown>();

/** Registers run-wide cleanup (a shared browser) for when the run aborts. */
export function onAbort(cleanup: () => unknown): void {
  aborts.add(cleanup);
}

/** Run-wide cleanup registered with `onAbort`. */
export function abortCleanups(): (() => unknown)[] {
  return Array.from(aborts);
}

/** A set of live resources, each recorded with the row that created it (none outside rows). */
export class Tracked<T> {
  readonly #entries = new Map<T, Owner | undefined>();
  readonly #kind: string;
  readonly #destroy: (value: T) => unknown;

  constructor(kind: string, destroy: (value: T) => unknown) {
    this.#kind = kind;
    this.#destroy = destroy;
  }

  add(value: T): void {
    const owner = currentOwner();
    if (!owner?.closed) {
      this.#entries.set(value, owner);
      return;
    }
    owner.late(`${this.#kind} created after the row ended`);
    void Promise.resolve()
      .then(() => this.#destroy(value))
      .catch(() => {});
    throw new Error(`row ${owner.id}: ${this.#kind} created after the row ended`);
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
