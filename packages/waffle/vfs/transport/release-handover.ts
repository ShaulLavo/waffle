import type { EndpointRelease } from "../kernel/endpoint-holds.js";
import { ReplyFlagBit, WORD_REPLY_FLAGS } from "./lane-layout.js";

/** Ring releases a reply handed a lane, with the reply flags that carried them. */
interface HandedOver {
  /** The control words of the attachment the reply published on. */
  readonly ctrl: Int32Array;
  readonly releases: readonly EndpointRelease[];
  readonly replyFlags: number;
}

/**
 * The ring releases each lane's last reply handed it (`ReplyFlagBit.RELEASE_HERE`), until the
 * lane's next request shows it collected them. A lane that goes away first, or declines them,
 * leaves them to the kernel: one compare-and-swap on the reply flags decides between the kernel
 * and the lane's claim.
 */
export class ReleaseHandover {
  private readonly lanes = new Map<number, HandedOver>();

  /** A reply about to publish on `laneId`'s attachment `ctrl` hands it `releases`. */
  handOver(
    laneId: number,
    ctrl: Int32Array,
    releases: readonly EndpointRelease[],
    replyFlags: number,
  ): void {
    if (releases.length > 0) this.lanes.set(laneId, { ctrl, releases, replyFlags });
  }

  /** The reply never published: the kernel releases what it would have handed over. */
  undelivered(laneId: number): void {
    const handed = this.lanes.get(laneId);
    this.lanes.delete(laneId);
    for (const release of handed?.releases ?? []) release.reclaim();
  }

  /**
   * The lane is done with its last reply: its attachment is going away (by detach or by a
   * re-attach that replaces it), or it published another request. Take back any release it did
   * not claim, as a lane whose image was stopping declines them (`enterClaimedReleases`). A
   * stopping Worker sends no further request, so its declined releases come back here only at
   * revocation (a detach) or at the re-attach of an exec successor; never count on the next
   * request.
   */
  reclaim(laneId: number): void {
    const handed = this.lanes.get(laneId);
    if (!handed) return;
    this.lanes.delete(laneId);
    const unclaimed = handed.replyFlags & ~ReplyFlagBit.RELEASE_HERE;
    const flags = Atomics.compareExchange(
      handed.ctrl,
      WORD_REPLY_FLAGS,
      handed.replyFlags,
      unclaimed,
    );
    if (flags !== handed.replyFlags) return;
    for (const release of handed.releases) release.reclaim();
  }
}
