import { onTestFinished } from "bun:test";
import { closeSync, existsSync, openSync } from "node:fs";

interface StalledChild {
  readonly exited: Promise<number>;
  kill(signal?: NodeJS.Signals): void;
}

/**
 * Owns the control-process stalls of one serial test. The control reads a pipe private to its
 * stall until end of file, and the test holds the only write end (close-on-exec, so no child
 * inherits it); if the test process dies, the kernel closes it.
 *
 * When the test ends, timed out included, `finish` closes the writer, refuses any later stall,
 * and waits for every spawned process tree to exit, so the next test never starts beside one.
 */
export class StallSession {
  private finished = false;

  get ended(): boolean {
    return this.finished;
  }
  private writer: number | undefined;
  private readonly children: StalledChild[] = [];

  constructor(private readonly capMs: number) {}

  /** Throws once the test has ended, so a timed-out body never starts another control. */
  check(): void {
    if (this.finished) throw new Error("Stalled test already ended");
  }

  /** Makes the stall pipe beside `resultPath` and returns the control's environment. */
  open(resultPath: string): Record<string, string> {
    this.check();
    const pipe = `${resultPath}.stall-pipe`;
    const made = Bun.spawnSync(["mkfifo", pipe]);
    if (!made.success) throw new Error(`mkfifo failed: ${made.stderr.toString()}`);
    // Opening read-write never blocks; this descriptor is the pipe's only writer.
    this.writer = openSync(pipe, "r+");
    return { BROWSER_CONTROLS_STALL_FIFO: pipe };
  }

  /** Registers the stalled process tree's root, spawned right after `open`, for `finish`. */
  track(child: StalledChild): void {
    this.children.push(child);
  }

  release(): void {
    if (this.writer === undefined) return;
    closeSync(this.writer);
    this.writer = undefined;
  }

  /** Holds the stall until `ms` after the checkpoint, or until the stalled process tree exits. */
  async hold(resultPath: string, ms: number, exited: Promise<unknown>): Promise<void> {
    let gone = false;
    const exit = exited.then(
      () => {
        gone = true;
      },
      () => {
        gone = true;
      },
    );
    try {
      const stop = () => gone || this.writer === undefined;
      if (await reachedCheckpoint(resultPath, stop, this.capMs))
        await Promise.race([Bun.sleep(ms), exit]);
    } finally {
      this.release();
    }
  }

  async finish(): Promise<void> {
    this.finished = true;
    this.release();
    await Promise.all(this.children.map((child) => reap(child, this.capMs)));
  }
}

/** Waits for the control's checkpoint marker; false once `stop` says it can no longer come. */
async function reachedCheckpoint(
  resultPath: string,
  stop: () => boolean,
  capMs: number,
): Promise<boolean> {
  const marker = `${resultPath}.controls.json.stalled-pid`;
  const start = performance.now();
  while (!existsSync(marker)) {
    if (stop()) return false;
    if (performance.now() - start > capMs) throw new Error("Control process never stalled");
    await Bun.sleep(5);
  }
  return true;
}

/** A hang cap, not a speed check: a released tree exits promptly; one that doesn't is killed. */
async function reap(child: StalledChild, capMs: number): Promise<void> {
  const exited = await Promise.race([
    child.exited.then(() => true),
    Bun.sleep(capMs).then(() => false),
  ]);
  if (exited) return;
  child.kill("SIGKILL");
  await child.exited;
}

/**
 * A serial test body that may stall controls. Its teardown is registered before the body's first
 * `await`, so it always belongs to this test. Bun runs it when the test ends, timed out included,
 * and waits for it before the next test. A body that fails after its test ended (Bun timed
 * it out) has already been reported, so its late rejection is dropped, not raised between tests.
 */
export function stalledTest(
  capMs: number,
  body: (session: StallSession) => Promise<void>,
): () => Promise<void> {
  return () => {
    const session = new StallSession(capMs);
    onTestFinished(() => session.finish());
    return body(session).catch((error: unknown) => {
      if (!session.ended) throw error;
    });
  };
}
