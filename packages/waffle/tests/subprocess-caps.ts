/**
 * Hang caps for tests that start a subprocess, or a Worker that loads Waffle's source. A cold Bun or
 * Node start that loads that source costs about 50 to 400 ms of CPU and waits on nothing, but on a
 * contended CI runner it can wait seconds for a core. Bun's 5 s default test timeout, or a child limit of a few seconds, then
 * acts as a timing assertion. These caps only catch hangs, and a test's cap covers every child it
 * runs: a hung child always hits its own limit first, so the test still reports what the child
 * printed and runs its cleanup. A real hang takes longer to show, up to the test's cap.
 */
export const CHILD_LIMIT_MS = 20_000;
/** A test's time around its children: reading their output, its assertions and its cleanup. */
const TEARDOWN_MS = 10_000;

/**
 * The cap for a test that runs `children` subprocesses one after another, each under `limitMs`.
 * Children it runs at the same time count once.
 */
export function testCap(children = 1, limitMs = CHILD_LIMIT_MS): number {
  return children * limitMs + TEARDOWN_MS;
}

/** The default for every test in a file that starts subprocesses: one child at a time. */
export const SUBPROCESS_TEST_MS = testCap();

/** The cap for building the relay server once per test file; a cold release build takes minutes. */
export const RELAY_BUILD_MS = 600_000;
