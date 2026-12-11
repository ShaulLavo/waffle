import { afterEach, expect, test } from "bun:test";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import type { RuntimeWorkerRequest } from "../browser/worker.js";
import { DescriptorTable } from "../core/descriptors.js";
import {
  connectTestVfsPair as connectFilesystemIdentity,
  createTestVfsIdentity as createFilesystemIdentity,
} from "./vfs-test-fs.js";
import {
  reapVfsIdentity as reapFilesystem,
  revokeVfsIdentity as revokeFilesystem,
} from "../vfs/runtime-bridge.js";
import type { ProcessAdmissionEvent } from "../proc/admission.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { claimOutcome, readOutcome } from "../proc/outcome.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessTable } from "../proc/table.js";
import { ProcessErrno } from "../proc/types.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { WorkerPipeHost } from "../proc/worker-pipes.js";
import { testReservations } from "./fixtures/shared-memory-platform.js";
import {
  onAbandonedTest,
  swapGlobalWorker,
  useGlobalWorkerRestore,
} from "./helpers/test-worker.js";
import type { OwnerSpawnStep } from "../proc/owner/spawn.js";
import {
  attachOwner,
  inProcessOwner,
  spawnableFilesystem,
  spawnFromRoot,
} from "./owner-page-helpers.js";
import { mainImageOwner } from "./fixtures/image-owner.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";

type Transition = "ordinary exit" | "revocation" | "signal";

/** A guest Worker that never runs; the test drives its image from the page. */
class AdmissionWorker {
  static instances: AdmissionWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminations = 0;
  request?: RuntimeWorkerRequest;
  constructor() {
    AdmissionWorker.instances.push(this);
  }
  postMessage(request: RuntimeWorkerRequest) {
    this.request = request;
  }
  terminate() {
    this.terminations++;
  }
}

const request = {
  executable: "fixture",
  argv: [],
  env: {},
  cwd: "/",
  job: -1,
  fds: [],
};

useGlobalWorkerRestore(afterEach);

async function admissionFixture(barrier?: (step: OwnerSpawnStep) => Promise<void> | void) {
  AdmissionWorker.instances = [];
  const restoreWorker = swapGlobalWorker(AdmissionWorker);
  const identities = new ProcessIdentityAllocator();
  const table = new ProcessTable(identities);
  const registry = new ExecutableRegistry();
  registry.register("fixture", {
    adapter: "fixture",
    module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
    interruptible: true,
  });
  const events: ProcessAdmissionEvent[] = [];
  const errors: unknown[] = [];
  const ports: MessagePort[] = [];
  const descriptors: DescriptorTable[] = [];
  const owner = inProcessOwner(barrier ? { barrier } : {});
  const broker = new BrowserProcessBroker({
    reservations: testReservations(),
    identities,
    table,
    registry,
    processOwnerWorker: owner.source,
    onError: (error) => errors.push(error),
    onProcessAdmission(event) {
      events.push(event);
    },
    filesystem: spawnableFilesystem({
      connect(identity) {
        const { client, server } = connectFilesystemIdentity(identity);
        ports.push(client.port, server.port);
        return client;
      },
      revoke: revokeFilesystem,
      reap: reapFilesystem,
      async quiesce() {},
    }),
    launch: (context) =>
      broker.launchWorker(context, {
        worker: "http://localhost/admission-fixture.js",
        request: { module: context.module, args: [], env: {} },
      }),
  });
  const releaseResources = () => {
    restoreWorker();
    for (const entry of descriptors) entry.dispose();
    for (const port of ports) port.close();
  };
  const disarm = onAbandonedTest(releaseResources);
  const dispose = async () => {
    try {
      for (const entry of descriptors) entry.dispose();
      await broker.dispose();
    } finally {
      for (const port of ports) port.close();
      restoreWorker();
      disarm();
    }
  };
  const clientFor = (
    transport: WorkerProcessTransport,
    processOwner?: RuntimeWorkerRequest["processOwner"],
  ) => {
    const entry = new DescriptorTable();
    descriptors.push(entry);
    const postMessage = (_message: WorkerProcessMessage) => {};
    const host = new WorkerPipeHost({ transport });
    return new WorkerProcessClient({
      transport,
      descriptors: entry,
      codec: host.codec(),
      postMessage,
      ...mainImageOwner(processOwner),
    });
  };
  try {
    const root = createWorkerProcessTransport({
      pid: identities.pid(),
      job: identities.job(),
      identity: identities.buffer,
    });
    root.data = { filesystem: createFilesystemIdentity() };
    await broker.adoptRuntimeRoot(root, { memory: [] });
    const parent = clientFor(root);
    attachOwner(broker, parent);
    const senderPid = await spawnFromRoot(broker, parent);
    const supervisor = await broker.ready();
    const transport = broker.transportFor(senderPid)!;
    const launched = AdmissionWorker.instances[0]!.request!;
    // The sender's image talks to the owner on the channel its bootstrap carried.
    const sender = clientFor(transport, launched.processOwner);
    const filesystem = (
      launched.runtimeProcess!.data as { filesystem: Parameters<typeof reapFilesystem>[0] }
    ).filesystem;
    events.length = 0;
    return { broker, supervisor, table, sender, filesystem, owner, events, errors, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

type Fixture = Awaited<ReturnType<typeof admissionFixture>>;

function transition(fixture: Fixture, change: Transition) {
  const outcome = fixture.sender.signals.outcome;
  if (change !== "revocation")
    claimOutcome(outcome, {
      kind: change === "signal" ? "signaled" : "exited",
      code: change === "signal" ? 9 : 0,
    });
  if (change === "ordinary exit") reapFilesystem(fixture.filesystem);
  else revokeFilesystem(fixture.filesystem);
}

async function expectCleanDisposal(fixture: Fixture) {
  await fixture.dispose();
  expect(Array.from(fixture.table.values())).toEqual([]);
  for (const worker of AdmissionWorker.instances) {
    expect(worker.terminations).toBe(1);
    expect(worker.onmessage).toBeNull();
    expect(worker.onerror).toBeNull();
  }
}

// The owner's turns check the requesting image's outcome; a sender that already ended has no
// spawn to commit, and nothing reaches the page.
for (const change of ["ordinary exit", "signal"] as const) {
  for (const timing of ["before the prepare turn", "between the owner's turns"] as const) {
    test(`the owner refuses a spawn when the sender's ${change} lands ${timing}`, async () => {
      let arm: (() => void) | undefined;
      const fixture = await admissionFixture((step) => {
        if (step !== "prepared" || !arm) return;
        arm();
        arm = undefined;
      });
      try {
        const late = () => transition(fixture, change);
        if (timing === "before the prepare turn") late();
        else arm = late;
        await expect(
          publishHostSpawn(fixture.sender, fixture.sender.pid, request),
        ).rejects.toMatchObject({
          errno: ProcessErrno.SRCH,
        });
        expect(arm).toBeUndefined();
        expect(fixture.events).toEqual([]);
        expect(Array.from(fixture.table.values(), (record) => record.pid)).toEqual([
          fixture.sender.pid - 1,
          fixture.sender.pid,
        ]);
        expect(AdmissionWorker.instances).toHaveLength(1);
        expect(fixture.errors).toEqual([]);
      } finally {
        await expectCleanDisposal(fixture);
      }
    });
  }
}

// Once the owner committed a spawn, the child is published: whatever happens to its sender
// afterwards, the page admits it and the child's own outcome reports any failure.
for (const change of ["ordinary exit", "revocation", "signal"] as const) {
  test(`a committed spawn is admitted after its sender's ${change}`, async () => {
    const fixture = await admissionFixture();
    try {
      const owner = fixture.owner.workers[0]!;
      owner.hold();
      const pid = await publishHostSpawn(fixture.sender, fixture.sender.pid, request);
      transition(fixture, change);
      await owner.deliver();
      await fixture.broker.admitted(pid);
      expect(readOutcome(fixture.sender.signals.outcome)?.kind).toBe(
        ({ "ordinary exit": "exited", signal: "signaled", revocation: undefined } as const)[change],
      );
      expect(fixture.events.filter((event) => event.stage === "rejected")).toEqual([]);
      expect(fixture.supervisor.get(pid)?.parentPid).toBe(fixture.sender.pid);
      expect(fixture.events.map((event) => event.stage)).toEqual([
        "queued",
        "reserved",
        "bound",
        "starting",
        "launching",
        "launched",
      ]);
      expect(AdmissionWorker.instances).toHaveLength(2);
      expect(fixture.errors).toEqual([]);
    } finally {
      await expectCleanDisposal(fixture);
    }
  });
}
