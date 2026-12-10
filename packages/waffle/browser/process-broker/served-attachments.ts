import type { PipeController, PipeEndpointHandle } from "../../proc/pipes.js";
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js";
import type { NoticeWaitsHost } from "./notice-waits.js";
import { ServedCursors } from "./served-cursors.js";
import { ServedPipes } from "./served-pipes.js";

/**
 * What the page serves the fs kernel from images' attachment ports: Worker-created pipes and
 * synthetic-file cursor cells. A kernel request for either can arrive before its notice and waits
 * for it; the attachment joins' dispatches end those waits through `attachPipe` and `noticed`.
 */
export class ServedAttachments {
  readonly pipes: ServedPipes;
  readonly cursors: ServedCursors;

  constructor(
    private readonly broker: Pick<WorkerPipeBroker, "attach" | "sharedHandle" | "rootOf">,
    host: NoticeWaitsHost,
  ) {
    this.pipes = new ServedPipes(broker, host);
    this.cursors = new ServedCursors(host);
  }

  /** The canonical attach of an image's pipe notice under its root; a map waiting on it is served. */
  attachPipe(handle: PipeEndpointHandle, rootPid: number): PipeController {
    const controller = this.broker.attach(handle, rootPid);
    this.pipes.attached(handle.id);
    return controller;
  }

  /** An image of root `rootPid` had a notice dispatched or its join released. */
  noticed(rootPid: number): void {
    this.cursors.noticed(rootPid);
    this.pipes.noticed(rootPid);
  }
}
