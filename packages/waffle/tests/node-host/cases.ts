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
  "worker-release",
] as const;

export type NodeHostCase = (typeof NODE_HOST_CASES)[number];

/** One case's outcome, as the Node run prints it. */
export interface NodeHostResult {
  readonly id: NodeHostCase;
  readonly failures: readonly string[];
}

/** The guest files the Bun side compiles from the shared fixtures, by group. */
export const NODE_HOST_GUESTS = {
  command: "command.json",
  processGroups: "process-groups.json",
  tty: "tty.json",
} as const;

/** Marks the result line among the runner's other output. */
export const NODE_HOST_RESULT_PREFIX = "node-host-result ";

/** Where `load-hooks.ts` leaves the module URLs the runner's thread resolved. */
export const LOADED_MODULES = Symbol.for("waffle.node-host.loaded-modules");
