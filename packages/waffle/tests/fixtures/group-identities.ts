import {
  GroupIdentity,
  IdentityCounter,
  type IdentitySource,
  type MemoryGroupProbes,
} from "../../group/state.js";

/** Delegates to a real counter that a test can restart at any value. */
class MovableCounter implements IdentitySource {
  current = new IdentityCounter();
  get exhausted(): boolean {
    return this.current.exhausted;
  }
  take(): number {
    return this.current.take();
  }
}

/**
 * Identity probes whose counters a test moves close to the u32 boundary without minting billions
 * of ids. Pass `probes` to `new MemoryGroups(options, memories, sizing, probes)`.
 */
export class MovableIdentities {
  private readonly minted = new Map<GroupIdentity, MovableCounter[]>();
  private dispatchObserver: MemoryGroupProbes["dispatched"] = () => {};
  readonly probes: MemoryGroupProbes = {
    identities: (identity) => {
      const counter = new MovableCounter();
      const list = this.minted.get(identity) ?? [];
      list.push(counter);
      this.minted.set(identity, list);
      return counter;
    },
    dispatched: (op) => this.dispatchObserver(op),
  };

  /** Restart the only minted source of `identity` so its next id is `next`. */
  move(identity: GroupIdentity, next: number): void {
    const list = this.minted.get(identity) ?? [];
    if (list.length !== 1) throw new Error(`expected one ${identity} source, found ${list.length}`);
    list[0]!.current = new IdentityCounter(next);
  }

  /** Observe each port request between its commit and its reply. */
  observeDispatch(observer: MemoryGroupProbes["dispatched"]): void {
    this.dispatchObserver = observer;
  }
}
