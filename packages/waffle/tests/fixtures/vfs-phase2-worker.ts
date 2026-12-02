import { Errno, VfsErrnoError } from "../../vfs/errno.js";
import { ROOT_CALLER } from "../../vfs/index.js";
import { VfsGuestClient } from "../../vfs/transport/index.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

self.onmessage = (ev: MessageEvent) => {
  const { laneId, sab, ownerEpoch, pid, sharedFd, pipeReadFd } = ev.data as {
    laneId: number;
    sab: SharedArrayBuffer;
    ownerEpoch: number;
    pid: number;
    sharedFd: number;
    pipeReadFd: number;
  };
  const port = ev.ports[0]!;
  const client = new VfsGuestClient({
    laneId,
    sab,
    doorbellPort: port,
    ownerEpoch,
    caller: { ...ROOT_CALLER, pid },
  });

  // 1. Verify relative openSync uses the process cwd set by the OTHER thread, and reads sharedFd!
  const relFd = client.openSync("sibling.txt", { access: "readwrite", create: true });
  client.writevSync(relFd, [enc.encode("from-worker")]);
  client.closeFdSync(relFd);

  const sharedBuf = new Uint8Array(32);
  const n = client.readvSync(sharedFd, [sharedBuf], 0n);
  const sharedText = dec.decode(sharedBuf.subarray(0, n));

  // 2. Park synchronously inside Atomics.wait reading from empty pipeReadFd until SIGINT arrives!
  self.postMessage({ stage: "parking-on-pipe", sharedText });
  let eintrCaught = false;
  let caughtErrno = 0;
  try {
    const tmp = new Uint8Array(16);
    client.readvSync(pipeReadFd, [tmp]);
  } catch (err) {
    if (err instanceof VfsErrnoError) {
      caughtErrno = err.errno;
      eintrCaught = err.errno === Errno.EINTR;
    }
  }

  // 3. After EINTR, verify the lane is immediately reusable for subsequent sync syscalls!
  const postStat = client.statSync("sibling.txt");
  client.close();
  self.postMessage({
    stage: "done",
    eintrCaught,
    caughtErrno,
    postStatSize: Number(postStat.size),
  });
};
