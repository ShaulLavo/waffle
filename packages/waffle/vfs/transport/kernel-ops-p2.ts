import type { VfsEngine } from "../engine.js";
import { Errno, VfsErrnoError } from "../errno.js";
import {
  CanonicalOfd,
  FD_RIGHT_IOCTL,
  FD_RIGHT_LOCK,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SOCK,
  FD_RIGHT_WRITE,
  KernelPtyEndpoint,
  PollEvent,
  SCM_MAX_FD,
  UnixSocketEndpoint,
  createKernelPipe,
  pollDescriptors,
  type KernelProcessTable,
  type PollTarget,
  type TermiosState,
} from "../kernel/index.js";
import type { CallerContext } from "../types.js";
import {
  FcntlFdCmd,
  FcntlLockCmd,
  LANE_PAYLOAD_BYTES,
  OpenFlagBit,
  PtyIoctlCmd,
  SockFlagBit,
  VfsOpcode,
  type LaneView,
} from "./lane-layout.js";

export interface Phase2OpRequest {
  readonly opcode: number;
  readonly flags: number;
  readonly arg0: bigint;
  readonly arg1: bigint;
  readonly arg2: bigint;
  readonly payload: Uint8Array;
  readonly caller: CallerContext;
}

export interface Phase2DispatchHost {
  readonly engine: VfsEngine;
  readonly processTable: KernelProcessTable;
  canAdmit(): boolean;
  finishOk(res: bigint, payloadLen: number, replyFlags?: number, replyEpoch?: number): void;
  finishError(errno: number, replyFlags?: number, replyEpoch?: number): void;
  currentNamespaceEpoch(): number;
  getPayloadView(): Uint8Array;
  bumpNamespaceEpoch(): void;
}

const LOCK_TYPE_BY_CODE = ["unlock", "shared", "exclusive"] as const;
const LOCK_WHENCE_BY_CODE = ["set", "current", "end"] as const;

function requireSocketOfd(ofd: CanonicalOfd): UnixSocketEndpoint {
  if (ofd.resource.kind !== "socket" || !(ofd.resource.socket instanceof UnixSocketEndpoint)) {
    throw new VfsErrnoError(Errno.ENOTSOCK, "Descriptor is not a Unix domain socket");
  }
  return ofd.resource.socket;
}

function requirePtyEndpoint(ofd: CanonicalOfd): KernelPtyEndpoint {
  if (ofd.resource.kind === "vfs" && ofd.resource.file.ptyHandle instanceof KernelPtyEndpoint) {
    return ofd.resource.file.ptyHandle;
  }
  throw new VfsErrnoError(Errno.ENOTTY, "Descriptor is not a terminal");
}

function encodeTermios(t: TermiosState, dst: Uint8Array): number {
  const view = new DataView(dst.buffer, dst.byteOffset, 24);
  view.setUint32(0, t.iflag >>> 0, true);
  view.setUint32(4, t.oflag >>> 0, true);
  view.setUint32(8, t.cflag >>> 0, true);
  view.setUint32(12, t.lflag >>> 0, true);
  dst[16] = t.vintr & 0xff;
  dst[17] = t.vquit & 0xff;
  dst[18] = t.verase & 0xff;
  dst[19] = t.veof & 0xff;
  dst[20] = t.vsusp & 0xff;
  return 21;
}

function decodeTermios(src: Uint8Array): TermiosState {
  if (src.byteLength < 21) throw new VfsErrnoError(Errno.EINVAL, "Truncated termios payload");
  const view = new DataView(src.buffer, src.byteOffset, 21);
  return {
    iflag: view.getUint32(0, true),
    oflag: view.getUint32(4, true),
    cflag: view.getUint32(8, true),
    lflag: view.getUint32(12, true),
    vintr: src[16]!,
    vquit: src[17]!,
    verase: src[18]!,
    veof: src[19]!,
    vsusp: src[20]!,
  };
}

/** Dispatch Phase 2 canonical K5–K9 opcodes (`dup2`, `fcntl`, `chdir`/`getcwd`, `pipe`, `poll`, `AF_UNIX`, `pty ioctl`). */
export async function dispatchPhase2Op(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.DUP2:
      await handleDup2(host, pid, req);
      return true;
    case VfsOpcode.FCNTL_FD:
      handleFcntlFd(host, pid, req);
      return true;
    case VfsOpcode.FCNTL_LOCK:
      await handleFcntlLock(host, pid, req, signal);
      return true;
    case VfsOpcode.CHDIR:
      await handleChdir(host, pid, req);
      return true;
    case VfsOpcode.FCHDIR:
      await handleFchdir(host, pid, req);
      return true;
    case VfsOpcode.GETCWD:
      await handleGetcwd(host, pid);
      return true;
    case VfsOpcode.UMASK:
      host.finishOk(BigInt(host.processTable.exchangeUmask(pid, Number(req.arg0 & 0o777n))), 0);
      return true;
    case VfsOpcode.PIPE:
      handlePipe(host, pid, req);
      return true;
    case VfsOpcode.POLL:
      await handlePoll(host, pid, req, signal);
      return true;
    case VfsOpcode.SOCK_CREATE:
      handleSockCreate(host, pid, req);
      return true;
    case VfsOpcode.SOCK_PAIR:
      handleSockPair(host, pid, req);
      return true;
    case VfsOpcode.SOCK_BIND:
      await handleSockPathOp(host, pid, req, "bind", signal);
      return true;
    case VfsOpcode.SOCK_LISTEN:
      handleSockListen(host, pid, req);
      return true;
    case VfsOpcode.SOCK_ACCEPT:
      await handleSockAccept(host, pid, req, signal);
      return true;
    case VfsOpcode.SOCK_CONNECT:
      await handleSockPathOp(host, pid, req, "connect", signal);
      return true;
    case VfsOpcode.SOCK_SEND:
      await handleSockSend(host, pid, req, signal);
      return true;
    case VfsOpcode.SOCK_RECV:
      await handleSockRecv(host, pid, req, signal);
      return true;
    case VfsOpcode.SOCK_SHUTDOWN:
      await handleSockShutdown(host, pid, req);
      return true;
    case VfsOpcode.PTY_IOCTL:
      handlePtyIoctl(host, pid, req);
      return true;
    default:
      return false;
  }
}

async function handleDup2(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(pid);
  const oldFd = Number(req.arg0);
  const newFd = Number(req.arg1);
  const isDup3 = (req.flags & 1) !== 0;
  const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0;
  const expectedDestIncarnation = req.arg2 !== 0n ? Number(req.arg2) : undefined;
  const installed = await proc.fds.dup2(oldFd, newFd, {
    cloexec,
    isDup3,
    ...(expectedDestIncarnation !== undefined ? { expectedDestIncarnation } : {}),
  });
  host.finishOk(BigInt(installed), 0);
}

function handleFcntlFd(host: Phase2DispatchHost, pid: number, req: Phase2OpRequest): void {
  const proc = host.processTable.requireProcess(pid);
  const fd = Number(req.arg0);
  const cmd = req.flags;
  if (cmd === FcntlFdCmd.F_DUPFD || cmd === FcntlFdCmd.F_DUPFD_CLOEXEC) {
    const res = proc.fds.dup(fd, {
      minFd: Number(req.arg1),
      cloexec: cmd === FcntlFdCmd.F_DUPFD_CLOEXEC,
    });
    host.finishOk(BigInt(res), 0);
    return;
  }
  if (cmd === FcntlFdCmd.F_GETFD) {
    host.finishOk(BigInt(proc.fds.getFdFlags(fd)), 0);
    return;
  }
  if (cmd === FcntlFdCmd.F_SETFD) {
    proc.fds.setFdFlags(fd, Number(req.arg1));
    host.finishOk(0n, 0);
    return;
  }
  if (cmd === FcntlFdCmd.F_GETFL) {
    host.finishOk(BigInt(proc.fds.getStatusFlags(fd)), 0);
    return;
  }
  if (cmd === FcntlFdCmd.F_SETFL) {
    proc.fds.setStatusFlags(fd, Number(req.arg1));
    host.finishOk(0n, 0);
    return;
  }
  if (cmd === FcntlFdCmd.ATTENUATE_RIGHTS) {
    const remaining = proc.fds.attenuateRights(fd, req.arg1);
    host.finishOk(remaining, 0);
    return;
  }
  throw new VfsErrnoError(Errno.EINVAL, `Unsupported fcntl fd cmd ${cmd}`);
}

async function handleFcntlLock(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(pid);
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_LOCK);
  if (entry.ofd.resource.kind !== "vfs") {
    throw new VfsErrnoError(Errno.EINVAL, "fcntl record locks require a VFS file descriptor");
  }
  const cmd = req.flags & 0xff;
  const typeCode = (req.flags >>> 8) & 0xff;
  const whenceCode = (req.flags >>> 16) & 0x3;
  const extraBits = req.flags >>> 18;
  const lockType = LOCK_TYPE_BY_CODE[typeCode];
  if (!lockType) throw new VfsErrnoError(Errno.EINVAL, `Invalid fcntl lock type ${typeCode}`);
  const whence = extraBits === 0 ? LOCK_WHENCE_BY_CODE[whenceCode] : undefined;
  if (!whence) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid fcntl lock whence ${req.flags >>> 16}`);
  }
  const isPosixCmd =
    cmd === FcntlLockCmd.POSIX_SETLK ||
    cmd === FcntlLockCmd.POSIX_SETLKW ||
    cmd === FcntlLockCmd.POSIX_GETLK;
  const isOfdCmd =
    cmd === FcntlLockCmd.OFD_SETLK ||
    cmd === FcntlLockCmd.OFD_SETLKW ||
    cmd === FcntlLockCmd.OFD_GETLK;
  if (!isPosixCmd && !isOfdCmd) {
    throw new VfsErrnoError(Errno.EINVAL, `Unsupported fcntl lock cmd ${cmd}`);
  }
  const style: "posix" | "ofd" = isOfdCmd ? "ofd" : "posix";
  const start = BigInt.asIntN(64, req.arg1);
  const length = BigInt.asIntN(64, req.arg2);
  const file = entry.ofd.resource.file;
  const holder = { pid: proc.taskPid, fdId: entry.slotId };

  if (cmd === FcntlLockCmd.POSIX_GETLK || cmd === FcntlLockCmd.OFD_GETLK) {
    if (lockType === "unlock") throw new VfsErrnoError(Errno.EINVAL, "F_GETLK forbids unlock");
    await handleFcntlGetLock(
      host,
      entry.ofd,
      file,
      { style, type: lockType, whence, start, length },
      holder,
    );
    return;
  }

  const wait = cmd === FcntlLockCmd.POSIX_SETLKW || cmd === FcntlLockCmd.OFD_SETLKW;
  entry.ofd.pinIo();
  try {
    await file.lock({ style, type: lockType, whence, start, length, wait, signal }, holder);
    host.finishOk(0n, 0);
  } finally {
    await entry.ofd.unpinIo();
  }
}

async function handleFcntlGetLock(
  host: Phase2DispatchHost,
  ofd: CanonicalOfd,
  file: Extract<CanonicalOfd["resource"], { readonly kind: "vfs" }>["file"],
  request: {
    readonly style: "posix" | "ofd";
    readonly type: "shared" | "exclusive";
    readonly whence: "set" | "current" | "end";
    readonly start: bigint;
    readonly length: bigint;
  },
  holder: { readonly pid: number; readonly fdId: bigint },
): Promise<void> {
  ofd.pinIo();
  try {
    const conflict = await file.getLock(request, holder);
    if (!conflict) {
      host.finishOk(0n, 0);
      return;
    }
    const dst = host.getPayloadView();
    const view = new DataView(dst.buffer, dst.byteOffset, 24);
    view.setInt32(0, conflict.type === "exclusive" ? 2 : 1, true);
    view.setInt32(4, conflict.pid, true);
    view.setBigInt64(8, conflict.start, true);
    view.setBigInt64(16, conflict.length, true);
    host.finishOk(1n, 24);
  } finally {
    await ofd.unpinIo();
  }
}

async function handleChdir(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  await host.processTable.chdir(pid, req.payload);
  host.bumpNamespaceEpoch();
  host.finishOk(0n, 0);
}

async function handleFchdir(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  await host.processTable.fchdir(pid, Number(req.arg0));
  host.bumpNamespaceEpoch();
  host.finishOk(0n, 0);
}

async function handleGetcwd(host: Phase2DispatchHost, pid: number): Promise<void> {
  const cwd = await host.processTable.getcwd(pid);
  if (cwd.byteLength > LANE_PAYLOAD_BYTES) {
    throw new VfsErrnoError(Errno.ERANGE, "cwd exceeds lane payload");
  }
  host.getPayloadView().set(cwd, 0);
  host.finishOk(BigInt(cwd.byteLength), cwd.byteLength);
}

function handlePipe(host: Phase2DispatchHost, pid: number, req: Phase2OpRequest): void {
  const proc = host.processTable.requireProcess(pid);
  const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0;
  const nonBlock = (req.flags & OpenFlagBit.NONBLOCK) !== 0;
  const { read, write } = createKernelPipe();
  const readOfd = new CanonicalOfd({ kind: "pipe", end: read }, { label: "pipe:[read]", nonBlock });
  const writeOfd = new CanonicalOfd(
    { kind: "pipe", end: write },
    { label: "pipe:[write]", nonBlock },
  );
  let rfd: number;
  let wfd: number;
  try {
    [rfd, wfd] = proc.fds.installPair(readOfd, writeOfd, { cloexec });
  } catch (err) {
    void readOfd.drop();
    void writeOfd.drop();
    throw err;
  }
  const dst = host.getPayloadView();
  const view = new DataView(dst.buffer, dst.byteOffset, 8);
  view.setInt32(0, rfd, true);
  view.setInt32(4, wfd, true);
  host.finishOk(0n, 8);
}

async function handlePoll(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(pid);
  const count = Number(req.arg0);
  const timeoutMs = Number(req.arg1);
  if (!Number.isInteger(count) || count < 0 || count * 8 > req.payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid poll descriptor array");
  }
  const srcView = new DataView(req.payload.buffer, req.payload.byteOffset, count * 8);
  const retained: CanonicalOfd[] = [];
  const targets: PollTarget[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const fd = srcView.getInt32(i * 8, true);
      const events = srcView.getInt32(i * 8 + 4, true);
      if (fd < 0) continue;
      const entry = proc.fds.get(fd);
      if (!entry || entry.ofd.isClosed || (entry.rights & FD_RIGHT_POLL) === 0n) {
        targets.push({
          fd,
          events,
          readiness: () => PollEvent.POLLNVAL,
          subscribe: () => () => {},
        });
        continue;
      }
      entry.ofd.pinIo();
      retained.push(entry.ofd);
      const ofd = entry.ofd;
      targets.push({
        fd,
        events,
        readiness: () => ofd.readiness(),
        subscribe: (fn) => ofd.subscribeReadiness(fn),
      });
    }
    const results = await pollDescriptors(targets, {
      ...(timeoutMs >= 0 ? { timeoutMs } : {}),
      signal,
    });
    const dst = host.getPayloadView();
    const outView = new DataView(dst.buffer, dst.byteOffset, results.length * 8);
    for (let i = 0; i < results.length; i++) {
      outView.setInt32(i * 8, results[i]!.fd, true);
      outView.setInt32(i * 8 + 4, results[i]!.revents, true);
    }
    host.finishOk(BigInt(results.length), results.length * 8);
  } finally {
    for (const ofd of retained) {
      await ofd.unpinIo();
    }
  }
}

function handleSockCreate(host: Phase2DispatchHost, pid: number, req: Phase2OpRequest): void {
  const proc = host.processTable.requireProcess(pid);
  const type = (req.flags & SockFlagBit.DGRAM) !== 0 ? "dgram" : "stream";
  const cloexec = (req.flags & SockFlagBit.CLOEXEC) !== 0;
  const nonBlock = (req.flags & SockFlagBit.NONBLOCK) !== 0;
  // Reserve the FD slot BEFORE registering the socket so EMFILE never leaks a registry entry!
  const slot = proc.fds.reserveSlot(0);
  try {
    const sock = host.processTable.sockets.createSocket(type);
    const ofd = new CanonicalOfd(
      { kind: "socket", socket: sock },
      { label: `socket:[${sock.socketId}]`, nonBlock },
    );
    const fd = slot.commit(ofd, { cloexec });
    host.finishOk(BigInt(fd), 0);
  } catch (err) {
    slot.release();
    throw err;
  }
}

function handleSockPair(host: Phase2DispatchHost, pid: number, req: Phase2OpRequest): void {
  const proc = host.processTable.requireProcess(pid);
  const type = (req.flags & SockFlagBit.DGRAM) !== 0 ? "dgram" : "stream";
  const cloexec = (req.flags & SockFlagBit.CLOEXEC) !== 0;
  const nonBlock = (req.flags & SockFlagBit.NONBLOCK) !== 0;
  const [slotA, slotB] = proc.fds.reservePair();
  try {
    const [a, b] = host.processTable.sockets.createSocketPair(type);
    const ofdA = new CanonicalOfd(
      { kind: "socket", socket: a },
      { label: `socket:[${a.socketId}]`, nonBlock },
    );
    const ofdB = new CanonicalOfd(
      { kind: "socket", socket: b },
      { label: `socket:[${b.socketId}]`, nonBlock },
    );
    const fdA = slotA.commit(ofdA, { cloexec });
    const fdB = slotB.commit(ofdB, { cloexec });
    const dst = host.getPayloadView();
    const view = new DataView(dst.buffer, dst.byteOffset, 8);
    view.setInt32(0, fdA, true);
    view.setInt32(4, fdB, true);
    host.finishOk(0n, 8);
  } catch (err) {
    slotA.release();
    slotB.release();
    throw err;
  }
}

async function handleSockPathOp(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
  op: "bind" | "connect",
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(pid);
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_SOCK);
  const sock = requireSocketOfd(entry.ofd);
  entry.ofd.pinIo();
  try {
    await host.processTable.withCwdRef(pid, async (cwd) => {
      if (op === "bind") {
        await sock.bind(host.engine, req.caller, req.payload, cwd);
      } else {
        await sock.connect(host.engine, req.caller, req.payload, {
          nonBlock: entry.ofd.nonBlock,
          signal,
          ...(cwd ? { cwd } : {}),
        });
      }
    });
    host.finishOk(0n, 0);
  } finally {
    await entry.ofd.unpinIo();
  }
}

function handleSockListen(host: Phase2DispatchHost, pid: number, req: Phase2OpRequest): void {
  const proc = host.processTable.requireProcess(pid);
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_SOCK);
  const sock = requireSocketOfd(entry.ofd);
  sock.listen(Number(req.arg1));
  host.finishOk(0n, 0);
}

async function handleSockAccept(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(pid);
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_SOCK);
  const sock = requireSocketOfd(entry.ofd);
  const cloexec = (req.flags & SockFlagBit.CLOEXEC) !== 0;
  const nonBlock = (req.flags & SockFlagBit.NONBLOCK) !== 0;
  entry.ofd.pinIo();
  try {
    const { socket: accepted, slot } = await sock.accept({
      nonBlock: entry.ofd.nonBlock,
      signal,
      reserveSlot: () => {
        if (!host.canAdmit() || !proc.alive) {
          throw new VfsErrnoError(Errno.EINTR, "Lane or process retired during accept");
        }
        return proc.fds.reserveSlot(0);
      },
    });
    if (!slot || !host.canAdmit() || !proc.alive) {
      slot?.release();
      await accepted.close();
      return;
    }
    const ofd = new CanonicalOfd(
      { kind: "socket", socket: accepted },
      { label: `socket:[${accepted.socketId}]`, nonBlock },
    );
    const newFd = slot.commit(ofd, { cloexec });
    host.finishOk(BigInt(newFd), 0);
  } finally {
    await entry.ofd.unpinIo();
  }
}

/**
 * Payload wire layout for `SOCK_SEND`:
 * `[fdCount: u32][fd0: i32 ... fdN: i32][data bytes...]`
 */
async function handleSockSend(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(pid);
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_SOCK | FD_RIGHT_WRITE);
  const sock = requireSocketOfd(entry.ofd);
  if (req.payload.byteLength < 4) throw new VfsErrnoError(Errno.EINVAL, "Truncated SOCK_SEND");
  const view = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
  const fdCount = view.getUint32(0, true);
  if (fdCount > SCM_MAX_FD) {
    throw new VfsErrnoError(Errno.EINVAL, `SCM_RIGHTS exceeds max ${SCM_MAX_FD} FDs`);
  }
  const headerBytes = 4 + fdCount * 4;
  if (headerBytes > req.payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid SCM_RIGHTS FD header");
  }
  const fdsToSend: number[] = [];
  for (let i = 0; i < fdCount; i++) {
    fdsToSend.push(view.getInt32(4 + i * 4, true));
  }
  const data = req.payload.subarray(headerBytes);
  const nonBlock = entry.ofd.nonBlock || (req.flags & SockFlagBit.NONBLOCK) !== 0;
  entry.ofd.pinIo();
  try {
    const ancillary = proc.fds.exportAncillary(fdsToSend);
    const sent = await sock.sendMsg(data, ancillary, { nonBlock, signal });
    host.finishOk(BigInt(sent), 0);
  } finally {
    await entry.ofd.unpinIo();
  }
}

const SCM_RECV_HEADER_CAP = 4 + SCM_MAX_FD * 4;

/**
 * Payload wire layout for `SOCK_RECV`:
 * `[fdCount: u32][fd0: i32 ... fdN: i32][data bytes...]`
 */
async function handleSockRecv(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(pid);
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_SOCK | FD_RIGHT_READ);
  const sock = requireSocketOfd(entry.ofd);
  const requested = Number(req.arg1);
  if (!Number.isSafeInteger(requested) || requested < 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid socket recv byte count");
  }
  const maxBytes = Math.min(requested, LANE_PAYLOAD_BYTES - SCM_RECV_HEADER_CAP);
  const nonBlock = entry.ofd.nonBlock || (req.flags & SockFlagBit.NONBLOCK) !== 0;
  const cmsgCloexec = (req.flags & SockFlagBit.CMSG_CLOEXEC) !== 0;
  entry.ofd.pinIo();
  try {
    const msg = await sock.recvMsg(maxBytes, { nonBlock, signal });
    if (!host.canAdmit() || !proc.alive) {
      for (const item of msg.ancillary) await item.ofd.drop();
      return;
    }
    const installedFds =
      msg.ancillary.length > 0
        ? await proc.fds.importAncillary(msg.ancillary, { cloexec: cmsgCloexec })
        : [];
    const headerBytes = 4 + installedFds.length * 4;
    const dst = host.getPayloadView();
    const view = new DataView(dst.buffer, dst.byteOffset, headerBytes);
    view.setUint32(0, installedFds.length, true);
    for (let i = 0; i < installedFds.length; i++) {
      view.setInt32(4 + i * 4, installedFds[i]!, true);
    }
    dst.set(msg.data, headerBytes);
    host.finishOk(BigInt(msg.data.byteLength), headerBytes + msg.data.byteLength);
  } finally {
    await entry.ofd.unpinIo();
  }
}

async function handleSockShutdown(
  host: Phase2DispatchHost,
  pid: number,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(pid);
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_SOCK);
  const sock = requireSocketOfd(entry.ofd);
  await sock.shutdown(Number(req.arg1));
  host.finishOk(0n, 0);
}

function handlePtyIoctl(host: Phase2DispatchHost, pid: number, req: Phase2OpRequest): void {
  const proc = host.processTable.requireProcess(pid);
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_IOCTL);
  const pty = requirePtyEndpoint(entry.ofd);
  const cmd = req.flags;
  const dst = host.getPayloadView();

  if (cmd === PtyIoctlCmd.TCGETS) {
    const len = encodeTermios(pty.pair.getTermios(), dst);
    host.finishOk(0n, len);
    return;
  }
  if (cmd === PtyIoctlCmd.TCSETS) {
    pty.pair.setTermios(decodeTermios(req.payload));
    host.finishOk(0n, 0);
    return;
  }
  if (cmd === PtyIoctlCmd.TIOCGWINSZ) {
    const view = new DataView(dst.buffer, dst.byteOffset, 8);
    view.setUint32(0, pty.pair.winsize.rows, true);
    view.setUint32(4, pty.pair.winsize.cols, true);
    host.finishOk(0n, 8);
    return;
  }
  if (cmd === PtyIoctlCmd.TIOCSWINSZ) {
    pty.pair.setWinsize({ rows: Number(req.arg1), cols: Number(req.arg2) });
    host.finishOk(0n, 0);
    return;
  }
  if (cmd === PtyIoctlCmd.TIOCGPGRP) {
    const ctty = host.processTable.getControllingPtyId(pid);
    if (pty.pair.sessionId === 0 || (pty.role === "slave" && ctty !== pty.id)) {
      throw new VfsErrnoError(Errno.ENOTTY, "Terminal is not controlling terminal");
    }
    host.finishOk(BigInt(pty.pair.foregroundPgid), 0);
    return;
  }
  if (cmd === PtyIoctlCmd.TIOCSPGRP) {
    const ctty = host.processTable.getControllingPtyId(pid);
    if (pty.role === "slave" && ctty !== pty.id) {
      throw new VfsErrnoError(Errno.ENOTTY, "Descriptor is not process controlling terminal");
    }
    host.processTable.setForegroundProcessGroup(pid, pty.id, Number(req.arg1));
    host.finishOk(0n, 0);
    return;
  }
  if (cmd === PtyIoctlCmd.TIOCGPTN) {
    host.finishOk(BigInt(pty.id), 0);
    return;
  }
  if (cmd === PtyIoctlCmd.TIOCSCTTY) {
    if (pty.role !== "slave") {
      throw new VfsErrnoError(Errno.EINVAL, "TIOCSCTTY requires a slave PTY descriptor");
    }
    host.processTable.setControllingTerminal(pid, pty.id);
    host.finishOk(0n, 0);
    return;
  }
  throw new VfsErrnoError(Errno.ENOTTY, `Unsupported PTY ioctl ${cmd}`);
}

export function createPhase2HostAdapter(
  view: LaneView,
  engine: VfsEngine,
  processTable: KernelProcessTable,
  canAdmit: () => boolean,
  finishOk: (res: bigint, payloadLen: number, replyFlags?: number, replyEpoch?: number) => void,
  finishError: (errno: number, replyFlags?: number, replyEpoch?: number) => void,
  currentNamespaceEpoch: () => number,
  bumpNamespaceEpoch: () => void,
): Phase2DispatchHost {
  return {
    engine,
    processTable,
    canAdmit,
    finishOk,
    finishError,
    currentNamespaceEpoch,
    getPayloadView: () => view.payload,
    bumpNamespaceEpoch,
  };
}
