import { afterEach, expect, test } from "bun:test";
import { DescriptorTable } from "../core/descriptors.js";
import { controlLoad, controlStore } from "../proc/control.js";
import type { ProcessFilesystem, StagedSuccessor } from "../browser/process-broker/contracts.js";
import {
  directoryAdmissionVersion,
  directorySlots,
  findDirectoryProcess,
  idleDirectoryAdmission,
} from "../proc/directory.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { claimOutcome, readOutcome } from "../proc/outcome.js";
import { encodeOwnerRequest } from "../proc/owner/request-codec.js";
import type { OwnerSpawnRequest, OwnerSpawnStep } from "../proc/owner/spawn.js";
import type { AttachmentEntry, SpawnAttachment } from "../proc/owner/attachment.js";
import {
  attachPipePublicationRegistry,
  type PipeEndpointHandle,
  type PipePublicationRegistryHandle,
} from "../proc/pipes.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { ProcessTable } from "../proc/table.js";
import { ProcessErrno, type ProcessContext, type SpawnRequest } from "../proc/types.js";
import { WorkerProcessBroker } from "../proc/worker-broker.js";
import {
  createWorkerProcessTransport,
  ownerAttachmentPort,
  WorkerProcessClient,
  workerProcessState,
  type WorkerProcessOwner,
} from "../proc/worker-client.js";
import { WorkerPipeHost } from "../proc/worker-pipes.js";
import { createOwnerHarness } from "./owner-harness.js";
import { publishRaw } from "./owner-page-helpers.js";
import { SignalClaim } from "../proc/signals.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
const WRITE = 1n << 6n;
const request: SpawnRequest = {
  executable: "fixture",
  argv: [],
  env: {},
  cwd: "/",
  job: -1,
  fds: [],
};
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`${what} never happened`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/**
 * Publish a raw request on an image's lane and port, as the guest's `requestSpawn` does: the
 * attachment first, then the marker, then the request.
 */
async function publish(
  channel: WorkerProcessOwner,
  body: OwnerSpawnRequest,
  attachment?: SpawnAttachment,
  encode: (body: OwnerSpawnRequest) => Uint8Array = encodeOwnerRequest,
): Promise<number> {
  const { lane, id } = publishRaw(channel, encode(body), attachment);
  let result: number | undefined;
  await until(() => (result = lane.result(id)) !== undefined, "the owner's reply");
  return result!;
}

type Event = (f: ReturnType<typeof fixture>) => void;

function fixture(
  options: {
    attachSpawned?: ProcessFilesystem["attachSpawned"];
    onAdmitted?: (transport: ReturnType<typeof createWorkerProcessTransport>) => void;
    importDescriptor?: () => never;
  } = {},
) {
  const identities = new ProcessIdentityAllocator();
  const root = createWorkerProcessTransport({ identity: identities.buffer, capacity: 8 });
  const registry = new ExecutableRegistry();
  registry.register("fixture", { module, adapter: "fixture" });
  const launched: ProcessContext[] = [];
  const supervisor = new ProcessSupervisor({
    table: new ProcessTable(identities),
    registry,
    launch(context) {
      launched.push(context);
      return { terminate() {} };
    },
  });
  supervisor.createRoot({
    pid: root.pid,
    job: workerProcessState(root).job,
    observation: root,
    ...workerProcessState(root).signals,
  });
  const codec = {
    export(): never {
      throw new Error("unused export");
    },
    import(): never {
      if (options.importDescriptor) return options.importDescriptor();
      throw new Error("unused import");
    },
    discard() {},
  };
  const broker = new WorkerProcessBroker({
    supervisor: async () => supervisor,
    codec,
    ...(options.onAdmitted ? { onAdmitted: options.onAdmitted } : {}),
  });
  broker.adoptRoot(root);
  const kernel = {
    cloned: [] as number[],
    exited: [] as number[],
    /** While set, the kernel holds every exit until it resolves. */
    hold: undefined as Promise<void> | undefined,
  };
  const steps: { at?: OwnerSpawnStep; event?: Event; hold?: Promise<void> } = {};
  const pageExited: number[] = [];
  const owner = createOwnerHarness({
    broker,
    root,
    kernel: {
      async spawnFds(_parent, child, fds) {
        kernel.cloned.push(child);
        return fds.map((_fd, index) => 100 + index);
      },
      async exitProcess(context) {
        kernel.exited.push(context);
        await kernel.hold;
      },
    },
    barrier: (step) => {
      if (step !== steps.at) return;
      steps.event?.(f);
      return steps.hold;
    },
    exitSpawned: async (pid) => {
      pageExited.push(pid);
    },
    ...(options.attachSpawned ? { attachSpawned: options.attachSpawned } : {}),
  });
  const handle = (root.data as { pipeRegistry: PipePublicationRegistryHandle }).pipeRegistry;
  const pipeRegistry = attachPipePublicationRegistry(handle);
  pipeRegistry.registerProcess(root.pid);
  const pipes = new WorkerPipeHost({
    transport: root,
    registry: pipeRegistry,
    notice: owner.attachNotice,
  });
  const descriptors = new DescriptorTable();
  const rootChannel = owner.channel(root);
  const client = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport: root,
    descriptors,
    codec: pipes.codec(),
    postMessage() {},
    processOwner: rootChannel,
  });
  // The spawning image's own lane: a separate registration of the root image.
  const channel = owner.channel(root);
  cleanups.push(() => {
    descriptors.dispose();
    owner.dispose();
    broker.dispose();
    supervisor.dispose();
  });
  const f = {
    root,
    broker,
    identities,
    supervisor,
    owner,
    kernel,
    launched,
    pageExited,
    steps,
    registry: pipeRegistry,
    client,
    rootChannel,
    /** The lane `spawn` publishes on. */
    spawnChannel: channel,
    codec,
    /** A spawned child of the root, with its own image registration, to spawn from. */
    async source() {
      const pid = await publishHostSpawn(client, root.pid, request);
      await owner.admitted(pid);
      const transport = owner.transport(pid);
      const sourceDescriptors = new DescriptorTable();
      cleanups.push(() => sourceDescriptors.dispose());
      const source = new WorkerProcessClient({
        signalClaim: SignalClaim.MAIN,
        transport,
        descriptors: sourceDescriptors,
        codec,
        postMessage() {},
        processOwner: owner.channel(transport),
      });
      return { pid, transport, client: source };
    },
    /**
     * A spawn that inherits a pipe writer at fd 1 and a VFS file at fd 3. Returns the
     * pipe's reader, the pid the owner draws, and the owner's result. `shape` edits the
     * cloned body before it is sent, as an untrusted requester could.
     */
    async spawn(
      shape?: (body: OwnerSpawnRequest) => void,
      encode?: (body: OwnerSpawnRequest) => Uint8Array,
    ) {
      const [reader, writer] = pipes.createPipe();
      const fd = descriptors.open(writer, WRITE, 0n);
      const plan = client.ownerRequest(root.pid, { ...request, fds: [{ parent: fd, child: 1 }] });
      const body = plan.request;
      body.resources.push({ kind: "vfs", resource: "file", kernelFd: 5 });
      const entries = (plan.attachment?.entries ?? []).concat([
        { kind: "vfs", fdflags: 0 } satisfies AttachmentEntry,
      ]);
      body.bindings.push({
        fd: 3,
        reference: body.resources.length - 1,
        rightsBase: 0n,
        rightsInheriting: 0n,
      } as (typeof body.bindings)[number]);
      shape?.(body);
      const pid = identities.pid() + 1;
      const result = await publish(channel, body, { entries }, encode);
      // The parent closes its own writer once the spawn returned, as a shell would.
      descriptors.close(fd);
      return { reader, pid, result };
    },
  };
  return f;
}

/** The checks every barrier case ends with, once the spawn is accounted for. */
async function expectSettled(f: ReturnType<typeof fixture>, slots: number) {
  await until(
    () => f.owner.receipts.pending === 0 && idleDirectoryAdmission(f.root.directory) !== undefined,
    "the page receipt",
  );
  // The stamp is idle: a drain reading it now sees no admission in flight.
  expect(() => directoryAdmissionVersion(f.root.directory)).not.toThrow();
  expect(directorySlots(f.root.directory).length).toBeLessThanOrEqual(slots + 1);
  expect(f.owner.errors).toEqual([]);
}

/** A refused spawn leaves nothing behind: no row, no pipe hold, no kernel record. */
async function expectRefused(
  f: ReturnType<typeof fixture>,
  spawned: Awaited<ReturnType<ReturnType<typeof fixture>["spawn"]>>,
  slots: number,
  errno: number,
) {
  expect(spawned.result).toBe(-errno);
  expect(f.owner.payloads.size).toBe(0);
  expect(directorySlots(f.root.directory)).toHaveLength(slots);
  expect(f.registry.isRevoked(spawned.pid)).toBe(true);
  // Every writer is gone, the owner's child hold included, so the reader sees EOF.
  expect(spawned.reader.tryRead([new Uint8Array(1)])).toBe(0);
  expect(f.kernel.exited).toEqual(f.kernel.cloned);
  await expectSettled(f, slots);
}

const fatalSignal: Event = (f) =>
  claimOutcome(workerProcessState(f.root).signals.outcome, { kind: "signaled", code: 9 });
const physicalStop: Event = (f) => controlStore(workerProcessState(f.root).imageAdmission, 0, -1);

test("an image told to stop is refused a new attachment during its drain, which does not wait for it", async () => {
  const f = fixture();
  const key = f.owner.key(f.spawnChannel);
  const slots = directorySlots(f.root.directory).length;
  let draining: Promise<void> | undefined;
  // The image has built its request when it is told to stop; it publishes it after.
  const spawned = await f.spawn(() => {
    fatalSignal(f);
    // A notice the image counted before its stop: the drain waits for it.
    const notice = { id: "counted" } as unknown as PipeEndpointHandle;
    ownerAttachmentPort(f.spawnChannel).postPipe(notice);
    draining = f.owner.joins.drain(key, 60_000);
  });
  expect(draining).toBeInstanceOf(Promise);
  await draining;
  f.owner.joins.terminated(key);
  await expectRefused(f, spawned, slots, ProcessErrno.SRCH);
});

for (const [name, event] of [
  ["a fatal signal", fatalSignal],
  ["a physical stop", physicalStop],
] as const) {
  for (const step of ["prepared", "cloned"] as const) {
    test(`${name} at the ${step} barrier refuses the spawn and releases everything it took`, async () => {
      const f = fixture();
      const slots = directorySlots(f.root.directory).length;
      Object.assign(f.steps, { at: step, event });
      const spawned = await f.spawn();
      await expectRefused(f, spawned, slots, ProcessErrno.SRCH);
      // C's recheck refused after SPAWN_FDS, so the rollback exited the clone it made.
      expect(f.kernel.cloned).toEqual([f.kernel.exited[0]!]);
    });
  }
}

test("a fatal signal after the commit leaves a published child that the page still admits", async () => {
  const f = fixture();
  const source = await f.source();
  const slots = directorySlots(f.root.directory).length;
  const kill: Event = () =>
    claimOutcome(workerProcessState(source.transport).signals.outcome, {
      kind: "signaled",
      code: 9,
    });
  Object.assign(f.steps, { at: "committed", event: kill });
  const pid = await publishHostSpawn(source.client, source.pid, request);
  await f.owner.admitted(pid);
  // The spawn linearized before the signal: the child is a member and the page launches it.
  expect(f.supervisor.get(pid)).toBeDefined();
  await until(() => f.launched.some((context) => context.pid === pid), "the launch");
  expect(f.kernel.exited).toEqual([]);
  await expectSettled(f, slots);
});

test("a kill right after the commit selects the child, and the page adopts it without launching", async () => {
  const f = fixture();
  const slots = directorySlots(f.root.directory).length;
  f.owner.hold();
  const spawned = await f.spawn();
  const transport = f.owner.transport(spawned.pid);
  claimOutcome(workerProcessState(transport).signals.outcome, { kind: "signaled", code: 9 });
  f.owner.deliver();
  await f.owner.admitted(spawned.pid);
  expect(f.launched.map((context) => context.pid)).not.toContain(spawned.pid);
  expect(readOutcome(workerProcessState(transport).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: 9,
  });
  await expectSettled(f, slots);
});

test("a payload the page refuses at receipt drops its pipe holds and kernel record", async () => {
  const f = fixture();
  const slots = directorySlots(f.root.directory).length;
  f.owner.hold();
  const spawned = await f.spawn();
  const payload = f.owner.payloads.get(spawned.pid)!;
  // Page admission closes while the payload is in flight, as a fault or suspension does.
  f.owner.close();
  f.owner.deliver();
  await until(() => f.owner.receipts.size === 0, "the dropped receipt");
  // The child's pipe end was a raw reservation: released, so the reader sees EOF.
  expect(spawned.reader.tryRead([new Uint8Array(1)])).toBe(0);
  // The page exits the pending clone through its own kernel connection.
  expect(f.pageExited).toEqual([payload.contextKey]);
  expect(f.launched.map((context) => context.pid)).not.toContain(spawned.pid);
  expect(payload.cloned).toBe(true);
  expect(() => directoryAdmissionVersion(f.root.directory)).not.toThrow();
  expect(directorySlots(f.root.directory).length).toBeLessThanOrEqual(slots + 1);
});

test("the parent dying while its child's payload is in flight does not stop the child", async () => {
  const f = fixture();
  const source = await f.source();
  const slots = directorySlots(f.root.directory).length;
  f.owner.hold();
  const pid = await publishHostSpawn(source.client, source.pid, request);
  claimOutcome(workerProcessState(source.transport).signals.outcome, { kind: "signaled", code: 9 });
  f.owner.deliver();
  await f.owner.admitted(pid);
  expect(f.supervisor.get(pid)).toBeDefined();
  await until(() => f.launched.some((context) => context.pid === pid), "the launch");
  await expectSettled(f, slots);
});

test("concurrent page spawns over one owner lane, from two clients, queue instead of failing busy", async () => {
  const f = fixture();
  const descriptors = new DescriptorTable();
  cleanups.push(() => descriptors.dispose());
  const second = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport: f.root,
    descriptors,
    codec: f.codec,
    postMessage() {},
    processOwner: f.rootChannel,
  });
  const pids = await Promise.all([
    publishHostSpawn(f.client, f.root.pid, request),
    publishHostSpawn(second, f.root.pid, request),
    publishHostSpawn(f.client, f.root.pid, request),
  ]);
  // Each spawn got its own child, in call order.
  expect([...pids]).toEqual(pids.toSorted((a, b) => a - b));
  expect(new Set(pids).size).toBe(3);
  for (const pid of pids) await f.owner.admitted(pid);
  const launched = () => new Set(f.launched.map((context) => context.pid));
  await until(() => pids.every((pid) => launched().has(pid)), "the launches");
  // A refusal keeps the queue moving for the spawn behind it.
  const refused = publishHostSpawn(f.client, f.root.pid, { ...request, job: 999 });
  const after = publishHostSpawn(second, f.root.pid, request);
  await expect(refused).rejects.toThrow();
  expect(await after).toBeGreaterThan(pids[2]!);
});

test("a refused spawn keeps its stamp unit until its held rollback exit settles", async () => {
  const f = fixture();
  const slots = directorySlots(f.root.directory).length;
  const held = Promise.withResolvers<void>();
  cleanups.push(() => held.resolve());
  f.kernel.hold = held.promise;
  Object.assign(f.steps, { at: "cloned", event: physicalStop });
  const spawning = f.spawn();
  await until(() => f.kernel.exited.length === 1, "the rollback's kernel exit");
  // The rollback still owns the unit: a drain sees an admission in flight and cannot settle.
  expect(() => directoryAdmissionVersion(f.root.directory)).toThrow();
  held.resolve();
  const spawned = await spawning;
  await expectRefused(f, spawned, slots, ProcessErrno.SRCH);
});

test("a shadowed array method in the request cannot fail the spawn after enrollment", async () => {
  const f = fixture();
  const slots = directorySlots(f.root.directory).length;
  f.owner.hold();
  // The producer encodes only the fields it names: an own `fds.map` never reaches the owner.
  const spawned = await f.spawn((body) => Object.assign(body.fds, { map: 1 }));
  expect(spawned.result).toBe(spawned.pid);
  const payload = f.owner.payloads.get(spawned.pid)!;
  expect(payload.request.fds).toHaveLength(1);
  expect(Object.hasOwn(payload.request.fds, "map")).toBe(false);
  f.owner.deliver();
  await f.owner.admitted(spawned.pid);
  await expectSettled(f, slots);
});

test("an own `__proto__` environment entry reaches the child's launch request", async () => {
  const f = fixture();
  // The command API accepts any own string key; JSON.parse creates `__proto__` as one.
  const env = JSON.parse('{"__proto__":"kept","PATH":"/bin"}') as Record<string, string>;
  const pid = await publishHostSpawn(f.client, f.root.pid, { ...request, env });
  await f.owner.admitted(pid);
  const launched = f.owner.payloads.get(pid)!.request.env;
  expect(Object.hasOwn(launched, "__proto__")).toBe(true);
  expect(Object.entries(launched)).toEqual([
    ["__proto__", "kept"],
    ["PATH", "/bin"],
  ]);
  expect(Object.getPrototypeOf(launched)).toBe(Object.prototype);
});

test("a malformed request body is refused before the owner retains the pipe end", async () => {
  const f = fixture();
  const slots = directorySlots(f.root.directory).length;
  // An untrusted producer's body ends mid-field: the owner refuses it before any prepare step.
  const spawned = await f.spawn(undefined, (body) => encodeOwnerRequest(body).slice(0, -1));
  await expectRefused(f, spawned, slots, ProcessErrno.INVAL);
  // Refused in turn P: nothing was cloned for the inherited file.
  expect(f.kernel.cloned).toEqual([]);
});

/** A spawn the owner holds after cloning: its image's request is still being served. */
async function heldSpawn() {
  const f = fixture();
  const held = Promise.withResolvers<void>();
  let reached = false;
  f.steps.at = "cloned";
  f.steps.event = () => {
    reached = true;
  };
  f.steps.hold = held.promise;
  const spawning = f.spawn();
  await until(() => reached, "the held spawn");
  const finish = () => {
    held.resolve();
    return spawning;
  };
  return { f, channel: f.spawnChannel, finish };
}

test("a retired image is reported dropped only once the request it accepted has completed", async () => {
  const { f, channel, finish } = await heldSpawn();
  // The spawning image's lane: the page retires it while its request is still being served.
  f.owner.retire(channel);
  await f.owner.settle();
  expect(f.owner.dropped(channel)).toBe(false);
  await finish();
  await until(() => f.owner.dropped(channel), "the owner's drop report");
});

test("a released root is reported dropped only once the work its images accepted has completed", async () => {
  const { f, channel, finish } = await heldSpawn();
  // The page retires the images and releases their root while the spawn still writes the root.
  f.owner.retire(channel);
  f.owner.retire(f.rootChannel);
  f.owner.releaseRoot();
  await f.owner.settle();
  expect(f.owner.rootDropped()).toBe(false);
  await finish();
  await until(() => f.owner.rootDropped(), "the owner's root drop report");
});

test("a released root with no work in flight is reported dropped once its images are retired", async () => {
  const f = fixture();
  f.owner.retire(f.spawnChannel);
  f.owner.releaseRoot();
  await f.owner.settle();
  // The root's own image is still registered, and holds the root's directory and pipe registry.
  expect(f.owner.rootDropped()).toBe(false);
  f.owner.retire(f.rootChannel);
  await until(() => f.owner.rootDropped(), "the owner's root drop report");
});

test("an image's attachment still in flight never holds another image's child out of admission", async () => {
  const f = fixture();
  // The spawning image's attach(1) is posted but not yet delivered to the page.
  const port = f.spawnChannel.attachments;
  const post = port.postMessage.bind(port);
  const inFlight: Parameters<typeof post>[0][] = [];
  port.postMessage = (message) => void inFlight.push(message);
  await f.spawn();
  // The root's own image spawns a child that needs no attachment.
  const other = await publishHostSpawn(f.client, f.root.pid, request);
  let admitted = false;
  void f.owner.admitted(other).then(() => (admitted = true));
  await until(() => admitted, "the unrelated child's admission");
  expect(inFlight.length).toBeGreaterThan(0);
  for (const message of inFlight) post(message);
});

/** A spawned child's page attach, held for the first child until `release`. */
function heldAttach(rollback: () => Promise<void> = async () => {}) {
  const gate = Promise.withResolvers<void>();
  const attaching: number[] = [];
  const rolledBack: number[] = [];
  const attachSpawned = async (_template: unknown, child: { contextKey: number }) => {
    attaching.push(child.contextKey);
    if (attaching.length === 1) await gate.promise;
    return {
      identity: { contextKey: child.contextKey } as never,
      kernelFds: [],
      publish() {},
      async rollback() {
        await rollback();
        rolledBack.push(child.contextKey);
      },
    } satisfies StagedSuccessor;
  };
  return { attachSpawned, attaching, rolledBack, release: () => gate.resolve() };
}

test("a child's filesystem attach still pending never holds another image's child out of admission", async () => {
  const held = heldAttach();
  const f = fixture({ attachSpawned: held.attachSpawned });
  const first = f.spawn();
  await until(() => held.attaching.length === 1, "the first child's attach");
  // The root's own image spawns a child while the first attach is held.
  const other = await publishHostSpawn(f.client, f.root.pid, request);
  let admitted = false;
  void f.owner.admitted(other).then(() => (admitted = true));
  await until(() => admitted, "the unrelated child's admission");
  expect(f.launched.map((context) => context.pid)).toEqual([other]);
  held.release();
  await first;
});

test("a refused child's attach rollback runs off the shared admission queue", async () => {
  const undo = Promise.withResolvers<void>();
  const held = heldAttach(() => undo.promise);
  const f = fixture({ attachSpawned: held.attachSpawned });
  // The spawning image breaks its attachment protocol: its child is refused after attaching.
  const port = f.spawnChannel.attachments;
  port.postMessage = (
    (post) => (message: Parameters<typeof post>[0]) =>
      post(message.type === "attach" ? { ...message, id: 0 } : message)
  )(port.postMessage.bind(port));
  held.release();
  const first = await f.spawn();
  await until(() => held.attaching.length === 1, "the refused child's attach");
  // Its rollback is held; another image's child still admits.
  const other = await publishHostSpawn(f.client, f.root.pid, request);
  let admitted = false;
  void f.owner.admitted(other).then(() => (admitted = true));
  await until(() => admitted, "the unrelated child's admission");
  expect(held.rolledBack).toEqual([]);
  // The refused child confirms only once its rollback finished.
  expect(controlLoad(workerProcessState(f.owner.transport(first.pid)).confirmed)).toBe(0);
  undo.resolve();
  await until(() => held.rolledBack.length === 1, "the refused child's rollback");
});

/** Fail a descriptor import after reservation and park its staged rollback behind `undo`. */
async function parkFailedImport() {
  const undo = Promise.withResolvers<void>();
  const held = heldAttach(() => undo.promise);
  let imported = false;
  const f = fixture({
    attachSpawned: held.attachSpawned,
    importDescriptor() {
      imported = true;
      throw new Error("descriptor import failed");
    },
  });
  held.release();
  const first = await f.spawn();
  await until(() => imported, "the failing descriptor import");
  return { f, held, undo, first, firstTransport: f.owner.transport(first.pid) };
}

test("a failed descriptor import runs rollback off-queue and blocks confirmation until cleanup finishes", async () => {
  const { f, held, undo, firstTransport } = await parkFailedImport();
  // While rollback is held, an unrelated image's child must still admit immediately.
  const other = await publishHostSpawn(f.client, f.root.pid, request);
  let admitted = false;
  void f.owner.admitted(other).then(() => (admitted = true));
  await until(() => admitted, "the unrelated child's admission");
  expect(held.rolledBack).toEqual([]);
  // A kill plus broker pump while rollback is held must not prematurely confirm the child.
  claimOutcome(workerProcessState(firstTransport).signals.outcome, { kind: "signaled", code: 9 });
  f.broker.pump();
  expect(controlLoad(workerProcessState(firstTransport).confirmed)).toBe(0);
  undo.resolve();
  await until(() => held.rolledBack.length === 1, "the failed child's rollback");
  await until(
    () => controlLoad(workerProcessState(firstTransport).confirmed) === 1,
    "the failed child's confirmation",
  );
  expect(f.launched.map((context) => context.pid)).toEqual([other]);
});

test("a throwing onAdmitted hook still retires and confirms the reserved child", async () => {
  const held = heldAttach();
  let failNext = true;
  const f = fixture({
    attachSpawned: held.attachSpawned,
    onAdmitted() {
      if (!failNext) return;
      failNext = false;
      throw new Error("observation owner differs from admission");
    },
  });
  held.release();
  const failed = await publishHostSpawn(f.client, f.root.pid, request);
  await f.owner.admitted(failed);
  const failedTransport = f.owner.transport(failed);
  await until(() => held.rolledBack.length === 1, "the failed child's rollback");
  await until(
    () =>
      controlLoad(workerProcessState(failedTransport).confirmed) === 1 &&
      f.supervisor.get(failed)?.result !== null,
    "the failed child's confirmation",
  );
  expect(readOutcome(workerProcessState(failedTransport).signals.outcome)).toMatchObject({
    kind: "start-failed",
  });
  const record = f.supervisor.get(failed);
  expect(record?.result?.kind).toBe("start-failed");
  expect(record?.retirement?.kind).toBe("complete");
  // An unrelated child afterwards still admits and launches normally.
  const other = await publishHostSpawn(f.client, f.root.pid, request);
  await f.owner.admitted(other);
  await until(() => f.launched.some((context) => context.pid === other), "the later launch");
});

test("disposing the transport broker while failed admission rollback is parked confirms once rollback succeeds", async () => {
  const { f, held, undo, first, firstTransport } = await parkFailedImport();
  f.broker.dispose();
  f.supervisor.dispose();
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  expect(findDirectoryProcess(f.root, first.pid)).toBeDefined();
  expect(controlLoad(workerProcessState(firstTransport).confirmed)).toBe(0);
  undo.resolve();
  await f.broker.settled();
  expect(held.rolledBack).toHaveLength(1);
  expect(f.launched).toEqual([]);
  // Root was also disposed, so confirming the child retires its orphan row.
  expect(findDirectoryProcess(f.root, first.pid)).toBeUndefined();
});

test("a failed rollback during transport broker disposal keeps shared confirmation blocked", async () => {
  const { f, undo, first, firstTransport } = await parkFailedImport();
  f.broker.dispose();
  f.supervisor.dispose();
  undo.reject(new Error("rollback failed"));
  await f.broker.settled();
  expect(f.launched).toEqual([]);
  expect(findDirectoryProcess(f.root, first.pid)).toBeDefined();
  expect(controlLoad(workerProcessState(firstTransport).confirmed)).toBe(0);
});
