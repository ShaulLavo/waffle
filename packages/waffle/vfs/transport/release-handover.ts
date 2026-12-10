import type { PipeRingRelease } from "../kernel/pipe-ring-holds.js";
import { ReplyFlagBit, WORD_REPLY_FLAGS } from "./lane-layout.js";

/** Ring releases a reply handed a lane, with the reply flags that carried them. */
interface HandedOver {
  readonly releases: readonly PipeRingRelease[];
  readonly replyFlags: number;
}

/**
 * The ring releases each lane's last reply handed it (`ReplyFlagBit.RELEASE_HERE`), until the
 * lane's next request shows it collected them. A lane that goes away first leaves them to the
 * kernel: one compare-and-swap on the reply flags decides between the kernel and the lane's claim.
 */
export class ReleaseHandover {
  private readonly lanes = new Map<number, HandedOver>();

  /** A reply about to publish on `laneId` hands it `releases`. */
  handOver(laneId: number, releases: readonly PipeRingRelease[], replyFlags: number): void {
    if (releases.length > 0) this.lanes.set(laneId, { releases, replyFlags });
  }

  /** The lane published another request, so it released what its last reply handed it. */
  collected(laneId: number): void {
    this.lanes.delete(laneId);
  }

  /** The reply never published: the kernel releases what it would have handed over. */
  undelivered(laneId: number): void {
    const handed = this.lanes.get(laneId);
    this.lanes.delete(laneId);
    for (const release of handed?.releases ?? []) release.reclaim();
  }

  /** The lane is going away: take back any release it did not claim from its reply. */
  reclaim(laneId: number, ctrl: Int32Array): void {
    const handed = this.lanes.get(laneId);
    if (!handed) return;
    this.lanes.delete(laneId);
    const unclaimed = handed.replyFlags & ~ReplyFlagBit.RELEASE_HERE;
    const flags = Atomics.compareExchange(ctrl, WORD_REPLY_FLAGS, handed.replyFlags, unclaimed);
    if (flags !== handed.replyFlags) return;
    for (const release of handed.releases) release.reclaim();
  }
}
