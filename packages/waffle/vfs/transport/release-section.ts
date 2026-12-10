import { enterClaimedReleases, leaveClaimedReleases } from "../../core/control/bootstrap-claim.js";
import { Int32ArrayConstructor, atomicsCompareExchange } from "../../proc/intrinsics/core.js";
import { ReplyFlagBit, WORD_REPLY_FLAGS } from "./lane-layout.js";

/**
 * A lane's release section: from claiming the ring and terminal releases a reply hands it
 * (`ReplyFlagBit.RELEASE_HERE`) until they have run. The image's bootstrap claim word
 * (`core/control/bootstrap-claim`) marks it, so a stop of the image waits it out before it ends
 * the Worker, and a lane whose image is already stopping leaves the releases to the kernel.
 */
export class LaneReleaseSection {
  readonly #claim: Int32Array | undefined;
  readonly #onClaimed: (() => void) | undefined;
  /** The lane claimed its last reply's releases and they have not all run yet. */
  #open = false;

  /** `onClaimed` runs once the lane claimed releases, before they run (a test seam). */
  constructor(bootstrapClaim: SharedArrayBuffer | undefined, onClaimed?: () => void) {
    this.#claim = bootstrapClaim && new Int32ArrayConstructor(bootstrapClaim);
    this.#onClaimed = onClaimed;
  }

  /**
   * Take the releases `replyFlags`, read from `ctrl`, hands the lane: the flags the lane acts on.
   * A kernel retiring the lane before it collects the reply clears the bit itself and makes the
   * releases instead; one compare-and-swap on the word decides which side does.
   */
  claim(ctrl: Int32Array, replyFlags: number): number {
    if ((replyFlags & ReplyFlagBit.RELEASE_HERE) === 0) return replyFlags;
    const unclaimed = replyFlags & ~ReplyFlagBit.RELEASE_HERE;
    if (!enterClaimedReleases(this.#claim)) return unclaimed;
    if (atomicsCompareExchange(ctrl, WORD_REPLY_FLAGS, replyFlags, unclaimed) !== replyFlags) {
      leaveClaimedReleases(this.#claim);
      return unclaimed;
    }
    this.#open = true;
    this.#onClaimed?.();
    return replyFlags;
  }

  /** The claimed releases have run, or never will: leave the section. */
  end(): void {
    if (!this.#open) return;
    this.#open = false;
    leaveClaimedReleases(this.#claim);
  }
}
