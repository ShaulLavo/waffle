import type { RuntimeWorkerRequest } from "../../browser/worker.js";
import { requireBootstrapClaim } from "../../core/control/bootstrap-claim.js";
import { DescriptorTable } from "../../core/descriptors.js";
import { markStarted } from "../../proc/outcome.js";
import { WorkerProcessClient } from "../../proc/worker-client.js";
import { SignalClaim } from "../../proc/signals.js";
import { spawnBlocking } from "../support/spawn.js";

interface InheritedBackingRequest extends RuntimeWorkerRequest {
  readonly markers: Int32Array<SharedArrayBuffer>;
}

self.onmessage = ({ data: request }: MessageEvent<InheritedBackingRequest>) => {
  const transport = request.runtimeProcess;
  if (!transport || !request.processOwner) throw new Error("Missing process bootstrap");
  requireBootstrapClaim(transport);
  const { probe } = transport.data as { probe: SharedArrayBuffer };
  const descriptors = new DescriptorTable();
  const client = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport,
    descriptors,
    processOwner: request.processOwner,
    describeSpawn: () => ({ data: { probe } }),
    codec: {
      export() {
        throw new Error("Unexpected descriptor export");
      },
      import() {
        throw new Error("Unexpected descriptor import");
      },
      discard() {},
    },
    postMessage: (message) => self.postMessage(message),
  });
  try {
    markStarted(client.signals.outcome);
    if (request.args[0] === "child") {
      const pid = spawnBlocking(client, client.pid, {
        executable: "/bin/inherit",
        argv: ["grandchild"],
        env: {},
        cwd: "/",
        job: -1,
        fds: [],
      });
      Atomics.store(request.markers, 0, pid);
      if (Atomics.wait(request.markers, 1, 0, 10_000) === "timed-out")
        throw new Error("Grandchild did not start while the parent was alive");
    } else {
      Atomics.store(request.markers, 1, Atomics.load(new Int32Array(probe), 0));
      Atomics.notify(request.markers, 1);
      if (Atomics.wait(request.markers, 2, 0, 20_000) === "timed-out")
        throw new Error("Grandchild was never released");
      Atomics.store(request.markers, 3, Atomics.load(new Int32Array(probe), 0));
    }
    client.exit({ kind: "exited", code: 0 });
    self.postMessage({ type: "exit", code: 0, sleep: "atomics" });
  } finally {
    descriptors.dispose();
  }
};
