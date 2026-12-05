import { SharedPipe, type PipeSharedHandle } from "../pipes.js";

/**
 * The process owner's view of one root's pipes, keyed by pipe id and fed by the page's
 * canonical attach point. The first registration of an id wins: a guest learns an id only by
 * creating the pipe, which posts its notice before returning the endpoints, or by inheriting
 * it, which needs a registration the owner already holds. Entries outlive the image that
 * created the pipe; they go on the pipe's retire, and on root release, disposal and fault.
 */
export class OwnerPipeDirectory {
  private readonly pipes = new Map<string, SharedPipe>();

  get size(): number {
    return this.pipes.size;
  }

  /**
   * Record a pipe, then drop every entry whose shared state already reports it closed, so a
   * retire forward still in flight cannot let the directory accumulate rings.
   */
  register(handle: PipeSharedHandle): void {
    if (typeof handle?.id !== "string" || this.pipes.has(handle.id)) return;
    this.pipes.set(handle.id, new SharedPipe(handle));
    for (const [id, pipe] of this.pipes) if (pipe.closed) this.pipes.delete(id);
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
