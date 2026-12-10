import { Errno, VfsErrnoError } from "../../vfs/errno.js";
import { ROOT_CALLER } from "../../vfs/index.js";
import { PollEvent, STATUS_FLAG_APPEND } from "../../vfs/kernel/index.js";
import { FcntlFdCmd, VfsGuestClient } from "../../vfs/transport/index.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

self.onmessage = (ev: MessageEvent) => {
  const { laneId, sab, ownerEpoch, context, sharedFd, lockWaitFd } = ev.data as {
    laneId: number;
    sab: SharedArrayBuffer;
    ownerEpoch: number;
    context: number;
    sharedFd: number;
    lockWaitFd: number;
  };
  const port = ev.ports[0]!;
  const client = new VfsGuestClient({
    laneId,
    sab,
    doorbellPort: port,
    ownerEpoch,
    caller: { ...ROOT_CALLER, contextKey: context },
  });

  // 1. Relative openSync + getcwdSync + sharedFd readvSync across shared process state
  const workerCwd = dec.decode(client.getcwdSync());
  const relFd = client.openSync("sibling.txt", { access: "readwrite", create: true });
  client.writevSync(relFd, [enc.encode("from-worker")]);

  // 2. Synchronous fcntl (F_DUPFD_CLOEXEC, F_GETFL/F_SETFL O_APPEND, OFD record lock)
  const dupFd = Number(client.fcntlFdSync(relFd, FcntlFdCmd.F_DUPFD_CLOEXEC, 10n));
  client.fcntlFdSync(relFd, FcntlFdCmd.F_SETFL, BigInt(STATUS_FLAG_APPEND));
  const fl = Number(client.fcntlFdSync(dupFd, FcntlFdCmd.F_GETFL));
  const appendShared = (fl & STATUS_FLAG_APPEND) !== 0;
  client.fcntlLockSync(relFd, { style: "ofd", type: "exclusive", start: 0n, length: 4n });
  client.fcntlLockSync(relFd, { style: "ofd", type: "unlock", start: 0n, length: 4n });
  client.closeFdSync(dupFd);
  client.closeFdSync(relFd);

  // 3. Synchronous pollSync + sharedFd readvSync across the shared process FD table
  const fdPoll = client.pollSync([{ fd: sharedFd, events: PollEvent.POLLIN }], 100);
  const sharedBuf = new Uint8Array(32);
  const n = client.readvSync(sharedFd, [sharedBuf], 0n);
  const sharedText = dec.decode(sharedBuf.subarray(0, n));

  // 4. Park synchronously inside Atomics.wait acquiring exclusive flock until SIGINT arrives!
  self.postMessage({
    stage: "parking-on-lock",
    workerCwd,
    appendShared,
    fdPollReady: fdPoll.length === 1 && (fdPoll[0]!.revents & PollEvent.POLLIN) !== 0,
    sharedText,
  });
  let eintrCaught = false;
  let caughtErrno = 0;
  try {
    client.flockSync(lockWaitFd, "exclusive");
  } catch (err) {
    if (err instanceof VfsErrnoError) {
      caughtErrno = err.errno;
      eintrCaught = err.errno === Errno.EINTR;
    }
  }

  // 5. After EINTR, verify the lane is immediately reusable for subsequent sync syscalls!
  const postStat = client.statSync("sibling.txt");
  client.close();
  self.postMessage({
    stage: "done",
    eintrCaught,
    caughtErrno,
    postStatSize: Number(postStat.size),
  });
};
