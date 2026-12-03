import type { Page } from "playwright";

type WaitTarget = Pick<Page, "waitForFunction">;
type WaitOptions = { timeout?: number; polling?: number | "raf" };

/**
 * The only direct `waitForFunction` caller. Playwright polls the predicate in the page until it
 * returns true. The predicate must return a boolean: Playwright settles a Promise, or any other
 * truthy object, on the first call instead of polling. Async page state goes through
 * `untilObserved`.
 */
export function waitForPageCondition(
  page: WaitTarget,
  predicate: () => boolean,
  arg?: undefined,
  options?: WaitOptions,
): Promise<void>;
export function waitForPageCondition<Arg>(
  page: WaitTarget,
  predicate: (arg: Arg) => boolean,
  arg: Arg,
  options?: WaitOptions,
): Promise<void>;
export async function waitForPageCondition(
  page: WaitTarget,
  predicate: (arg: unknown) => boolean,
  arg?: unknown,
  options?: WaitOptions,
): Promise<void> {
  await page.waitForFunction(predicate, arg, options);
}

class Expired extends Error {}

function withinDeadline<T>(sample: Promise<T>, remainingMs: number): Promise<T> {
  // Page teardown settles an abandoned sample; its late result or rejection is not observed.
  void sample.catch(() => {});
  if (remainingMs <= 0) return Promise.reject(new Expired());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Expired()), remainingMs);
  });
  return Promise.race([sample, expiry]).finally(() => clearTimeout(timer));
}

/**
 * Polls async page state from the test host until `check` resolves true. Each sample races the
 * time left on one deadline, measured after the sample starts, and a sample that settles at or
 * after the deadline fails instead of passing. `now` is injectable for deterministic tests.
 */
export async function untilObserved(
  check: () => Promise<boolean>,
  label: string,
  capMs = 30_000,
  now: () => number = () => performance.now(),
): Promise<void> {
  const deadline = now() + capMs;
  const expired = () => new Error(`${label} not observed within ${capMs} ms`);
  for (;;) {
    if (now() >= deadline) throw expired();
    const sample = check();
    const observed = await withinDeadline(sample, deadline - now()).catch((error: unknown) => {
      throw error instanceof Expired ? expired() : error;
    });
    if (now() >= deadline) throw expired();
    if (observed) return;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, Math.min(16, deadline - now()))),
    );
  }
}
