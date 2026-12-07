import {
  afterNativePromise,
  atomicsNotify,
  atomicsWaitAsync,
  cancelInterval,
  PromiseConstructor,
  scheduleInterval,
} from "../intrinsics.ts";

/**
 * The process owner's backstop for a lost WebKit wake: one host interval shared by every wait
 * that needs one. A native timed `Atomics.waitAsync` costs WebKit a native timer and a host
 * backstop timer on each wake (about 20-40 us a round trip); an untimed wait subscribed to this
 * tick costs neither. The interval runs only while something waits on it: a tick no one asked
 * for since the last one cancels it.
 */
export class WakeTick {
  private readonly listeners = new Set<() => void>();
  private interval: ReturnType<typeof scheduleInterval> | undefined;
  private wanted = false;

  constructor(private readonly ms: number) {}

  /** Subscribe to the next tick, or to `stop`; returns an unsubscribe handle. */
  subscribe(listener: () => void): () => void {
    this.wanted = true;
    this.listeners.add(listener);
    this.interval ??= scheduleInterval(() => this.fire(), this.ms);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Resolves "tick" at the next tick, or at `stop`. */
  next(): Promise<"tick"> {
    const waiter = PromiseConstructor.withResolvers<"tick">();
    this.subscribe(() => waiter.resolve("tick"));
    return waiter.promise;
  }

  stop(): void {
    this.wanted = false;
    this.cancel();
    this.release();
  }

  private fire(): void {
    const active = this.wanted || this.listeners.size > 0;
    this.wanted = false;
    this.release();
    if (!active) this.cancel();
  }

  private release(): void {
    if (this.listeners.size === 0) return;
    const listeners = Array.from(this.listeners);
    this.listeners.clear();
    for (const listener of listeners) listener();
  }

  private cancel(): void {
    if (this.interval !== undefined) cancelInterval(this.interval);
    this.interval = undefined;
  }
}

interface ArmedWait {
  readonly observed: number;
  listener: (() => void) | undefined;
}

/**
 * An untimed native wait for one Int32 word to leave a value. While the word stays at the same
 * value across backstop ticks, every wait shares the one native waiter already armed on it with
 * a single listener slot, so an idle loop never piles up native waiters or promise reactions.
 */
export class SequenceWait {
  private armed: ArmedWait | undefined;

  constructor(
    private readonly array: Int32Array,
    private readonly index: number,
  ) {}

  /**
   * Watch for the word to leave `observed`. Returns `undefined` when it already changed;
   * otherwise registers `onWake` as the sole listener and returns an unsubscribe handle.
   */
  watch(observed: number, onWake: () => void): (() => void) | undefined {
    if (this.armed?.observed === observed) {
      const armed = this.armed;
      armed.listener = onWake;
      return () => {
        if (armed.listener === onWake) armed.listener = undefined;
      };
    }
    this.disarm();
    const wait = atomicsWaitAsync(this.array, this.index, observed);
    if (!wait.async) return undefined;
    const armed: ArmedWait = { observed, listener: onWake };
    this.armed = armed;
    afterNativePromise(
      wait.value,
      () => this.settled(armed),
      () => this.settled(armed),
    );
    return () => {
      if (armed.listener === onWake) armed.listener = undefined;
    };
  }

  /**
   * Disarm any outstanding native `Atomics.waitAsync` waiter by notifying the word without
   * changing its value. Safe with concurrent publishers, which only increment and notify.
   */
  disarm(): void {
    const armed = this.armed;
    if (!armed) return;
    armed.listener = undefined;
    this.armed = undefined;
    atomicsNotify(this.array, this.index);
  }

  private settled(armed: ArmedWait): void {
    if (this.armed === armed) this.armed = undefined;
    const listener = armed.listener;
    armed.listener = undefined;
    listener?.();
  }
}
