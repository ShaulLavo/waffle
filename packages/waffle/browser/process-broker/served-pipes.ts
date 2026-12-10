import type { PipeSharedHandle } from "../../proc/pipes.js";
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js";
import { NoticeWaits, type NoticeWaitsHost } from "./notice-waits.js";

/**
 * The page's pipes, served to the fs kernel by id. A Worker-created pipe reaches the page as a
 * notice on its image's attachment port, while the lane that created it hands the kernel the ring
 * of an end it installs on another channel, so the kernel's map can arrive before the pipe does and
 * waits for its notice (`NoticeWaits`). A pipe whose notice can no longer arrive, or that every
 * reference closed, is answered `undefined`.
 */
export class ServedPipes {
  readonly #notices: NoticeWaits;

  constructor(
    private readonly pipes: Pick<WorkerPipeBroker, "sharedHandle" | "rootOf">,
    private readonly host: NoticeWaitsHost,
  ) {
    this.#notices = new NoticeWaits(host);
  }

  /**
   * Pipe `pipeId`'s shared state, once a lane of fs context `installer` installed an end of it.
   * `undefined` when the notice can no longer arrive, when every reference closed, or when the
   * pipe was attached for another root than the installer's.
   */
  async sharedHandle(pipeId: string, installer: number): Promise<PipeSharedHandle | undefined> {
    const rootPid = this.host.rootOf(installer);
    if (!this.pipes.sharedHandle(pipeId)) await this.#notices.until(pipeId, rootPid);
    if (this.#foreign(pipeId, rootPid)) return undefined;
    return this.pipes.sharedHandle(pipeId);
  }

  /**
   * Whether the pipe was attached for another root than `rootPid`. The check covers each map the
   * kernel asks for, not each description: descriptions that name a pipe the kernel already maps
   * share that mapping. A pipe attached with no root, such as one a refused descriptor's cleanup
   * attached, belongs to none, and a gone installer's root is unknown.
   */
  #foreign(pipeId: string, rootPid: number | undefined): boolean {
    const attached = this.pipes.rootOf(pipeId);
    return rootPid !== undefined && attached !== undefined && attached !== rootPid;
  }

  /** The root pipe `pipeId` was attached for, if any. */
  rootOf(pipeId: string): number | undefined {
    return this.pipes.rootOf(pipeId);
  }

  /** Pipe `pipeId`'s notice was attached. */
  attached(pipeId: string): void {
    this.#notices.arrived(pipeId);
  }

  /** An image of root `rootPid` had a notice dispatched or its join released. */
  noticed(rootPid: number): void {
    this.#notices.noticed(rootPid);
  }
}
