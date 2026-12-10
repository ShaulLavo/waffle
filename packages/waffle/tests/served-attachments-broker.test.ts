import { expect, test } from "bun:test";
import { BrowserProcessBroker } from "../browser/process-broker.js";
import { bytes } from "../memory/reservations.js";
import { ownerLaneTurns } from "../proc/owner/client-lane.js";
import { bindOwnerAttachmentPort } from "../proc/owner/worker-transport.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessTable } from "../proc/table.js";
import { createWorkerProcessTransport, ownerAttachmentPort } from "../proc/worker-client.js";
import { WorkerPipeHost } from "../proc/worker-pipes.js";
import type { KernelEndpointServer } from "../vfs/worker/host-client.js";
import { testReservations } from "./fixtures/shared-memory-platform.js";
import { inProcessOwner, spawnableFilesystem } from "./owner-page-helpers.js";
import { createTestVfsIdentity } from "./vfs-test-fs.js";

const HANG = Symbol("hang");
/** Generous: it only turns a hang into a failure. */
const HANG_CAP_MS = 5_000;
/** Longer than the hang cap, so a hang fails with its own message. */
const TEST_CAP_MS = 20_000;

/** `promise`'s value; a map that hangs fails the test instead. */
async function settled<T>(promise: Promise<T>): Promise<T> {
  const result = await Promise.race([
    promise,
    new Promise<typeof HANG>((resolve) => setTimeout(() => resolve(HANG), HANG_CAP_MS)),
  ]);
  if (result === HANG) throw new Error("the kernel's map was never answered");
  return result;
}

/**
 * The fs context the kernel names as the installer. A runtime root's own lanes belong to no child
 * image, so it names no root and the page waits on every root's notices.
 */
const INSTALLER = 1_000;

/** A broker with one adopted runtime root, and the endpoint server it hands the fs kernel. */
async function brokerRoot() {
  const identities = new ProcessIdentityAllocator();
  const filesystem = spawnableFilesystem({
    connect(): never {
      throw new Error("unused");
    },
    revoke() {},
    reap() {},
    async quiesce() {},
  });
  const server = Promise.withResolvers<KernelEndpointServer>();
  filesystem.serveKernelEndpoints = (served) => {
    server.resolve(served);
    return Promise.resolve();
  };
  const reservations = testReservations();
  const broker = new BrowserProcessBroker({
    processOwnerWorker: inProcessOwner().source,
    reservations,
    identities,
    table: new ProcessTable(identities),
    registry: new ExecutableRegistry(),
    filesystem,
    launch() {
      throw new Error("unused");
    },
  });
  const root = createWorkerProcessTransport({
    pid: identities.pid(),
    job: identities.job(),
    identity: identities.buffer,
  });
  const registry = new PipePublicationRegistry({
    allocate: (initial, maximum) =>
      reservations.buffer("pipe-registry", {
        kind: "growable-buffer",
        initial,
        maximum: bytes(maximum),
      }),
  });
  registry.registerProcess(root.pid);
  root.data = { filesystem: createTestVfsIdentity(), pipeRegistry: registry.handle() };
  await broker.adoptRuntimeRoot(root, { memory: [], stop() {} });
  return { broker, root, registry, server: await server.promise };
}

test(
  "the broker serves a waiting pipe map once its notice is attached, and an unknown one once nothing is in flight",
  async () => {
    const { broker, root, registry, server } = await brokerRoot();
    const owner = broker.processOwner(root.pid);
    const counted = ownerAttachmentPort(owner);
    // Posts a notice the lane counted earlier, as a notice already counted but not yet posted.
    const precounted = bindOwnerAttachmentPort(owner.attachments, () => {});
    let post = counted;
    const host = new WorkerPipeHost({
      transport: root,
      registry,
      notice: (handle) => post.postPipe(handle),
    });
    const pipes: (readonly [{ close(): void }, { close(): void }])[] = [];
    try {
      // Another notice of the root is counted and stays in flight, so only the pipe's own notice
      // can answer its map.
      ownerLaneTurns(owner).lane.announce();
      const pipe = host.createPipe();
      pipes.push(pipe);
      const id = pipe[0].handle().id;
      expect((await settled(server.map(id, INSTALLER)))?.id).toBe(id);

      // A pipe the page never learns of waits while the other notice is in flight, and is
      // answered unknown once it arrives.
      const unknown = server.map("never-noticed", INSTALLER);
      post = precounted;
      pipes.push(host.createPipe());
      expect(await settled(unknown)).toBeUndefined();
    } finally {
      for (const [reader, writer] of pipes) {
        reader.close();
        writer.close();
      }
      await broker.dispose();
    }
  },
  TEST_CAP_MS,
);

test(
  "the broker answers a cursor never posted once the root's notice in flight arrives",
  async () => {
    const { broker, root, registry, server } = await brokerRoot();
    const owner = broker.processOwner(root.pid);
    // Posts a notice the lane counted earlier, as a notice already counted but not yet posted.
    const precounted = bindOwnerAttachmentPort(owner.attachments, () => {});
    const host = new WorkerPipeHost({
      transport: root,
      registry,
      notice: (handle) => precounted.postPipe(handle),
    });
    let pipe: readonly [{ close(): void }, { close(): void }] | undefined;
    try {
      // A counted notice is in flight, so the request waits: the post may still be on its way.
      ownerLaneTurns(owner).lane.announce();
      const unknown = server.cursor("never-posted", INSTALLER);
      // The notice arrives, and only the cursors' wake can answer the request.
      pipe = host.createPipe();
      expect(await settled(unknown)).toBeUndefined();
    } finally {
      pipe?.[0].close();
      pipe?.[1].close();
      await broker.dispose();
    }
  },
  TEST_CAP_MS,
);
