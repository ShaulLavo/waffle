import type { PipeSharedHandle } from "../../proc/pipes.js";
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js";
import { NoticeWaits, type NoticeWaitsHost } from "./notice-waits.js";

export interface ServedPipesHost extends NoticeWaitsHost {
  /** The root of the live process with fs context `context`; `undefined` once it is gone. */
  rootOf(context: number): number | undefined;
}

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
    private readonly host: ServedPipesHost,
  ) {
    this.#notices = new NoticeWaits(host);
  }

  /** Pipe `pipeId`'s shared state, once a lane of fs context `installer` installed an end of it. */
  async sharedHandle(pipeId: string, installer: number): Promise<PipeSharedHandle | undefined> {
    const served = this.pipes.sharedHandle(pipeId);
    if (served) return served;
    await this.#notices.until(pipeId, this.host.rootOf(installer));
    return this.pipes.sharedHandle(pipeId);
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
