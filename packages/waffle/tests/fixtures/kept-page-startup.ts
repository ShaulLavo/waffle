import { createRuntime } from "../../index.js";
import { Errno } from "../../vfs/errno.js";
import type { MountSpec } from "../../vfs/public/types.js";
import type { KernelWorkerRequest } from "../../vfs/worker/protocol.js";
import { createBrowserWorkspacesApi } from "../../workspaces.js";
import { installFakeBrowserStorage } from "./fake-browser-storage.js";
import { kernelWorkerClass } from "./runtime-kernel-worker.js";

/**
 * A refused startup whose kernel Worker never stops. Its runtime keeps the page, and with it the
 * realm's shared-control allocator, for the rest of the process, so it runs as its own Bun page.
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

if (import.meta.main) {
  console.log(JSON.stringify(await run()));
  // The kept page's unstopped Worker never lets the event loop drain.
  process.exit(0);
}
