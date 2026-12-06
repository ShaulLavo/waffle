import { FilesystemStartupStopError } from "../../browser/shared-fs.js";
import { createRuntime } from "../../index.js";
import { Errno } from "../../vfs/errno.js";
import type { MountSpec } from "../../vfs/public/types.js";
import type { KernelWorkerRequest } from "../../vfs/worker/protocol.js";
import { createBrowserWorkspacesApi } from "../../workspaces.js";
import { installFakeBrowserStorage } from "./fake-browser-storage.js";
import { kernelWorkerClass } from "./runtime-kernel-worker.js";

/**
 * A refused startup, or with `construction` a refused runtime construction, whose kernel Worker
 * never stops. `construction-retry` is a refused construction whose retried stop succeeds. Its runtime keeps the page, and with it the realm's shared-control allocator, for
 * the rest of the process, so it runs as its own Bun page.
 */
export const keptPageStartupPath = import.meta.filename;

/** A startup whose root opens and whose second mount names a removed workspace. */
export async function secondMountFails(): Promise<{
  readonly mounts: readonly MountSpec[];
  readonly removed: string;
}> {
  const workspaces = createBrowserWorkspacesApi();
  const root = await workspaces.create({ name: "root" });
  const { id: removed } = await workspaces.create({ name: "removed" });
  await workspaces.remove(removed);
  return {
    mounts: [
      { at: "/", type: "diskfs", workspace: root.id },
      { at: "/mnt", type: "diskfs", workspace: removed, createMountPoint: true },
    ],
    removed,
  };
}

async function failure(pending: Promise<unknown>): Promise<unknown> {
  return pending.then(
    () => undefined,
    (error: unknown) => error,
  );
}

async function run() {
  const { locks } = installFakeBrowserStorage();
  const { mounts } = await secondMountFails();
  const stuck = new Error("terminate failed");
  let stops = 0;
  const requests: string[] = [];
  const Kernel = kernelWorkerClass({
    onStop: () => {
      stops++;
      throw stuck;
    },
  });
  class RecordingKernel extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      requests.push(message.type);
      super.postMessage(message);
    }
  }
  const stages: [string, unknown][] = [];
  const runtime = createRuntime({
    mounts,
    workers: { fs: () => new RecordingKernel() as unknown as Worker },
    onStartupStage: (stage, detail) => stages.push([stage, detail]),
  });
  const ready = await failure(runtime.filesystem.ready());
  // Read before disposal: readiness and the failed stage must both settle before dispose runs.
  const [lastStage, stageDetail] = stages.at(-1) ?? [];
  const disposal = await failure(runtime.dispose());
  let guardHeld = false;
  try {
    createRuntime({ filesystem: { storage: "memory" } });
  } catch (error) {
    guardHeld = error instanceof Error && /live page runtime already owns/.test(error.message);
  }
  return {
    readyErrno: (ready as { errno?: unknown } | undefined)?.errno === Errno.ENOENT,
    failedStageErrno: (stageDetail as { errno?: unknown } | undefined)?.errno === Errno.ENOENT,
    lastStage,
    disposalIsStopFailure: disposal === stuck,
    stops,
    shutdownRequested: requests.includes("dispose"),
    heldLocks: (await locks.query()).held?.length,
    guardHeld,
  };
}

/**
 * The embedder's `programs.onDemand` getter throws after the kernel Worker started, and the first
 * stop throws. With `stopFailsAgain`, every stop does and the page stays kept; otherwise the retried
 * stop succeeds, and the page must be freed for a successor.
 */
async function construct(stopFailsAgain: boolean) {
  const stuck = new Error("terminate failed");
  const failure = new Error("programs unavailable");
  let stops = 0;
  const retried = Promise.withResolvers<void>();
  const Kernel = kernelWorkerClass({
    onStop: () => {
      if (++stops === 2) retried.resolve();
      if (stops === 1 || stopFailsAgain) throw stuck;
    },
  });
  const shutdown = Promise.withResolvers<void>();
  class ShutdownKernel extends Kernel {
    override postMessage(message: KernelWorkerRequest): void {
      if (message.type === "dispose") shutdown.resolve();
      super.postMessage(message);
    }
  }
  const programs = {
    get onDemand(): never {
      throw failure;
    },
  };
  let thrown: unknown;
  try {
    createRuntime({
      filesystem: { storage: "memory" },
      workers: { fs: () => new ShutdownKernel() as unknown as Worker },
      programs,
    });
  } catch (error) {
    thrown = error;
  }
  let guardHeld = false;
  try {
    createRuntime({ filesystem: { storage: "memory" } });
  } catch (error) {
    guardHeld = error instanceof Error && /live page runtime already owns/.test(error.message);
  }
  const errors = thrown instanceof FilesystemStartupStopError ? thrown.errors : [];
  const stopFailure = thrown instanceof FilesystemStartupStopError;
  const carriesBoth = errors.length === 2 && errors[0] === failure && errors[1] === stuck;
  // The live kernel still gets its shutdown request, then the stop is retried; either one missing
  // hangs until the test's cap.
  await shutdown.promise;
  await retried.promise;
  const report = { stopFailure, carriesBoth, guardHeld, shutdownRequested: true, stops };
  if (stopFailsAgain) return report;
  return { ...report, successor: await successorAfterRelease() };
}

/** The page is freed, so a successor runtime starts; a page never freed hangs until the test's cap. */
export async function successorAfterRelease(): Promise<boolean> {
  while (Reflect.get(globalThis, Symbol.for("waffle.runtime.owner")) !== undefined)
    await Bun.sleep(1);
  const successor = createRuntime({ filesystem: { storage: "memory" } });
  await successor.filesystem.ready();
  await successor.dispose();
  return true;
}

const modes: Record<string, () => Promise<unknown>> = {
  construction: () => construct(true),
  "construction-retry": () => construct(false),
};

if (import.meta.main) {
  console.log(JSON.stringify(await (modes[process.argv[2] ?? ""] ?? run)()));
  // The kept page's unstopped Worker never lets the event loop drain.
  process.exit(0);
}
