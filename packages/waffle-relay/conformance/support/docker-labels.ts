// Labels on the Docker resources a conformance process creates (lab/run.ts, launchers/native.ts).
// A run label scopes teardown to one process's resources; an owner label, <host>:<pid>, lets the
// wrapper (conformance/run.ts) or a later lab run remove what a process left behind once it has
// gone.
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";

export const RUN_KEY = "relay-conformance.run";
export const OWNER_KEY = "relay-conformance.owner";

/** The run label for `runId`, as `key=value`. */
export function runLabel(runId: string): string {
  return `${RUN_KEY}=${runId}`;
}

/** The owner label of process `pid` on this host (this process by default), as `key=value`. */
export function ownerLabel(pid = process.pid): string {
  return `${OWNER_KEY}=${hostname()}:${pid}`;
}

const DOCKER_MS = 30_000;

/**
 * Removes every container labelled exactly with process `pid`'s owner label, never by prune.
 * Returns the IDs still there afterwards (none when it succeeded, or when there is no Docker).
 */
export function removeOwned(pid: number, docker = "docker"): string[] {
  const owned = () => {
    const listed = spawnSync(docker, ["ps", "-aq", "--filter", `label=${ownerLabel(pid)}`], {
      encoding: "utf8",
      timeout: DOCKER_MS,
    });
    return listed.status === 0 ? listed.stdout.split("\n").filter(Boolean) : [];
  };
  const ids = owned();
  if (!ids.length) return [];
  spawnSync(docker, ["rm", "-f"].concat(ids), { stdio: "ignore", timeout: DOCKER_MS });
  return owned();
}
