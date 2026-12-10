import { ROOT_CALLER } from "../../vfs/index.js";
import { VfsGuestClient } from "../../vfs/transport/index.js";

const dec = new TextDecoder();

self.onmessage = (ev: MessageEvent) => {
  const { laneId, sab, ownerEpoch } = ev.data as {
    laneId: number;
    sab: SharedArrayBuffer;
    ownerEpoch: number;
  };
  const port = ev.ports[0]!;
  const client = new VfsGuestClient({
    laneId,
    sab,
    doorbellPort: port,
    ownerEpoch,
    caller: { ...ROOT_CALLER, contextKey: 77 },
  });

  // Exercise real blocking Atomics.wait sync syscalls from a dedicated Worker thread!
  const fused = client.readFileSync("/from-host.txt");
  const st1 = client.statSync("/from-host.txt");
  const st2 = client.statSync("/from-host.txt"); // guaranteed namespaceEpoch cache hit!
  if (st1.size !== st2.size) throw new Error("stat cache mismatch");

  const fd = client.openSync("/sync-big.bin", {
    access: "readwrite",
    create: true,
    truncate: true,
  });
  const a = new Uint8Array(70_000).fill(0x41);
  const b = new Uint8Array(70_000).fill(0x42);
  const wroteBytes = client.writevSync(fd, [a, b]);
  const r1 = new Uint8Array(70_000);
  const r2 = new Uint8Array(70_000);
  const readBytes = client.readvSync(fd, [r1, r2], 0n);
  if (r1[0] !== 0x41 || r2[69_999] !== 0x42) throw new Error("sync readv content mismatch");
  client.closeFdSync(fd);

  const stats = client.cacheStats;
  // Block inside real Atomics.wait on a locked file until host calls terminateOwner()!
  const lockFd = client.openSync("/owner-loss.lock", { access: "readwrite" });
  self.postMessage({
    stage: "blocking-on-lock",
    fusedText: dec.decode(fused.bytes),
    wroteBytes,
    readBytes,
    statCacheHits: stats.hits,
  });
  let ownerLostCaught = false;
  try {
    client.flockSync(lockFd, "exclusive", false);
  } catch (err) {
    ownerLostCaught = (err as { code?: string })?.code === "OWNER_LOST";
  }
  client.close();
  self.postMessage({ stage: "done", ownerLostCaught });
};
