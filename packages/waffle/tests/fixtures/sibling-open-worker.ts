import { encodePathBytes } from "../../core/path-bytes.js";
import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js";
import { installPipeSlots } from "../../vfs/transport/slot-description.js";
import { GateState, OpenGate } from "./sibling-open-gate.js";

const GATE_POLL_MS = 50;

interface Start {
  readonly connection: VfsConnection;
  readonly gate: SharedArrayBuffer;
  readonly rounds: number;
  readonly path: string;
}

// Lane B on its own thread: once both threads are released together, open `path` and create a
// pipe `rounds` times each, and report the kernel fds it got.
self.onmessage = ({ data }: MessageEvent<Start>) => {
  const fs = new VfsRuntimeClient(data.connection);
  try {
    const gate = new Int32Array(data.gate);
    Atomics.store(gate, OpenGate.READY, GateState.OPEN);
    Atomics.notify(gate, OpenGate.READY);
    while (Atomics.load(gate, OpenGate.GO) !== GateState.OPEN) {
      Atomics.wait(gate, OpenGate.GO, GateState.CLOSED, GATE_POLL_MS);
    }
    const path = encodePathBytes(data.path);
    const fds = Array.from({ length: data.rounds }, () => {
      const [read, write] = installPipeSlots(fs.client, 0n, 0n, false);
      return [fs.client.openSync(path, { access: "read" }), read.fd, write.fd];
    }).flat();
    postMessage({ fds });
  } catch (err) {
    postMessage({ error: String(err) });
  } finally {
    fs.dispose();
  }
};
