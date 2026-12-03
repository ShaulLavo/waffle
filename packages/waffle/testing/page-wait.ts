import type { JSHandle, Page } from "playwright";

type WaitTarget = Pick<Page, "waitForFunction">;
type WaitOptions = { timeout?: number; polling?: number | "raf" };

/**
 * `never` for a Promise return. Playwright's `waitForFunction` settles a Promise-returning
 * predicate once and never polls it, so async page state goes through `untilObserved` instead.
 */
type NotPromise<R> = R extends PromiseLike<unknown> ? never : R;

/**
 * The only direct `waitForFunction` caller. Playwright polls the predicate in the page until it
 * returns a truthy value; the predicate's type must not return a Promise.
 */
export function waitForPageCondition<R, Arg = undefined>(
  page: WaitTarget,
  predicate: (arg: Arg) => NotPromise<R>,
  arg?: Arg,
  options?: WaitOptions,
): Promise<JSHandle<R>>;
export function waitForPageCondition(
  page: WaitTarget,
  expression: string,
  arg?: undefined,
  options?: WaitOptions,
): Promise<JSHandle<unknown>>;
export function waitForPageCondition(
  page: WaitTarget,
  predicate: string | ((arg: unknown) => unknown),
  arg?: unknown,
  options?: WaitOptions,
): Promise<JSHandle<unknown>> {
  return page.waitForFunction(predicate, arg, options);
}

class Expired extends Error {}

function withinDeadline<T>(sample: Promise<T>, remainingMs: number): Promise<T> {
  // Page teardown settles an abandoned sample; its late result or rejection is not observed.
  void sample.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Expired()), remainingMs);
  });
  return Promise.race([sample, expiry]).finally(() => clearTimeout(timer));
}

/**
 * Polls async page state from the test host until `check` resolves true. Every sample races the
 * one deadline, and a sample that settles at or after the deadline fails instead of passing.
 */
export async function untilObserved(
  check: () => Promise<boolean>,
  label: string,
  capMs = 30_000,
): Promise<void> {
  const deadline = performance.now() + capMs;
  const expired = () => new Error(`${label} not observed within ${capMs} ms`);
  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw expired();
    const observed = await withinDeadline(check(), remaining).catch((error: unknown) => {
      throw error instanceof Expired ? expired() : error;
    });
    if (performance.now() >= deadline) throw expired();
    if (observed) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(16, deadline - performance.now())));
  }
}
