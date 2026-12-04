import { expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.ts";
import { ProcessError } from "../proc/types.ts";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessOwner,
  type WorkerProcessTransport,
} from "../proc/worker-client.ts";
import { fixtureSpawnRequest } from "./fixtures/spawn-request.ts";
import { createOwnerCommits } from "./owner-harness.js";

/** Short enough to keep the test quick; the watchdog polls each second. */
const HANG_CAP = 300;

const codec = {
  export(): never {
    throw new Error("unused");
  },
  import(): never {
    throw new Error("unused");
  },
  discard() {},
};

function parentClient(root: WorkerProcessTransport, processOwner: WorkerProcessOwner) {
  return new WorkerProcessClient({
    transport: root,
    descriptors: new DescriptorTable(),
    codec,
    postMessage() {},
    processOwner,
  });
}

test("a blocking spawn the owner never receives fails with the watchdog's record", () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const owner = createOwnerCommits(root, { thread: true, hangCap: HANG_CAP });
  const channel = owner.channel(root);
  // The request goes to a port nobody reads, as if the owner never received it.
  const lost = new MessageChannel();
  const parent = parentClient(root, { ...channel, port: lost.port1 });
  let failure: unknown;
  try {
    parent.spawn(1, fixtureSpawnRequest());
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ProcessError);
  expect((failure as ProcessError).errno).toBe(29);
  const record = owner.hang();
  expect(record).toContain("stayed PENDING");
  expect(record).toContain("images registered: 1;");
  expect(record).toContain("delivered to its image ports: 0;");
  expect(record).toContain("uncaught owner errors: 0;");
  expect(record).toContain("answered a probe within 5 s: yes");
  expect(() => owner.dispose()).toThrow(record!);
  lost.port1.close();
  lost.port2.close();
}, 30_000);

test("the watchdog leaves an answered spawn alone after the cap passes", async () => {
  const root = createWorkerProcessTransport({ pid: 1, job: 1, capacity: 3 });
  const owner = createOwnerCommits(root, { thread: true, hangCap: HANG_CAP });
  const parent = parentClient(root, owner.channel(root));
  const pid = parent.spawn(1, fixtureSpawnRequest());
  expect(pid).toBeGreaterThan(0);
  // Two watchdog polls past the cap: a finished lane never counts as a hang.
  await Bun.sleep(HANG_CAP + 2500);
  expect(owner.hang()).toBeUndefined();
  owner.dispose();
}, 30_000);
