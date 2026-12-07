import { describe, expect, test } from "bun:test";
import {
  EACCES,
  EAGAIN,
  EBADF,
  EINTR,
  EINVAL,
  EIO,
  ENOSPC,
  ENOTTY,
  EPERM,
} from "../core/control/errno.ts";
import { DescriptorTable } from "../core/descriptors.js";
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js";
import { ProcessABI } from "../proc/abi.js";
import { allocateOwnerRequestArea, OwnerLaneView, OwnerRequestLane } from "../proc/owner/lane.js";
import {
  encodeOwnerTtyClose,
  encodeOwnerTtyIoctl,
  encodeOwnerTtyOpenPeer,
  encodeOwnerTtyOpenpt,
  encodeOwnerTtyRead,
  encodeOwnerTtyWrite,
} from "../proc/owner/request-codec.js";
import { controlStore } from "../proc/control.js";
import {
  createSignalState,
  setSignalDisposition,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SignalDisposition,
} from "../proc/signals.js";
import { TtyController, type TtyCaller, type TtyParkContext } from "../proc/tty/controller.js";
import { runOwnerTtyLaneBlocking } from "../proc/tty/client.js";
import {
  createOwnerTtyTransport,
  decodeTtyEndpointReply,
  TtyEndpoint,
  type OwnerTtyRequestReply,
} from "../proc/tty/endpoint.js";
import {
  allocateTtyTable,
  createDefaultTermios,
  decodeTermios,
  decodeWinsize,
  encodeTermios,
  encodeWinsize,
  MAX_PTYS,
  TERMIOS_BYTES,
  TermiosCC,
  TermiosLFlag,
  TtyFlushSelector,
  TtyIoctl,
  TtyOpenFlag,
  TtyTableView,
} from "../proc/tty/table.js";
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js";
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.js";
import { PipePublicationRegistry } from "../proc/pipes.js";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeCaller(overrides: Partial<TtyCaller> = {}): TtyCaller {
  return {
    imageKey: 1,
    pid: 100,
    logicalPid: 100,
    pgid: 100,
    sid: 100,
    uid: 1000,
    gid: 1000,
    ...overrides,
  };
}

function makeController() {
  const tableBuf = allocateTtyTable();
  const table = new TtyTableView(tableBuf);
  const signals: { kind: "group" | "leader"; sid: number; pgid?: number; signal: number }[] = [];
  const liveGroups = new Set<string>(["100:100", "100:101", "200:200"]);
  let sigttouIgnored = false;
  let nextTimerId = 1;
  const timers = new Map<number, { cb: () => void; ms: number }>();

  const controller = new TtyController(tableBuf, {
    signalGroup(sessionId, pgid, signal) {
      signals.push({ kind: "group", sid: sessionId, pgid, signal });
    },
    signalSessionLeader(sessionId, signal) {
      signals.push({ kind: "leader", sid: sessionId, signal });
    },
    hasLiveGroupInSession: (sid, pgid) => liveGroups.has(`${sid}:${pgid}`),
    isSigttouIgnoredOrBlocked: () => sigttouIgnored,
    setTimeout: ((cb: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.set(id, { cb, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeout: ((handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number);
    }) as typeof clearTimeout,
  });

  const fireNextTimer = () => {
    const first = timers.entries().next();
    if (first.done) return false;
    const [id, entry] = first.value;
    timers.delete(id);
    entry.cb();
    return true;
  };

  return {
    tableBuf,
    table,
    controller,
    signals,
    liveGroups,
    timers,
    fireNextTimer,
    setSigttouIgnored: (v: boolean) => {
      sigttouIgnored = v;
    },
  };
}

function makeParkHarness() {
  let parked = false;
  let cancelled = false;
  let claimed = false;
  let completed: { result: number; payload?: Uint8Array } | undefined;
  const park: TtyParkContext = {
    onPark() {
      parked = true;
    },
    tryClaim() {
      if (cancelled || claimed) return false;
      claimed = true;
      return true;
    },
    complete(result, payload) {
      completed = { result, payload };
    },
  };
  return {
    park,
    get parked() {
      return parked;
    },
    get completed() {
      return completed;
    },
    cancel() {
      cancelled = true;
    },
  };
}

function u32(payload: Uint8Array | undefined): number {
  if (!payload || payload.byteLength < 4) throw new Error("missing u32 payload");
  return new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true);
}

function createDirectAbi(
  controller: TtyController,
  tableBuf: SharedArrayBuffer,
  caller: TtyCaller,
) {
  const table = new TtyTableView(tableBuf);
  const transport = createOwnerTtyTransport(table, (body) => {
    // Decode isn't needed for direct harness; instead build a tiny local TtyEndpointTransport!
    throw new Error(`unexpected raw owner frame len=${body.byteLength}`);
  });
  void transport;
  const localTransport = {
    table,
    read(endpointId: number, maxBytes: number, nonBlock: boolean): OwnerTtyRequestReply {
      const op = controller.read(caller, endpointId, maxBytes, nonBlock);
      if (op.kind === "parked") return { result: -EAGAIN, payload: new Uint8Array(0) };
      return { result: op.result, payload: op.payload ?? new Uint8Array(0) };
    },
    write(endpointId: number, bytes: Uint8Array, nonBlock: boolean): number {
      const op = controller.write(caller, endpointId, bytes, nonBlock);
      return op.kind === "parked" ? -EAGAIN : op.result;
    },
    ioctl(
      endpointId: number,
      request: number,
      argInt: number,
      payload: Uint8Array,
    ): OwnerTtyRequestReply {
      const op = controller.ioctl(caller, endpointId, request, argInt, payload);
      if (op.kind === "parked") return { result: -EAGAIN, payload: new Uint8Array(0) };
      return { result: op.result, payload: op.payload ?? new Uint8Array(0) };
    },
    close(endpointId: number): void {
      controller.closeHold(caller.imageKey, endpointId);
    },
    wrapEndpoint(
      info: { slot: number; generation: number; endpointId: number; role: "master" | "slave" },
      flags: number,
      fdflagsBuffer?: SharedArrayBuffer,
    ): TtyEndpoint {
      const initial = (flags & TtyOpenFlag.NONBLOCK) !== 0 ? FDFLAG_NONBLOCK : 0;
      return new TtyEndpoint(
        info.slot,
        info.generation,
        info.endpointId,
        info.role,
        localTransport,
        fdflagsBuffer,
        initial,
      );
    },
  };
  const memory = new WebAssembly.Memory({ initial: 1 });
  const descriptors = new DescriptorTable();
  const signals = {
    signalState: createSignalState(),
    interrupt: new Int32Array(new SharedArrayBuffer(4)),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
    outcome: new BigInt64Array(new SharedArrayBuffer(8)),
  };
  const abi = new ProcessABI({
    processIdentity: { pid: caller.logicalPid, parentPid: 0 },
    memory,
    descriptors,
    fs: {} as never,
    pid: caller.pid,
    service: {
      cwd: () => "/",
      spawn: () => -ProcessErrno.NOTSUP,
      wait: () => null,
      childExited: () => false,
      startStatus: () => 0,
      waitJob: () => null,
      jobEmpty: () => true,
      jobCleanupReady: () => true,
      kill() {},
      killJob() {},
      jobOf: () => 1,
      defaultSignal() {},
    },
    signals,
    ttyOpenpt: (flags) => localTransport.wrapEndpoint(controller.openPtmx(caller, flags), flags),
    ttyOpenPeer: (master, flags) =>
      localTransport.wrapEndpoint(
        controller.openPeerByMaster(caller, master.endpointId, flags),
        flags,
      ),
  });
  return { abi, memory, descriptors, localTransport };
}

describe("TtyController — table publication, slots, locks, and lifecycle", () => {
  test("TtyTable reports slot state before open, locked, unlocked, and after master close with monotonic generations", () => {
    const { table, controller } = makeController();
    const c = makeCaller();

    // Before open
    expect(table.readSlot(0)).toMatchObject({ live: false, openable: false, generation: 0 });

    // Open master -> live + openable (exists in /dev/pts), locked until TIOCSPTLCK(0)
    const m1 = controller.openPtmx(c, 0);
    expect(m1.slot).toBe(0);
    expect(m1.generation).toBe(1);
    expect(table.readSlot(0)).toMatchObject({
      live: true,
      openable: true,
      locked: true,
      generation: 1,
      uid: 1000,
      gid: 1000,
    });

    // Slave open refused with EACCES while locked
    expect(() => controller.openPeerByMaster(c, m1.endpointId, 0)).toThrow(ProcessError);
    try {
      controller.openPeerByMaster(c, m1.endpointId, 0);
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EACCES);
    }

    // Unlock via TIOCSPTLCK(0) -> now openable!
    const unlock = controller.ioctl(c, m1.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0));
    expect(unlock).toEqual({ kind: "done", result: 0 });
    expect(table.readSlot(0)).toMatchObject({ live: true, openable: true, locked: false });

    // Open slave peer
    const s1 = controller.openPeerByMaster(c, m1.endpointId, 0);
    expect(s1.slot).toBe(0);
    expect(s1.generation).toBe(1);
    expect(s1.role).toBe("slave");

    // Closing master marks slot !openable and signals hangup while slave holds slot live
    controller.closeHold(c.imageKey, m1.endpointId);
    expect(table.readSlot(0)).toMatchObject({ live: true, openable: false, generation: 1 });
    expect(table.readiness(0, 1, "slave").hangup).toBe(true);

    // Slot 0 cannot be reused until last slave hold also drops!
    const m2 = controller.openPtmx(c, 0);
    expect(m2.slot).toBe(1);
    controller.closeHold(c.imageKey, s1.endpointId);
    expect(table.readSlot(0)).toMatchObject({ live: false, openable: false, generation: 1 });

    // Now slot 0 is free and reuses with incremented generation = 2
    const m3 = controller.openPtmx(c, 0);
    expect(m3.slot).toBe(0);
    expect(m3.generation).toBe(2);

    // Stale generation readiness check reports hangup; stale endpointId throws EBADF
    expect(table.readiness(0, 1, "slave").hangup).toBe(true);
    expect(() => controller.read(c, s1.endpointId, 16, true)).toThrow(ProcessError);
    try {
      controller.read(c, s1.endpointId, 16, true);
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EBADF);
    }

    controller.dispose();
  });

  test("MAX_PTYS exhaustion returns ENOSPC and recovers cleanly after release", () => {
    const { controller } = makeController();
    const c = makeCaller();
    const ids: number[] = [];
    for (let i = 0; i < MAX_PTYS; i++) {
      ids.push(controller.openPtmx(c, 0).endpointId);
    }
    expect(() => controller.openPtmx(c, 0)).toThrow(ProcessError);
    try {
      controller.openPtmx(c, 0);
    } catch (e) {
      expect((e as ProcessError).errno).toBe(ENOSPC);
    }

    // Release one slot -> next openPtmx succeeds and reuses that slot
    controller.closeHold(c.imageKey, ids[17]!);
    const reused = controller.openPtmx(c, 0);
    expect(reused.slot).toBe(17);
    expect(reused.generation).toBe(2);
    controller.dispose();
  });
});

describe("TtyController — controlling terminals, sessions, background groups, and holds", () => {
  test("O_NOCTTY, TIOCSCTTY, foreign session refusal, non-leader vs leader TIOCNOTTY, and leader exit", () => {
    const { controller, signals } = makeController();
    const leader = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 });
    const member = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 101, sid: 100 });
    const foreign = makeCaller({ imageKey: 3, pid: 200, logicalPid: 200, pgid: 200, sid: 200 });

    const m = controller.openPtmx(leader, 0);
    controller.ioctl(leader, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0));

    // O_NOCTTY peer open does NOT acquire controlling terminal
    const s = controller.openPeerByMaster(leader, m.endpointId, TtyOpenFlag.NOCTTY);
    expect(controller.controllingSlotOf(leader.logicalPid)).toBeUndefined();

    // Explicit TIOCSCTTY by session leader acquires controlling terminal
    expect(
      controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0)),
    ).toEqual({
      kind: "done",
      result: 0,
    });
    expect(controller.controllingSlotOf(leader.logicalPid)).toBe(m.slot);

    // Spawned member inherits processCtty
    controller.onSpawnProcess(leader.logicalPid, member.logicalPid, false);
    expect(controller.controllingSlotOf(member.logicalPid)).toBe(m.slot);

    // Foreign session refused on TIOCSCTTY and TIOCSPGRP (EPERM)
    const fs = controller.openSlaveBySlot(foreign, m.slot, m.generation, TtyOpenFlag.NOCTTY);
    expect(() =>
      controller.ioctl(foreign, fs.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0)),
    ).toThrow(ProcessError);
    try {
      controller.ioctl(foreign, fs.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0));
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EPERM);
    }
    try {
      controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCSPGRP, 200, new Uint8Array(0));
      throw new Error("expected EPERM");
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EPERM);
    }

    // Leader transfers foreground group to member's pgid 101
    expect(
      controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCSPGRP, 101, new Uint8Array(0)),
    ).toEqual({
      kind: "done",
      result: 0,
    });
    const gp = controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCGPGRP, 0, new Uint8Array(0));
    expect(gp.kind === "done" && u32(gp.payload)).toBe(101);
    const gs = controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCGSID, 0, new Uint8Array(0));
    expect(gs.kind === "done" && u32(gs.payload)).toBe(100);

    // Non-leader TIOCNOTTY detaches ONLY member while leader keeps controlling terminal!
    const ms = controller.openSlaveBySlot(member, m.slot, m.generation, TtyOpenFlag.NOCTTY);
    expect(
      controller.ioctl(member, ms.endpointId, TtyIoctl.TIOCNOTTY, 0, new Uint8Array(0)),
    ).toEqual({
      kind: "done",
      result: 0,
    });
    expect(controller.controllingSlotOf(member.logicalPid)).toBeUndefined();
    expect(controller.controllingSlotOf(leader.logicalPid)).toBe(m.slot);
    expect(signals).toEqual([]);

    // Session leader exit under live master detaches session & signals fg group SIGHUP+SIGCONT,
    // while master stays live and slave can be reopened cleanly!
    controller.onSessionLeaderExit(100);
    expect(controller.controllingSlotOf(leader.logicalPid)).toBeUndefined();
    expect(signals).toEqual([
      { kind: "group", sid: 100, pgid: 101, signal: Signal.SIGHUP },
      { kind: "group", sid: 100, pgid: 101, signal: Signal.SIGCONT },
    ]);
    // Slave reopen under live master succeeds and foreign session can now take ctty!
    const reopened = controller.openSlaveBySlot(foreign, m.slot, m.generation, 0);
    expect(controller.controllingSlotOf(foreign.logicalPid)).toBe(m.slot);
    expect(reopened.slot).toBe(m.slot);
    controller.dispose();
  });

  test("pre-stop background group checks: read -> EIO, write(TOSTOP)/mutating ioctl -> EIO unless SIGTTOU ignored", () => {
    const { controller, setSigttouIgnored } = makeController();
    const leader = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 });
    const bg = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 101, sid: 100 });

    const m = controller.openPtmx(leader, 0);
    controller.ioctl(leader, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0));
    const s = controller.openPeerByMaster(leader, m.endpointId, 0);
    const bgTransfer = controller.retainTransfer(leader.imageKey, s.endpointId);
    const bgS = controller.adoptTransfer(bg.imageKey, bgTransfer.transferId);
    controller.onSpawnProcess(leader.logicalPid, bg.logicalPid, false);

    // Background read always returns EIO
    try {
      controller.read(bg, bgS.endpointId, 16, true);
      throw new Error("expected EIO");
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO);
    }

    // Background write succeeds when TOSTOP is clear
    expect(controller.write(bg, bgS.endpointId, enc.encode("ok"), true)).toEqual({
      kind: "done",
      result: 2,
    });

    // Enable TOSTOP -> background write fails EIO
    const t = createDefaultTermios();
    t.lflag |= TermiosLFlag.TOSTOP;
    const tBuf = new Uint8Array(TERMIOS_BYTES);
    encodeTermios(t, tBuf);
    expect(controller.ioctl(leader, s.endpointId, TtyIoctl.TCSETS, 0, tBuf)).toEqual({
      kind: "done",
      result: 0,
    });
    try {
      controller.write(bg, bgS.endpointId, enc.encode("no"), true);
      throw new Error("expected EIO");
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO);
    }
    // Mutating ioctl (TCFLSH) from bg fails EIO
    try {
      controller.ioctl(
        bg,
        bgS.endpointId,
        TtyIoctl.TCFLSH,
        TtyFlushSelector.TCIFLUSH,
        new Uint8Array(0),
      );
      throw new Error("expected EIO");
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO);
    }

    // When SIGTTOU is ignored/blocked, both write(TOSTOP) and mutating ioctls succeed!
    setSigttouIgnored(true);
    expect(controller.write(bg, bgS.endpointId, enc.encode("yes"), true)).toEqual({
      kind: "done",
      result: 3,
    });
    expect(
      controller.ioctl(
        bg,
        bgS.endpointId,
        TtyIoctl.TCFLSH,
        TtyFlushSelector.TCIFLUSH,
        new Uint8Array(0),
      ),
    ).toEqual({ kind: "done", result: 0 });
    controller.dispose();
  });

  test("forced image retirement holding inherited master closes pair and wakes parked slave readers/writers", () => {
    const { controller, signals } = makeController();
    const parent = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 });
    const child = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 100, sid: 100 });

    const m = controller.openPtmx(parent, 0);
    controller.ioctl(parent, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0));
    const s = controller.openPeerByMaster(parent, m.endpointId, 0);

    // Transfer master to child image, then retire parent image -> master stays alive via transfer!
    const masterTransfer = controller.retainTransfer(parent.imageKey, m.endpointId);
    const slaveTransfer = controller.retainTransfer(parent.imageKey, s.endpointId);
    controller.retireImage(parent.imageKey);

    // Adopt into child image -> pair is STILL alive!
    controller.adoptTransfer(child.imageKey, masterTransfer.transferId);
    controller.adoptTransfer(child.imageKey, slaveTransfer.transferId);

    // Park a slave read on image 3
    const reader = makeCaller({ imageKey: 3, pid: 102, logicalPid: 102, pgid: 100, sid: 100 });
    const rSlave = controller.openSlaveBySlot(reader, m.slot, m.generation, TtyOpenFlag.NOCTTY);
    const p = makeParkHarness();
    expect(controller.read(reader, rSlave.endpointId, 16, false, p.park)).toEqual({
      kind: "parked",
    });
    expect(p.parked).toBe(true);

    // Force-retire child image holding the sole master -> master closes, SIGHUP+SIGCONT sent, parked reader wakes with -EIO!
    controller.retireImage(child.imageKey);
    expect(p.completed).toEqual({ result: -EIO, payload: undefined });
    expect(signals).toEqual([
      { kind: "leader", sid: 100, signal: Signal.SIGHUP },
      { kind: "leader", sid: 100, signal: Signal.SIGCONT },
      { kind: "group", sid: 100, pgid: 100, signal: Signal.SIGHUP },
    ]);
    controller.dispose();
  });

  test("raw VTIME timers: VMIN=0,VTIME>0 immediate timeout and VMIN>0,VTIME>0 inter-byte timeout", () => {
    const { controller, timers, fireNextTimer } = makeController();
    const c = makeCaller();
    const m = controller.openPtmx(c, 0);
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0));
    const s = controller.openPeerByMaster(c, m.endpointId, 0);

    // VMIN=0, VTIME=2 (200ms)
    const t = createDefaultTermios();
    t.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO);
    t.cc[TermiosCC.VMIN] = 0;
    t.cc[TermiosCC.VTIME] = 2;
    const tb = new Uint8Array(TERMIOS_BYTES);
    encodeTermios(t, tb);
    controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb);

    const p1 = makeParkHarness();
    expect(controller.read(c, s.endpointId, 16, false, p1.park)).toEqual({ kind: "parked" });
    expect(timers.size).toBe(1);
    expect(fireNextTimer()).toBe(true);
    expect(p1.completed).toEqual({ result: 0, payload: new Uint8Array(0) });

    // VMIN=4, VTIME=3 (300ms): timer does NOT start until first byte arrives!
    t.cc[TermiosCC.VMIN] = 4;
    t.cc[TermiosCC.VTIME] = 3;
    encodeTermios(t, tb);
    controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb);

    const p2 = makeParkHarness();
    expect(controller.read(c, s.endpointId, 16, false, p2.park)).toEqual({ kind: "parked" });
    expect(timers.size).toBe(0);
    controller.write(c, m.endpointId, enc.encode("ab"), true);
    expect(p2.completed).toBeUndefined();
    expect(timers.size).toBe(1);
    expect(fireNextTimer()).toBe(true);
    expect(p2.completed?.result).toBe(2);
    expect(dec.decode(p2.completed?.payload)).toBe("ab");
    controller.dispose();
  });

  test("TCSADRAIN & TCSAFLUSH park until master drains pending output, then apply atomically", () => {
    const { controller } = makeController();
    const c = makeCaller();
    const m = controller.openPtmx(c, 0);
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0));
    const s = controller.openPeerByMaster(c, m.endpointId, 0);

    // Queue pending output and input
    controller.write(c, s.endpointId, enc.encode("out"), true);
    controller.write(c, m.endpointId, enc.encode("stale\n"), true);

    const raw = createDefaultTermios();
    raw.lflag &= ~TermiosLFlag.ICANON;
    const tb = new Uint8Array(TERMIOS_BYTES);
    encodeTermios(raw, tb);

    // TCSAFLUSH parks because output queue is non-empty!
    const p = makeParkHarness();
    expect(controller.ioctl(c, s.endpointId, TtyIoctl.TCSETSF, 0, tb, p.park)).toEqual({
      kind: "parked",
    });

    // Master drains output -> drain waiter commits termios + flushes input!
    const mr = controller.read(c, m.endpointId, 64, true);
    expect(mr.kind).toBe("done");
    expect(p.completed).toEqual({ result: 0, payload: undefined });

    // Stale input was flushed and termios is now raw
    expect(controller.read(c, s.endpointId, 16, true)).toEqual({ kind: "done", result: -EAGAIN });
    const cur = controller.ioctl(c, s.endpointId, TtyIoctl.TCGETS, 0, new Uint8Array(0));
    expect(cur.kind === "done" && decodeTermios(cur.payload!).lflag & TermiosLFlag.ICANON).toBe(0);
    controller.dispose();
  });
});

describe("ProcessABI TTY imports & OwnerRequestLane cancellation", () => {
  test("ProcessABI tty_openpt, tty_open_peer, tty_ioctl (including TIOCGPTPEER, EFAULT, ENOTTY, EBADF)", () => {
    const { tableBuf, controller } = makeController();
    const c = makeCaller();
    const { abi, memory, descriptors } = createDirectAbi(controller, tableBuf, c);
    const view = new DataView(memory.buffer);
    const bytes = new Uint8Array(memory.buffer);

    // Out-of-bounds out_fd -> -EFAULT (-21)
    expect(abi.imports.tty_openpt!(0, memory.buffer.byteLength - 2)).toBe(-21);
    // Invalid flags -> -EINVAL
    expect(abi.imports.tty_openpt!(0x100, 1024)).toBe(-EINVAL);

    // Open master with CLOEXEC
    expect(abi.imports.tty_openpt!(TtyOpenFlag.CLOEXEC, 1024)).toBe(0);
    const masterFd = view.getUint32(1024, true);
    expect(descriptors.closeOnExec(masterFd)).toBe(true);
    expect(abi.imports.fd_kind!(masterFd)).toBe(2); // terminal

    // Locked peer fails EACCES
    expect(abi.imports.tty_open_peer!(masterFd, 0, 1028)).toBe(-EACCES);

    // Unlock via TIOCSPTLCK(0)
    view.setInt32(1032, 0, true);
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCSPTLCK, 1032)).toBe(0);

    // TIOCGPTPEER returns the new slave fd directly!
    const slaveFd = abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCGPTPEER, TtyOpenFlag.NONBLOCK);
    expect(slaveFd).toBeGreaterThan(masterFd);
    expect(descriptors.closeOnExec(slaveFd)).toBe(false);

    // TIOCSWINSZ / TIOCGWINSZ round-trip including xpixel/ypixel
    encodeWinsize({ rows: 50, cols: 160, xpixel: 1280, ypixel: 800 }, bytes.subarray(2000, 2008));
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCSWINSZ, 2000)).toBe(0);
    expect(abi.imports.tty_ioctl!(slaveFd, TtyIoctl.TIOCGWINSZ, 2016)).toBe(0);
    expect(decodeWinsize(bytes.subarray(2016, 2024))).toEqual({
      rows: 50,
      cols: 160,
      xpixel: 1280,
      ypixel: 800,
    });

    // TIOCGPTN returns slot 0
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCGPTN, 2032)).toBe(0);
    expect(view.getUint32(2032, true)).toBe(0);

    // TCGETS / TCSETS
    expect(abi.imports.tty_ioctl!(slaveFd, TtyIoctl.TCGETS, 2100)).toBe(0);
    const t = decodeTermios(bytes.subarray(2100, 2100 + TERMIOS_BYTES));
    expect(t.lflag & TermiosLFlag.ICANON).toBe(TermiosLFlag.ICANON);

    // Non-TTY pipe returns -ENOTTY, closed fd returns -EBADF
    expect(abi.imports.pipe!(2200)).toBe(0);
    const pipeFd = view.getUint32(2200, true);
    expect(abi.imports.tty_ioctl!(pipeFd, TtyIoctl.TCGETS, 2100)).toBe(-ENOTTY);
    expect(abi.imports.tty_ioctl!(999, TtyIoctl.TCGETS, 2100)).toBe(-EBADF);
    expect(abi.imports.tty_ioctl!(masterFd, 0xdeadbeef, 0)).toBe(-ENOTTY);

    descriptors.dispose();
    controller.dispose();
  });

  test("OwnerRequestLane PARKED cancel winning (EINTR + no queue mutation + lane reuse) and losing (returns completed reply)", () => {
    const area = allocateOwnerRequestArea();
    const doorbell = new SharedArrayBuffer(4);
    const fault = new SharedArrayBuffer(4);
    const guest = new OwnerRequestLane(area, doorbell);
    const owner = new OwnerLaneView(area);

    // Case 1: guest cancels PARKED request and wins -> owner claimParked returns false, lane immediately reusable!
    const id1 = guest.publish(encodeOwnerTtyRead(1, 16, false));
    const copy1 = owner.claim();
    expect(copy1 && "body" in copy1 && copy1.id).toBe(id1);
    expect(owner.park(id1)).toBe(true);
    expect(guest.cancel(id1)).toBe(true);
    expect(owner.claimParked(id1)).toBe(false);

    // Lane is immediately reusable for id2!
    const id2 = guest.publish(encodeOwnerTtyWrite(1, enc.encode("hi"), true));
    expect(id2).toBe(id1 + 1);
    const copy2 = owner.claim();
    expect(copy2 && "body" in copy2 && copy2.id).toBe(id2);
    owner.complete(id2, 2, new Uint8Array(0));
    expect(guest.result(id2)).toBe(2);

    // Case 2: owner wins claimParked (PARKED -> CLAIMED) before guest cancels -> cancel returns false and guest reads completed payload!
    const id3 = guest.publish(encodeOwnerTtyRead(1, 16, false));
    expect(owner.claim()).toBeDefined();
    expect(owner.park(id3)).toBe(true);
    expect(owner.claimParked(id3)).toBe(true);
    expect(guest.cancel(id3)).toBe(false);
    owner.complete(id3, 4, enc.encode("kept"));
    expect(guest.result(id3)).toBe(4);
    expect(dec.decode(guest.reply(id3))).toBe("kept");

    // Case 3: runOwnerTtyLaneBlocking with pending signal cancels PENDING cleanly and throws EINTR!
    const transport = createWorkerProcessTransport({ capacity: 4 });
    const state = workerProcessState(transport);
    setSignalDisposition(state.signals.signalState, Signal.SIGINT, SignalDisposition.HANDLE);
    controlStore(
      state.signals.signalState,
      Signal.SIGINT,
      SignalDisposition.HANDLE | SIGNAL_PENDING,
    );
    controlStore(state.signals.interrupt, 0, 1);
    try {
      runOwnerTtyLaneBlocking(
        {
          owner: {
            lane: area.lane,
            body: area.body,
            doorbell,
            fault,
            attachments: { postMessage() {} },
          },
          lane: guest,
          admission: state.imageAdmission,
          generation: transport.generation,
          wake: state.wake,
          signals: state.signals,
          checkAlive() {},
        },
        encodeOwnerTtyRead(1, 16, false),
        true,
      );
      throw new Error("expected EINTR");
    } catch (e) {
      expect(e).toBeInstanceOf(ProcessError);
      expect((e as ProcessError).errno).toBe(EINTR);
    }
    // Lane is STILL clean and reusable after EINTR!
    expect(() => guest.checkIdle()).not.toThrow();
    void SIGNAL_BLOCKED;
  });

  test("ProcessOwnerService end-to-end TTY lane open/unlock/peer/read/write/ioctl/close and malformed request safety", async () => {
    const errors: unknown[] = [];
    const service = new ProcessOwnerService({
      postMessage(message: OwnerPageMessage) {
        if (message.type === "fault") errors.push(new Error(message.message));
      },
    });
    const doorbell = new SharedArrayBuffer(4);
    const root = createWorkerProcessTransport({ capacity: 4 });
    const registry = new PipePublicationRegistry({ processCapacity: 4, cellsPerProcess: 4 });
    const ttyTable = allocateTtyTable();
    const vfsAllocator = new SharedArrayBuffer(8);
    service.handle({ type: "doorbell", doorbell });
    service.handle({
      type: "root",
      key: 1,
      directory: root.directory,
      identity: root.identity,
      pipeRegistry: registry.handle(),
      ttyTable,
      vfsAllocator,
    });
    const area = allocateOwnerRequestArea();
    service.handle({
      type: "image",
      key: 2,
      root: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      generation: root.generation,
      vfsPid: 1,
      caller: { pid: 1, uid: 0, gid: 0, umask: 0o022 },
      lane: area.lane,
      body: area.body,
    });
    try {
      const lane = new OwnerRequestLane(area, doorbell);

      const call = async (body: Uint8Array) => {
        const id = lane.publish(body);
        const deadline = performance.now() + 2000;
        while (lane.result(id) === undefined && performance.now() < deadline) await Bun.sleep(1);
        const result = lane.result(id);
        expect(result).toBeDefined();
        return { result: result!, payload: lane.reply(id) };
      };

      // Open master
      const opened = await call(encodeOwnerTtyOpenpt(0));
      expect(opened.result).toBe(0);
      const master = decodeTtyEndpointReply(opened.payload);
      expect(master.role).toBe("master");

      // Unlock + open peer
      expect(
        (
          await call(
            encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0)),
          )
        ).result,
      ).toBe(0);
      const peerReply = await call(encodeOwnerTtyOpenPeer(master.endpointId, 0));
      expect(peerReply.result).toBe(0);
      const slave = decodeTtyEndpointReply(peerReply.payload);
      expect(slave.role).toBe("slave");

      // Write from master -> read from slave + echo on master
      expect(
        (await call(encodeOwnerTtyWrite(master.endpointId, enc.encode("hi\n"), true))).result,
      ).toBe(3);
      const sr = await call(encodeOwnerTtyRead(slave.endpointId, 32, true));
      expect(sr.result).toBe(3);
      expect(dec.decode(sr.payload)).toBe("hi\n");
      const mr = await call(encodeOwnerTtyRead(master.endpointId, 32, true));
      expect(dec.decode(mr.payload)).toBe("hi\r\n");

      // Malformed / stale endpointId returns -EBADF without faulting the owner!
      expect((await call(encodeOwnerTtyRead(99999, 16, true))).result).toBe(-EBADF);
      expect(
        (await call(encodeOwnerTtyIoctl(99999, TtyIoctl.TCGETS, 0, new Uint8Array(0)))).result,
      ).toBe(-EBADF);
      expect(errors).toEqual([]);

      // Close both endpoints
      expect((await call(encodeOwnerTtyClose(slave.endpointId))).result).toBe(0);
      expect((await call(encodeOwnerTtyClose(master.endpointId))).result).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      service.handle({ type: "retire-image", key: 2 });
      service.handle({ type: "release-root", key: 1 });
      service.stop();
    }
  });
});
