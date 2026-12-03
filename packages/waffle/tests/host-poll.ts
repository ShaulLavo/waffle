/**
 * Polls from the test host until `check` resolves true. Each check is one awaited page
 * evaluation, so async page state such as `navigator.locks.query()` is read on every poll.
 * Playwright's `waitForFunction` cannot do this: it settles an async predicate once and
 * stops on the Promise, whatever it resolves to.
 */
export async function untilObserved(
  check: () => Promise<boolean>,
  label: string,
  capMs = 30_000,
): Promise<void> {
  const deadline = performance.now() + capMs;
  while (!(await check())) {
    if (performance.now() >= deadline) throw new Error(`${label} not observed within ${capMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 16));
  }
}
