import type { createRuntime } from "../../runtime.js";
import { DescriptorTable } from "../../core/descriptors.js";
import {
  createWorkerProcessTransport,
  WorkerProcessClient,
  type WorkerProcessMessage,
} from "../../proc/worker-client.js";
import { SignalClaim } from "../../proc/signals.js";

type RuntimeProcesses = Awaited<ReturnType<ReturnType<typeof createRuntime>["processes"]>>;

/**
 * A page-side runtime root that spawns and waits for children without descriptors. Its
 * notices queue until `flush` hands them to the runtime's process service. The client spawns
 * through the process owner, so `connect` builds it once the root is adopted.
 */
export function pageRootClient(runtime: ReturnType<typeof createRuntime>) {
  const root = createWorkerProcessTransport({
    pid: runtime.identities.pid(),
    job: runtime.identities.job(),
    identity: runtime.identities.buffer,
  });
  root.data = { filesystem: runtime.filesystem.createIdentity() };
  const descriptors = new DescriptorTable();
  const notices: WorkerProcessMessage[] = [];
  const unused = (): never => {
    throw new Error("unexpected descriptor transfer");
  };
  const connect = (service: RuntimeProcesses) =>
    new WorkerProcessClient({
      signalClaim: SignalClaim.MAIN,
      transport: root,
      descriptors,
      codec: { export: unused, import: unused, discard: unused },
      postMessage: (message) => notices.push(message),
      processOwner: service.processOwner(root.pid),
    });
  return { root, descriptors, notices, connect };
}
