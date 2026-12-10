import type { OwnerSpawnTicket } from "../abi.js";
import { atomicsLoad, atomicsWaitAsync } from "../intrinsics.ts";
import { readOutcome } from "../outcome.js";
import { spawnError } from "../start-failure.js";
import { ProcessErrno, ProcessError, type SpawnRequest } from "../types.js";
import {
  wakeWorkerProcess,
  type DescribedSpawn,
  type WorkerProcessClient,
} from "../worker-client.js";

function cancelled(): ProcessError {
  return new ProcessError(ProcessErrno.CANCELED, "spawn cancelled");
}

/**
 * Spawn from a caller that must not block, such as a command root on the page: the host side of
 * the owner's spawn ingress. The request and its descriptors are read now. Spawns over one owner
 * lane publish one at a time, in call order, after the lane's earlier turns. An abort before the
 * turn settles without publishing; an abort after it cancels the ticket unless the owner already
 * answered.
 */
export function publishHostSpawn(
  client: WorkerProcessClient,
  parentPid: number,
  request: SpawnRequest,
  signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) return Promise.reject(cancelled());
  let spawn: DescribedSpawn;
  try {
    spawn = client.prepareSpawn(parentPid, request);
  } catch (error) {
    return Promise.reject(spawnError(error));
  }
  return queueOnLane(client, spawn, signal);
}

function queueOnLane(
  client: WorkerProcessClient,
  spawn: DescribedSpawn,
  signal: AbortSignal | undefined,
): Promise<number> {
  let started = false;
  const settled = Promise.withResolvers<number>();
  const onQueuedAbort = () => {
    if (!started) settled.reject(cancelled());
  };
  signal?.addEventListener("abort", onQueuedAbort, { once: true });
  const turn = spawn.turns.tail.then(() => {
    started = true;
    signal?.removeEventListener("abort", onQueuedAbort);
    return publishOnTurn(client, spawn, signal);
  });
  spawn.turns.tail = turn.catch(() => {});
  void turn.then(settled.resolve, settled.reject);
  return settled.promise;
}

function publishOnTurn(
  client: WorkerProcessClient,
  spawn: DescribedSpawn,
  signal: AbortSignal | undefined,
): Promise<number> {
  if (signal?.aborted) return Promise.reject(cancelled());
  let ticket: OwnerSpawnTicket;
  try {
    ticket = client.publishSpawn(spawn);
  } catch (error) {
    return Promise.reject(spawnError(error));
  }
  return awaitTicket(client, ticket, signal);
}

/** The pid once the owner answers; undefined while it is pending. */
function pollTicket(
  client: WorkerProcessClient,
  ticket: OwnerSpawnTicket,
  signal: AbortSignal | undefined,
): number | undefined {
  const result = ticket.poll();
  if (result !== undefined) return result;
  if (readOutcome(client.signals.outcome))
    throw new ProcessError(ProcessErrno.SRCH, "process has exited");
  if (signal?.aborted && ticket.cancel()) throw cancelled();
  return undefined;
}

async function awaitTicket(
  client: WorkerProcessClient,
  ticket: OwnerSpawnTicket,
  signal: AbortSignal | undefined,
): Promise<number> {
  const wakeOnAbort = () => wakeWorkerProcess(client.options.transport);
  signal?.addEventListener("abort", wakeOnAbort, { once: true });
  try {
    for (;;) {
      const sequence = atomicsLoad(client.wake, 0);
      const result = pollTicket(client, ticket, signal);
      if (result !== undefined) return result;
      await atomicsWaitAsync(client.wake, 0, sequence).value;
    }
  } catch (error) {
    ticket.cancel();
    throw spawnError(error);
  } finally {
    signal?.removeEventListener("abort", wakeOnAbort);
  }
}
