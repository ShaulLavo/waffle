import { describe, expect, test } from "bun:test";
import { DevfsDriver } from "../vfs/devfs.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js";
import {
  FD_FLAG_CLOEXEC,
  FD_RIGHT_READ,
  FD_RIGHT_SOCK,
  FD_RIGHT_STAT,
  FD_RIGHT_WRITE,
  KernelProcessTable,
  MAX_OPEN_FDS_PER_PROCESS,
  PIPE_BUF,
  PollEvent,
  STATUS_FLAG_APPEND,
  STATUS_FLAG_NONBLOCK,
  STATUS_FLAG_SYNC,
  SocketShutdownHow,
  TermiosLFlag,
  pollDescriptors,
} from "../vfs/kernel/index.js";
import { ProcfsDriver } from "../vfs/procfs.js";
import {
  FcntlFdCmd,
  LaneSupervisor,
  PtyIoctlCmd,
  VfsGuestClient,
  VfsKernelDispatcher,
} from "../vfs/transport/index.js";
import type { CallerContext } from "../vfs/types.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function expectErrno(promise: Promise<unknown>, errno: ErrnoCode): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected VfsErrnoError(${errno}), but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError);
    expect((err as VfsErrnoError).errno).toBe(errno);
  }
}

async function createPhase2Harness() {
  const engine = new VfsEngine();
  const processTable = new KernelProcessTable(engine);
  const devfs = new DevfsDriver({ hooks: processTable.createDevfsHooks() });
  const procfs = new ProcfsDriver(processTable.createProcfsHooks());
  await engine.mountDefaultEphemeral({ devfs, procfs });

  const supervisor = new LaneSupervisor({ ownerEpoch: 1 });
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable });

  const clients: VfsGuestClient[] = [];
  const spawnLane = (caller: CallerContext): VfsGuestClient => {
    const lane = supervisor.admitLane();
    const mc = new MessageChannel();
    dispatcher.attachLane(lane.view, mc.port1, { caller });
    const client = new VfsGuestClient({
      laneId: lane.view.laneId,
      sab: lane.view.sab,
      doorbellPort: mc.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
    });
    clients.push(client);
    return client;
  };

  const cleanup = async (): Promise<void> => {
    await dispatcher.close();
    for (const c of clients) c.close();
    supervisor.terminateOwner("test cleanup");
  };

  return { engine, processTable, supervisor, dispatcher, spawnLane, cleanup };
}

/** Shared canonical syscall corpus run identically through single-thread and multi-thread routes. */
async function runCanonicalCorpus(
  laneA: VfsGuestClient,
  laneB: VfsGuestClient,
  prefix: string,
): Promise<void> {
  await laneA.mkdir(prefix, 0o755);
  await laneB.chdir(prefix);
  expect(dec.decode(await laneA.getcwd())).toBe(prefix);

  // Relative open on laneA, shared FD write/read/seek/dup2/fstat on laneB!
  const fd1 = await laneA.open("data.bin", {
    access: "readwrite",
    create: true,
    exclusive: true,
    mode: 0o644,
  });
  expect(await laneB.write(fd1, enc.encode("hello world"))).toBe(11);
  expect(await laneA.seek(fd1, 0n, "set")).toBe(0n);

  const buf1 = new Uint8Array(5);
  expect(await laneB.read(fd1, buf1)).toBe(5);
  expect(dec.decode(buf1)).toBe("hello");

  // dup2 onto fd 20 with O_CLOEXEC on laneA, verify shared offset & independent cloexec on laneB!
  const fd20 = await laneA.dup2(fd1, 20, { cloexec: true, isDup3: true });
  expect(fd20).toBe(20);
  expect(await laneB.fcntlFd(fd1, FcntlFdCmd.F_GETFD)).toBe(0n);
  expect(await laneB.fcntlFd(fd20, FcntlFdCmd.F_GETFD)).toBe(BigInt(FD_FLAG_CLOEXEC));

  const buf2 = new Uint8Array(6);
  expect(await laneA.read(fd20, buf2)).toBe(6);
  expect(dec.decode(buf2)).toBe(" world");

  // pwrite/pread preserve shared cursor
  expect(await laneB.write(fd1, enc.encode("W"), 6n)).toBe(1);
  const full = new Uint8Array(11);
  expect(await laneA.read(fd20, full, 0n)).toBe(11);
  expect(dec.decode(full)).toBe("hello World");

  // Pipe write on laneA -> poll + read on laneB
  const [pr, pw] = await laneA.pipe({ cloexec: true });
  expect(await laneA.write(pw, enc.encode("pipe-msg"))).toBe(8);
  const polled = await laneB.poll([{ fd: pr, events: PollEvent.POLLIN }], 500);
  expect(polled.length).toBe(1);
  expect((polled[0]!.revents & PollEvent.POLLIN) !== 0).toBe(true);
  const pbuf = new Uint8Array(8);
  expect(await laneB.read(pr, pbuf)).toBe(8);
  expect(dec.decode(pbuf)).toBe("pipe-msg");

  await laneA.closeFd(pr);
  await laneB.closeFd(pw);
  await laneB.closeFd(fd20);
  await laneA.closeFd(fd1);
  await laneA.unlink("data.bin");
  await laneA.chdir("/");
  await laneB.rmdir(prefix);
}

describe("VFS Phase 2 Canonical Semantics Integration (K5-K9)", () => {
  test("K5: single-thread vs multi-thread shared-process route parity + concurrent close safety", async () => {
    const h = await createPhase2Harness();
    try {
      const caller1: CallerContext = { pid: 101, uid: 0, gid: 0, umask: 0o022 };
      const single = h.spawnLane(caller1);
      await runCanonicalCorpus(single, single, "/single-corpus");

      // Multi-thread: two distinct SAB lanes attached to the SAME pid sharing ONE ProcessFdTable!
      const caller2: CallerContext = { pid: 102, uid: 0, gid: 0, umask: 0o022 };
      const t1 = h.spawnLane(caller2);
      const t2 = h.spawnLane(caller2);
      await runCanonicalCorpus(t1, t2, "/threaded-corpus");

      // Concurrent close safety across threads:
      // 1) With a dup'd FD retaining the OFD, closing pr lets the in-flight read receive "safe".
      // 2) Closing the LAST FD to the read end wakes a parked reader immediately (no browser hang!)
      //    and reports EPIPE to writers (FreeBSD/Zircon-aligned close wakeup).
      const [pr, pw] = await t1.pipe();
      const prDup = await t1.dup(pr);
      const readBuf = new Uint8Array(4);
      const readPromise = t1.read(pr, readBuf);
      await new Promise((r) => setTimeout(r, 10));
      await t2.closeFd(pr);
      expect(await t2.write(pw, enc.encode("safe"))).toBe(4);
      expect(await readPromise).toBe(4);
      expect(dec.decode(readBuf)).toBe("safe");

      const parkedLast = t1.read(prDup, new Uint8Array(4));
      await new Promise((r) => setTimeout(r, 10));
      await t2.closeFd(prDup);
      expect(await parkedLast).toBe(0);
      await expectErrno(t2.write(pw, enc.encode("x")), Errno.EPIPE);
      await t2.closeFd(pw);
    } finally {
      await h.cleanup();
    }
  });

  test("K6 & K7: fork OFD sharing vs POSIX/OFD locks, close-any lock release, exec FD_CLOEXEC, monotonic rights, and signal EINTR", async () => {
    const h = await createPhase2Harness();
    try {
      const parentCaller: CallerContext = { pid: 200, uid: 0, gid: 0, umask: 0o022 };
      const parent = h.spawnLane(parentCaller);

      const fdKeep = await parent.open("/shared.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
        mode: 0o644,
      });
      await parent.write(fdKeep, enc.encode("0123456789"));
      await parent.seek(fdKeep, 0n, "set");

      const fdCloexec = await parent.open("/secret.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
        cloexec: true,
        mode: 0o600,
      });

      // Monotonic rights attenuation: dropping WRITE prevents write and cannot be escalated back!
      const fdRo = await parent.dup(fdKeep);
      const afterAtten = await parent.fcntlFd(
        fdRo,
        FcntlFdCmd.ATTENUATE_RIGHTS,
        FD_RIGHT_READ | FD_RIGHT_STAT,
      );
      expect(afterAtten).toBe(FD_RIGHT_READ | FD_RIGHT_STAT);
      await expectErrno(parent.write(fdRo, enc.encode("nope")), Errno.EACCES);
      const afterEscalate = await parent.fcntlFd(fdRo, FcntlFdCmd.ATTENUATE_RIGHTS, 0xffffn);
      expect(afterEscalate).toBe(FD_RIGHT_READ | FD_RIGHT_STAT);
      await parent.closeFd(fdRo);

      // Parent acquires BOTH a POSIX lock on [0, 5) and an OFD lock on [5, 10)
      await parent.fcntlLock(fdKeep, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 5n,
      });
      await parent.fcntlLock(fdKeep, {
        style: "ofd",
        type: "exclusive",
        start: 5n,
        length: 5n,
      });

      // Fork child pid 201 sharing OFDs with parent!
      await h.processTable.forkProcess(200, 201);
      const child = h.spawnLane({ pid: 201, uid: 0, gid: 0, umask: 0o022 });

      // Child shares OFD offset with parent!
      const cbuf = new Uint8Array(4);
      expect(await child.read(fdKeep, cbuf)).toBe(4);
      expect(dec.decode(cbuf)).toBe("0123");
      expect(await parent.seek(fdKeep, 0n, "current")).toBe(4n);

      // Child does NOT inherit parent's POSIX lock -> F_GETLK sees parent pid 200!
      const conflict = await child.fcntlGetLock(fdKeep, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 5n,
      });
      expect(conflict).toBeDefined();
      expect(conflict!.pid).toBe(200);

      // Child parks on F_SETLKW; signal delivery wakes it with EINTR!
      const parkedSig = child.fcntlLock(fdKeep, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 5n,
        wait: true,
      });
      await new Promise((r) => setTimeout(r, 15));
      h.processTable.deliverSignal(201, 2);
      await expectErrno(parkedSig, Errno.EINTR);

      // Child parks again on F_SETLKW; parent exit releases parent's POSIX lock immediately
      // (even though child keeps shared OFD open!) and child acquires it!
      const parkedExit = child.fcntlLock(fdKeep, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 5n,
        wait: true,
      });
      await new Promise((r) => setTimeout(r, 15));
      await h.dispatcher.closeProcess(200);
      await parkedExit;

      // Meanwhile, an unrelated process 202 STILL sees the OFD lock on [5, 10) held by the shared OFD!
      const outsider = h.spawnLane({ pid: 202, uid: 0, gid: 0, umask: 0o022 });
      const outFd = await outsider.open("/shared.txt", { access: "readwrite" });
      const ofdConflict = await outsider.fcntlGetLock(outFd, {
        style: "ofd",
        type: "exclusive",
        start: 5n,
        length: 5n,
      });
      expect(ofdConflict).toBeDefined();
      expect(ofdConflict!.pid).toBe(-1);

      // POSIX close-any rule: child opens a second fd to /shared.txt and closes it -> child's POSIX lock releases!
      const childFd2 = await child.open("/shared.txt", { access: "read" });
      await child.closeFd(childFd2);
      expect(
        await outsider.fcntlGetLock(outFd, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 5n,
        }),
      ).toBeUndefined();

      // K7 exec(): closes fdCloexec, preserves fdKeep, and updates /proc/201/{cmdline,exe,fd}!
      await h.processTable.execProcess(201, {
        comm: "runner",
        cmdline: ["runner", "--fast"],
        exePath: "/bin/runner",
      });
      await expectErrno(child.fstat(fdCloexec), Errno.EBADF);
      expect((await child.fstat(fdKeep)).size).toBe(10n);
      const procExe = dec.decode(await child.readlink("/proc/201/exe"));
      expect(procExe).toBe("/bin/runner");
      const procFds = (await child.readdir("/proc/201/fd")).map((e) => dec.decode(e.name));
      expect(procFds).toContain(String(fdKeep));
      expect(procFds).not.toContain(String(fdCloexec));

      await outsider.closeFd(outFd);
      await child.closeFd(fdKeep);
    } finally {
      await h.cleanup();
    }
  });

  test("K8: /dev/ptmx -> /dev/pts/<n> -> /dev/tty, termios ICANON/ECHO/ISIG, winsize, and master-close POLLHUP", async () => {
    const h = await createPhase2Harness();
    try {
      const signals: { pid: number; sig: number }[] = [];
      h.processTable.onSignalDelivered((pid, sig) => signals.push({ pid, sig }));

      const shell = h.spawnLane({ pid: 300, uid: 0, gid: 0, umask: 0o022 });
      const noTtyProc = h.spawnLane({ pid: 301, uid: 0, gid: 0, umask: 0o022 });

      // Process without controlling terminal MUST fail opening /dev/tty with ENXIO!
      await expectErrno(noTtyProc.open("/dev/tty", { access: "readwrite" }), Errno.ENXIO);

      // Allocate PTY via /dev/ptmx and query slave number via TIOCGPTN
      const master = await shell.open("/dev/ptmx", { access: "readwrite" });
      const ptn = Number((await shell.ptyIoctl(master, PtyIoctlCmd.TIOCGPTN)).res);
      const ptsEntries = (await shell.readdir("/dev/pts")).map((e) => dec.decode(e.name));
      expect(ptsEntries).toContain(String(ptn));

      // Opening /dev/pts/<n> on session leader acquires controlling terminal -> /dev/tty now opens it!
      const slave = await shell.open(`/dev/pts/${ptn}`, { access: "readwrite" });
      const ttyFd = await shell.open("/dev/tty", { access: "readwrite" });

      // Test winsize ioctl (sets 40x120 and delivers SIGWINCH = 28 to foreground pgid 300)
      await shell.ptyIoctl(master, PtyIoctlCmd.TIOCSWINSZ, 40n, 120n);
      const ws = await shell.ptyIoctl(ttyFd, PtyIoctlCmd.TIOCGWINSZ);
      const wv = new DataView(ws.payload.buffer, ws.payload.byteOffset, 8);
      expect(wv.getUint32(0, true)).toBe(40);
      expect(wv.getUint32(4, true)).toBe(120);
      expect(signals.some((s) => s.pid === 300 && s.sig === 28)).toBe(true);

      // Test canonical line editing (DEL erases 'x', CR->NL) + ECHO + ONLCR
      await shell.write(master, enc.encode("helx\x7flo\r"));
      const slaveIn = new Uint8Array(64);
      const sn = await shell.read(slave, slaveIn);
      expect(dec.decode(slaveIn.subarray(0, sn))).toBe("hello\n");
      const echoOut = new Uint8Array(64);
      const en = await shell.read(master, echoOut);
      expect(dec.decode(echoOut.subarray(0, en))).toBe("helx\b \blo\r\n");

      // Test ISIG: ^C from master delivers SIGINT (2) and interrupts parked slave read with EINTR!
      const slaveLane2 = h.spawnLane({ pid: 300, uid: 0, gid: 0, umask: 0o022 });
      const parkedRead = slaveLane2.read(slave, new Uint8Array(16));
      await new Promise((r) => setTimeout(r, 15));
      await shell.write(master, new Uint8Array([0x03]));
      await expectErrno(parkedRead, Errno.EINTR);
      expect(signals.some((s) => s.pid === 300 && s.sig === 2)).toBe(true);

      // Verify TCGETS/TCSETS raw mode toggle (clearing ICANON delivers single bytes immediately)
      const tGet = await shell.ptyIoctl(slave, PtyIoctlCmd.TCGETS);
      const tv = new DataView(tGet.payload.buffer, tGet.payload.byteOffset, 21);
      const curLflag = tv.getUint32(12, true);
      tv.setUint32(12, curLflag & ~TermiosLFlag.ICANON, true);
      await shell.ptyIoctl(slave, PtyIoctlCmd.TCSETS, 0n, 0n, tGet.payload);
      await shell.write(master, enc.encode("Z"));
      const rawBuf = new Uint8Array(4);
      expect(await shell.read(ttyFd, rawBuf)).toBe(1);
      expect(dec.decode(rawBuf.subarray(0, 1))).toBe("Z");

      // Closing master triggers POLLHUP on slave & EOF (0 bytes) on read
      await shell.closeFd(master);
      const hupPoll = await shell.poll([{ fd: slave, events: PollEvent.POLLIN }], 100);
      expect((hupPoll[0]!.revents & PollEvent.POLLHUP) !== 0).toBe(true);
      expect(await shell.read(slave, new Uint8Array(8))).toBe(0);

      await shell.closeFd(ttyFd);
      await shell.closeFd(slave);
    } finally {
      await h.cleanup();
    }
  });

  test("K9: AF_UNIX /run/wayland-0 bind/unlink lifetime, SCM_RIGHTS ownership & unread teardown, and lost-wake-safe poll", async () => {
    const h = await createPhase2Harness();
    try {
      const server = h.spawnLane({ pid: 400, uid: 0, gid: 0, umask: 0o022 });
      const client = h.spawnLane({ pid: 401, uid: 0, gid: 0, umask: 0o022 });
      const observer = h.spawnLane({ pid: 402, uid: 0, gid: 0, umask: 0o022 });

      // Bind real "socket" inode at /run/wayland-0
      const listenFd = await server.socket({ type: "stream", cloexec: true });
      await server.bind(listenFd, "/run/wayland-0");
      expect((await server.stat("/run/wayland-0")).kind).toBe("socket");
      // Second bind at same path MUST fail EADDRINUSE
      const dupBind = await server.socket();
      await expectErrno(server.bind(dupBind, "/run/wayland-0"), Errno.EADDRINUSE);
      await server.closeFd(dupBind);
      await server.listen(listenFd, 8);

      // Connect client and accept
      const clientFd = await client.socket();
      const acceptPromise = server.accept(listenFd, { cloexec: true });
      await client.connect(clientFd, "/run/wayland-0");
      const acceptedFd = await acceptPromise;

      // Unlink /run/wayland-0 -> existing connection stays live, new connect fails ENOENT,
      // and another socket can immediately bind /run/wayland-0!
      await server.unlink("/run/wayland-0");
      const failConn = await client.socket();
      await expectErrno(client.connect(failConn, "/run/wayland-0"), Errno.ENOENT);
      await client.closeFd(failConn);
      const rebindFd = await server.socket();
      await server.bind(rebindFd, "/run/wayland-0");
      await server.closeFd(rebindFd);

      // SCM_RIGHTS: server creates /passed.txt, writes payload, sends FD and IMMEDIATELY closes its copy!
      const sendFile = await server.open("/passed.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
        mode: 0o644,
      });
      await server.write(sendFile, enc.encode("from-server"));
      await server.seek(sendFile, 0n, "set");
      expect(await server.sendMsg(acceptedFd, enc.encode("hdr"), [sendFile])).toBe(3);
      await server.closeFd(sendFile);

      // Client polls for POLLIN (lost-wake-safe) and receives payload + FD with MSG_CMSG_CLOEXEC!
      const ready = await client.poll([{ fd: clientFd, events: PollEvent.POLLIN }], 500);
      expect((ready[0]!.revents & PollEvent.POLLIN) !== 0).toBe(true);
      const received = await client.recvMsg(clientFd, 1024, { cmsgCloexec: true });
      expect(dec.decode(received.data)).toBe("hdr");
      expect(received.fds.length).toBe(1);
      const recvFile = received.fds[0]!;
      expect(await client.fcntlFd(recvFile, FcntlFdCmd.F_GETFD)).toBe(BigInt(FD_FLAG_CLOEXEC));

      const fbuf = new Uint8Array(11);
      expect(await client.read(recvFile, fbuf)).toBe(11);
      expect(dec.decode(fbuf)).toBe("from-server");

      // POSIX lock taken on received FD MUST be attributed to receiver pid 401 (NOT sender pid 400)!
      await client.fcntlLock(recvFile, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 4n,
      });
      const obsFd = await observer.open("/passed.txt", { access: "readwrite" });
      const lockInfo = await observer.fcntlGetLock(obsFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 4n,
      });
      expect(lockInfo).toBeDefined();
      expect(lockInfo!.pid).toBe(401);
      await observer.closeFd(obsFd);
      await client.closeFd(recvFile);

      // Unread SCM_RIGHTS teardown: send an unlinked open file and close peer without recvMsg -> zero leak!
      const [spA, spB] = await server.socketpair();
      const orphanFd = await server.open("/orphan-scm.bin", {
        access: "readwrite",
        create: true,
        exclusive: true,
      });
      await server.write(orphanFd, enc.encode("ephemeral"));
      await server.unlink("/orphan-scm.bin");
      await server.sendMsg(spA, enc.encode("dropped"), [orphanFd]);
      await server.closeFd(orphanFd);
      // Close receiver WITHOUT calling recvMsg -> queued ancillary OFD MUST drop cleanly!
      await server.closeFd(spB);
      await server.closeFd(spA);

      // Shutdown WR delivers POLLRDHUP / EOF to peer
      await server.shutdown(acceptedFd, SocketShutdownHow.WR);
      const eofMsg = await client.recvMsg(clientFd, 64);
      expect(eofMsg.data.byteLength).toBe(0);

      await client.closeFd(clientFd);
      await server.closeFd(acceptedFd);
      await server.closeFd(listenFd);
    } finally {
      await h.cleanup();
    }
  });

  test("Responsiveness: runnable dispatch stays responsive while 3 threads are parked on PTY, accept, and F_SETLKW", async () => {
    const h = await createPhase2Harness();
    try {
      const holder = h.spawnLane({ pid: 500, uid: 0, gid: 0, umask: 0o022 });
      const tPty = h.spawnLane({ pid: 501, uid: 0, gid: 0, umask: 0o022 });
      const tAccept = h.spawnLane({ pid: 501, uid: 0, gid: 0, umask: 0o022 });
      const tLock = h.spawnLane({ pid: 501, uid: 0, gid: 0, umask: 0o022 });
      const tRunner = h.spawnLane({ pid: 501, uid: 0, gid: 0, umask: 0o022 });

      // Setup PTY, listening socket, and held POSIX lock
      const master = await holder.open("/dev/ptmx", { access: "readwrite" });
      const ptn = Number((await holder.ptyIoctl(master, PtyIoctlCmd.TIOCGPTN)).res);
      const slave = await tPty.open(`/dev/pts/${ptn}`, { access: "readwrite" });

      const sock = await tAccept.socket();
      await tAccept.bind(sock, "/run/parked.sock");
      await tAccept.listen(sock, 4);

      const lockFileHolder = await holder.open("/contended.lock", {
        access: "readwrite",
        create: true,
        exclusive: true,
      });
      await holder.fcntlLock(lockFileHolder, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 0n,
      });
      const lockFileWaiter = await tLock.open("/contended.lock", { access: "readwrite" });

      // Park all 3 threads concurrently!
      const ptyReadBuf = new Uint8Array(8);
      const parkedPty = tPty.read(slave, ptyReadBuf);
      const parkedAccept = tAccept.accept(sock);
      const parkedLock = tLock.fcntlLock(lockFileWaiter, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 0n,
        wait: true,
      });
      await new Promise((r) => setTimeout(r, 10));

      // While all 3 threads are parked, Thread 4 (same pid 501!) runs 50 syscalls with zero blocking!
      for (let i = 0; i < 50; i++) {
        const p = `/run/fast-${i}.txt`;
        const fd = await tRunner.open(p, {
          access: "readwrite",
          create: true,
          exclusive: true,
        });
        expect(await tRunner.write(fd, enc.encode(`v-${i}`))).toBe(`v-${i}`.length);
        await tRunner.closeFd(fd);
        expect((await tRunner.stat(p)).size).toBe(BigInt(`v-${i}`.length));
        await tRunner.unlink(p);
      }

      // Now unblock all 3 parked threads cleanly and verify each completes truthfully!
      await holder.write(master, enc.encode("wake\n"));
      expect(await parkedPty).toBe(5);
      expect(dec.decode(ptyReadBuf.subarray(0, 5))).toBe("wake\n");

      const connector = await holder.socket();
      await holder.connect(connector, "/run/parked.sock");
      const accepted = await parkedAccept;
      await holder.closeFd(connector);
      await tAccept.closeFd(accepted);

      await holder.closeFd(lockFileHolder);
      await parkedLock;

      await tLock.closeFd(lockFileWaiter);
      await tAccept.closeFd(sock);
      await tPty.closeFd(slave);
      await holder.closeFd(master);
    } finally {
      await h.cleanup();
    }
  });

  test("K5 & K6 real Worker: dedicated Worker shares pid/cwd/FD table and wakes from Atomics.wait with EINTR", async () => {
    const h = await createPhase2Harness();
    const pid = 600;
    const caller: CallerContext = { pid, uid: 0, gid: 0, umask: 0o022 };
    const mainLane = h.spawnLane(caller);

    const workerLane = h.supervisor.admitLane();
    const mc = new MessageChannel();
    h.dispatcher.attachLane(workerLane.view, mc.port1, { caller });

    const workerUrl = new URL("./fixtures/vfs-phase2-worker.ts", import.meta.url);
    const worker = new Worker(workerUrl.href, { type: "module" });
    try {
      await mainLane.mkdir("/worker-dir", 0o755);
      await mainLane.chdir("/worker-dir");
      const sharedFd = await mainLane.open("shared.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
      });
      await mainLane.write(sharedFd, enc.encode("main-wrote-this"));
      const [pipeReadFd, pipeWriteFd] = await mainLane.pipe();

      let resolveParking!: (msg: Record<string, unknown>) => void;
      const parkingReady = new Promise<Record<string, unknown>>((resolve) => {
        resolveParking = resolve;
      });
      const workerDone = new Promise<Record<string, unknown>>((resolve, reject) => {
        worker.onmessage = (ev: MessageEvent) => {
          const msg = ev.data as Record<string, unknown>;
          if (msg.stage === "parking-on-pipe") resolveParking(msg);
          else resolve(msg);
        };
        worker.onerror = (ev) => reject(new Error(ev.message));
      });

      worker.postMessage(
        {
          laneId: workerLane.view.laneId,
          sab: workerLane.view.sab,
          ownerEpoch: workerLane.ownerEpoch,
          pid,
          sharedFd,
          pipeReadFd,
        },
        [mc.port2],
      );

      const mid = await parkingReady;
      expect(mid.workerCwd).toBe("/worker-dir");
      expect(mid.appendShared).toBe(true);
      expect(mid.ptyPollReady).toBe(true);
      expect(mid.ptyText).toBe("pty-sync");
      expect(mid.sockPollReady).toBe(true);
      expect(mid.scmPayload).toBe("sync-scm");
      expect(mid.sharedText).toBe("main-wrote-this");
      expect((await mainLane.stat("/worker-dir/sibling.txt")).size).toBe(11n);

      // Wait briefly for the Worker to enter Atomics.wait on pipeReadFd, then deliver SIGINT!
      await new Promise((r) => setTimeout(r, 25));
      h.processTable.deliverSignal(pid, 2);

      const done = await workerDone;
      expect(done.eintrCaught).toBe(true);
      expect(done.caughtErrno).toBe(Errno.EINTR);
      expect(done.postStatSize).toBe(11);

      await mainLane.closeFd(sharedFd);
      await mainLane.closeFd(pipeReadFd);
      await mainLane.closeFd(pipeWriteFd);
    } finally {
      worker.terminate();
      await h.cleanup();
    }
  });

  test("Adversarial K5-K9 edge cases: SCM_RIGHTS attenuation, 0-byte SCM_RIGHTS, symlink chdir/dotdot, close-while-accept, PTY slave HUP, idle signal", async () => {
    const h = await createPhase2Harness();
    try {
      const proc = h.spawnLane({ pid: 700, uid: 0, gid: 0, umask: 0o022 });

      // 1. Signal delivered while lane is IDLE must NOT poison the next syscall!
      h.processTable.deliverSignal(700, 28); // SIGWINCH on idle lane
      expect(dec.decode(await proc.getcwd())).toBe("/");

      // 2. Symlink chdir resolves canonical real path, and relative symlink/../sibling follows symlink BEFORE '..'!
      await proc.mkdir("/real-a", 0o755);
      await proc.mkdir("/real-a/deep", 0o755);
      const sfd = await proc.open("/real-a/target.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
      });
      await proc.write(sfd, enc.encode("deep-sibling"));
      await proc.closeFd(sfd);
      await proc.symlink("/real-a/deep", "/link-deep");
      expect((await proc.stat("link-deep/../target.txt")).size).toBe(12n);
      await proc.chdir("/link-deep");
      expect(dec.decode(await proc.getcwd())).toBe("/real-a/deep");
      await proc.chdir("/");

      // 3. SCM_RIGHTS preserves attenuated rights (cannot escalate!) and delivers 0-byte FD messages cleanly
      const [sA, sB] = await proc.socketpair();
      const fd = await proc.open("/attenuated.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
      });
      await proc.write(fd, enc.encode("abc"));
      await proc.fcntlFd(fd, FcntlFdCmd.ATTENUATE_RIGHTS, FD_RIGHT_READ | FD_RIGHT_STAT);
      // Send 0-byte payload carrying the attenuated FD!
      expect(await proc.sendMsg(sA, new Uint8Array(0), [fd])).toBe(0);
      const rec = await proc.recvMsg(sB, 0);
      expect(rec.data.byteLength).toBe(0);
      expect(rec.fds.length).toBe(1);
      const recvFd = rec.fds[0]!;
      await expectErrno(proc.write(recvFd, enc.encode("escalate")), Errno.EACCES);
      const rbuf = new Uint8Array(3);
      expect(await proc.read(recvFd, rbuf, 0n)).toBe(3);
      expect(dec.decode(rbuf)).toBe("abc");
      await proc.closeFd(recvFd);
      await proc.closeFd(fd);
      await proc.closeFd(sA);
      await proc.closeFd(sB);

      // 4. Closing a listening socket while another thread is parked in accept() rejects cleanly with EBADF
      const waiter = h.spawnLane({ pid: 700, uid: 0, gid: 0, umask: 0o022 });
      const srv = await proc.socket();
      await proc.bind(srv, "/run/close-accept.sock");
      await proc.listen(srv, 4);
      const acceptP = waiter.accept(srv);
      await new Promise((r) => setTimeout(r, 10));
      await proc.closeFd(srv);
      await expectErrno(acceptP, Errno.EBADF);

      // 5. Closing all PTY slaves reports POLLHUP on master and master read() returns 0 (EOF) after drain
      const master = await proc.open("/dev/ptmx", { access: "readwrite" });
      const ptn = Number((await proc.ptyIoctl(master, PtyIoctlCmd.TIOCGPTN)).res);
      const slave = await proc.open(`/dev/pts/${ptn}`, { access: "readwrite" });
      await proc.write(slave, enc.encode("bye"));
      await proc.closeFd(slave);
      const polled = await proc.poll([{ fd: master, events: PollEvent.POLLIN }], 50);
      expect(polled[0]!.revents & PollEvent.POLLHUP).toBe(PollEvent.POLLHUP);
      const mbuf = new Uint8Array(16);
      expect(await proc.read(master, mbuf)).toBe(3);
      expect(dec.decode(mbuf.subarray(0, 3))).toBe("bye");
      expect(await proc.read(master, mbuf)).toBe(0);
      await proc.closeFd(master);
    } finally {
      await h.cleanup();
    }
  });

  test("Round 2 P1 #1/#12: parked short reads never reenter, atomic PIPE_BUF writes, and 0-byte SCM_RIGHTS read() skip", async () => {
    const h = await createPhase2Harness();
    try {
      const p1 = h.spawnLane({ pid: 800, uid: 0, gid: 0, umask: 0o022 });
      const p2 = h.spawnLane({ pid: 800, uid: 0, gid: 0, umask: 0o022 });

      // 1. Parked short read on pipe with MORE bytes queued than requested returns exact first prefix!
      const [pr, pw] = await p1.pipe();
      const shortBuf = new Uint8Array(4);
      const parkedPipeRead = p2.read(pr, shortBuf);
      await new Promise((r) => setTimeout(r, 10));
      await p1.write(pw, enc.encode("abcdefghij"));
      expect(await parkedPipeRead).toBe(4);
      expect(dec.decode(shortBuf)).toBe("abcd");
      const restBuf = new Uint8Array(16);
      expect(await p2.read(pr, restBuf)).toBe(6);
      expect(dec.decode(restBuf.subarray(0, 6))).toBe("efghij");

      // 2. Pipe writes <= PIPE_BUF (4096) are atomic: EAGAIN in nonblocking when space < len!
      await p1.fcntlFd(pw, FcntlFdCmd.F_SETFL, BigInt(STATUS_FLAG_NONBLOCK));
      await p1.write(pw, new Uint8Array(64_000)); // 1536 bytes remain (< 2048 <= PIPE_BUF)
      await expectErrno(p1.write(pw, new Uint8Array(2048)), Errno.EAGAIN);
      expect(await p1.write(pw, new Uint8Array(1024))).toBe(1024);
      await p1.closeFd(pr);
      await p1.closeFd(pw);

      // 3. Parked short socket read with 2 chunks & SCM_RIGHTS never reenters/double-consumes!
      const [sA, sB] = await p1.socketpair();
      const f1 = await p1.open("/r2-a.txt", { access: "readwrite", create: true, exclusive: true });
      const f2 = await p1.open("/r2-b.txt", { access: "readwrite", create: true, exclusive: true });
      const parkedSock = p2.recvMsg(sB, 2);
      await new Promise((r) => setTimeout(r, 10));
      await p1.sendMsg(sA, enc.encode("123456"), [f1]);
      await p1.sendMsg(sA, enc.encode("789"), [f2]);
      const m1 = await parkedSock;
      expect(dec.decode(m1.data)).toBe("12");
      expect(m1.fds.length).toBe(1);
      const m2 = await p2.recvMsg(sB, 16);
      expect(dec.decode(m2.data)).toBe("3456");
      expect(m2.fds.length).toBe(0);
      const m3 = await p2.recvMsg(sB, 16);
      expect(dec.decode(m3.data)).toBe("789");
      expect(m3.fds.length).toBe(1);
      for (const fd of [...m1.fds, ...m3.fds]) await p1.closeFd(fd);

      // 4. Plain read() on stream socket skips 0-byte ancillary-only chunk instead of returning false EOF!
      await p1.sendMsg(sA, new Uint8Array(0), [f1]);
      await p1.sendMsg(sA, enc.encode("after-zero"));
      const afterBuf = new Uint8Array(16);
      expect(await p2.read(sB, afterBuf)).toBe(10);
      expect(dec.decode(afterBuf.subarray(0, 10))).toBe("after-zero");

      await p1.closeFd(f1);
      await p1.closeFd(f2);
      await p1.closeFd(sA);
      await p1.closeFd(sB);
      expect(PIPE_BUF).toBe(4096);
    } finally {
      await h.cleanup();
    }
  });

  test("Round 2 P1 #2/#3/#4: shared OFD across fork/SCM_RIGHTS, FD-slot lock cancel & non-stale POSIX release, and exitProcess lane retirement", async () => {
    const h = await createPhase2Harness();
    try {
      const p1 = h.spawnLane({ pid: 810, uid: 0, gid: 0, umask: 0o022 });
      const fd = await p1.open("/shared-ofd.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
      });
      await p1.write(fd, enc.encode("hi"));

      // Fork shares ONE CanonicalOfd: F_SETFL O_NONBLOCK and O_APPEND propagate across fork!
      await h.processTable.forkProcess(810, 811);
      const child = h.spawnLane({ pid: 811, uid: 0, gid: 0, umask: 0o022 });
      await p1.fcntlFd(fd, FcntlFdCmd.F_SETFL, BigInt(STATUS_FLAG_NONBLOCK | STATUS_FLAG_APPEND));
      const childFl = Number(await child.fcntlFd(fd, FcntlFdCmd.F_GETFL));
      expect((childFl & STATUS_FLAG_NONBLOCK) !== 0).toBe(true);
      expect((childFl & STATUS_FLAG_APPEND) !== 0).toBe(true);

      // Shared PTY over fork: closing parent's copy MUST NOT close child's live PTY endpoint!
      const master = await p1.open("/dev/ptmx", { access: "readwrite" });
      const ptn = Number((await p1.ptyIoctl(master, PtyIoctlCmd.TIOCGPTN)).res);
      const slave = await p1.open(`/dev/pts/${ptn}`, { access: "readwrite", noctty: true });
      await h.processTable.forkProcess(810, 812);
      const ptyChild = h.spawnLane({ pid: 812, uid: 0, gid: 0, umask: 0o022 });
      await p1.closeFd(slave);
      await ptyChild.write(slave, enc.encode("still-open"));
      const mb = new Uint8Array(16);
      expect(await p1.read(master, mb)).toBe(10);
      expect(dec.decode(mb.subarray(0, 10))).toBe("still-open");
      await ptyChild.closeFd(slave);
      await p1.closeFd(master);

      // P1 #3: Closing waiting FD cancels parked F_SETLKW with EBADF immediately, AND later dropping
      // child's shared copy MUST NOT release a fresh POSIX lock acquired by parent after closing!
      const p1b = h.spawnLane({ pid: 810, uid: 0, gid: 0, umask: 0o022 });
      await child.fcntlLock(fd, { style: "posix", type: "exclusive", start: 0n, length: 4n });
      const parked = p1.fcntlLock(fd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 4n,
        wait: true,
      });
      await new Promise((r) => setTimeout(r, 15));
      await p1b.closeFd(fd);
      await expectErrno(parked, Errno.EBADF);

      // Child releases its lock; parent reopens /shared-ofd.txt and takes a new POSIX lock;
      // then child closes its inherited FD -> parent's new POSIX lock MUST remain held!
      await child.fcntlLock(fd, { style: "posix", type: "unlock", start: 0n, length: 4n });
      const p1NewFd = await p1.open("/shared-ofd.txt", { access: "readwrite" });
      await p1.fcntlLock(p1NewFd, { style: "posix", type: "exclusive", start: 0n, length: 4n });
      await child.closeFd(fd);
      const observer = h.spawnLane({ pid: 813, uid: 0, gid: 0, umask: 0o022 });
      const obsFd = await observer.open("/shared-ofd.txt", { access: "readwrite" });
      const conflict = await observer.fcntlGetLock(obsFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 4n,
      });
      expect(conflict?.pid).toBe(810);
      await observer.closeFd(obsFd);
      await p1.closeFd(p1NewFd);

      // P1 #4: Direct exitProcess() retires attached lanes cleanly (caller wakes with OWNER_LOST, never hangs!)
      await h.processTable.exitProcess(812);
      await expect(ptyChild.getcwd()).rejects.toThrow();
    } finally {
      await h.cleanup();
    }
  });

  test("Round 2 P1 #5: inode-bound cwd survives rename, ignores recreated old path, and unlinked cwd fails ENOENT", async () => {
    const h = await createPhase2Harness();
    try {
      const proc = h.spawnLane({ pid: 820, uid: 0, gid: 0, umask: 0o022 });
      await proc.mkdir("/cwd-old", 0o755);
      await proc.chdir("/cwd-old");
      const f = await proc.open("inside.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
      });
      await proc.write(f, enc.encode("original-dir"));
      await proc.closeFd(f);

      // Rename cwd AND recreate a fake directory at the old path!
      await proc.rename("/cwd-old", "/cwd-new");
      await proc.mkdir("/cwd-old", 0o755);
      expect(dec.decode(await proc.getcwd())).toBe("/cwd-new");
      expect(dec.decode((await proc.readFile("inside.txt", 1024)).bytes)).toBe("original-dir");

      // Unlink cwd -> getcwd() MUST throw ENOENT (never return a partial path!)
      await proc.unlink("inside.txt");
      await proc.rmdir("/cwd-new");
      await expectErrno(proc.getcwd(), Errno.ENOENT);
      await proc.chdir("/");
      expect(dec.decode(await proc.getcwd())).toBe("/");
    } finally {
      await h.cleanup();
    }
  });

  test("Round 2 P1 #6/#7/#8/#9 & P2 #2: socket rights, EMFILE accept/SCM_RIGHTS safety, SCM_RIGHTS cycle GC, backlog & validation", async () => {
    const h = await createPhase2Harness();
    try {
      const p1 = h.spawnLane({ pid: 830, uid: 0, gid: 0, umask: 0o022 });
      const p2 = h.spawnLane({ pid: 830, uid: 0, gid: 0, umask: 0o022 });

      // P1 #9: sendMsg/recvMsg enforce FD_RIGHT_WRITE and FD_RIGHT_READ!
      const [sA, sB] = await p1.socketpair();
      await p1.fcntlFd(sA, FcntlFdCmd.ATTENUATE_RIGHTS, FD_RIGHT_SOCK | FD_RIGHT_READ);
      await expectErrno(p1.sendMsg(sA, enc.encode("no-write")), Errno.EACCES);
      await p1.fcntlFd(sB, FcntlFdCmd.ATTENUATE_RIGHTS, FD_RIGHT_SOCK | FD_RIGHT_WRITE);
      await expectErrno(p1.recvMsg(sB, 16), Errno.EACCES);
      await p1.closeFd(sA);
      await p1.closeFd(sB);

      // P2 #2: dgram client on stream listener -> EPROTOTYPE; invalid shutdown -> EINVAL; blocking backlog waits!
      const srv = await p1.socket({ type: "stream" });
      await p1.bind(srv, "/run/r2-sock.sock");
      await p1.listen(srv, 1);
      const dgramClient = await p1.socket({ type: "dgram" });
      await expectErrno(p1.connect(dgramClient, "/run/r2-sock.sock"), Errno.EPROTOTYPE);
      await p1.closeFd(dgramClient);

      const c1 = await p1.socket({ type: "stream" });
      await p1.connect(c1, "/run/r2-sock.sock");
      await expectErrno(p1.shutdown(c1, 99), Errno.EINVAL);
      // Backlog=1 is full: nonblocking connect gets EAGAIN; blocking connect parks until accept() frees a slot!
      const cNb = await p1.socket({ type: "stream", nonBlock: true });
      await expectErrno(p1.connect(cNb, "/run/r2-sock.sock"), Errno.EAGAIN);
      await p1.closeFd(cNb);
      const cBlk = await p1.socket({ type: "stream" });
      const connectP = p2.connect(cBlk, "/run/r2-sock.sock");
      await new Promise((r) => setTimeout(r, 15));
      const a1 = await p1.accept(srv);
      await connectP;
      const a2 = await p1.accept(srv);
      await p1.closeFd(a1);
      await p1.closeFd(a2);
      await p1.closeFd(c1);
      await p1.closeFd(cBlk);

      // P1 #7: accept() on EMFILE does NOT dequeue/strand the pending connection!
      const cFull = await p1.socket({ type: "stream" });
      await p1.connect(cFull, "/run/r2-sock.sock");
      const fillerFds: number[] = [];
      const baseFd = await p1.open("/emfile-seed.txt", {
        access: "read",
        create: true,
        exclusive: true,
      });
      fillerFds.push(baseFd);
      while (h.dispatcher.openFdCount(830) < MAX_OPEN_FDS_PER_PROCESS) {
        fillerFds.push(await p1.dup(baseFd));
      }
      await expectErrno(p1.accept(srv, { nonBlock: true }), Errno.EMFILE);
      // Free 1 slot -> pending connection MUST still be in backlog and accept cleanly!
      await p1.closeFd(fillerFds.pop()!);
      const aRecovered = await p1.accept(srv, { nonBlock: true });
      await p1.closeFd(aRecovered);
      await p1.closeFd(cFull);
      await p1.closeFd(srv);
      for (const fd of fillerFds) await p1.closeFd(fd);

      // P1 #8: SCM_RIGHTS socket cycle GC drops cyclic sockets + retained VFS file on last external close!
      const [cycA, cycB] = await p1.socketpair();
      const trappedFile = await p1.open("/cycle-victim.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
      });
      const victimOfd = h.processTable.requireProcess(830).fds.require(trappedFile).ofd;
      await p1.sendMsg(cycA, enc.encode("to-b"), [cycB, trappedFile]);
      await p1.sendMsg(cycB, enc.encode("to-a"), [cycA]);
      await p1.closeFd(trappedFile);
      await p1.closeFd(cycA);
      await p1.closeFd(cycB);
      expect(victimOfd.isClosed).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  test("Round 2 P1 #10/#11 & P2 #4/#5: canonical PTY line/EOF ordering & backpressure, session-owned ctty/HUP, /proc/self/exe lease, and poll error cleanup", async () => {
    const h = await createPhase2Harness();
    try {
      const leader = h.spawnLane({ pid: 840, uid: 0, gid: 0, umask: 0o022 });
      const foreign = h.spawnLane({ pid: 841, uid: 0, gid: 0, umask: 0o022 });
      const master = await leader.open("/dev/ptmx", { access: "readwrite" });
      const ptn = Number((await leader.ptyIoctl(master, PtyIoctlCmd.TIOCGPTN)).res);

      // P1 #11: TIOCSCTTY rejects master FD (EINVAL), succeeds on slave for session leader, rejects foreign session (EPERM)
      await expectErrno(leader.ptyIoctl(master, PtyIoctlCmd.TIOCSCTTY), Errno.EINVAL);
      const slave = await leader.open(`/dev/pts/${ptn}`, { access: "readwrite", noctty: true });
      await leader.ptyIoctl(slave, PtyIoctlCmd.TIOCSCTTY);
      const foreignSlave = await foreign.open(`/dev/pts/${ptn}`, {
        access: "readwrite",
        noctty: true,
      });
      await expectErrno(foreign.ptyIoctl(foreignSlave, PtyIoctlCmd.TIOCSCTTY), Errno.EPERM);
      // TIOCSPGRP rejects a pgid not belonging to the terminal's session!
      await expectErrno(leader.ptyIoctl(slave, PtyIoctlCmd.TIOCSPGRP, 841n), Errno.EPERM);

      // P1 #10: Canonical PTY preserves per-line boundaries AND ordered VEOF between lines!
      await leader.write(master, enc.encode("line1\n\x04line2\n"));
      const buf = new Uint8Array(64);
      const n1 = await leader.read(slave, buf);
      expect(dec.decode(buf.subarray(0, n1))).toBe("line1\n");
      expect(await leader.read(slave, buf)).toBe(0); // Ordered VEOF between line1 and line2!
      const n2 = await leader.read(slave, buf);
      expect(dec.decode(buf.subarray(0, n2))).toBe("line2\n");

      // P1 #10: Reaching MAX_CANON does NOT prematurely flush before '\n' and preserves terminating '\n'!
      await leader.write(master, new Uint8Array(4100).fill(0x61)); // 'a' * 4100 (no newline yet)
      await leader.fcntlFd(slave, FcntlFdCmd.F_SETFL, BigInt(STATUS_FLAG_NONBLOCK));
      await expectErrno(leader.read(slave, buf), Errno.EAGAIN);
      await leader.write(master, enc.encode("\n"));
      const bigBuf = new Uint8Array(4096);
      const nBig = await leader.read(slave, bigBuf);
      expect(nBig).toBe(4096);
      expect(bigBuf[4095]).toBe(0x0a);

      // P1 #11: Closing master clears cttyPtyId -> /dev/tty returns ENXIO!
      await leader.closeFd(master);
      await expectErrno(leader.open("/dev/tty", { access: "readwrite" }), Errno.ENXIO);
      await leader.closeFd(slave);
      await foreign.closeFd(foreignSlave);

      // P2 #5: /proc/self/exe follows captured executable lease even after unlink!
      const exeFd = await leader.open("/bin-live", {
        access: "readwrite",
        create: true,
        exclusive: true,
        mode: 0o755,
      });
      await leader.write(exeFd, enc.encode("live-image-bytes"));
      await leader.closeFd(exeFd);
      const lease = await h.engine.captureImageLease("/bin-live", {
        pid: 840,
        uid: 0,
        gid: 0,
        umask: 0o022,
      });
      await h.processTable.bindExeLease(840, lease);
      await leader.unlink("/bin-live");
      const exeRead = await leader.readFile("/proc/self/exe", 1024);
      expect(dec.decode(exeRead.bytes)).toBe("live-image-bytes");

      // P2 #4: pollDescriptors cleans up subscriptions if readiness() throws!
      let unsubscribed = false;
      await expect(
        pollDescriptors([
          {
            fd: 1,
            events: PollEvent.POLLIN,
            readiness: () => {
              throw new VfsErrnoError(Errno.EIO, "boom");
            },
            subscribe: () => () => {
              unsubscribed = true;
            },
          },
        ]),
      ).rejects.toThrow("boom");
      expect(unsubscribed).toBe(false); // threw on immediate scan before subscribing!
      let calls = 0;
      await expect(
        pollDescriptors([
          {
            fd: 1,
            events: PollEvent.POLLIN,
            readiness: () => {
              calls++;
              if (calls === 2) throw new VfsErrnoError(Errno.EIO, "post-reg boom");
              return 0;
            },
            subscribe: () => () => {
              unsubscribed = true;
            },
          },
        ]),
      ).rejects.toThrow("post-reg boom");
      expect(unsubscribed).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  test("Round 3 regressions: exit PID lock reuse, acceptQueue cycle GC, EMFILE socket non-leak, ICANON->raw queue cap, session-wide ctty, poll sub cleanup, O_SYNC F_GETFL", async () => {
    const h = await createPhase2Harness();
    try {
      const rootCaller: CallerContext = { pid: 900, uid: 0, gid: 0, umask: 0o022 };
      const p1 = h.spawnLane(rootCaller);
      const syncFd = await p1.open("/r3-lock", {
        access: "readwrite",
        create: true,
        exclusive: true,
        sync: true,
      });
      // P2 #4: F_GETFL reports O_SYNC!
      const fl = Number(await p1.fcntlFd(syncFd, FcntlFdCmd.F_GETFL));
      expect((fl & STATUS_FLAG_SYNC) !== 0).toBe(true);
      await p1.fcntlLock(syncFd, { style: "posix", type: "exclusive", start: 0n, length: 10n });

      // P1 #1: Exiting pid 900 releases PID locks synchronously BEFORE PID reuse!
      const exitPromise = h.processTable.exitProcess(900);
      h.processTable.createProcess({ pid: 900, caller: rootCaller });
      const p1Reused = h.spawnLane(rootCaller);
      const reusedFd = await p1Reused.open("/r3-lock", { access: "readwrite" });
      await p1Reused.fcntlLock(reusedFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 10n,
      });
      await exitPromise;
      // Replacement process's POSIX lock MUST still be held after old exitPromise finishes!
      const pOther = h.spawnLane({ pid: 901, uid: 0, gid: 0, umask: 0o022 });
      const otherFd = await pOther.open("/r3-lock", { access: "readwrite" });
      const conflict = await pOther.fcntlGetLock(otherFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 10n,
      });
      expect(conflict?.pid).toBe(900);

      // P1 #3: Pending acceptQueue endpoint holding listener's last ref via SCM_RIGHTS is collected!
      const srvFd = await pOther.socket({ type: "stream" });
      await pOther.bind(srvFd, "/r3-cycle.sock");
      await pOther.listen(srvFd, 4);
      const cliFd = await pOther.socket({ type: "stream" });
      await pOther.connect(cliFd, "/r3-cycle.sock");
      const victimFd = await pOther.open("/r3-lock", { access: "read" });
      const proc901 = h.processTable.requireProcess(901);
      const srvOfd = proc901.fds.require(srvFd).ofd;
      const victimOfd = proc901.fds.require(victimFd).ofd;
      // Send listener FD + victim FD into the pending (unaccepted!) server endpoint's recv queue!
      await pOther.sendMsg(cliFd, enc.encode("q"), [srvFd, victimFd]);
      await pOther.closeFd(victimFd);
      await pOther.closeFd(cliFd);
      await pOther.closeFd(srvFd);
      expect(srvOfd.isClosed).toBe(true);
      expect(victimOfd.isClosed).toBe(true);

      // P1 #6: Switching off ICANON at full item cap (4096) never strands bytes or grows queue past cap!
      const mFd = await pOther.open("/dev/ptmx", { access: "readwrite" });
      const ptn = Number((await pOther.ptyIoctl(mFd, PtyIoctlCmd.TIOCGPTN)).res);
      const sFd = await pOther.open(`/dev/pts/${ptn}`, { access: "readwrite", noctty: true });
      const pair = h.processTable.ptyManager.getPair(ptn)!;
      for (let i = 0; i < 4095; i++) {
        pair.writeFromMaster(new Uint8Array([0x0a]));
      }
      expect(pair.writeFromMaster(enc.encode("tail"))).toBe(4);
      // Queue at 4095 items + pending "tail" in canonLine; adding 1 more newline hits 4096 items cleanly
      // First toggle ICANON off -> flushes "tail" into queue without exceeding cap
      const curTerm = pair.getTermios();
      pair.setTermios({ lflag: curTerm.lflag & ~TermiosLFlag.ICANON });
      // Re-enabling ICANON at full 4096 items refuses additional canonical writes (no cap bypass!)
      pair.setTermios({ lflag: curTerm.lflag | TermiosLFlag.ICANON });
      expect(pair.writeFromMaster(enc.encode("x"))).toBe(0);
      pair.setTermios({ lflag: curTerm.lflag & ~TermiosLFlag.ICANON });
      const drainBuf = new Uint8Array(8192);
      let drained = "";
      for (;;) {
        const n = pair.readFromSlave(drainBuf);
        if (n === undefined || n === 0) break;
        drained += dec.decode(drainBuf.subarray(0, n));
      }
      expect(drained.endsWith("tail")).toBe(true);
      await pOther.closeFd(sFd);
      await pOther.closeFd(mFd);

      // P2 #1 + R4 P1 #2: Existing child resolves session ctty, AND exiting whole session clears ctty before PID/SID reuse!
      const leader = h.spawnLane({ pid: 910, uid: 0, gid: 0, umask: 0o022 });
      h.processTable.createProcess({ pid: 911, ppid: 910, pgid: 910, sid: 910 });
      const child = h.spawnLane({ pid: 911, uid: 0, gid: 0, umask: 0o022 });
      const holder = h.spawnLane({ pid: 912, uid: 0, gid: 0, umask: 0o022 });
      const lm = await holder.open("/dev/ptmx", { access: "readwrite" });
      const lPtn = Number((await holder.ptyIoctl(lm, PtyIoctlCmd.TIOCGPTN)).res);
      const ls = await leader.open(`/dev/pts/${lPtn}`, { access: "readwrite", noctty: true });
      await leader.ptyIoctl(ls, PtyIoctlCmd.TIOCSCTTY);
      const childTty = await child.open("/dev/tty", { access: "readwrite" });
      expect(Number((await child.ptyIoctl(childTty, PtyIoctlCmd.TIOCGPGRP)).res)).toBe(910);
      await child.closeFd(childTty);
      await leader.closeFd(ls);
      // Leader exits while child 911 is still alive -> leader's PID 910 stays reserved (EEXIST)!
      await h.processTable.exitProcess(910);
      expect(() =>
        h.processTable.createProcess({
          pid: 910,
          caller: { pid: 910, uid: 0, gid: 0, umask: 0o022 },
        }),
      ).toThrow(VfsErrnoError);
      // Child exits too -> session ctty clears AND PID 910 can be reused cleanly with ENXIO on /dev/tty!
      await h.processTable.exitProcess(911);
      h.processTable.createProcess({
        pid: 910,
        caller: { pid: 910, uid: 0, gid: 0, umask: 0o022 },
      });
      const reusedLeader = h.spawnLane({ pid: 910, uid: 0, gid: 0, umask: 0o022 });
      await expectErrno(reusedLeader.open("/dev/tty", { access: "readwrite" }), Errno.ENXIO);
      await holder.closeFd(lm);

      // P2 #3 + R4 P2 #4: Throwing subscribe() AND sync-notifying subscribe() clean up every subscription!
      let firstCleaned = false;
      await expect(
        pollDescriptors([
          {
            fd: 1,
            events: PollEvent.POLLIN,
            readiness: () => 0,
            subscribe: () => () => {
              firstCleaned = true;
            },
          },
          {
            fd: 2,
            events: PollEvent.POLLIN,
            readiness: () => 0,
            subscribe: () => {
              throw new VfsErrnoError(Errno.EIO, "sub fail");
            },
          },
        ]),
      ).rejects.toThrow("sub fail");
      expect(firstCleaned).toBe(true);

      let syncSubCleaned = false;
      let readyNow = false;
      const syncPoll = await pollDescriptors([
        {
          fd: 3,
          events: PollEvent.POLLIN,
          readiness: () => (readyNow ? PollEvent.POLLIN : 0),
          subscribe: (notify) => {
            readyNow = true;
            notify();
            return () => {
              syncSubCleaned = true;
            };
          },
        },
      ]);
      expect(syncPoll.length).toBe(1);
      expect(syncSubCleaned).toBe(true);

      // Sync abort triggered inside subscribe() settles EINTR and cleans up subscriptions!
      const ac = new AbortController();
      let abortSubCleaned = false;
      await expectErrno(
        pollDescriptors(
          [
            {
              fd: 4,
              events: PollEvent.POLLIN,
              readiness: () => 0,
              subscribe: () => {
                ac.abort();
                return () => {
                  abortSubCleaned = true;
                };
              },
            },
          ],
          { signal: ac.signal },
        ),
        Errno.EINTR,
      );
      expect(abortSubCleaned).toBe(true);
    } finally {
      await h.cleanup();
    }
  });
});
