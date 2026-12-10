import type { ThreadLaunchPayload } from "../../../proc/owner/thread-spawns.ts";

/** Worker-count policy: secondary thread images the page runs at once, across every process. */
export const MAX_RUNTIME_THREADS = 8;

/** A thread image the page built but has not yet bound to its owner reservation. */
export interface BuiltThreadImage {
  readonly key: number;
  /**
   * Bind the owner reservation (`ADMIT_THREAD` with the payload's ticket) and post the Worker its
   * start. From here the image is the owner's: a failure stops it, and its retirement answers the
   * spawn. Throws when the image cannot be admitted; nothing is bound then.
   */
  admit(): void;
  /** Ends an image that was never admitted: no Worker runs guest code and its charges return. */
  abort(): void;
  /** True once the image reports its start section ran; false when it stops first. */
  readonly started: Promise<boolean>;
  /** The image's stop witness. */
  readonly stopped: Promise<void>;
}

/**
 * How the page builds a thread image. `ProcessImages` supplies the production steps through its
 * one image launcher (`launchOwnedWorker` and the same Worker entry), never a second launch path.
 */
export interface ThreadImageSteps {
  /**
   * Attach the image's park lane, wait cells, sockets, filesystem sibling lane and owner request
   * area, ticket the shared memory alias, and construct its Worker through the image launcher.
   * Binds nothing.
   */
  build(payload: ThreadLaunchPayload): Promise<BuiltThreadImage>;
}

/** The owner messages a thread launch answers with. */
export interface ThreadSpawnReplies {
  threadReady(key: number): void;
  threadFailed(ticket: number): void;
  report(error: unknown): void;
}

/**
 * The page side of `thread-spawn`. Every reservation the owner hands over is either bound to an
 * image or reported failed, so the owner never holds a thread id nothing will run. The runtime
 * cap counts an image from its launch until its stop witness.
 */
export class ProcessThreadImages {
  #running = 0;

  constructor(
    private readonly steps: ThreadImageSteps,
    private readonly replies: ThreadSpawnReplies,
  ) {}

  /** Threads counted against the runtime cap. */
  get running(): number {
    return this.#running;
  }

  launch(payload: ThreadLaunchPayload): void {
    if (this.#running >= MAX_RUNTIME_THREADS) {
      this.replies.threadFailed(payload.ticket);
      return;
    }
    this.#running++;
    void this.#launch(payload);
  }

  async #launch(payload: ThreadLaunchPayload): Promise<void> {
    const image = await this.#admitted(payload);
    if (!image) {
      this.#running--;
      return;
    }
    const release = () => void this.#running--;
    void image.stopped.then(release, release);
    if (await image.started.catch(() => false)) this.replies.threadReady(image.key);
  }

  /** The admitted image, or undefined once the spawn was reported failed. */
  async #admitted(payload: ThreadLaunchPayload): Promise<BuiltThreadImage | undefined> {
    let image: BuiltThreadImage | undefined;
    try {
      image = await this.steps.build(payload);
      image.admit();
      return image;
    } catch (error) {
      this.replies.threadFailed(payload.ticket);
      this.replies.report(error);
      if (image) this.#abort(image);
      return undefined;
    }
  }

  #abort(image: BuiltThreadImage): void {
    try {
      image.abort();
    } catch (error) {
      this.replies.report(error);
    }
  }
}
