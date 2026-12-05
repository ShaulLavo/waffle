import { FilesystemStartupStopError } from "../../browser/shared-fs.js";
import { createRuntime } from "../../index.js";
import { VfsOwnerLostError } from "../../vfs/transport/lane-layout.js";
import type { KernelWorkerRequest } from "../../vfs/worker/protocol.js";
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
function silentKernel(silent: KernelWorkerRequest["type"], onStop: () => void) {
  const Kernel = kernelWorkerClass({ onStop });
  const dropped: string[] = [];
  class SilentKernel extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type === silent) {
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

const modes: Record<string, () => Promise<unknown>> = {
  unstoppable,
  dispose: () => dispose("dispose"),
  drain: () => dispose("drain"),
  quiesce: () => dispose("detachLane"),
  construction,
};

if (import.meta.main) {
  const mode = modes[process.argv[2] ?? ""];
  if (!mode) throw new Error(`unknown mode ${process.argv[2]}`);
  console.log(JSON.stringify(await mode()));
  // A kept page's unstopped Worker never lets the event loop drain.
  process.exit(0);
}
