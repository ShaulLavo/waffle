/**
 * Hang caps for tests that start a subprocess. A cold Bun or Node start that loads Waffle's
 * source costs about 50 to 400 ms of CPU and waits on nothing, but on a contended CI runner it can
 * wait seconds for a core. Bun's 5 s default test timeout, or a child limit of a few seconds, then
 * acts as a timing assertion. Both caps here only catch hangs: the child limit kills a hung child
 * well inside its test's cap, so the test still reports what the child printed and runs its
 * cleanup.
 */
export const CHILD_LIMIT_MS = 20_000;
/** The default for every test in a file that starts subprocesses; see the module comment. */
export const SUBPROCESS_TEST_MS = 30_000;
