import { parentPort, workerData } from "node:worker_threads";
import { awaitImageStart } from "../../browser/worker/start-permit.ts";
import { workerProcessState, type WorkerProcessTransport } from "../../proc/worker-client.ts";

/**
 * A Worker that parks on its start permit and confirms a grant against its own row through the
 * guest Worker's `awaitImageStart`, as an image does before instantiating its guest. Once
 * admitted it instantiates `guest`, whose start function stores 1 into `entered`: the Wasm side
 * effect a refused start must never have.
 */
const port = parentPort;
if (!port) throw new Error("missing owned parent port");
const { lane, transport, guest, entered } = workerData as {
  readonly lane: SharedArrayBuffer;
  readonly transport?: WorkerProcessTransport;
  readonly guest?: Uint8Array<ArrayBuffer>;
  readonly entered?: Int32Array;
};
const epoch = transport
  ? { row: workerProcessState(transport), generation: transport.generation }
  : undefined;
port.postMessage({ kind: "parked" });
const granted = awaitImageStart(lane, epoch, () => false);
if (granted && guest && entered) {
  new WebAssembly.Instance(new WebAssembly.Module(guest), {
    env: { entered: () => Atomics.store(entered, 0, 1) },
  });
}
port.postMessage({ kind: "decided", granted });
port.close();
