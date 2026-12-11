import { FilesystemStartupStopError } from "../../browser/shared-fs.js";
import { createRuntime, type Runtime, type RuntimeOptions } from "../../index.js";
import { ProcessSupervisor } from "../../proc/supervisor.js";
import type { VfsIdentity } from "../../vfs/runtime-bridge.js";
import { VfsOwnerLostError } from "../../vfs/transport/lane-layout.js";
import type { KernelWorkerRequest } from "../../vfs/worker/protocol.js";
import { startApp } from "./app-launch.js";
import { supervisedHost } from "../support/process-host.js";
import { successorAfterRelease } from "./kept-page-startup.js";
import { kernelWorkerClass } from "./runtime-kernel-worker.js";

/**
 * Runtimes whose kernel Worker never answers one disposal request. Without a shutdown deadline the
 * page stays kept for the rest of the process, so each mode runs as its own Bun page.
 */
export const shutdownDeadlinePagePath = import.meta.filename;

const SHUTDOWN_TIMEOUT_MS = 100;
const ownerKey = Symbol.for("waffle.runtime.owner");
const pageHeld = () => Reflect.get(globalThis, ownerKey) !== undefined;

/** A kernel that never serves `silent` requests, so their callers wait on an answer that never comes. */
function silentKernel(
  silent: KernelWorkerRequest["type"] | ((message: KernelWorkerRequest) => boolean),
  onStop: () => void,
  seed?: readonly string[],
) {
  const Kernel = kernelWorkerClass({ onStop, ...(seed ? { seed } : {}) });
  const dropped: string[] = [];
  const drops =
    typeof silent === "function"
      ? silent
      : (message: KernelWorkerRequest) => message.type === silent;
  class SilentKernel extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (drops(message)) {
        dropped.push(message.type);
        return;
      }
      super.postMessage(message);
    }
  }
  return { worker: () => new SilentKernel() as unknown as Worker, dropped };
}

function lossReport(error: unknown) {
  return {
    ownerLost: error instanceof VfsOwnerLostError,
    mayBeLost: error instanceof Error && /writes it had not synced may be lost/.test(error.message),
  };
}

/** `runtime.dispose()` whose kernel never answers `silent`: the deadline stops it and frees the page. */
async function dispose(silent: KernelWorkerRequest["type"]) {
  let heldAtStop: boolean | undefined;
  const kernel = silentKernel(silent, () => {
    heldAtStop ??= pageHeld();
  });
  const runtime = createRuntime({
    filesystem: { storage: "memory", shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS },
    workers: { fs: kernel.worker },
  });
  await runtime.filesystem.ready();
  const error = await runtime.dispose().then(
    () => undefined,
    (failure: unknown) => failure,
  );
  return {
    ...lossReport(error),
    dropped: kernel.dropped,
    heldAtStop,
    successor: await successorAfterRelease(),
  };
}

/**
 * A construction rolled back after the kernel started: its first stop throws, and the kernel never
 * answers the shutdown request that would retry it. The deadline retries the stop.
 */
async function construction() {
  const stuck = new Error("terminate failed");
  const failure = new Error("programs unavailable");
  let stops = 0;
  let heldAtRetry: boolean | undefined;
  const kernel = silentKernel("dispose", () => {
    if (++stops === 1) throw stuck;
    heldAtRetry ??= pageHeld();
  });
  const programs = {
    get onDemand(): never {
      throw failure;
    },
  };
  let thrown: unknown;
  try {
    createRuntime({
      filesystem: { storage: "memory", shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS },
      workers: { fs: kernel.worker },
      programs,
    });
  } catch (error) {
    thrown = error;
  }
  const errors = thrown instanceof FilesystemStartupStopError ? thrown.errors : [];
  return {
    carriesBoth: errors.length === 2 && errors[0] === failure && errors[1] === stuck,
    guardHeld: pageHeld(),
    successor: await successorAfterRelease(),
    stops,
    heldAtRetry,
    dropped: kernel.dropped,
  };
}

/**
 * A kernel that never answers a page `stat`, and whose every terminate throws. The deadline fails
 * the pending call with the kernel's loss, and disposal reports that loss beside the stop failure
 * while the page stays reserved.
 */
async function unstoppable() {
  const stuck = new Error("terminate failed");
  let stops = 0;
  const kernel = silentKernel("stat", () => {
    stops++;
    throw stuck;
  });
  const runtime = createRuntime({
    filesystem: { storage: "memory", shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS },
    workers: { fs: kernel.worker },
  });
  await runtime.filesystem.ready();
  const pending = runtime.filesystem.stat("/").then(
    () => undefined,
    (failure: unknown) => failure,
  );
  const error = await runtime.dispose().then(
    () => undefined,
    (failure: unknown) => failure,
  );
  const errors = error instanceof AggregateError ? error.errors : [];
  return {
    pending: lossReport(await pending),
    aggregate: error instanceof AggregateError,
    reserved: error instanceof Error && /the page stays reserved/.test(error.message),
    loss: lossReport(errors[0]),
    stopFailure: errors[1] === stuck,
    stopsTried: stops >= 2,
    guardHeld: pageHeld(),
    dropped: kernel.dropped,
  };
}

/** A process host whose supervisor launches through the runtime, with a fence of its own. */
function processHost(
  fence: (options: Parameters<NonNullable<RuntimeOptions["processHost"]>>[0]) => {
    readonly suspend: () => void;
    readonly quiesce: () => Promise<void>;
  } = () => ({ suspend() {}, quiesce: async () => {} }),
): NonNullable<RuntimeOptions["processHost"]> {
  return (options) => {
    const supervisor = new ProcessSupervisor({
      registry: options.registry,
      table: options.table,
      launch: options.launch,
    });
    const fenced = fence(options);
    return {
      ready: async () => supervisor,
      suspend: () => {
        supervisor.dispose();
        fenced.suspend();
      },
      quiesce: fenced.quiesce,
      dispose: async () => {},
    } as unknown as Awaited<ReturnType<NonNullable<RuntimeOptions["processHost"]>>>;
  };
}

/** `runtime.dispose()` of `runtime`, reported as `dispose` reports it. */
async function disposedReport(runtime: Runtime, heldAtStop: () => boolean | undefined) {
  const error = await runtime.dispose().then(
    () => undefined,
    (failure: unknown) => failure,
  );
  return {
    ...lossReport(error),
    heldAtStop: heldAtStop(),
    successor: await successorAfterRelease(),
  };
}

/**
 * A process lane whose release suspension started before the filesystem was sealed, and whose
 * reply the kernel withholds; it answers every other request, the root lane's release included.
 */
async function fence() {
  let heldAtStop: boolean | undefined;
  // Minted once the runtime is ready; the kernel and the fence read it later.
  const lane: { identity?: VfsIdentity } = {};
  const kernel = silentKernel(
    (message) => message.type === "detachLane" && message.laneId === lane.identity?.laneId,
    () => {
      heldAtStop ??= pageHeld();
    },
  );
  let release: Promise<void> | undefined;
  const runtime: Runtime = createRuntime({
    filesystem: { storage: "memory", shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS },
    workers: { fs: kernel.worker },
    processHost: processHost((options) => ({
      suspend: () => {
        release ??= options.filesystem.quiesce(lane.identity!);
      },
      quiesce: async () => {
        await release;
      },
    })),
  });
  await runtime.filesystem.ready();
  lane.identity = runtime.filesystem.createIdentity();
  await runtime.processes();
  const report = await disposedReport(runtime, () => heldAtStop);
  return { ...report, dropped: kernel.dropped };
}

/** An adapter launch that awaits a page request the kernel never answers when disposal begins. */
async function launch(
  silent: "stat" | "mountAdd",
  request: (runtime: Runtime) => Promise<unknown>,
) {
  let heldAtStop: boolean | undefined;
  const kernel = silentKernel(silent, () => {
    heldAtStop ??= pageHeld();
  }, ["/app"]);
  const host = supervisedHost(processHost());
  const runtime: Runtime = createRuntime({
    filesystem: { storage: "memory", shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS },
    workers: { fs: kernel.worker },
    processHost: host.processHost,
  });
  await runtime.filesystem.ready();
  const launching = Promise.withResolvers<void>();
  let failure: unknown;
  const { starting } = await startApp(runtime, host, async () => {
    launching.resolve();
    await request(runtime).catch((error: unknown) => {
      failure = error;
    });
    return { terminate() {} };
  });
  void starting.catch(() => {});
  await launching.promise;
  const report = await disposedReport(runtime, () => heldAtStop);
  return { ...report, request: lossReport(failure), dropped: kernel.dropped };
}

const modes: Record<string, () => Promise<unknown>> = {
  unstoppable,
  dispose: () => dispose("dispose"),
  drain: () => dispose("drain"),
  quiesce: () => dispose("detachLane"),
  construction,
  fence,
  launch: () => launch("stat", (runtime) => runtime.filesystem.stat("/")),
  // A tmpfs mount waits on no workspace lock: its answer is the kernel's alone.
  "launch-mount": () =>
    launch("mountAdd", (runtime) =>
      runtime.mounts.mount({ at: "/scratch", type: "tmpfs", createMountPoint: true }),
    ),
};

if (import.meta.main) {
  const mode = modes[process.argv[2] ?? ""];
  if (!mode) throw new Error(`unknown mode ${process.argv[2]}`);
  console.log(JSON.stringify(await mode()));
  // A kept page's unstopped Worker never lets the event loop drain.
  process.exit(0);
}
