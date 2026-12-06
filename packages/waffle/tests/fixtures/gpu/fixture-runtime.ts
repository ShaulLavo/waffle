import { createRuntime } from "../../../runtime.js";
import { BrowserProcessBroker } from "../../../browser/process-broker.js";
import type { GraphicsGrant } from "../../../browser/display/protocol.js";
import { bytes, declareSharedMemoryPlatform } from "../../../memory/index.js";
import type { DescriptorTable } from "../../../core/descriptors.js";
import { RIGHTS_ALL } from "../../../core/rights.js";
import { PipeController } from "../../../proc/pipes.js";
import { announcePipe, ownerWorker } from "../../owner-page-helpers.js";

/** Captured before any page swaps `globalThis.Worker`, so its Worker counts skip the owner. */
const processOwner = ownerWorker(globalThis.Worker, "/process-owner-worker.js");

export function createGpuFixtureRuntime(
  grant: () => GraphicsGrant | undefined,
  onError: (error: unknown) => void,
) {
  const runtime = createRuntime({
    sharedMemory: declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(3 * 1024 ** 3),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    }),
    workers: { fs: "/fs-worker.js", processOwner },
    filesystem: { storage: "memory" },
    processHost: (options) => new BrowserProcessBroker({ ...options, onError }),
  });
  runtime.registerAdapter("gpu", (context, service) =>
    service.launchWorker(context, {
      worker: "/gpu-guest.js",
      graphics: grant(),
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    }),
  );
  return runtime;
}
/** The root's stdio pipes, announced to the process owner as a guest pipe host's would be. */
export function gpuFixturePipes(
  descriptors: DescriptorTable,
  rootPid: number,
  broker: Parameters<typeof announcePipe>[0],
) {
  const stdout = new PipeController({ relay: "manual" }),
    stdin = new PipeController({ relay: "manual" });
  const input = stdin.retain(rootPid, "write"),
    output = stdout.retain(rootPid, "read");
  announcePipe(broker, rootPid, input);
  announcePipe(broker, rootPid, output);
  descriptors.close(0);
  descriptors.close(1);
  descriptors.close(2);
  descriptors.openAt(0, stdin.retain(rootPid, "read"), RIGHTS_ALL, RIGHTS_ALL);
  descriptors.openAt(1, stdout.retain(rootPid, "write"), RIGHTS_ALL, RIGHTS_ALL);
  descriptors.openAt(2, stdout.retain(rootPid, "write"), RIGHTS_ALL, RIGHTS_ALL);
  return { input, output };
}
