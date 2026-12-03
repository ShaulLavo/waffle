import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js";
import { attachPipeEndpoint, type PipeEndpointHandle } from "../../proc/pipes.js";
import { RingReader, RingWriter } from "../../browser/net/ring.js";
import { Kind } from "../../browser/net/protocol.js";

export interface TrafficRequest {
  filesystem: VfsConnection;
  pipe: { reader: PipeEndpointHandle; writer: PipeEndpointHandle };
  ring: SharedArrayBuffer;
  /** Stop, completed rounds, start gate, completed write operations. */
  progress: Int32Array;
  mode: "queued" | "empty" | "filesystem";
}

async function traffic(request: TrafficRequest): Promise<void> {
  const fs = new VfsRuntimeClient(request.filesystem);
  const reader = attachPipeEndpoint(request.pipe.reader);
  const writer = attachPipeEndpoint(request.pipe.writer);
  const network = new RingWriter(request.ring);
  const drain = new RingReader(request.ring);
  const byte = new Uint8Array([81]);
  const received = new Uint8Array(1);
  let rounds = 0;
  try {
    const root = fs.preopen("/");
    const path = fs.resolve(root, "traffic");
    if (typeof path === "number" || path.node === undefined) throw Error("traffic missing");
    const node = path.node;
    fs.retain(node);
    globalThis.postMessage({ type: "ready" });
    if (Atomics.wait(request.progress, 2, 0, 10_000) === "timed-out")
      throw new Error("traffic entry handshake missing");
    const batch = async () => {
      const pending: Promise<void>[] = [];
      const count = request.mode === "queued" ? 64 : 1;
      for (let index = 0; index < count; index++) {
        if (fs.write(node, [byte], 0) !== 1) throw new Error("filesystem write failed");
        Atomics.add(request.progress, 3, 1);
        if (request.mode === "filesystem") continue;
        transfer();
        pending.push(network.write(1, Kind.Data, byte));
      }
      await Promise.all(pending);
      drain.drain();
    };
    const deadline = performance.now() + 20_000;
    while (!Atomics.load(request.progress, 0)) {
      if (performance.now() >= deadline) throw new Error("traffic stop handshake missing");
      await batch();
      Atomics.store(request.progress, 1, ++rounds);
      Atomics.notify(request.progress, 1);
      if (rounds === 1) globalThis.postMessage({ type: "running" });
    }
    fs.release(node);
  } finally {
    network.dispose();
    reader.close();
    writer.close();
    fs.dispose();
  }
  globalThis.postMessage({ type: "stopped", rounds });

  function transfer(): void {
    if (writer.tryWrite([byte]) !== 1 || reader.tryRead([received]) !== 1)
      throw new Error("pipe traffic failed");
  }
}

globalThis.onmessage = ({ data }: MessageEvent<TrafficRequest>) => {
  void traffic(data).catch((error: unknown) =>
    globalThis.postMessage({ type: "error", message: String(error) }),
  );
};
