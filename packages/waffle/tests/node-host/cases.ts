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
] as const

export type NodeHostCase = (typeof NODE_HOST_CASES)[number]

/**
 * The libc oracle fixtures the libc leg runs under Node, the same set `bun run test:libc` runs in
 * every browser engine: each must print its native Linux output, `tests/fixtures/<name>.expected`.
 * `test:libc` passes its browser list, the run fails unless it equals this one, and
 * `tooling/ci-paths.test.ts` pins it.
 *
 * Two descriptor cases stay out of the Node set. `tests/descriptor-two-lane.test.ts` builds the
 * engine's descriptor lanes in process under Bun, with no runtime and no `workers` sources, so a
 * Node host has nothing to swap in. The relay for a descriptor that only another thread opened is
 * not built yet; its case joins this list when it lands.
 */
export const NODE_HOST_LIBC_FIXTURES = [
  "libc-process",
  "libc-posix-spawn-exec",
  "libc-posix-wiring",
  "libc-proc",
  "libc-pipe-fstat",
  "libc-descriptor-io",
  "libc-socket-poll",
  "libc-socket-unconnected",
  "libc-socket-refused-connect",
  "libc-poll-fd-state",
  "libc-sjlj",
  "s1b-signal-dispatch",
  "s2a-sigchld-waitid",
  "s2b-sigpipe",
  "s3-timers-sleep",
] as const

type NodeHostLibcFixtureName = (typeof NODE_HOST_LIBC_FIXTURES)[number]

/** The libc leg closes with the case that every thread it started has exited. */
export const NODE_HOST_LIBC_RELEASE = "worker-release"

/**
 * The option that selects the libc leg: `conformance.ts --libc <built fixture directory>`, which
 * `test:libc` runs, and the bare `--libc` it passes on to `runner.ts`.
 */
export const NODE_HOST_LIBC_OPTION = "libc"

/** Every id a Node run reports: a host case, a libc fixture, or the libc leg's closing case. */
export type NodeHostResultId =
  | NodeHostCase
  | NodeHostLibcFixtureName
  | typeof NODE_HOST_LIBC_RELEASE

const libcFixtureIds: readonly NodeHostResultId[] = NODE_HOST_LIBC_FIXTURES

/** The libc leg's report order: every fixture, then the release case. */
export const NODE_HOST_LIBC_CASES = libcFixtureIds.concat(NODE_HOST_LIBC_RELEASE)

/** One case's outcome, as the Node run prints it. */
export interface NodeHostResult {
  readonly id: NodeHostResultId
  readonly failures: readonly string[]
}

/** One libc fixture: its module and the native output it must print. */
export interface NodeHostLibcFixture {
  readonly name: NodeHostLibcFixtureName
  readonly wasm: string
  readonly expected: string
}

/** The guest files the Bun side compiles from the shared fixtures, by group. */
export const NODE_HOST_GUESTS = {
  command: "command.json",
  processGroups: "process-groups.json",
  tty: "tty.json",
  libc: "libc.json",
} as const

/** Marks the result line among the runner's other output. */
export const NODE_HOST_RESULT_PREFIX = "node-host-result "

/** Where `load-hooks.ts` leaves the module URLs the runner's thread resolved. */
export const LOADED_MODULES = Symbol.for("waffle.node-host.loaded-modules")
