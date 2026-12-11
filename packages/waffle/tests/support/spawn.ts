// Spawn helpers for tests that drive one layer of the process stack directly. Production spawns
// only through the process owner: guests with ProcessABI's owner spawn, Worker-side callers with
// the blocking `WorkerProcessClient.spawn`, and the page with `publishHostSpawn`.
import type { OwnerSpawnRequester } from "../../proc/abi.js";
import type { SpawnRequest, SpawnReservation } from "../../proc/types.js";

interface ReservingSupervisor {
  reserveSpawn(parentPid: number, spec: SpawnRequest, reservation?: SpawnReservation): number;
  start(pid: number): Promise<void>;
}

/**
 * Reserve a child on the supervisor and start it on the next microtask, for supervisor tests
 * that have no process owner. The reservation runs the supervisor's own admission checks.
 */
export function startChild(
  supervisor: ReservingSupervisor,
  parentPid: number,
  spec: SpawnRequest,
  reservation?: SpawnReservation,
): number {
  const pid = supervisor.reserveSpawn(parentPid, spec, reservation);
  queueMicrotask(() => {
    void supervisor.start(pid);
  });
  return pid;
}

/**
 * A process owner's spawn answered in process, for ProcessABI tests that have no owner Worker:
 * `reserve` runs at publish, and the ticket it returns is already settled. A test replaces
 * `reserve` to inject a reservation failure.
 */
export interface SettledOwner {
  reserve: (parentPid: number, request: SpawnRequest) => number;
  readonly requestSpawn: OwnerSpawnRequester;
}

export function settledOwner(supervisor: ReservingSupervisor): SettledOwner {
  const owner: SettledOwner = {
    reserve: (parentPid, request) => startChild(supervisor, parentPid, request),
    requestSpawn: (parentPid, request) => {
      const pid = owner.reserve(parentPid, request);
      return { poll: () => pid, cancel: () => false };
    },
  };
  return owner;
}
