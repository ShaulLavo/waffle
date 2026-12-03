// Which row owns a resource. A row's body runs inside its owner scope, so every server, target,
// socket, child process and cleanup it creates is recorded against that row, wherever in the
// helpers it is created. Teardown takes only its own row's resources. A body that keeps running
// after its row ended (it timed out) creates nothing that outlives it: the resource is destroyed at
// once, the late creation is reported against the row that made it, and the creating call throws.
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
