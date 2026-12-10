import { expect, test } from "bun:test";
import { createBrokerWith } from "../browser/process-broker.js";
import type { ProcessFilesystem } from "../browser/process-broker/contracts.js";
import type { OwnerRoots } from "../browser/process-broker/owner-roots.js";
import { DescriptorTable } from "../core/descriptors.js";
import { issuePlatform } from "../memory/platform.js";
import { bytes, SharedMemoryLedger } from "../memory/reservations.js";
import { controlLoad } from "../proc/control.js";
import {
  activateDirectoryTerminalCredit,
  directoryState,
  publishReservedDirectoryRow,
  reserveDirectoryForkRow,
  reserveDirectoryTerminalCredit,
} from "../proc/directory.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import type { OwnerPresetOutcomePayload, OwnerRoot } from "../proc/owner/spawn.js";
import { PipePublicationRegistry } from "../proc/pipe/registry.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessTable } from "../proc/table.js";
import { TtyIoctl } from "../proc/tty/table.js";
import { createWorkerProcessTransport, WorkerProcessClient } from "../proc/worker-client.js";
import { revokeVfsIdentity } from "../vfs/runtime-bridge.js";
import {
  attachOwner,
  inProcessOwner,
  noDescriptors,
  spawnableFilesystem,
  spawnFromRoot,
} from "./owner-page-helpers.js";
import { createTestVfsIdentity } from "./vfs-test-fs.js";

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + 2_000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(1);
  }
}

function ownerRootFor(service: object, rootKey: number): OwnerRoot {
  const roots = Reflect.get(service, "roots") as Map<number, OwnerRoot>;
  const root = roots.get(rootKey);
  if (!root) throw new Error(`missing owner root ${rootKey}`);
  return root;
}

function processCttyMap(ownerRoot: OwnerRoot): Map<number, number> {
  return Reflect.get(ownerRoot.ttys, "processCtty") as Map<number, number>;
}

test("Gate 4 (P1): owner-backed no-lifetime spawns retire pipe registry enrollment and inherited TTY mapping on initial path, retry path, and repeated refusals beyond capacity without touching preset rows", async () => {
  const identities = new ProcessIdentityAllocator();
  const table = new ProcessTable(identities);
  const registry = new ExecutableRegistry();
  const platform = issuePlatform({ kind: "unbounded", source: "default" });
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform);
  const owner = inProcessOwner();
  const errors: unknown[] = [];
  const filesystem = spawnableFilesystem({
    connect() {
      throw new Error("unused");
    },
    revoke: revokeVfsIdentity,
    reap: revokeVfsIdentity,
    async quiesce() {},
  }) as ProcessFilesystem;
  // Every pid the broker collects; `collectFault.next` fails the next collection once.
  const collectedPresetPids: number[] = [];
  const collectFault: { next?: Error } = {};
  const broker = createBrokerWith(
    {
      processOwnerWorker: owner.source,
      reservations,
      identities,
      table,
      registry,
      filesystem,
      launch() {
        throw new Error("no-lifetime fallback must never launch a Worker");
      },
      onError: (error) => void errors.push(error),
    },
    {
      collectProcess: (collect) => (pid, directory) => {
        collectedPresetPids.push(pid);
        const failure = collectFault.next;
        collectFault.next = undefined;
        if (failure) throw failure;
        collect(pid, directory);
      },
    },
  );

  // Bound the root's pipe registry to 4 slots (root + 3 children) so leaking even 1 slot per
  // refused spawn would fail the 4th refusal with pipe-registry exhaustion.
  const boundedPipes = new PipePublicationRegistry({
    processCapacity: 4,
    cellsPerProcess: 4,
    allocate: (initial, maximum) =>
      reservations.buffer("pipe-registry", {
        kind: "growable-buffer",
        initial,
        maximum: bytes(maximum),
      }),
  });
  const root = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
    capacity: 8,
  });
  root.data = { filesystem: createTestVfsIdentity(), pipeRegistry: boundedPipes.handle() };

  const supervisor = await broker.ready();
  await broker.adoptRuntimeRoot(root, { memory: [] });

  const client = new WorkerProcessClient({
    transport: root,
    descriptors: new DescriptorTable(),
    postMessage() {},
    codec: noDescriptors,
  });
  attachOwner(broker, client);

  const owners: OwnerRoots = Reflect.get(broker, "owners");
  const rootKey = owners.rootKey(root.pid)!;
  const ownerImageKey = owners.imageKey(root.pid)!;
  await waitFor(
    () =>
      owner.workers.length > 0 &&
      (Reflect.get(owner.workers[0]!.service, "roots") as Map<number, OwnerRoot>).has(rootKey),
    "owner root registration",
  );
  const ownerRoot = ownerRootFor(owner.workers[0]!.service, rootKey);
  const ctty = processCttyMap(ownerRoot);

  // Give the root process a real controlling terminal on the owner's TtyController so every
  // same-session child inherits it in Turn C (`root.ttys.onSpawnProcess`).
  const rootCaller = {
    imageKey: ownerImageKey,
    holder: ownerImageKey,
    pid: root.pid,
    logicalPid: root.pid,
    pgid: root.pid,
    sid: root.pid,
    uid: 0,
    gid: 0,
  };
  const master = ownerRoot.ttys.openPtmx(rootCaller, 0);
  ownerRoot.ttys.ioctl(rootCaller, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0));
  ownerRoot.ttys.openPeerByMaster(rootCaller, master.endpointId, 0);
  expect(Array.from(ctty.entries())).toEqual([[root.pid, master.slot]]);
  expect(boundedPipes.enrolledPids()).toEqual([root.pid]);

  // Force lifetime-SAB ticketing failure so every spawn routes through admitNoLifetime().
  const images = Reflect.get(broker, "images") as {
    allocateLifetime: (directory: SharedArrayBuffer, pid: number) => never;
  };
  images.allocateLifetime = () => {
    throw new RangeError("shared memory budget exhausted");
  };

  // 1. Initial no-lifetime path: owner Turn P enrolls pid & Turn C inherits ctty; page refuses
  // lifetime allocation, retires process state, confirms via preset bridge, and parent reaps.
  const firstPid = await spawnFromRoot(broker, client, { executable: "/guest" });
  const firstJob = supervisor.get(firstPid)!.job;
  expect(supervisor.wait(root.pid, firstPid)).toMatchObject({ kind: "start-failed" });
  expect(supervisor.waitJob(root.pid, firstJob)).toMatchObject({ kind: "start-failed" });
  expect(boundedPipes.enrolledPids()).toEqual([root.pid]);
  await waitFor(() => !ctty.has(firstPid), "initial no-lifetime tty-process-exit");
  expect(Array.from(ctty.entries())).toEqual([[root.pid, master.slot]]);

  // 2. Open retry path: fail collectRuntimeProcess once so initial admitNoLifetime retains
  // failedFallback without confirming; clearing the fault and fencing retires both pipe registry
  // slot and inherited TTY mapping before confirming via preset bridge.
  const collectErr = new Error("transient process collection failure");
  collectFault.next = collectErr;

  const retryPid = await spawnFromRoot(broker, client, { executable: "/guest" });
  expect(errors).toContain(collectErr);
  expect(owners.receipts.knows(retryPid)).toBe(true);
  expect(supervisor.get(retryPid)).toBeUndefined();
  expect(boundedPipes.enrolledPids()).toEqual([root.pid, retryPid]);
  expect(ctty.get(retryPid)).toBe(master.slot);

  await owners.receipts.fence(false);
  expect(owners.receipts.knows(retryPid)).toBe(false);
  const retryJob = supervisor.get(retryPid)!.job;
  expect(supervisor.wait(root.pid, retryPid)).toMatchObject({ kind: "start-failed" });
  expect(supervisor.waitJob(root.pid, retryJob)).toMatchObject({ kind: "start-failed" });
  expect(boundedPipes.enrolledPids()).toEqual([root.pid]);
  await waitFor(() => !ctty.has(retryPid), "retry no-lifetime tty-process-exit");
  expect(Array.from(ctty.entries())).toEqual([[root.pid, master.slot]]);

  // 3. Repeated refusals beyond the bounded 4-slot pipe registry capacity all succeed once reaped.
  for (let i = 0; i < 6; i += 1) {
    const refusedPid = await spawnFromRoot(broker, client, { executable: "/guest" });
    const refusedJob = supervisor.get(refusedPid)!.job;
    expect(supervisor.wait(root.pid, refusedPid)).toMatchObject({ kind: "start-failed" });
    expect(supervisor.waitJob(root.pid, refusedJob)).toMatchObject({ kind: "start-failed" });
    expect(boundedPipes.enrolledPids()).toEqual([root.pid]);
    await waitFor(() => !ctty.has(refusedPid), `repeated no-lifetime #${i} tty-process-exit`);
  }
  expect(Array.from(ctty.entries())).toEqual([[root.pid, master.slot]]);

  // 4. True preset-outcome rows never enrolled in pipe registry or TTY and must NOT call collect.
  reserveDirectoryTerminalCredit(root.directory);
  const presetPid = identities.pid();
  const presetRow = reserveDirectoryForkRow(root.directory, presetPid);
  activateDirectoryTerminalCredit(root.directory);
  const presetOutcome = { kind: "exited" as const, code: 7, status: 7 };
  const presetPublished = publishReservedDirectoryRow(
    root,
    presetRow.slot,
    presetPid,
    { kind: "preset-outcome", outcome: presetOutcome },
    { armWitness: true },
  );
  collectedPresetPids.length = 0;
  const presetPayload: OwnerPresetOutcomePayload = {
    kind: "preset-outcome",
    root: rootKey,
    sourceImage: ownerImageKey,
    id: 99,
    handle: { directory: root.directory, slot: presetPublished.slot, pid: presetPid },
    outcome: presetOutcome,
    stamp: presetPublished.stamp,
  };
  owners.receipts.receive(presetPayload);
  await owners.receipts.admitted(presetPid);
  expect(collectedPresetPids).not.toContain(presetPid);
  expect(controlLoad(directoryState(presetPublished).confirmed)).toBe(1);
  expect(supervisor.wait(root.pid, presetPid)).toMatchObject(presetOutcome);
  expect(boundedPipes.enrolledPids()).toEqual([root.pid]);
  expect(Array.from(ctty.entries())).toEqual([[root.pid, master.slot]]);

  await broker.dispose();
  reservations.dispose();
});
