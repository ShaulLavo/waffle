import { type PipeSharedHandle } from "../pipes.js";
import { SharedPipe } from "../pipe/shared-pipe.js";

/**
 * The process owner's view of one root's pipes, keyed by pipe id and fed by the page's
 * canonical attach point. The first registration of an id wins: a guest learns an id only by
 * creating the pipe, which posts its notice before returning the endpoints, or by inheriting
 * it, which needs a registration the owner already holds. Entries outlive the image that
 * created the pipe; they go on the pipe's retire, and on root release, disposal and fault.
 */
/** Entries a directory holds before its first sweep for closed pipes. */
const FIRST_SWEEP = 64;

export class OwnerPipeDirectory {
  private readonly pipes = new Map<string, SharedPipe>();
  /** The size at which the next insert sweeps: twice what the last sweep left, at least 64. */
  private sweepAt = FIRST_SWEEP;

  get size(): number {
    return this.pipes.size;
  }

  /**
   * Record a pipe. Once the directory has doubled since its last sweep, drop every entry whose
   * shared state already reports it closed, so retire forwards still in flight cannot let it
   * accumulate rings, at amortized constant cost. The threshold is a high-water mark: it
   * lowers only at the next sweep, so after a peak of live pipes, closed entries can build up
   * to twice that peak's survivors before they go, however many pipes are live by then.
   */
  register(handle: PipeSharedHandle): void {
    if (typeof handle?.id !== "string" || this.pipes.has(handle.id)) return;
    this.pipes.set(handle.id, new SharedPipe(handle));
    if (this.pipes.size < this.sweepAt) return;
    for (const [id, pipe] of this.pipes) if (pipe.closed) this.pipes.delete(id);
    this.sweepAt = Math.max(FIRST_SWEEP, this.pipes.size * 2);
  }

  retire(id: string): void {
    this.pipes.delete(id);
  }

  lookup(id: string): SharedPipe | undefined {
    return this.pipes.get(id);
  }

  clear(): void {
    this.pipes.clear();
  }
}
