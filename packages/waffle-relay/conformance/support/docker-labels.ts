// Labels on the Docker resources a conformance process creates (lab/run.ts, launchers/native.ts).
// A run label scopes teardown to one process's resources; an owner label, <host>:<pid>, lets a
// later run remove what a process killed outright left behind, once that process is gone.
import { hostname } from "node:os";

export const RUN_KEY = "relay-conformance.run";
export const OWNER_KEY = "relay-conformance.owner";

/** The run label for `runId`, as `key=value`. */
export function runLabel(runId: string): string {
  return `${RUN_KEY}=${runId}`;
}

/** This process's owner label, as `key=value`. */
export function ownerLabel(): string {
  return `${OWNER_KEY}=${hostname()}:${process.pid}`;
}
