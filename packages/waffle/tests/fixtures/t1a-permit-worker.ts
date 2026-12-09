import { parentPort, workerData } from "node:worker_threads";
import { awaitStartPermit } from "../../core/control/park-lane.ts";

/** A Worker that parks on its start permit, as an image does before instantiating its guest. */
const port = parentPort;
if (!port) throw new Error("missing owned parent port");
const { lane } = workerData as { readonly lane: SharedArrayBuffer };
port.postMessage({ kind: "parked" });
port.postMessage({ kind: "decided", granted: awaitStartPermit(lane, () => false) });
port.close();
