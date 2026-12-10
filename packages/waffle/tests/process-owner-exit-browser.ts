import { commandOwners, releaseCommandRoot } from "../browser/command-owner.js";
import type { OwnerRoots } from "../browser/process-broker/owner-roots.js";
import {
  ProcessOwnerHost,
  type ProcessOwnerChannel,
} from "../browser/process-broker/process-owner.js";
import type { ProcessImages } from "../browser/process-broker/process-images.js";
import type { RootDirectories } from "../browser/process-broker/root-directories.js";
import { ReadyWorkerPool } from "../browser/process-broker/worker-pool.js";
import { FilesystemStartupStopError, SharedFilesystem } from "../browser/shared-fs.js";
import type { RuntimeWorkerRequest } from "../browser/worker.js";
import { allocateSharedControl } from "../memory/control.js";
import { bytes, declareSharedMemoryPlatform, SharedMemoryLedger } from "../memory/reservations.js";
import { commandTransferBytes } from "../proc/command-transfer.js";
import { atomicsWaitAsyncFor } from "../proc/intrinsics/host.js";
import { OwnerRequestLane } from "../proc/owner/lane.js";
import { encodeOwnerRequest } from "../proc/owner/request-codec.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { ProcessErrno, ProcessError } from "../proc/types.js";
import {
  createWorkerProcessTransport,
  workerProcessState,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { defineProgramPackage, installPrograms } from "../programs/index.js";
import { createRuntime } from "../runtime.js";
import { createPageOpfsIo } from "../vfs/worker/opfs-io-host.js";
import { interceptEventHandler } from "./fixtures/event-handler-property.js";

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
  return {
    platform,
    ledger,
    charged: (buffer: SharedArrayBuffer) => holders.has(values.get(buffer)!.id),
  };
}

function observeExitHint(prefix: string) {
  const locks = navigator.locks;
  const request = locks.request;
  let granted = false;
  locks.request = function (this: LockManager, ...args: unknown[]) {
    const [name, options, callback] = args;
    if (typeof name !== "string" || !name.startsWith(prefix) || typeof callback !== "function")
      return Reflect.apply(request, this, args);
    return Reflect.apply(request, this, [
      name,
      options,
      (lock: Lock | null) => {
        granted = !!lock;
        return Reflect.apply(callback, undefined, [lock]);
      },
    ]);
  };
  return {
    async steal() {
      const { held } = await locks.query();
      const name = held?.find((lock) => lock.name?.startsWith(prefix))?.name;
      if (!name) throw new Error("The Worker did not hold its exit lock");
      await request.call(locks, name, { steal: true }, () => {});
      await until(() => granted, "The forged exit hint did not reach the page");
    },
    restore() {
      locks.request = request;
    },
  };
}

function settledOutcome(pending: Promise<void>): { done?: boolean; error?: unknown } {
  const outcome: { done?: boolean; error?: unknown } = {};
  void pending.then(
    () => (outcome.done = true),
    (error: unknown) => Object.assign(outcome, { done: true, error }),
  );
  return outcome;
}

function rootLaneCount(ledger: SharedMemoryLedger): number {
  return ledger.snapshot().holders.filter(({ label }) => label === "filesystem-root").length;
}

/**
 * A runtime whose `workers.fs` fixture stands in for the kernel Worker the runtime starts by
 * itself: the fixture runs the real kernel, so its lanes went only to the runtime's own Worker.
 * An embedder's `workers.fs` keeps every process lane charged (#982); `embedder` keeps that rule.
 */
function runtimeWithKernel(
  worker: Worker,
  platform: ReturnType<typeof boundedLedger>["platform"],
  embedder = false,
  filesystem?: { readonly shutdownTimeoutMs?: number },
) {
  const options = {
    sharedMemory: platform,
    workers: { fs: () => worker },
    ...(filesystem ? { filesystem } : {}),
  };
  if (embedder) return createRuntime(options);
  const handOut = SharedFilesystem.prototype.handOutLanes;
  SharedFilesystem.prototype.handOutLanes = () => {};
  try {
    return createRuntime(options);
  } finally {
    SharedFilesystem.prototype.handOutLanes = handOut;
  }
}

function decodeLaneResult(result: number): number {
  if (result < 0) throw new ProcessError(-result, "spawn refused");
  return result;
}

async function waitLaneResult(
  lane: OwnerRequestLane,
  id: number,
  wake: Int32Array,
): Promise<number> {
  for (;;) {
    const seq = Atomics.load(wake, 0);
    const result = lane.result(id);
    if (result !== undefined) return decodeLaneResult(result);
    const wait = atomicsWaitAsyncFor(wake, 0, seq, 15_000);
    if (wait.async && (await wait.value) === "timed-out")
      throw new Error("The owner did not answer the invalid command");
  }
}

async function publishInvalid(
  host: ProcessOwnerHost,
  key: number,
  channel: ProcessOwnerChannel,
  transport: WorkerProcessTransport,
): Promise<void> {
  const lane = new OwnerRequestLane({ lane: channel.lane, body: channel.body }, channel.doorbell);
  const wake = workerProcessState(transport).wake;
  await host.hostSpawn(key, () => {
    const id = lane.publish(new Uint8Array(0));
    return waitLaneResult(lane, id, wake);
  });
}

/** @browserEntry Observe command-root charges and image holds during the owner's stop. */
export async function ownerExit({
  retry = false,
  exitProof = true,
  forgedHint = false,
  lateRefund = false,
} = {}) {
  const { platform, charged } = boundedLedger();
  const hint = forgedHint ? observeExitHint("waffle-process-owner-exit-") : undefined;
  const runtime = createRuntime({
    sharedMemory: platform,
    workers: { fs: "/fs-worker.js", notification: "/notification-worker.js" },
  });
  const command = await commandOwners.get(runtime)!();
  const host = (Reflect.get(command.broker, "owners") as OwnerRoots).host;
  const images = Reflect.get(command.broker, "images") as ProcessImages;
  const { rootDirectories } = Reflect.get(images, "owners") as { rootDirectories: RootDirectories };
  // These roots never entered the broker's root table: show each to the one retirement lookup.
  const retire = (retired: WorkerProcessTransport, dropped: Promise<boolean>) => {
    const transportFor = rootDirectories.transportFor;
    rootDirectories.transportFor = (pid) => (pid === retired.pid ? retired : undefined);
    try {
      images.rootRetired(retired.pid, true, dropped);
    } finally {
      rootDirectories.transportFor = transportFor;
    }
  };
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
  if (root.pid === late.pid) throw new Error("The fixture needs two distinct root pids");
  const words = new Int32Array(root.directory, root.directory.byteLength - 8);
  try {
    const key = host.registerRoot(root, filesystem);
    const lateKey = host.registerRoot(late, filesystem);
    const image = host.registerImage(key, root, filesystem, "command");
    const spare = host.registerImage(lateKey, late, filesystem, "command");
    const lane = lateRefund ? host.registerImage(lateKey, late, filesystem, "guest") : undefined;
    // An invalid command completes without launching a guest. The real owner has all four
    // registrations before it answers.
    if (!exitProof)
      Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
    try {
      await publishInvalid(host, image.key, image.channel, root);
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
      if (hint || lateRefund) return;
      if (!retry) return stop();
      worker.terminate = stop;
      throw new Error("injected terminate refusal");
    };
    worker.postMessage({ type: "spin", key });
    await until(() => Atomics.load(words, 0) !== 0, "The owner did not start writing");
    const early = host.releaseRoot(key);
    retire(root, early);
    releaseCommandRoot(root);
    if (lane) host.imageStopped(lane.key, true);
    host.dispose();
    if (retry) {
      if (!host.stopFailure) throw new Error("The failed stop was hidden");
      host.retryStop();
    }
    const delayed = host.releaseRoot(lateKey);
    retire(late, delayed);
    releaseCommandRoot(late);
    if (hint) await hint.steal();
    if (lateRefund) await runtime.dispose();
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
      imageHeld: backings.has(image.key),
      spareHeld: backings.has(spare.key),
      laneCharged: !lane || charged(lane.channel.lane),
    };
    if (hint || lateRefund) stop();
    Atomics.store(words, 1, 1);
    if (!exitProof) return observed;
    await until(() => backings.size === 0, "Proven exit did not drop the owner's holds");
    await new Promise((resolve) => setTimeout(resolve, 0));
    return {
      ...observed,
      earlyRefunded: !charged(root.directory),
      lateRefunded: !charged(late.directory),
      laneRefunded: !lane || !charged(lane.channel.lane),
    };
  } finally {
    hint?.restore();
    Atomics.store(words, 1, 1);
    await runtime.dispose();
    Reflect.deleteProperty(globalThis, Symbol.for("waffle.shared-memory.ledger"));
  }
}

/**
 * @browserEntry Observe a lane charge and page guard during the kernel's stop. With `embedder`,
 * the proven exit finishes disposal but returns no lane the embedder's Worker received.
 */
export async function kernelExit({ forgedHint = false, embedder = false } = {}) {
  const { platform, charged } = boundedLedger();
  const hint = forgedHint ? observeExitHint("waffle-vfs-kernel-exit-") : undefined;
  const worker = new Worker("/busy-exit-fs-worker.js", { type: "module" });
  const runtime = runtimeWithKernel(worker, platform, embedder);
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
  // The runtime marks every `workers.fs` Worker as the embedder's; this one serves our own kernel.
  if (!embedder) Reflect.set(fs, "embedderKernel", false);
  const lane = fs.connect(identity);
  const words = new Int32Array(lane.sab, lane.sab.byteLength - 8);
  const stop = worker.terminate.bind(worker);
  let requested = false;
  worker.terminate = () => {
    if (!hint) stop();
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
    if (hint) await hint.steal();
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
    if (hint) stop();
    Atomics.store(words, 1, 1);
    await disposed;
    if (!fs.stopped || Reflect.get(globalThis, guard) === owner)
      throw new Error("Proven kernel exit did not finish disposal");
    if (charged(lane.sab) !== embedder)
      throw new Error(
        embedder
          ? "Proven kernel exit returned a lane the embedder's Worker received"
          : "Proven kernel exit did not return the lane",
      );
    return observed;
  } finally {
    hint?.restore();
    Atomics.store(words, 1, 1);
    lane.port.close();
    await runtime.dispose();
    Reflect.deleteProperty(globalThis, Symbol.for("waffle.shared-memory.ledger"));
  }
}

/**
 * @browserEntry A kernel that refused startup is terminated at once. Disposal must not ask it to
 * shut down: a terminated Worker never answers, even before its exit is proven.
 */
export async function refusedStartupDisposal() {
  const { platform } = boundedLedger();
  // The real kernel refuses `init` with EINVAL for a negative tmpfs budget.
  const runtime = createRuntime({
    sharedMemory: platform,
    workers: { fs: "/fs-worker.js" },
    filesystemBudget: { tmpfsBytes: -1 },
  });
  const guard = Symbol.for("waffle.runtime.owner");
  const startupError: unknown = await runtime.filesystem.ready().then(
    () => undefined,
    (error: unknown) => error,
  );
  const outcome: { done?: boolean; error?: unknown } = {};
  const disposed = runtime.dispose();
  void disposed.then(
    () => (outcome.done = true),
    (error: unknown) => Object.assign(outcome, { done: true, error }),
  );
  try {
    await until(() => !!outcome.done, "Disposal waited on a refused, terminated kernel");
    return {
      startupRefused: /Invalid tmpfs memory budget/.test(String(startupError)),
      disposalSettled: outcome.error === undefined || outcome.error === startupError,
      guardReleased: !Reflect.has(globalThis, guard),
    };
  } finally {
    // A disposal that never settles is the failure itself: waiting on it would hide the report.
    if (outcome.done) await disposed.catch(() => {});
    Reflect.deleteProperty(globalThis, Symbol.for("waffle.shared-memory.ledger"));
  }
}

/**
 * @browserEntry Dispose a live kernel whose initial lifetime handshake never arrived. It was sent
 * nothing, so disposal asks it nothing either, and no shutdown deadline can fail it as lost.
 */
export async function kernelStartupWithoutHandshake() {
  const { platform } = boundedLedger();
  const worker = new Worker("/fs-worker.js", { type: "module" });
  const send = worker.postMessage;
  const stop = worker.terminate.bind(worker);
  const shutdownTimeoutMs = 50;
  const sent: string[] = [];
  let handshake: unknown;
  let initSent = false;
  let stopped = false;
  worker.postMessage = (...args: [message: { type: string }, transfer?: unknown]) => {
    const [message] = args;
    sent.push(message.type);
    if (message.type === "holdLifetime") {
      handshake = message;
      return;
    }
    if (message.type === "init") initSent = true;
    Reflect.apply(send, worker, args);
  };
  worker.terminate = () => {
    stopped = true;
    stop();
  };
  const runtime = createRuntime({
    sharedMemory: platform,
    filesystem: { shutdownTimeoutMs },
    workers: { fs: () => worker },
  });
  const disposed = runtime.dispose();
  let done = false;
  void disposed.then(
    () => (done = true),
    () => (done = true),
  );
  try {
    await until(() => done, "Disposal waited for the missing kernel handshake");
    await disposed;
    await new Promise((resolve) => setTimeout(resolve, shutdownTimeoutMs * 3));
    return {
      admissionCancelled: !!handshake && !initSent && stopped,
      guardReleased: !Reflect.has(globalThis, Symbol.for("waffle.runtime.owner")),
      askedNothing: !sent.includes("endParkedWaits"),
      notLost: runtime.filesystem.state.status === "disposed",
    };
  } finally {
    if (!stopped && handshake) send.call(worker, handshake);
    await disposed.catch(() => {});
    Reflect.deleteProperty(globalThis, Symbol.for("waffle.shared-memory.ledger"));
  }
}

function interceptLifetimeReply(worker: Worker, afterReply: boolean, onReply: () => void): void {
  const descriptor = Object.getOwnPropertyDescriptor(Worker.prototype, "onmessage")!;
  let listener: ((this: Worker, event: MessageEvent) => unknown) | null = null;
  let seen = false;
  const wrap = (handler: (this: Worker, event: MessageEvent) => unknown) => {
    return function (this: Worker, event: MessageEvent) {
      const data = event.data as { readonly type?: string } | null;
      if (data?.type !== "worker-lifetime" || seen) return handler.call(this, event);
      seen = true;
      if (!afterReply) {
        onReply();
        return handler.call(this, event);
      }
      const result = handler.call(this, event);
      onReply();
      return result;
    };
  };
  interceptEventHandler(worker, "onmessage", {
    get: () => listener,
    set(handler: ((this: Worker, event: MessageEvent) => unknown) | null) {
      listener = handler;
      descriptor.set!.call(worker, handler ? wrap(handler) : null);
    },
  });
}

/**
 * @browserEntry Dispose a live kernel on either side of its lifetime reply, before the init
 * microtask runs. Both send only `holdLifetime -> terminate`, resolve cleanly, and clear the guard.
 */
export async function kernelStartupCancelAtLifetimeReply({ afterReply = false } = {}) {
  const { platform } = boundedLedger();
  const worker = new Worker("/fs-worker.js", { type: "module" });
  const send = worker.postMessage;
  const stop = worker.terminate.bind(worker);
  const events: string[] = [];
  let disposed: Promise<void> | undefined;
  let replySeen = false;
  worker.postMessage = (...args: [message: { type: string }, transfer?: unknown]) => {
    events.push(args[0].type);
    Reflect.apply(send, worker, args);
  };
  worker.terminate = () => {
    events.push("terminate");
    stop();
  };
  interceptLifetimeReply(worker, afterReply, () => {
    replySeen = true;
    disposed = runtime.dispose();
  });
  const runtime = createRuntime({
    sharedMemory: platform,
    filesystem: { shutdownTimeoutMs: 50 },
    workers: { fs: () => worker },
  });
  try {
    await until(() => replySeen && disposed !== undefined, "The lifetime reply never arrived");
    const error: unknown = await disposed!.then(
      () => undefined,
      (err: unknown) => err,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    return {
      replySeen,
      eventsExact: events.length === 2 && events[0] === "holdLifetime" && events[1] === "terminate",
      disposedCleanly: error === undefined,
      guardReleased: !Reflect.has(globalThis, Symbol.for("waffle.runtime.owner")),
      statusDisposed: runtime.filesystem.state.status === "disposed",
    };
  } finally {
    await (disposed ?? runtime.dispose()).catch(() => {});
    Reflect.deleteProperty(globalThis, Symbol.for("waffle.shared-memory.ledger"));
  }
}

/**
 * @browserEntry The kernel's caller gets a failure even if the lock manager stops replying, and
 * the proof that arrives later still finishes disposal: a later `dispose()` joins it again.
 */
export async function kernelExitWithoutProof() {
  const { platform, ledger } = boundedLedger();
  const worker = new Worker("/fs-worker.js", { type: "module" });
  const runtime = runtimeWithKernel(worker, platform);
  await runtime.filesystem.ready();
  const locks = navigator.locks;
  const query = locks.query;
  const reply = Promise.withResolvers<void>();
  const stop = worker.terminate.bind(worker);
  worker.terminate = () => {
    locks.query = () => reply.promise.then(() => query.call(locks));
    stop();
  };
  const guard = Symbol.for("waffle.runtime.owner");
  const pageOwner = Reflect.get(globalThis, guard);
  const lanes = () => rootLaneCount(ledger);
  const before = lanes();
  const disposed = runtime.dispose();
  const first = settledOutcome(disposed);
  try {
    await until(() => !!first.done, "Disposal waited indefinitely for kernel exit proof");
    const unproven = {
      stopReportedUnproven: /Kernel Worker exit is unproven/.test(String(first.error)),
      chargesHeld: before > 0 && lanes() === before,
      guardHeld: Reflect.get(globalThis, guard) === pageOwner,
    };
    // The first rejection lets the lock manager answer: the proof is late, not lost.
    const again = settledOutcome(runtime.dispose());
    locks.query = query;
    reply.resolve();
    await until(
      () => lanes() === 0 && !Reflect.has(globalThis, guard),
      "A late kernel exit proof did not finish disposal",
    );
    await until(() => !!again.done, "A later disposal did not join the late proof");
    return { ...unproven, lateProofFinished: true, laterDisposeJoined: !again.error };
  } finally {
    locks.query = query;
    reply.resolve();
    await disposed.catch(() => {});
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

/**
 * @browserEntry Without Web Locks, a refused startup terminates the kernel once, sends nothing
 * after termination, reports unproven exit on disposal, and keeps backing and the page guard.
 */
export async function refusedStartupWithoutExitProof() {
  const { platform, ledger } = boundedLedger();
  const worker = new Worker("/fs-worker.js", { type: "module" });
  const send = worker.postMessage;
  const stop = worker.terminate.bind(worker);
  const events: string[] = [];
  worker.postMessage = (...args: [message: { type: string }, transfer?: unknown]) => {
    events.push(args[0].type);
    Reflect.apply(send, worker, args);
  };
  worker.terminate = () => {
    events.push("terminate");
    stop();
  };
  Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
  try {
    const runtime = createRuntime({
      sharedMemory: platform,
      filesystem: { shutdownTimeoutMs: 50 },
      workers: { fs: () => worker },
      filesystemBudget: { tmpfsBytes: -1 },
    });
    const guard = Symbol.for("waffle.runtime.owner");
    const owner = Reflect.get(globalThis, guard);
    const before = rootLaneCount(ledger);
    const startupError: unknown = await runtime.filesystem.ready().then(
      () => undefined,
      (error: unknown) => error,
    );
    const disposalError: unknown = await runtime.dispose().then(
      () => undefined,
      (error: unknown) => error,
    );
    return {
      startupRefused: /Invalid tmpfs memory budget/.test(String(startupError)),
      eventsExact: events.length === 2 && events[0] === "init" && events[1] === "terminate",
      reportedUnproven:
        disposalError instanceof Error &&
        !(disposalError instanceof AggregateError) &&
        /Kernel Worker exit is unproven/.test(disposalError.message),
      chargesHeld: before > 0 && rootLaneCount(ledger) === before,
      guardHeld: Reflect.get(globalThis, guard) === owner,
    };
  } finally {
    Reflect.deleteProperty(navigator, "locks");
    Reflect.deleteProperty(globalThis, Symbol.for("waffle.shared-memory.ledger"));
  }
}

/**
 * @browserEntry A silent kernel past its shutdown deadline waits for exit proof before freeing
 * backing and the page guard, then reports the original shutdown loss once proof arrives.
 */
export async function kernelShutdownDeadlineWaitsForExitProof() {
  const { platform, ledger } = boundedLedger();
  const worker = new Worker("/fs-worker.js", { type: "module" });
  const send = worker.postMessage;
  const stop = worker.terminate.bind(worker);
  const locks = navigator.locks;
  const query = locks.query;
  const releaseQuery = Promise.withResolvers<void>();
  let disposeWithheld = false;
  let stopRequested = false;
  let queryPaused = false;
  worker.postMessage = (...args: [message: { type: string }, transfer?: unknown]) => {
    if (args[0].type === "dispose") {
      disposeWithheld = true;
      return;
    }
    Reflect.apply(send, worker, args);
  };
  worker.terminate = () => {
    stopRequested = true;
    locks.query = () => {
      queryPaused = true;
      return releaseQuery.promise.then(() => query.call(locks));
    };
    stop();
  };
  const runtime = runtimeWithKernel(worker, platform, false, { shutdownTimeoutMs: 50 });
  const guard = Symbol.for("waffle.runtime.owner");
  await runtime.filesystem.ready();
  const pageOwner = Reflect.get(globalThis, guard);
  const before = rootLaneCount(ledger);
  const disposed = runtime.dispose();
  const outcome = settledOutcome(disposed);
  try {
    await until(
      () => stopRequested && queryPaused,
      "Shutdown deadline did not request stop and reach the exit proof query",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const beforeProof = {
      disposeWithheld,
      pendingBeforeProof: !outcome.done,
      chargesHeldBeforeProof: before > 0 && rootLaneCount(ledger) === before,
      guardHeldBeforeProof: Reflect.get(globalThis, guard) === pageOwner,
    };
    locks.query = query;
    releaseQuery.resolve();
    await until(() => !!outcome.done, "Disposal did not finish after late exit proof");
    return {
      ...beforeProof,
      lanesReturned: rootLaneCount(ledger) === 0,
      guardReleased: !Reflect.has(globalThis, guard),
      reportedShutdownLoss:
        outcome.error instanceof Error &&
        /answered nothing/.test(outcome.error.message) &&
        /may be lost/.test(outcome.error.message),
    };
  } finally {
    locks.query = query;
    releaseQuery.resolve();
    await disposed.catch(() => {});
    Reflect.deleteProperty(globalThis, Symbol.for("waffle.shared-memory.ledger"));
  }
}

/** @browserEntry Cancel owner startup while a root, two images and their requests are queued. */
export async function ownerStartupWithQueuedBacking() {
  const fs = new SharedFilesystem({ worker: "/fs-worker.js" });
  const worker = new Worker("/process-owner-worker.ts", { type: "module" });
  worker.postMessage = (message: { type: string }) => {
    if (message.type !== "holdLifetime") throw new Error("The owner has no lock yet");
  };
  const host = new ProcessOwnerHost({
    worker: () => worker,
    allocate: (size) => new SharedArrayBuffer(size),
    allocateGrowable: (initial, maximum) =>
      new SharedArrayBuffer(initial, { maxByteLength: maximum }),
    launch() {},
    attachPipe: () => "rejected",
    rootLive: () => false,
    report() {},
    fault() {},
  });
  try {
    const root = createWorkerProcessTransport();
    root.data = { pipeRegistry: new PipePublicationRegistry().handle() };
    const filesystem = fs.createIdentity();
    const key = host.registerRoot(root, filesystem);
    const image = host.registerImage(key, root, filesystem);
    const hostImage = host.registerImage(key, root, filesystem, "command");
    const attachment = { entries: [{ kind: "vfs" as const, offset: root.directory }] };
    const request = {
      executable: "queued",
      argv: ["queued"],
      env: {},
      cwd: "/",
      job: 0,
      fds: [],
      bindings: [],
      resources: [],
      launchData: false,
    };
    const imageLane = new OwnerRequestLane(
      { lane: image.channel.lane, body: image.channel.body },
      image.channel.doorbell,
    );
    imageLane.publish(encodeOwnerRequest(request));
    const hostLane = new OwnerRequestLane(
      { lane: hostImage.channel.lane, body: hostImage.channel.body },
      hostImage.channel.doorbell,
    );
    const spawn = host
      .hostSpawn(hostImage.key, () => {
        hostLane.publish(encodeOwnerRequest(request), (id) =>
          hostImage.channel.attachments.postMessage({ type: "attach", id, attachment }),
        );
        return new Promise<number>(() => {});
      })
      .catch((error: unknown) => error);
    const pageSent = Reflect.get(host, "pageSent") as Map<
      number,
      { readonly attachments: Map<number, SharedArrayBuffer[]> }
    >;
    const attachmentHeldBeforeDispose = (pageSent.get(hostImage.key)?.attachments.size ?? 0) === 1;
    const release = host.releaseRoot(key);
    let released = false;
    void release.then((proof) => (released = proof));
    await Promise.resolve();
    const waitedForQueue = !released;
    host.dispose();
    const holds = Reflect.get(host, "ownerBackings") as Map<number, unknown>;
    return {
      waitedForQueue,
      attachmentHeldBeforeDispose,
      attachmentDroppedAfterDispose: pageSent.size === 0 && host.joins.size === 0,
      unsentReleased: await release,
      holdsDropped: holds.size === 0,
      spawnRejected: (await spawn) instanceof ProcessError,
    };
  } finally {
    host.dispose();
    await fs.dispose();
  }
}

/** @browserEntry Disposing before the owner's lifetime reply leaves no pending sweep pinned. */
export async function brokerPreHandshakeDisposal() {
  const runtime = createRuntime({
    workers: {
      fs: "/fs-worker.js",
      processOwner: () => {
        const worker = new Worker("/process-owner-worker.ts", { type: "module" });
        // Drop the lifetime handshake reply so disposal runs before any root message is sent.
        worker.postMessage = (message: { type: string }) => {
          if (message.type !== "holdLifetime") throw new Error("unexpected pre-handshake post");
        };
        return worker;
      },
    },
  });
  try {
    await runtime.filesystem.ready();
    const command = await commandOwners.get(runtime)!();
    const owners = Reflect.get(command.broker, "owners") as OwnerRoots;
    const host = owners.host;
    const root = createWorkerProcessTransport({ identity: runtime.identities.buffer });
    root.data = { filesystem: command.identity() };
    await command.broker.adoptRuntimeRoot(root, { memory: [] });
    command.broker.processOwner(root.pid);
    await runtime.dispose();
    const roots = Reflect.get(owners, "roots") as Map<number, unknown>;
    const pendingSweeps = Reflect.get(owners, "pendingSweeps") as Map<number, unknown>;
    const ownerBackings = Reflect.get(host, "ownerBackings") as Map<unknown, unknown>;
    return {
      rootsCleared: roots.size === 0,
      backingsCleared: ownerBackings.size === 0,
      kernelFenced: host.kernelFenced,
      pendingSweepsEmpty: pendingSweeps.size === 0,
      ownerStillUnproven: !host.ownerStopped,
    };
  } finally {
    await runtime.dispose().catch(() => {});
  }
}

// Minimal valid Wasm module: 1-page memory + empty `_start`.
const minimalGuestWasm = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02,
  0x01, 0x00, 0x05, 0x04, 0x01, 0x01, 0x01, 0x01, 0x07, 0x13, 0x02, 0x06, 0x6d, 0x65, 0x6d, 0x6f,
  0x72, 0x79, 0x02, 0x00, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, 0x0a, 0x04, 0x01,
  0x02, 0x00, 0x0b,
]);

interface CapturedGuest {
  worker?: Worker;
  stop?: () => void;
  request?: RuntimeWorkerRequest;
  terminated: boolean;
}

function captureBusyGuest(holdNativeStop: boolean): {
  readonly state: CapturedGuest;
  restore(): void;
} {
  const state: CapturedGuest = { terminated: false };
  const take = ReadyWorkerPool.prototype.take;
  ReadyWorkerPool.prototype.take = function () {
    const worker = new Worker("/busy-exit-guest-worker.js", { type: "module" });
    const post = worker.postMessage;
    const stop = worker.terminate.bind(worker);
    worker.postMessage = (...args: [message: unknown, transfer?: unknown]) => {
      const [message] = args;
      state.request = (Array.isArray(message) ? message[0] : message) as RuntimeWorkerRequest;
      Reflect.apply(post, worker, args);
    };
    worker.terminate = () => {
      state.terminated = true;
      if (!holdNativeStop) stop();
    };
    state.worker = worker;
    state.stop = stop;
    return worker;
  };
  return {
    state,
    restore() {
      ReadyWorkerPool.prototype.take = take;
    },
  };
}

/**
 * @browserEntry Observe filesystem lane, command root, owner lane and control grant state charges
 * while a busy non-group guest Worker continues executing after `terminate()` returns.
 */
export async function guestExit({ forgedHint = false, lateRefund = false } = {}) {
  const { platform, charged } = boundedLedger();
  const hint = forgedHint ? observeExitHint("waffle-guest-exit-") : undefined;
  const capture = captureBusyGuest(forgedHint || lateRefund);
  const filesystems: SharedFilesystem[] = [];
  const ready = SharedFilesystem.prototype.ready;
  SharedFilesystem.prototype.ready = function (...args) {
    filesystems.push(this);
    return ready.apply(this, args);
  };
  const runtime = createRuntime({
    sharedMemory: platform,
    workers: { fs: "/fs-worker.js", notification: "/notification-worker.js" },
  });
  let words: Int32Array | undefined;
  try {
    await runtime.filesystem.ready();
    SharedFilesystem.prototype.ready = ready;
    // The runtime marks every `workers.fs` Worker as the embedder's; `/fs-worker.js` is our kernel.
    Reflect.set(filesystems[0]!, "embedderKernel", false);
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "busy",
        programs: [
          {
            path: "/usr/bin/busy",
            source: async () => minimalGuestWasm,
          },
        ],
      }),
    ]);
    const command = await commandOwners.get(runtime)!();
    let adoptedRoot: WorkerProcessTransport | undefined;
    const adopt = command.broker.adoptCommandRoot.bind(command.broker);
    command.broker.adoptCommandRoot = (root, ...rest) => {
      adoptedRoot = root;
      return adopt(root, ...rest);
    };
    const running = runtime.spawn("/usr/bin/busy", []);
    void running.result.catch(() => {});
    await until(() => capture.state.request !== undefined, "The busy guest did not receive start");
    const req = capture.state.request!;
    if (!adoptedRoot) throw new Error("Expected an adopted command root");
    const rootBuffers = [
      adoptedRoot.directory,
      adoptedRoot.commandTransfer!,
      (adoptedRoot.data as { pipeRegistry: { buffer: SharedArrayBuffer } }).pipeRegistry.buffer,
    ];
    const directory = req.runtimeProcess!.directory;
    words = new Int32Array(directory, directory.byteLength - 8);
    await until(() => Atomics.load(words!, 0) !== 0, "The busy guest did not start writing");
    const fsLane = req.filesystem.sab;
    const ownerLane = req.processOwner!.lane;
    const ownerBody = req.processOwner!.body;
    const controlState = req.controlGrant.kind === "bounded" ? req.controlGrant.state : undefined;
    if (!controlState) throw new Error("Expected a bounded control grant state buffer");
    void running.kill();
    await running.result;
    if (!capture.state.terminated) throw new Error("The busy guest was not asked to terminate");
    if (lateRefund) await runtime.dispose();
    if (hint) await hint.steal();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const atReturn = Atomics.load(words, 0);
    await until(
      () => Atomics.load(words!, 0) !== atReturn,
      "No busy guest write after terminate returned",
    );
    const observed = {
      fsLaneCharged: charged(fsLane),
      ownerLaneCharged: charged(ownerLane),
      ownerBodyCharged: charged(ownerBody),
      controlStateCharged: charged(controlState),
      rootCharged: rootBuffers.every(charged),
    };
    if (forgedHint || lateRefund) capture.state.stop?.();
    Atomics.store(words, 1, 1);
    const tracked: readonly SharedArrayBuffer[] = [
      fsLane,
      ownerLane,
      ownerBody,
      controlState,
    ].concat(rootBuffers);
    await until(
      () => tracked.every((buffer) => !charged(buffer)),
      "Proven guest exit did not return all charges",
    );
    return {
      ...observed,
      fsLaneRefunded: !charged(fsLane),
      ownerLaneRefunded: !charged(ownerLane),
      ownerBodyRefunded: !charged(ownerBody),
      controlStateRefunded: !charged(controlState),
      rootRefunded: rootBuffers.every((buffer) => !charged(buffer)),
    };
  } finally {
    SharedFilesystem.prototype.ready = ready;
    capture.restore();
    hint?.restore();
    if (words) Atomics.store(words, 1, 1);
    capture.state.stop?.();
    await runtime.dispose().catch(() => {});
    Reflect.deleteProperty(globalThis, Symbol.for("waffle.shared-memory.ledger"));
  }
}

/**
 * @browserEntry Verify that an OPFS I/O Worker whose `terminate()` returned mid-turn withholds its
 * `"retired"` receipt (even across a forged exit-lock steal) until its anchors prove exit.
 */
export async function opfsRetireExit() {
  const hint = observeExitHint("waffle-opfs-io-exit-");
  const worker = new Worker("/busy-exit-opfs-worker.js", { type: "module" });
  const stop = worker.terminate.bind(worker);
  const send = worker.postMessage;
  let attached = false;
  let terminateRequested = false;
  worker.postMessage = (...args: [message: { readonly type?: string }, transfer?: unknown]) => {
    const [message] = args;
    if (message?.type === "attach-port") attached = true;
    Reflect.apply(send, worker, args);
  };
  worker.terminate = () => {
    terminateRequested = true;
  };
  const io = createPageOpfsIo(worker);
  const buffer = new SharedArrayBuffer(8);
  const words = new Int32Array(buffer);
  let retired = false;
  io.mount.opfsControl.onmessage = (event: MessageEvent<unknown>) => {
    if (event.data === "retired") retired = true;
  };
  try {
    await until(() => attached, "OPFS I/O Worker never finished its lifetime handshake");
    Reflect.apply(send, worker, [{ type: "spin", buffer }]);
    await until(() => Atomics.load(words, 0) !== 0, "OPFS I/O Worker did not start writing");
    io.mount.opfsControl.postMessage("retire");
    await until(() => terminateRequested, "OPFS I/O Worker was not asked to terminate");
    await hint.steal();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const atReturn = Atomics.load(words, 0);
    await until(
      () => Atomics.load(words, 0) !== atReturn,
      "No OPFS I/O Worker write after terminate returned",
    );
    const withheldWhileBusy = !retired;
    const stopPromise = io.stop();
    stop();
    Atomics.store(words, 1, 1);
    await until(() => retired, "Proven OPFS I/O Worker exit did not post retired");
    await stopPromise;
    return { withheldWhileBusy, retiredAfterProof: retired };
  } finally {
    hint.restore();
    Atomics.store(words, 1, 1);
    stop();
    io.mount.opfsPort.close();
    io.mount.opfsControl.close();
  }
}
