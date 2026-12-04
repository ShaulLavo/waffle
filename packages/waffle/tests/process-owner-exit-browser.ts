import { commandOwners, releaseCommandRoot } from "../browser/command-owner.js";
import type { OwnerRoots } from "../browser/process-broker/owner-roots.js";
import { ProcessOwnerHost } from "../browser/process-broker/process-owner.js";
import type { ProcessImages } from "../browser/process-broker/process-images.js";
import { FilesystemStartupStopError, SharedFilesystem } from "../browser/shared-fs.js";
import { allocateSharedControl } from "../memory/control.js";
import { bytes, declareSharedMemoryPlatform, SharedMemoryLedger } from "../memory/reservations.js";
import { commandTransferBytes } from "../proc/command-transfer.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { ProcessErrno, ProcessError } from "../proc/types.js";
import {
  createWorkerProcessTransport,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { createRuntime } from "../runtime.js";

async function until(check: () => boolean, outcome: string): Promise<void> {
  const deadline = performance.now() + 15_000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(outcome);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function boundedLedger() {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(512 * 1024 ** 2),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: true },
  });
  const ledger = new SharedMemoryLedger(platform, undefined, () => ({ register() {} }));
  Reflect.set(globalThis, Symbol.for("waffle.shared-memory.ledger"), ledger);
  const holders = Reflect.get(ledger, "holders") as Map<number, unknown>;
  const values = Reflect.get(ledger, "values") as WeakMap<SharedArrayBuffer, { id: number }>;
  return { platform, charged: (buffer: SharedArrayBuffer) => holders.has(values.get(buffer)!.id) };
}

/** @browserEntry Observe command-root charges and image holds during the owner's stop. */
export async function ownerExit(retry: boolean, exitProof = true) {
  const { platform, charged } = boundedLedger();
  const runtime = createRuntime({ sharedMemory: platform, workers: { fs: "/fs-worker.js" } });
  const command = await commandOwners.get(runtime)!();
  const host = (Reflect.get(command.broker, "owners") as OwnerRoots).host;
  const images = Reflect.get(command.broker, "images") as ProcessImages;
  const filesystem = command.identity();
  // Finish the kernel's own lock handshake before exercising an owner without Web Locks.
  await runtime.filesystem.ready();
  const transport = (): WorkerProcessTransport => {
    const root = createWorkerProcessTransport({ identity: runtime.identities.buffer });
    return {
      ...root,
      commandTransfer: allocateSharedControl(commandTransferBytes(root.directory)),
      data: { pipeRegistry: new PipePublicationRegistry().handle() },
    };
  };
  const root = transport();
  const late = transport();
  const words = new Int32Array(root.directory, root.directory.byteLength - 8);
  try {
    const key = host.registerRoot(root, filesystem);
    const lateKey = host.registerRoot(late, filesystem);
    const image = host.registerHostImage(key, root, filesystem);
    const spare = host.registerHostImage(lateKey, late, filesystem);
    // An invalid command completes without launching a guest. The real owner has all four
    // registrations before it answers.
    if (!exitProof)
      Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
    try {
      await host.spawn(image, { executable: "", bindings: [], resources: [], cells: [] } as never);
      throw new Error("Expected the owner to refuse the invalid command");
    } catch (error: unknown) {
      if (!(error instanceof ProcessError) || error.errno !== ProcessErrno.INVAL) throw error;
    } finally {
      if (!exitProof) Reflect.deleteProperty(navigator, "locks");
    }
    const worker = Reflect.get(host, "worker") as Worker;
    const backings = Reflect.get(host, "ownerBackings") as Map<number, unknown>;
    const stop = worker.terminate.bind(worker);
    worker.terminate = () => {
      if (!retry) return stop();
      worker.terminate = stop;
      throw new Error("injected terminate refusal");
    };
    worker.postMessage({ type: "spin", key });
    await until(() => Atomics.load(words, 0) !== 0, "The owner did not start writing");
    const early = host.releaseRoot(key);
    images.rootRetired(root, true, early);
    releaseCommandRoot(root);
    host.dispose();
    if (retry) {
      if (!host.stopFailure) throw new Error("The failed stop was hidden");
      host.retryStop();
    }
    const delayed = host.releaseRoot(lateKey);
    images.rootRetired(late, true, delayed);
    releaseCommandRoot(late);
    // Let any refund reactions run, then look for a write from the owner after those reactions.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const atReturn = Atomics.load(words, 0);
    await until(
      () => Atomics.load(words, 0) !== atReturn,
      "No owner write after terminate returned",
    );
    const observed = {
      earlyCharged: charged(root.directory),
      lateCharged: charged(late.directory),
      imageHeld: backings.has(image),
      spareHeld: backings.has(spare),
    };
    Atomics.store(words, 1, 1);
    if (!exitProof) return observed;
    await until(
      () => !charged(root.directory) && !charged(late.directory) && backings.size === 0,
      "Proven exit did not release both roots and their image holds",
    );
    return observed;
  } finally {
    Atomics.store(words, 1, 1);
    await runtime.dispose();
    Reflect.deleteProperty(globalThis, Symbol.for("waffle.shared-memory.ledger"));
  }
}

/** @browserEntry Observe a lane charge and page guard during the kernel's stop. */
export async function kernelExit() {
  const { platform, charged } = boundedLedger();
  const worker = new Worker("/busy-exit-fs-worker.js", { type: "module" });
  const runtime = createRuntime({ sharedMemory: platform, workers: { fs: () => worker } });
  await runtime.filesystem.ready();
  const command = await commandOwners.get(runtime)!();
  const create = SharedFilesystem.prototype.createPrivateIdentity;
  const filesystems: SharedFilesystem[] = [];
  SharedFilesystem.prototype.createPrivateIdentity = function () {
    filesystems.push(this);
    return create.call(this);
  };
  const identity = command.identity();
  SharedFilesystem.prototype.createPrivateIdentity = create;
  const fs = filesystems[0]!;
  const lane = fs.connect(identity);
  const words = new Int32Array(lane.sab, lane.sab.byteLength - 8);
  const stop = worker.terminate.bind(worker);
  let requested = false;
  worker.terminate = () => {
    stop();
    requested = true;
  };
  try {
    worker.postMessage({ type: "spin", lane: lane.sab });
    // The lane's per-process release failed. Only the kernel's exit can return its charge.
    const exitProcess = fs.host.exitProcess.bind(fs.host);
    fs.host.exitProcess = (pid) =>
      pid === lane.pid
        ? Promise.reject(new Error("injected lane release failure"))
        : exitProcess(pid);
    await fs.exitSpawned(lane.pid).catch(() => {});
    fs.releaseLanes(lane);
    const guard = Symbol.for("waffle.runtime.owner");
    const owner = Reflect.get(globalThis, guard);
    const disposed = runtime.dispose();
    void disposed.catch(() => {});
    await until(() => requested, "The kernel was not asked to stop");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const atReturn = Atomics.load(words, 0);
    await until(
      () => Atomics.load(words, 0) !== atReturn,
      "No kernel write after terminate returned",
    );
    const observed = {
      laneCharged: charged(lane.sab),
      kernelUnproven: !fs.stopped,
      guardHeld: Reflect.get(globalThis, guard) === owner,
    };
    Atomics.store(words, 1, 1);
    await disposed;
    if (!fs.stopped || charged(lane.sab) || Reflect.get(globalThis, guard) === owner)
      throw new Error("Proven kernel exit did not finish disposal and return the lane");
    return observed;
  } finally {
    Atomics.store(words, 1, 1);
    lane.port.close();
    await runtime.dispose();
    Reflect.deleteProperty(globalThis, Symbol.for("waffle.shared-memory.ledger"));
  }
}

/** @browserEntry Startup aborts without an exit proof and leaves the page guard held. */
export function kernelStartupWithoutExitProof() {
  const { platform } = boundedLedger();
  Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
  const opening = new Error("injected startup observer failure");
  try {
    createRuntime({
      sharedMemory: platform,
      workers: { fs: "/fs-worker.js" },
      onStartupStage() {
        throw opening;
      },
    });
    throw new Error("The startup observer did not abort construction");
  } catch (error: unknown) {
    return {
      startupReportedUnproven:
        error instanceof FilesystemStartupStopError && error.cause === opening,
      guardHeld: Reflect.has(globalThis, Symbol.for("waffle.runtime.owner")),
    };
  } finally {
    Reflect.deleteProperty(navigator, "locks");
    Reflect.deleteProperty(globalThis, Symbol.for("waffle.shared-memory.ledger"));
  }
}

/** @browserEntry Cancel owner startup while a root, two images and their requests are queued. */
export async function ownerStartupWithQueuedBacking() {
  const fs = new SharedFilesystem({ worker: "/fs-worker.js" });
  const worker = new Worker("/process-owner-worker.ts", { type: "module" });
  worker.postMessage = (message: { type: string }) => {
    if (message.type !== "holdExitLock") throw new Error("The owner has no lock yet");
  };
  const host = new ProcessOwnerHost({
    worker: () => worker,
    allocate: (size) => new SharedArrayBuffer(size),
    launch() {},
    fault() {},
  });
  try {
    const root = createWorkerProcessTransport();
    root.data = { pipeRegistry: new PipePublicationRegistry().handle() };
    const filesystem = fs.createIdentity();
    const key = host.registerRoot(root, filesystem);
    const image = host.registerImage(key, root, filesystem);
    const hostImage = host.registerHostImage(key, root, filesystem);
    const request = { cells: [root.directory] };
    image.channel.port.postMessage({ id: 1, request });
    const spawn = host.spawn(hostImage, request as never).catch((error: unknown) => error);
    const release = host.releaseRoot(key);
    let released = false;
    void release.then((proof) => (released = proof));
    await Promise.resolve();
    const waitedForQueue = !released;
    host.dispose();
    const holds = Reflect.get(host, "ownerBackings") as Map<number, unknown>;
    return {
      waitedForQueue,
      unsentReleased: await release,
      holdsDropped: holds.size === 0,
      spawnRejected: (await spawn) instanceof ProcessError,
    };
  } finally {
    host.dispose();
    await fs.dispose();
  }
}
