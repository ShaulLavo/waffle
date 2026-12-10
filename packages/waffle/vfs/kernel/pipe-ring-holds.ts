import type { PipeRing } from "../../core/filesystem.js";
import type { PipeDirection } from "../../core/slot-kind.js";

/**
 * A pipe end's ring a lane hands the kernel as it installs the end, and that lane's fs context. The
 * page maps the pipe once a notice from that context's root attached it.
 */
export interface PipeRingBinding {
  readonly ring: PipeRing;
  readonly installer: number;
}

/** A pipe end whose ring the kernel releases: the process's last slot of it is gone. */
export interface PipeEndRetirement {
  readonly ring: PipeRing;
  readonly direction: PipeDirection;
  /** The end's description (`CanonicalOfd.id`). */
  readonly descriptionId: bigint;
  /** The fs context whose lane installed the end. */
  readonly installer: number;
  /** Settles once no operation pins the end, the moment its reference may go (T-I8). */
  readonly unpinned: Promise<void>;
}

/** What a kernel that holds pipe-end rings for its lanes does with them. */
export interface PipeRingHooks {
  /** Whether lanes may hand the kernel their rings: something serves the pipes to the kernel. */
  holdsRings(): boolean;
  /** Release a retired end's ring reference once it is unpinned. */
  retire(retirement: PipeEndRetirement): void;
  /** The kernel no longer holds description `descriptionId`'s ring and never releases it. */
  ended(descriptionId: bigint): void;
}

/** The part of a held description these holds read. */
export interface HeldDescription {
  readonly id: bigint;
  /** Slots of this description in `table`. */
  boundIn(table: object): number;
  /** An operation in flight pins the description. */
  readonly pinned: boolean;
  whenUnpinned(): Promise<void>;
}

interface HeldRing extends PipeRingBinding {
  readonly direction: PipeDirection;
}

/** A ring the kernel told a closing lane to release. */
export interface PipeRingRelease {
  /**
   * The lane never learned of this release or never acted on it: the kernel releases the ring
   * once the end is unpinned, unless the process exited, whose revocation releases it.
   */
  reclaim(): void;
}

interface Verdict {
  readonly held: boolean;
  release: PipeRingRelease | undefined;
}

/**
 * The pipe-end rings one process's descriptor table holds for its lanes. A lane that installs a
 * pipe end names the ring reference it owns; from then on the process's last slot of that end
 * decides when the reference goes, whichever lane closes it. The closing lane releases it itself
 * when it holds it and nothing pins the end; otherwise the kernel releases it after the pins drop.
 * Linux and gVisor tie a pipe's reader and writer counts to the file's references the same way.
 */
export class PipeRingHolds<D extends HeldDescription> {
  private readonly held = new Map<D, HeldRing>();
  private verdict: Verdict | undefined;
  /** The process exited: its pipe ends' revocation releases every ring it held. */
  private exited = false;

  /** `table` is the descriptor table whose slots these holds count. */
  constructor(
    private readonly table: object,
    private readonly hooks: PipeRingHooks,
  ) {}

  /** Whether a new end's ring may be held now. */
  get accepting(): boolean {
    return this.hooks.holdsRings();
  }

  hold(description: D, binding: PipeRingBinding, direction: PipeDirection): void {
    this.held.set(description, { ...binding, direction });
  }

  /** The ring a held description's reads and writes go to, and the context that installed it. */
  ring(description: D): PipeRingBinding | undefined {
    const held = this.held.get(description);
    return held && { ring: held.ring, installer: held.installer };
  }

  /**
   * Run `run`, a request's closes and replacements, for a caller that holds (`held`) the ring of
   * any end it closes; the ring the caller releases now, if any. A `run` that throws after
   * deciding one leaves it to the kernel, since its failed reply carries no verdict.
   */
  releasing(held: boolean, run: () => void): PipeRingRelease | undefined {
    const outer = this.verdict;
    const verdict: Verdict = { held, release: undefined };
    this.verdict = verdict;
    try {
      run();
    } catch (error) {
      verdict.release?.reclaim();
      throw error;
    } finally {
      this.verdict = outer;
    }
    return verdict.release;
  }

  /** One slot of `description` left the table. */
  unbound(description: D): void {
    const ring = this.held.get(description);
    if (ring === undefined || description.boundIn(this.table) > 0) return;
    this.held.delete(description);
    const verdict = this.verdict;
    if (verdict?.held && !verdict.release && !description.pinned) {
      verdict.release = { reclaim: () => this.reclaim(description, ring) };
      this.hooks.ended(description.id);
      return;
    }
    this.retire(description, ring);
  }

  /** The context retired (an exec predecessor): release every held ring once unpinned. */
  retireAll(): void {
    const held = Array.from(this.held);
    this.held.clear();
    for (const [description, ring] of held) this.retire(description, ring);
  }

  /** The process exited: its rings are revoked with it, so none is released here. */
  forget(): void {
    this.exited = true;
    const descriptions = Array.from(this.held.keys());
    this.held.clear();
    for (const description of descriptions) this.hooks.ended(description.id);
  }

  private reclaim(description: HeldDescription, ring: HeldRing): void {
    if (!this.exited) this.retire(description, ring);
  }

  private retire(description: HeldDescription, { ring, direction, installer }: HeldRing): void {
    this.hooks.retire({
      ring,
      direction,
      installer,
      descriptionId: description.id,
      unpinned: description.whenUnpinned(),
    });
  }
}
