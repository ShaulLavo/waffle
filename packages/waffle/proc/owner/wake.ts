import {
  atomicsWaitAsync,
  cancelInterval,
  PromiseConstructor,
  scheduleInterval,
} from "../intrinsics.ts";

/**
 * The process owner's backstop for a lost WebKit wake: one host interval shared by every wait
 * that needs one. A native timed `Atomics.waitAsync` costs WebKit a native timer and a host
 * backstop timer on each wake (about 20-40 us a round trip); an untimed wait raced with this
 * tick costs neither. The interval runs only while something waits on it: a tick no one asked
 * for since the last one cancels it.
 */
export class WakeTick {
  private current: ReturnType<typeof PromiseConstructor.withResolvers<"tick">> | undefined;
  private interval: ReturnType<typeof scheduleInterval> | undefined;
  private wanted = false;

  constructor(private readonly ms: number) {}

  /** Resolves "tick" at the next tick, or at `stop`. */
  next(): Promise<"tick"> {
    this.wanted = true;
    this.current ??= PromiseConstructor.withResolvers<"tick">();
    this.interval ??= scheduleInterval(() => this.fire(), this.ms);
    return this.current.promise;
  }

  stop(): void {
    this.cancel();
    this.release();
  }

  private fire(): void {
    this.release();
    if (this.wanted) {
      this.wanted = false;
      return;
    }
    this.cancel();
  }

  private release(): void {
    const current = this.current;
    this.current = undefined;
    current?.resolve("tick");
  }

  private cancel(): void {
    if (this.interval !== undefined) cancelInterval(this.interval);
    this.interval = undefined;
  }
}

/**
 * An untimed native wait for one Int32 word to leave a value. While the word stays at the same
 * value across backstop ticks, every wait shares the one native waiter already armed on it, so
 * an idle loop never piles up waiters on the word.
 */
export class SequenceWait {
  private armed: { readonly observed: number; readonly settled: Promise<unknown> } | undefined;

  constructor(
    private readonly array: Int32Array,
    private readonly index: number,
  ) {}

  /** Settles once the word moved past `observed`, or at once when it already has. */
  until(observed: number): Promise<unknown> {
    if (this.armed?.observed === observed) return this.armed.settled;
    const wait = atomicsWaitAsync(this.array, this.index, observed);
    if (!wait.async) {
      this.armed = undefined;
      return PromiseConstructor.resolve(wait.value);
    }
    const settled = wait.value.then((value) => {
      if (this.armed?.settled === settled) this.armed = undefined;
      return value;
    });
    this.armed = { observed, settled };
    return settled;
  }
}
