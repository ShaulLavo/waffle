import type { VfsIdentity } from "../../vfs/runtime-bridge.js";

type LaneIdentity = Pick<VfsIdentity, "contextKey">;

interface HeldLane {
  readonly identity: LaneIdentity;
  readonly unmapped: boolean;
}

/**
 * A stopped process's lanes, held while its admitted transport still names them. An exited
 * child keeps its transport until it is reaped, as a Unix zombie keeps its slot, and the
 * process service's `transportFor` may still hand that transport, lane included, to an
 * embedder. Its lanes go back only once the transport is gone or names another lane.
 */
export class HeldLanes {
  private readonly held = new Map<number, HeldLane[]>();

  constructor(
    /** The context of the lane `pid`'s admitted transport names, if any. */
    private readonly named: (pid: number) => number | undefined,
    private readonly release: (identity: LaneIdentity, unmapped: boolean) => void,
  ) {}

  /** True while `pid`'s admitted transport names `identity`'s lane. */
  serves(pid: number, identity: LaneIdentity): boolean {
    return this.named(pid) === identity.contextKey;
  }

  /** Every Worker that held the lanes stopped: return them now, or once the transport goes. */
  stopped(pid: number, identity: LaneIdentity, unmapped: boolean): void {
    if (!this.serves(pid, identity)) {
      this.release(identity, unmapped);
      return;
    }
    const held = this.held.get(pid) ?? [];
    held.push({ identity, unmapped });
    this.held.set(pid, held);
  }

  /** `pid`'s transport was replaced or dropped: return every held lane it no longer names. */
  transportChanged(pid: number): void {
    const held = this.held.get(pid);
    if (!held) return;
    const named = this.named(pid);
    const kept = held.filter((lane) => lane.identity.contextKey === named);
    if (kept.length) this.held.set(pid, kept);
    else this.held.delete(pid);
    for (const lane of held) {
      if (lane.identity.contextKey !== named) this.release(lane.identity, lane.unmapped);
    }
  }
}
