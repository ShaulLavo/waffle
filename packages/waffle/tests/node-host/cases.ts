/**
 * The Node host conformance cases, in run order. `tests/node-host/conformance.ts` fails unless
 * the Node run reports exactly these, and `tooling/ci-paths.test.ts` pins the list.
 */
export const NODE_HOST_CASES = [
  "worker-scope",
  "first-spawn-loads-process-code",
  "program-output",
  "process-groups",
  "tty",
  "independent-runtimes",
  "missing-worker-source",
  "worker-release",
] as const;

export type NodeHostCase = (typeof NODE_HOST_CASES)[number];

/**
 * The libc oracle fixtures the libc leg runs under Node, the same set `bun run test:libc` runs in
 * every browser engine: each must print its native Linux output, `tests/fixtures/<name>.expected`.
 * `test:libc` passes its browser list, the run fails unless it equals this one, and
 * `tooling/ci-paths.test.ts` pins it.
 */
export const NODE_HOST_LIBC_FIXTURES = [
  "libc-process",
  "libc-posix-spawn-exec",
  "libc-posix-wiring",
  "libc-pipe-fstat",
  "libc-sjlj",
  "s1b-signal-dispatch",
  "s2a-sigchld-waitid",
  "s2b-sigpipe",
  "s3-timers-sleep",
] as const;

/** The libc leg closes with the case that every thread it started has exited. */
export const NODE_HOST_LIBC_RELEASE = "worker-release";

/** One case's outcome, as the Node run prints it. */
export interface NodeHostResult {
  readonly id: string;
  readonly failures: readonly string[];
}

/** One libc fixture: its module and the native output it must print. */
export interface NodeHostLibcFixture {
  readonly name: string;
  readonly wasm: string;
  readonly expected: string;
}

/** The guest files the Bun side compiles from the shared fixtures, by group. */
export const NODE_HOST_GUESTS = {
  command: "command.json",
  processGroups: "process-groups.json",
  tty: "tty.json",
  libc: "libc.json",
} as const;

/** Marks the result line among the runner's other output. */
export const NODE_HOST_RESULT_PREFIX = "node-host-result ";

/** Where `load-hooks.ts` leaves the module URLs the runner's thread resolved. */
export const LOADED_MODULES = Symbol.for("waffle.node-host.loaded-modules");
