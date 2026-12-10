// Spawn helpers for tests that drive one layer of the process stack directly. Production spawns
// only through the process owner: guests with ProcessABI's owner spawn, the page with
// publishHostSpawn.
import type { OwnerSpawnTicket } from "../../proc/abi.js";
import type { SpawnRequest, SpawnReservation } from "../../proc/types.js";
import { spawnError } from "../../proc/start-failure.js";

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

interface SpawningClient {
  readonly wake: Int32Array;
  readonly park: Int32Array | undefined;
  requestSpawn(parentPid: number, request: SpawnRequest): OwnerSpawnTicket;
  checkAlive(): void;
}

/**
 * Publish a spawn on the client's owner lane and block on its process wake until the owner
 * answers, for tests on a thread that may block. A failed wait cancels the pending spawn, and
 * every failure is normalized with `spawnError`, as `publishHostSpawn` does.
 */
export function spawnBlocking(
  client: SpawningClient,
  parentPid: number,
  request: SpawnRequest,
): number {
  try {
    const ticket = client.requestSpawn(parentPid, request);
    try {
      return awaitTicket(client, ticket);
    } catch (error) {
      ticket.cancel();
      throw error;
    }
  } catch (error) {
    throw spawnError(error);
  }
}

function awaitTicket(client: SpawningClient, ticket: OwnerSpawnTicket): number {
  const waitWord = client.park ?? client.wake;
  for (;;) {
    const sequence = Atomics.load(waitWord, 0);
    const result = ticket.poll();
    if (result !== undefined) return result;
    client.checkAlive();
    Atomics.wait(waitWord, 0, sequence);
  }
}

type RequestSpawn = (parentPid: number, request: SpawnRequest) => OwnerSpawnTicket;

/**
 * A process owner's spawn answered in process, for ProcessABI tests that have no owner Worker:
 * `reserve` runs at publish, and the ticket it returns is already settled. A test replaces
 * `reserve` to inject a reservation failure.
 */
export interface SettledOwner {
  reserve: (parentPid: number, request: SpawnRequest) => number;
  readonly requestSpawn: RequestSpawn;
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

/**
 * `service` as a guest's process service whose spawns `owner` serves. Every other member is the
 * service's own, called on the service.
 */
export function withOwnerSpawn<Service extends object>(
  service: Service,
  owner: { readonly requestSpawn: RequestSpawn },
): Service & { readonly requestSpawn: RequestSpawn } {
  const front: object = { requestSpawn: owner.requestSpawn };
  return new Proxy(service, {
    get(target, key) {
      if (Reflect.has(front, key)) return Reflect.get(front, key);
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has: (target, key) => Reflect.has(front, key) || Reflect.has(target, key),
  }) as Service & { readonly requestSpawn: RequestSpawn };
}
