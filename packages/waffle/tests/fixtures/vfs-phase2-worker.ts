import { Errno, VfsErrnoError } from "../../vfs/errno.js";
import { ROOT_CALLER } from "../../vfs/index.js";
import { PollEvent, STATUS_FLAG_APPEND, STATUS_FLAG_NONBLOCK } from "../../vfs/kernel/index.js";
import { FcntlFdCmd, PtyIoctlCmd, VfsGuestClient } from "../../vfs/transport/index.js";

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

  // 3. Synchronous PTY (/dev/ptmx -> TIOCGPTN -> /dev/pts/<n> -> TIOCSWINSZ -> pollSync)
  const master = client.openSync("/dev/ptmx", { access: "readwrite" });
  const ptn = Number(client.ptyIoctlSync(master, PtyIoctlCmd.TIOCGPTN).res);
  const slave = client.openSync(`/dev/pts/${ptn}`, { access: "readwrite", noctty: true });
  client.ptyIoctlSync(master, PtyIoctlCmd.TIOCSWINSZ, 30n, 100n);
  client.writevSync(slave, [enc.encode("pty-sync")]);
  const ptyPoll = client.pollSync([{ fd: master, events: PollEvent.POLLIN }], 100);
  const ptyBuf = new Uint8Array(16);
  const ptyRead = client.readvSync(master, [ptyBuf]);
  const ptyText = dec.decode(ptyBuf.subarray(0, ptyRead));
  client.closeFdSync(slave);
  client.closeFdSync(master);

  // 4. Synchronous AF_UNIX socketpair + SCM_RIGHTS FD passing + pollSync
  const [sockA, sockB] = client.socketpairSync();
  client.fcntlFdSync(sockB, FcntlFdCmd.F_SETFL, BigInt(STATUS_FLAG_NONBLOCK));
  client.sendMsgSync(sockA, enc.encode("sync-scm"), [sharedFd]);
  const sockPoll = client.pollSync([{ fd: sockB, events: PollEvent.POLLIN }], 100);
  const rec = client.recvMsgSync(sockB, 32, { cmsgCloexec: true });
  const passedFd = rec.fds[0]!;
  const sharedBuf = new Uint8Array(32);
  const n = client.readvSync(passedFd, [sharedBuf], 0n);
  const sharedText = dec.decode(sharedBuf.subarray(0, n));
  client.closeFdSync(passedFd);
  client.closeFdSync(sockA);
  client.closeFdSync(sockB);

  // 5. Park synchronously inside Atomics.wait reading from empty pipeReadFd until SIGINT arrives!
  self.postMessage({
    stage: "parking-on-pipe",
    workerCwd,
    appendShared,
    ptyPollReady: ptyPoll.length === 1 && (ptyPoll[0]!.revents & PollEvent.POLLIN) !== 0,
    ptyText,
    sockPollReady: sockPoll.length === 1 && (sockPoll[0]!.revents & PollEvent.POLLIN) !== 0,
    scmPayload: dec.decode(rec.data),
    sharedText,
  });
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

  // 6. After EINTR, verify the lane is immediately reusable for subsequent sync syscalls!
  const postStat = client.statSync("sibling.txt");
  client.close();
  self.postMessage({
    stage: "done",
    eintrCaught,
    caughtErrno,
    postStatSize: Number(postStat.size),
  });
};
