import { parentPort, workerData } from "node:worker_threads";
import { awaitStartPermit } from "../../core/control/park-lane.ts";
import { epochAdmits } from "../../proc/directory/arbiter.ts";
import { workerProcessState, type WorkerProcessTransport } from "../../proc/worker-client.ts";

/**
 * A Worker that parks on its start permit and confirms a grant against its own row, as an image
 * does before instantiating its guest. Once admitted it instantiates `guest`, whose start
 * function stores 1 into `entered`: the Wasm side effect a refused start must never have.
 */
const port = parentPort;
if (!port) throw new Error("missing owned parent port");
const { lane, transport, guest, entered } = workerData as {
  readonly lane: SharedArrayBuffer;
  readonly transport?: WorkerProcessTransport;
  readonly guest?: Uint8Array<ArrayBuffer>;
  readonly entered?: Int32Array;
};
const row = transport ? workerProcessState(transport) : undefined;
const admits = () =>
  !row || !transport || epochAdmits(row.signals.arbiter, row.imageAdmission, transport.generation);
port.postMessage({ kind: "parked" });
const granted = awaitStartPermit(lane, () => false, admits);
if (granted && guest && entered) {
  new WebAssembly.Instance(new WebAssembly.Module(guest), {
    env: { entered: () => Atomics.store(entered, 0, 1) },
  });
}
port.postMessage({ kind: "decided", granted });
port.close();
