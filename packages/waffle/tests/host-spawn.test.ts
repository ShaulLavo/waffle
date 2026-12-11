import { expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { claimOutcome } from "../proc/outcome.js";
import { ownerLaneTurns } from "../proc/owner/client-lane.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";
import { allocateOwnerRequestArea } from "../proc/owner/lane.js";
import { SignalClaim } from "../proc/signals.js";
import { ProcessErrno, type SpawnRequest } from "../proc/types.js";
import {
  createWorkerProcessTransport,
  wakeWorkerProcess,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessOwner,
} from "../proc/worker-client.js";

const request: SpawnRequest = {
  executable: "fixture",
  argv: [],
  env: {},
  cwd: "/",
  job: -1,
  fds: [],
};

/**
 * A client whose owner lane nothing serves, so a published spawn stays pending until the client
 * cancels it. `described` counts the reads of a request, which happen when a spawn is prepared.
 */
function unservedClient() {
  const transport = createWorkerProcessTransport({ capacity: 4 });
  const owner: WorkerProcessOwner = {
    ...allocateOwnerRequestArea(),
    doorbell: new SharedArrayBuffer(8),
    fault: new SharedArrayBuffer(4),
    attachments: { postMessage() {} },
  };
  const unavailable = () => {
    throw new Error("unexpected descriptor transfer");
  };
  const counts = { described: 0 };
  const client = new WorkerProcessClient({
    transport,
    descriptors: new DescriptorTable(),
    codec: { export: unavailable, import: unavailable, discard() {} },
    postMessage() {},
    processOwner: owner,
    // The client's image is its process's main image.
    signalClaim: SignalClaim.MAIN,
    describeSpawn: () => {
      counts.described++;
      return {};
    },
  });
  return { client, counts, lane: ownerLaneTurns(owner).lane, transport };
}

test("a signal aborted before the call rejects without reading the request", async () => {
  const { client, counts, lane } = unservedClient();
  const controller = new AbortController();
  controller.abort();
  await expect(
    publishHostSpawn(client, client.pid, request, controller.signal),
  ).rejects.toMatchObject({ errno: ProcessErrno.CANCELED });
  expect(counts.described).toBe(0);
  // Nothing was published, so the lane is free.
  expect(() => lane.checkIdle()).not.toThrow();
});

test("a caller that exits while its spawn is pending gets SRCH and frees the owner lane", async () => {
  const { client, counts, lane, transport } = unservedClient();
  const spawn = publishHostSpawn(client, client.pid, request);
  await Promise.resolve();
  expect(counts.described).toBe(1);
  // The spawn holds the lane until it settles.
  expect(() => lane.checkIdle()).toThrow();
  claimOutcome(workerProcessState(transport).signals.outcome, { kind: "exited", code: 0 });
  wakeWorkerProcess(transport);
  await expect(spawn).rejects.toMatchObject({ errno: ProcessErrno.SRCH });
  // The exit cancelled the pending ticket, so a later spawn on the lane can publish.
  expect(() => lane.checkIdle()).not.toThrow();
});
