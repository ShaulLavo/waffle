import { describe, expect, test } from "bun:test"
import {
  EACCES,
  EAGAIN,
  EBADF,
  EINTR,
  EINVAL,
  EIO,
  ENOENT,
  ENOSPC,
  ENOTCAPABLE,
  ENOTDIR,
  ENOTTY,
  ENXIO,
  EPERM,
  ESRCH,
} from "../core/control/errno.ts"
import { describeResource, DescriptorTable } from "../core/descriptors.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { ProcessABI } from "../proc/abi.js"
import { allocateOwnerRequestArea, OwnerLaneView, OwnerRequestLane } from "../proc/owner/lane.js"
import {
  encodeOwnerTtyClose,
  encodeOwnerTtyIoctl,
  encodeOwnerTtyOpenCtty,
  encodeOwnerTtyOpenPeer,
  encodeOwnerTtyOpenSlave,
  encodeOwnerTtyOpenpt,
  encodeOwnerTtyRead,
  encodeOwnerTtyWrite,
} from "../proc/owner/request-codec.js"
import { readOutcome } from "../proc/outcome.js"
import { controlStore } from "../proc/control.js"
import {
  createSignalState,
  setSignalDisposition,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SignalClaim,
  SignalDisposition,
} from "../proc/signals.js"
import type { TtyCaller } from "../proc/tty/caller.js"
import {
  TtyController,
  type TtyControllerHost,
  type TtyParkContext,
} from "../proc/tty/controller.js"
import { runOwnerTtyLaneBlocking } from "../proc/tty/client.js"
import {
  createOwnerTtyTransport,
  decodeTtyEndpointReply,
  TTY_WRITE_MAX_BYTES,
  TtyEndpoint,
  type OwnerTtyRequestReply,
} from "../proc/tty/endpoint.js"
import {
  allocateTtyTable,
  createDefaultTermios,
  decodeTermios,
  decodeWinsize,
  TTY_JOB_CONTROL_RETRY,
  encodeTermios,
  encodeWinsize,
  ensureTtyTableBootTime,
  MAX_PTYS,
  MAX_TTY_GENERATION,
  TERMIOS_BYTES,
  TermiosCC,
  TermiosLFlag,
  TtyFlushSelector,
  TtyIoctl,
  TtyOpenFlag,
  TtyTableView,
} from "../proc/tty/table.js"
import { DevfsDriver } from "../vfs/devfs.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { LANE_TOTAL_BYTES, WORD_OWNER_EPOCH } from "../vfs/transport/lane-layout.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { createRuntime } from "../runtime.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { inProcessOwner } from "./owner-page-helpers.js"
import { LaneKernel } from "../proc/owner/kernel-lane.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { ProcessError, Signal } from "../proc/types.js"
import { captureProcRow } from "../proc/directory/procfs-rows.js"
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.js"
import { PipePublicationRegistry } from "../proc/pipes.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

function makeCaller(overrides: Partial<TtyCaller> = {}): TtyCaller {
  return {
    imageKey: 1,
    holder: overrides.imageKey ?? 1,
    pid: 100,
    logicalPid: 100,
    pgid: 100,
    sid: 100,
    uid: 1000,
    gid: 1000,
    ...overrides,
  }
}

function makeController() {
  const tableBuf = allocateTtyTable()
  const table = new TtyTableView(tableBuf)
  const signals: { kind: "group" | "leader"; sid: number; pgid?: number; signal: number }[] = []
  const liveGroups = new Set<string>(["100:100", "100:101", "200:200"])
  let sigttouIgnored = false
  let sigttinIgnored = false
  let orphanedGroup = false
  let callerHandledSignal = false
  let nextTimerId = 1
  const timers = new Map<number, { cb: () => void; ms: number }>()

  const controller = new TtyController(tableBuf, {
    signalGroup(sessionId, pgid, signal) {
      signals.push({ kind: "group", sid: sessionId, pgid, signal })
      return {
        callerStopped: !callerHandledSignal,
        callerHandled: callerHandledSignal,
      }
    },
    signalSessionLeader(sessionId, signal) {
      signals.push({ kind: "leader", sid: sessionId, signal })
    },
    hasLiveGroupInSession: (sid, pgid) => liveGroups.has(`${sid}:${pgid}`),
    isSigttouIgnoredOrBlocked: () => sigttouIgnored,
    isSigttinIgnoredOrBlocked: () => sigttinIgnored,
    isOrphanedProcessGroup: () => orphanedGroup,
    setTimeout: ((cb: () => void, ms: number) => {
      const id = nextTimerId++
      timers.set(id, { cb, ms })
      return id as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout,
    clearTimeout: ((handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number)
    }) as typeof clearTimeout,
  })

  const fireNextTimer = () => {
    const first = timers.entries().next()
    if (first.done) return false
    const [id, entry] = first.value
    timers.delete(id)
    entry.cb()
    return true
  }

  return {
    tableBuf,
    table,
    controller,
    signals,
    liveGroups,
    timers,
    fireNextTimer,
    setSigttouIgnored: (v: boolean) => {
      sigttouIgnored = v
    },
    setSigttinIgnored: (v: boolean) => {
      sigttinIgnored = v
    },
    setOrphanedGroup: (v: boolean) => {
      orphanedGroup = v
    },
    setCallerHandledSignal: (v: boolean) => {
      callerHandledSignal = v
    },
  }
}

function makeParkHarness() {
  let parked = false
  let cancelled = false
  let claimed = false
  let completed: { result: number; payload?: Uint8Array } | undefined
  const park: TtyParkContext = {
    onPark() {
      parked = true
    },
    tryClaim() {
      if (cancelled || claimed) return false
      claimed = true
      return true
    },
    complete(result, payload) {
      completed = { result, payload }
    },
  }
  return {
    park,
    get parked() {
      return parked
    },
    get completed() {
      return completed
    },
    cancel() {
      cancelled = true
    },
  }
}

function u32(payload: Uint8Array | undefined): number {
  if (!payload || payload.byteLength < 4) throw new Error("missing u32 payload")
  return new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true)
}

function createDirectAbi(
  controller: TtyController,
  tableBuf: SharedArrayBuffer,
  caller: TtyCaller,
) {
  const table = new TtyTableView(tableBuf)
  const transport = createOwnerTtyTransport(table, (body) => {
    // Decode isn't needed for direct harness; instead build a tiny local TtyEndpointTransport!
    throw new Error(`unexpected raw owner frame len=${body.byteLength}`)
  })
  void transport
  const localTransport = {
    table,
    read(endpointId: number, maxBytes: number, nonBlock: boolean): OwnerTtyRequestReply {
      const op = controller.read(caller, endpointId, maxBytes, nonBlock)
      if (op.kind === "parked") return { result: -EAGAIN, payload: new Uint8Array(0) }
      return { result: op.result, payload: op.payload ?? new Uint8Array(0) }
    },
    write(endpointId: number, bytes: Uint8Array, nonBlock: boolean): number {
      const op = controller.write(caller, endpointId, bytes, nonBlock)
      return op.kind === "parked" ? -EAGAIN : op.result
    },
    ioctl(
      endpointId: number,
      request: number,
      argInt: number,
      payload: Uint8Array,
    ): OwnerTtyRequestReply {
      const op = controller.ioctl(caller, endpointId, request, argInt, payload)
      if (op.kind === "parked") return { result: -EAGAIN, payload: new Uint8Array(0) }
      return { result: op.result, payload: op.payload ?? new Uint8Array(0) }
    },
    close(endpointId: number): void {
      controller.closeHold(caller.imageKey, endpointId)
    },
    wrapEndpoint(
      info: { slot: number; generation: number; endpointId: number; role: "master" | "slave" },
      flags: number,
      fdflagsBuffer?: SharedArrayBuffer,
    ): TtyEndpoint {
      const initial = (flags & TtyOpenFlag.NONBLOCK) !== 0 ? FDFLAG_NONBLOCK : 0
      return new TtyEndpoint(
        info.slot,
        info.generation,
        info.endpointId,
        info.role,
        localTransport,
        fdflagsBuffer,
        initial,
      )
    },
  }
  const memory = new WebAssembly.Memory({ initial: 1 })
  const descriptors = new DescriptorTable()
  const signals = {
    signalState: createSignalState(),
    interrupt: new Int32Array(new SharedArrayBuffer(4)),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
    outcome: new BigInt64Array(new SharedArrayBuffer(8)),
  }
  const abi = new ProcessABI({
    processIdentity: { pid: caller.logicalPid, parentPid: 0 },
    memory,
    descriptors,
    fs: {} as never,
    pid: caller.pid,
    service: {
      cwd: () => "/",
      wait: () => null,
      waitid: () => null,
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
  })
  return { abi, memory, descriptors, localTransport }
}

describe("TtyController — table publication, slots, locks, and lifecycle", () => {
  test("TtyTable reports slot state before open, locked, unlocked, and after master close with monotonic generations", () => {
    const { table, controller } = makeController()
    const c = makeCaller()

    // Before open
    expect(table.readSlot(0)).toMatchObject({ live: false, openable: false, generation: 0 })

    // Open master -> live + openable (exists in /dev/pts), locked until TIOCSPTLCK(0)
    const m1 = controller.openPtmx(c, 0)
    expect(m1.slot).toBe(0)
    expect(m1.generation).toBe(1)
    expect(table.readSlot(0)).toMatchObject({
      live: true,
      openable: true,
      locked: true,
      generation: 1,
      uid: 1000,
      gid: 1000,
    })

    // Slave open refused with EACCES while locked
    expect(() => controller.openPeerByMaster(c, m1.endpointId, 0)).toThrow(ProcessError)
    try {
      controller.openPeerByMaster(c, m1.endpointId, 0)
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EACCES)
    }

    // Unlock via TIOCSPTLCK(0) -> now openable!
    const unlock = controller.ioctl(c, m1.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    expect(unlock).toEqual({ kind: "done", result: 0 })
    expect(table.readSlot(0)).toMatchObject({ live: true, openable: true, locked: false })

    // Open slave peer
    const s1 = controller.openPeerByMaster(c, m1.endpointId, 0)
    expect(s1.slot).toBe(0)
    expect(s1.generation).toBe(1)
    expect(s1.role).toBe("slave")

    // Closing master marks slot !openable and signals hangup while slave holds slot live
    controller.closeHold(c.imageKey, m1.endpointId)
    expect(table.readSlot(0)).toMatchObject({ live: true, openable: false, generation: 1 })
    expect(table.readiness(0, 1, "slave").hangup).toBe(true)

    // Slot 0 cannot be reused until last slave hold also drops!
    const m2 = controller.openPtmx(c, 0)
    expect(m2.slot).toBe(1)
    controller.closeHold(c.imageKey, s1.endpointId)
    expect(table.readSlot(0)).toMatchObject({ live: false, openable: false, generation: 1 })

    // Now slot 0 is free and reuses with incremented generation = 2
    const m3 = controller.openPtmx(c, 0)
    expect(m3.slot).toBe(0)
    expect(m3.generation).toBe(2)

    // Stale generation readiness check reports hangup; stale endpointId throws EBADF
    expect(table.readiness(0, 1, "slave").hangup).toBe(true)
    expect(() => controller.read(c, s1.endpointId, 16, true)).toThrow(ProcessError)
    try {
      controller.read(c, s1.endpointId, 16, true)
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EBADF)
    }

    controller.dispose()
  })

  test("MAX_PTYS exhaustion returns ENOSPC and recovers cleanly after release", () => {
    const { controller } = makeController()
    const c = makeCaller()
    const ids: number[] = []
    for (let i = 0; i < MAX_PTYS; i++) {
      ids.push(controller.openPtmx(c, 0).endpointId)
    }
    expect(() => controller.openPtmx(c, 0)).toThrow(ProcessError)
    try {
      controller.openPtmx(c, 0)
    } catch (e) {
      expect((e as ProcessError).errno).toBe(ENOSPC)
    }

    // Release one slot -> next openPtmx succeeds and reuses that slot
    controller.closeHold(c.imageKey, ids[17]!)
    const reused = controller.openPtmx(c, 0)
    expect(reused.slot).toBe(17)
    expect(reused.generation).toBe(2)
    controller.dispose()
  })
})

describe("TtyController — controlling terminals, sessions, background groups, and holds", () => {
  test("O_NOCTTY, TIOCSCTTY, foreign session refusal, non-leader vs leader TIOCNOTTY, and leader exit", () => {
    const { controller, signals, table } = makeController()
    const leader = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const member = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 101, sid: 100 })
    const foreign = makeCaller({ imageKey: 3, pid: 200, logicalPid: 200, pgid: 200, sid: 200 })

    const m = controller.openPtmx(leader, 0)
    controller.ioctl(leader, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))

    // O_NOCTTY peer open does NOT acquire controlling terminal
    const s = controller.openPeerByMaster(leader, m.endpointId, TtyOpenFlag.NOCTTY)
    expect(controller.controllingSlotOf(leader.logicalPid)).toBeUndefined()

    // Explicit TIOCSCTTY by session leader acquires controlling terminal
    expect(
      controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0)),
    ).toEqual({
      kind: "done",
      result: 0,
    })
    expect(controller.controllingSlotOf(leader.logicalPid)).toBe(m.slot)

    expect(table.foregroundGroup(m.slot, leader.sid)).toBe(leader.pgid)

    // Spawned member inherits processCtty
    controller.onSpawnProcess(leader.logicalPid, member.logicalPid, false)
    expect(controller.controllingSlotOf(member.logicalPid)).toBe(m.slot)

    // Foreign session refused on TIOCSCTTY and TIOCSPGRP (EPERM)
    const fs = controller.openSlaveBySlot(foreign, m.slot, m.generation, TtyOpenFlag.NOCTTY)
    expect(() =>
      controller.ioctl(foreign, fs.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0)),
    ).toThrow(ProcessError)
    try {
      controller.ioctl(foreign, fs.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0))
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EPERM)
    }
    try {
      controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCSPGRP, 200, new Uint8Array(0))
      throw new Error("expected EPERM")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EPERM)
    }

    // Leader transfers foreground group to member's pgid 101
    expect(
      controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCSPGRP, 101, new Uint8Array(0)),
    ).toEqual({
      kind: "done",
      result: 0,
    })
    expect(table.foregroundGroup(m.slot, leader.sid)).toBe(member.pgid)
    const gp = controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCGPGRP, 0, new Uint8Array(0))
    expect(gp.kind === "done" && u32(gp.payload)).toBe(101)
    const gs = controller.ioctl(leader, s.endpointId, TtyIoctl.TIOCGSID, 0, new Uint8Array(0))
    expect(gs.kind === "done" && u32(gs.payload)).toBe(100)

    // Non-leader TIOCNOTTY detaches ONLY member while leader keeps controlling terminal!
    const ms = controller.openSlaveBySlot(member, m.slot, m.generation, TtyOpenFlag.NOCTTY)
    expect(
      controller.ioctl(member, ms.endpointId, TtyIoctl.TIOCNOTTY, 0, new Uint8Array(0)),
    ).toEqual({
      kind: "done",
      result: 0,
    })
    expect(controller.controllingSlotOf(member.logicalPid)).toBeUndefined()
    expect(controller.controllingSlotOf(leader.logicalPid)).toBe(m.slot)
    expect(signals).toEqual([])

    // Session leader exit under live master detaches session & signals fg group SIGHUP+SIGCONT,
    // while master stays live and slave can be reopened cleanly!
    controller.onSessionLeaderExit(100)
    expect(table.foregroundGroup(m.slot, leader.sid)).toBeUndefined()
    expect(controller.controllingSlotOf(leader.logicalPid)).toBeUndefined()
    expect(signals).toEqual([
      { kind: "group", sid: 100, pgid: 101, signal: Signal.SIGHUP },
      { kind: "group", sid: 100, pgid: 101, signal: Signal.SIGCONT },
    ])
    // Slave reopen under live master succeeds and foreign session can now take ctty!
    const reopened = controller.openSlaveBySlot(foreign, m.slot, m.generation, 0)
    expect(controller.controllingSlotOf(foreign.logicalPid)).toBe(m.slot)
    expect(reopened.slot).toBe(m.slot)
    expect(table.foregroundGroup(m.slot, leader.sid)).toBeUndefined()
    expect(table.foregroundGroup(m.slot, foreign.sid)).toBe(foreign.pgid)
    controller.dispose()
  })

  test("K8 background group matrix: SIGTTIN/SIGTTOU stop/retry, caught -> EINTR, ignored/blocked, and orphaned -> EIO", () => {
    const {
      controller,
      signals,
      setSigttouIgnored,
      setSigttinIgnored,
      setOrphanedGroup,
      setCallerHandledSignal,
    } = makeController()
    const leader = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const bg = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 101, sid: 100 })

    const m = controller.openPtmx(leader, 0)
    controller.ioctl(leader, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(leader, m.endpointId, 0)
    const bgTransfer = controller.retainTransfer(leader.imageKey, s.endpointId)
    const bgS = controller.adoptTransfer(bg.imageKey, bgTransfer.transferId)
    controller.onSpawnProcess(leader.logicalPid, bg.logicalPid, false)

    // 1. Non-orphaned background read with default SIGTTIN -> signals SIGTTIN and requests stop-retry.
    try {
      controller.read(bg, bgS.endpointId, 16, true)
      throw new Error("expected TTY_JOB_CONTROL_RETRY")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(-TTY_JOB_CONTROL_RETRY)
    }
    expect(signals.splice(0)).toEqual([
      { kind: "group", sid: 100, pgid: 101, signal: Signal.SIGTTIN },
    ])

    // 2. Caught SIGTTIN -> delivers SIGTTIN and fails EINTR.
    setCallerHandledSignal(true)
    try {
      controller.read(bg, bgS.endpointId, 16, true)
      throw new Error("expected EINTR")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EINTR)
    }
    expect(signals.splice(0)).toEqual([
      { kind: "group", sid: 100, pgid: 101, signal: Signal.SIGTTIN },
    ])
    setCallerHandledSignal(false)

    // 3. Ignored/blocked SIGTTIN -> fails EIO without signaling.
    setSigttinIgnored(true)
    try {
      controller.read(bg, bgS.endpointId, 16, true)
      throw new Error("expected EIO")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO)
    }
    expect(signals).toEqual([])
    setSigttinIgnored(false)

    // 4. Orphaned background read -> fails EIO without signaling.
    setOrphanedGroup(true)
    try {
      controller.read(bg, bgS.endpointId, 16, true)
      throw new Error("expected EIO")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO)
    }
    expect(signals).toEqual([])
    setOrphanedGroup(false)

    // 5. Background write succeeds when TOSTOP is clear.
    expect(controller.write(bg, bgS.endpointId, enc.encode("ok"), true)).toEqual({
      kind: "done",
      result: 2,
    })

    // 6. Enable TOSTOP -> non-orphaned background write/mutate signals SIGTTOU and requests stop-retry.
    const t = createDefaultTermios()
    t.lflag |= TermiosLFlag.TOSTOP
    const tBuf = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(t, tBuf)
    expect(controller.ioctl(leader, s.endpointId, TtyIoctl.TCSETS, 0, tBuf)).toEqual({
      kind: "done",
      result: 0,
    })
    try {
      controller.write(bg, bgS.endpointId, enc.encode("no"), true)
      throw new Error("expected TTY_JOB_CONTROL_RETRY")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(-TTY_JOB_CONTROL_RETRY)
    }
    expect(signals.splice(0)).toEqual([
      { kind: "group", sid: 100, pgid: 101, signal: Signal.SIGTTOU },
    ])

    // 7. Caught SIGTTOU on mutating ioctl -> delivers SIGTTOU and fails EINTR.
    setCallerHandledSignal(true)
    try {
      controller.ioctl(
        bg,
        bgS.endpointId,
        TtyIoctl.TCFLSH,
        TtyFlushSelector.TCIFLUSH,
        new Uint8Array(0),
      )
      throw new Error("expected EINTR")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EINTR)
    }
    expect(signals.splice(0)).toEqual([
      { kind: "group", sid: 100, pgid: 101, signal: Signal.SIGTTOU },
    ])
    setCallerHandledSignal(false)

    // 8. Orphaned background write(TOSTOP) and mutating ioctl -> fail EIO without signaling.
    setOrphanedGroup(true)
    try {
      controller.write(bg, bgS.endpointId, enc.encode("no"), true)
      throw new Error("expected EIO")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO)
    }
    try {
      controller.ioctl(
        bg,
        bgS.endpointId,
        TtyIoctl.TCFLSH,
        TtyFlushSelector.TCIFLUSH,
        new Uint8Array(0),
      )
      throw new Error("expected EIO")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO)
    }
    expect(signals).toEqual([])
    setOrphanedGroup(false)

    // 9. When SIGTTOU is ignored/blocked, both write(TOSTOP) and mutating ioctls succeed!
    setSigttouIgnored(true)
    expect(controller.write(bg, bgS.endpointId, enc.encode("yes"), true)).toEqual({
      kind: "done",
      result: 3,
    })
    expect(
      controller.ioctl(
        bg,
        bgS.endpointId,
        TtyIoctl.TCFLSH,
        TtyFlushSelector.TCIFLUSH,
        new Uint8Array(0),
      ),
    ).toEqual({ kind: "done", result: 0 })
    controller.dispose()
  })

  test("forced image retirement holding inherited master closes pair and wakes parked slave readers/writers", () => {
    const { controller, signals } = makeController()
    const parent = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const child = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 100, sid: 100 })

    const m = controller.openPtmx(parent, 0)
    controller.ioctl(parent, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(parent, m.endpointId, 0)

    // Transfer master to child image, then retire parent image -> master stays alive via transfer!
    const masterTransfer = controller.retainTransfer(parent.imageKey, m.endpointId)
    const slaveTransfer = controller.retainTransfer(parent.imageKey, s.endpointId)
    controller.retireImage(parent.imageKey)

    // Adopt into child image -> pair is STILL alive!
    controller.adoptTransfer(child.imageKey, masterTransfer.transferId)
    controller.adoptTransfer(child.imageKey, slaveTransfer.transferId)

    // Park a slave read on image 3
    const reader = makeCaller({ imageKey: 3, pid: 102, logicalPid: 102, pgid: 100, sid: 100 })
    const rSlave = controller.openSlaveBySlot(reader, m.slot, m.generation, TtyOpenFlag.NOCTTY)
    const p = makeParkHarness()
    expect(controller.read(reader, rSlave.endpointId, 16, false, p.park)).toEqual({
      kind: "parked",
    })
    expect(p.parked).toBe(true)

    // Force-retire child image holding the sole master -> master closes, SIGHUP+SIGCONT sent, parked reader wakes with -EIO!
    controller.retireImage(child.imageKey)
    expect(p.completed).toEqual({ result: -EIO, payload: undefined })
    expect(signals).toEqual([
      { kind: "leader", sid: 100, signal: Signal.SIGHUP },
      { kind: "leader", sid: 100, signal: Signal.SIGCONT },
      { kind: "group", sid: 100, pgid: 100, signal: Signal.SIGHUP },
    ])
    controller.dispose()
  })

  test("raw VTIME timers: VMIN=0,VTIME>0 immediate timeout and VMIN>0,VTIME>0 inter-byte timeout", () => {
    const { controller, timers, fireNextTimer } = makeController()
    const c = makeCaller()
    const m = controller.openPtmx(c, 0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(c, m.endpointId, 0)

    // VMIN=0, VTIME=2 (200ms)
    const t = createDefaultTermios()
    t.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    t.cc[TermiosCC.VMIN] = 0
    t.cc[TermiosCC.VTIME] = 2
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(t, tb)
    controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb)

    const p1 = makeParkHarness()
    expect(controller.read(c, s.endpointId, 16, false, p1.park)).toEqual({ kind: "parked" })
    expect(timers.size).toBe(1)
    expect(fireNextTimer()).toBe(true)
    expect(p1.completed).toEqual({ result: 0, payload: new Uint8Array(0) })

    // VMIN=4, VTIME=3 (300ms): timer does NOT start until first byte arrives!
    t.cc[TermiosCC.VMIN] = 4
    t.cc[TermiosCC.VTIME] = 3
    encodeTermios(t, tb)
    controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb)

    const p2 = makeParkHarness()
    expect(controller.read(c, s.endpointId, 16, false, p2.park)).toEqual({ kind: "parked" })
    expect(timers.size).toBe(0)
    controller.write(c, m.endpointId, enc.encode("ab"), true)
    expect(p2.completed).toBeUndefined()
    expect(timers.size).toBe(1)
    expect(fireNextTimer()).toBe(true)
    expect(p2.completed?.result).toBe(2)
    expect(dec.decode(p2.completed?.payload)).toBe("ab")
    controller.dispose()
  })

  test("a raw read parked across the master's close keeps its bytes; later slave reads end with 0", () => {
    const { controller } = makeController()
    const c = makeCaller()
    const m = controller.openPtmx(c, 0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(c, m.endpointId, 0)
    const t = createDefaultTermios()
    t.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    t.cc[TermiosCC.VMIN] = 5
    t.cc[TermiosCC.VTIME] = 0
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(t, tb)
    controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb)

    const parked = makeParkHarness()
    expect(controller.read(c, s.endpointId, 16, false, parked.park)).toEqual({ kind: "parked" })
    controller.write(c, m.endpointId, enc.encode("ab"), true)
    expect(parked.completed).toBeUndefined()
    controller.closeHold(c.imageKey, m.endpointId)
    expect(parked.completed?.result).toBe(2)
    expect(dec.decode(parked.completed?.payload)).toBe("ab")

    const late = makeParkHarness()
    expect(controller.read(c, s.endpointId, 16, false, late.park)).toEqual({
      kind: "done",
      result: 0,
      payload: new Uint8Array(0),
    })
    expect(controller.read(c, s.endpointId, 16, true)).toEqual({
      kind: "done",
      result: 0,
      payload: new Uint8Array(0),
    })
    controller.dispose()
  })

  test("a hung-up slave refuses every ioctl with EIO, and TIOCSPGRP with ENOTTY", () => {
    const { controller } = makeController()
    const c = makeCaller()
    const m = controller.openPtmx(c, 0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(c, m.endpointId, TtyOpenFlag.NOCTTY)
    controller.closeHold(c.imageKey, m.endpointId)
    const refusal = (request: number) => {
      try {
        controller.ioctl(c, s.endpointId, request, 0, new Uint8Array(TERMIOS_BYTES))
      } catch (e) {
        return (e as ProcessError).errno
      }
      return 0
    }
    expect(refusal(TtyIoctl.TCGETS)).toBe(EIO)
    expect(refusal(TtyIoctl.TIOCGWINSZ)).toBe(EIO)
    expect(refusal(TtyIoctl.TIOCSPGRP)).toBe(ENOTTY)
    controller.dispose()
  })

  test("TCSADRAIN & TCSAFLUSH park until master drains pending output, then apply atomically", () => {
    const { controller } = makeController()
    const c = makeCaller()
    const m = controller.openPtmx(c, 0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(c, m.endpointId, 0)

    // Queue pending output and input
    controller.write(c, s.endpointId, enc.encode("out"), true)
    controller.write(c, m.endpointId, enc.encode("stale\n"), true)

    const raw = createDefaultTermios()
    raw.lflag &= ~TermiosLFlag.ICANON
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(raw, tb)

    // TCSAFLUSH parks because output queue is non-empty!
    const p = makeParkHarness()
    expect(controller.ioctl(c, s.endpointId, TtyIoctl.TCSETSF, 0, tb, p.park)).toEqual({
      kind: "parked",
    })

    // Master drains output -> drain waiter commits termios + flushes input!
    const mr = controller.read(c, m.endpointId, 64, true)
    expect(mr.kind).toBe("done")
    expect(p.completed).toEqual({ result: 0, payload: undefined })

    // Stale input was flushed and termios is now raw
    expect(controller.read(c, s.endpointId, 16, true)).toEqual({ kind: "done", result: -EAGAIN })
    const cur = controller.ioctl(c, s.endpointId, TtyIoctl.TCGETS, 0, new Uint8Array(0))
    expect(cur.kind === "done" && decodeTermios(cur.payload!).lflag & TermiosLFlag.ICANON).toBe(0)
    controller.dispose()
  })
})

describe("ProcessABI TTY imports & OwnerRequestLane cancellation", () => {
  test("ProcessABI tty_openpt, tty_open_peer, tty_ioctl (including TIOCGPTPEER, EFAULT, ENOTTY, EBADF)", () => {
    const { tableBuf, controller } = makeController()
    const c = makeCaller()
    const { abi, memory, descriptors } = createDirectAbi(controller, tableBuf, c)
    const view = new DataView(memory.buffer)
    const bytes = new Uint8Array(memory.buffer)

    // Out-of-bounds out_fd -> -EFAULT (-21)
    expect(abi.imports.tty_openpt!(0, memory.buffer.byteLength - 2)).toBe(-21)
    // Invalid flags -> -EINVAL
    expect(abi.imports.tty_openpt!(0x100, 1024)).toBe(-EINVAL)

    // Open master with CLOEXEC
    expect(abi.imports.tty_openpt!(TtyOpenFlag.CLOEXEC, 1024)).toBe(0)
    const masterFd = view.getUint32(1024, true)
    expect(descriptors.closeOnExec(masterFd)).toBe(true)
    expect(abi.imports.fd_kind!(masterFd)).toBe(2) // terminal

    // Locked peer fails EACCES
    expect(abi.imports.tty_open_peer!(masterFd, 0, 1028)).toBe(-EACCES)

    // Unlock via TIOCSPTLCK(0)
    view.setInt32(1032, 0, true)
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCSPTLCK, 1032)).toBe(0)

    // TIOCGPTPEER returns the new slave fd directly!
    const slaveFd = abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCGPTPEER, TtyOpenFlag.NONBLOCK)
    expect(slaveFd).toBeGreaterThan(masterFd)
    expect(descriptors.closeOnExec(slaveFd)).toBe(false)

    // TIOCSWINSZ / TIOCGWINSZ round-trip including xpixel/ypixel
    encodeWinsize({ rows: 50, cols: 160, xpixel: 1280, ypixel: 800 }, bytes.subarray(2000, 2008))
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCSWINSZ, 2000)).toBe(0)
    expect(abi.imports.tty_ioctl!(slaveFd, TtyIoctl.TIOCGWINSZ, 2016)).toBe(0)
    expect(decodeWinsize(bytes.subarray(2016, 2024))).toEqual({
      rows: 50,
      cols: 160,
      xpixel: 1280,
      ypixel: 800,
    })

    // TIOCGPTN returns slot 0
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCGPTN, 2032)).toBe(0)
    expect(view.getUint32(2032, true)).toBe(0)

    // TCGETS / TCSETS
    expect(abi.imports.tty_ioctl!(slaveFd, TtyIoctl.TCGETS, 2100)).toBe(0)
    const t = decodeTermios(bytes.subarray(2100, 2100 + TERMIOS_BYTES))
    expect(t.lflag & TermiosLFlag.ICANON).toBe(TermiosLFlag.ICANON)

    // Non-TTY pipe returns -ENOTTY, closed fd returns -EBADF
    expect(abi.imports.pipe!(2200)).toBe(0)
    const pipeFd = view.getUint32(2200, true)
    expect(abi.imports.tty_ioctl!(pipeFd, TtyIoctl.TCGETS, 2100)).toBe(-ENOTTY)
    expect(abi.imports.tty_ioctl!(999, TtyIoctl.TCGETS, 2100)).toBe(-EBADF)
    expect(abi.imports.tty_ioctl!(masterFd, 0xdeadbeef, 0)).toBe(-ENOTTY)

    descriptors.dispose()
    controller.dispose()
  })

  test("OwnerRequestLane PARKED cancel winning (EINTR + no queue mutation + lane reuse) and losing (returns completed reply)", () => {
    const area = allocateOwnerRequestArea()
    const doorbell = new SharedArrayBuffer(8)
    const fault = new SharedArrayBuffer(4)
    const guest = new OwnerRequestLane(area, doorbell)
    const owner = new OwnerLaneView(area)

    // Case 1: guest cancels PARKED request and wins -> owner claimParked returns false, lane immediately reusable!
    const id1 = guest.publish(encodeOwnerTtyRead(1, 16, false))
    const copy1 = owner.claim()
    expect(copy1 && "body" in copy1 && copy1.id).toBe(id1)
    expect(owner.park(id1)).toBe(true)
    expect(guest.cancel(id1)).toBe(true)
    expect(owner.claimParked(id1)).toBe(false)

    // Lane is immediately reusable for id2!
    const id2 = guest.publish(encodeOwnerTtyWrite(1, enc.encode("hi"), true))
    expect(id2).toBe(id1 + 1)
    const copy2 = owner.claim()
    expect(copy2 && "body" in copy2 && copy2.id).toBe(id2)
    owner.complete(id2, 2, new Uint8Array(0))
    expect(guest.result(id2)).toBe(2)

    // Case 2: owner wins claimParked (PARKED -> CLAIMED) before guest cancels -> cancel returns false and guest reads completed payload!
    const id3 = guest.publish(encodeOwnerTtyRead(1, 16, false))
    expect(owner.claim()).toBeDefined()
    expect(owner.park(id3)).toBe(true)
    expect(owner.claimParked(id3)).toBe(true)
    expect(guest.cancel(id3)).toBe(false)
    owner.complete(id3, 4, enc.encode("kept"))
    expect(guest.result(id3)).toBe(4)
    expect(dec.decode(guest.reply(id3))).toBe("kept")

    // Case 3: runOwnerTtyLaneBlocking with pending signal cancels PENDING cleanly and throws EINTR!
    const transport = createWorkerProcessTransport({ capacity: 4 })
    const state = workerProcessState(transport)
    setSignalDisposition(state.signals.signalState, Signal.SIGINT, SignalDisposition.HANDLE)
    controlStore(
      state.signals.signalState,
      Signal.SIGINT,
      SignalDisposition.HANDLE | SIGNAL_PENDING,
    )
    controlStore(state.signals.interrupt, 0, 1)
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
          signalClaim: SignalClaim.MAIN,
        },
        encodeOwnerTtyRead(1, 16, false),
        true,
      )
      throw new Error("expected EINTR")
    } catch (e) {
      expect(e).toBeInstanceOf(ProcessError)
      expect((e as ProcessError).errno).toBe(EINTR)
    }
    // Lane is STILL clean and reusable after EINTR!
    expect(() => guest.checkIdle()).not.toThrow()
    void SIGNAL_BLOCKED
  })

  test("ProcessOwnerService end-to-end TTY lane open/unlock/peer/read/write/ioctl/close and malformed request safety", async () => {
    const errors: unknown[] = []
    const service = new ProcessOwnerService({
      postMessage(message: OwnerPageMessage) {
        if (message.type === "fault") errors.push(new Error(message.message))
      },
    })
    const doorbell = new SharedArrayBuffer(8)
    const root = createWorkerProcessTransport({ capacity: 4 })
    const registry = new PipePublicationRegistry({ processCapacity: 4, cellsPerProcess: 4 })
    const ttyTable = allocateTtyTable()
    const vfsAllocator = new SharedArrayBuffer(8)
    service.handle({ type: "doorbell", doorbell })
    service.handle({
      type: "root",
      key: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      contextKey: 0,
      identity: root.identity,
      pipeRegistry: registry.handle(),
      ttyTable,
      vfsAllocator,
    })
    const area = allocateOwnerRequestArea()
    service.handle({
      type: "image",
      key: 2,
      root: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      generation: root.generation,
      contextKey: 1,
      caller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
      lane: area.lane,
      body: area.body,
    })
    try {
      const lane = new OwnerRequestLane(area, doorbell)

      const call = async (body: Uint8Array) => {
        const id = lane.publish(body)
        const deadline = performance.now() + 2000
        while (lane.result(id) === undefined && performance.now() < deadline) await Bun.sleep(1)
        const result = lane.result(id)
        expect(result).toBeDefined()
        return { result: result!, payload: lane.reply(id) }
      }

      const row = () => captureProcRow(root.directory, root.pid)!
      expect(row().ttySlot).toBeUndefined()
      // No controlling terminal yet -> /dev/tty open returns -ENXIO
      expect((await call(encodeOwnerTtyOpenCtty(0))).result).toBe(-ENXIO)

      // Open master
      const opened = await call(encodeOwnerTtyOpenpt(0))
      expect(opened.result).toBe(0)
      const master = decodeTtyEndpointReply(opened.payload)
      expect(master.role).toBe("master")

      // Unlock + open slave by checked (slot, generation) with O_NOCTTY
      expect(
        (
          await call(
            encodeOwnerTtyIoctl(master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0)),
          )
        ).result,
      ).toBe(0)
      expect(
        (
          await call(
            encodeOwnerTtyOpenSlave(master.slot, master.generation + 1, TtyOpenFlag.NOCTTY),
          )
        ).result,
      ).toBe(-ENOENT)
      const bySlotReply = await call(
        encodeOwnerTtyOpenSlave(master.slot, master.generation, TtyOpenFlag.NOCTTY),
      )
      expect(bySlotReply.result).toBe(0)
      const slaveBySlot = decodeTtyEndpointReply(bySlotReply.payload)
      expect(slaveBySlot.role).toBe("slave")
      expect(slaveBySlot.slot).toBe(master.slot)
      expect(slaveBySlot.generation).toBe(master.generation)
      // O_NOCTTY kept the session without a controlling terminal
      expect((await call(encodeOwnerTtyOpenCtty(0))).result).toBe(-ENXIO)

      expect(row().ttySlot).toBeUndefined()
      // Open peer without O_NOCTTY -> acquires controlling terminal -> TTY_OPEN_CTTY succeeds
      const peerReply = await call(encodeOwnerTtyOpenPeer(master.endpointId, 0))
      expect(peerReply.result).toBe(0)
      const slave = decodeTtyEndpointReply(peerReply.payload)
      expect(slave.role).toBe("slave")
      const cttyReply = await call(encodeOwnerTtyOpenCtty(0))
      expect(cttyReply.result).toBe(0)
      const ctty = decodeTtyEndpointReply(cttyReply.payload)
      expect(ctty.role).toBe("slave")
      expect(ctty.viaCtty).toBe(true)
      expect(ctty.slot).toBe(master.slot)
      expect(row().ttySlot).toBe(master.slot)
      expect(ctty.generation).toBe(master.generation)

      // Write from master -> read from slave + echo on master
      expect(
        (await call(encodeOwnerTtyWrite(master.endpointId, enc.encode("hi\n"), true))).result,
      ).toBe(3)
      const sr = await call(encodeOwnerTtyRead(slave.endpointId, 32, true))
      expect(sr.result).toBe(3)
      expect(dec.decode(sr.payload)).toBe("hi\n")
      const mr = await call(encodeOwnerTtyRead(master.endpointId, 32, true))
      expect(dec.decode(mr.payload)).toBe("hi\r\n")

      // Malformed / stale endpointId returns -EBADF without faulting the owner!
      expect((await call(encodeOwnerTtyRead(99999, 16, true))).result).toBe(-EBADF)
      expect(
        (await call(encodeOwnerTtyIoctl(99999, TtyIoctl.TCGETS, 0, new Uint8Array(0)))).result,
      ).toBe(-EBADF)
      expect(errors).toEqual([])

      // Close all endpoints
      expect((await call(encodeOwnerTtyClose(ctty.endpointId))).result).toBe(0)
      expect((await call(encodeOwnerTtyClose(slaveBySlot.endpointId))).result).toBe(0)
      expect((await call(encodeOwnerTtyClose(slave.endpointId))).result).toBe(0)
      expect((await call(encodeOwnerTtyClose(master.endpointId))).result).toBe(0)
      expect(row().ttySlot).toBeUndefined()
      expect(errors).toEqual([])
    } finally {
      service.handle({ type: "retire-image", key: 2 })
      service.handle({ type: "release-root", key: 1 })
      service.stop()
    }
  })

  test("non-reentrant wakeWaiters: completing parked TCSETSW never drops a second image's parked canonical read", () => {
    const { controller } = makeController()
    const c1 = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const c2 = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 100, sid: 100 })

    const m = controller.openPtmx(c1, 0)
    controller.ioctl(c1, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s1 = controller.openPeerByMaster(c1, m.endpointId, 0)
    const s2 = controller.openSlaveBySlot(c2, m.slot, m.generation, TtyOpenFlag.NOCTTY)

    // Queue 1 output byte so TCSETSW parks
    expect(controller.write(c1, s1.endpointId, enc.encode("x"), true)).toEqual({
      kind: "done",
      result: 1,
    })
    const next = createDefaultTermios()
    next.lflag &= ~TermiosLFlag.ECHO
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(next, tb)

    const drainPark = makeParkHarness()
    expect(controller.ioctl(c1, s1.endpointId, TtyIoctl.TCSETSW, 0, tb, drainPark.park)).toEqual({
      kind: "parked",
    })

    // Park a canonical read from image 2 RIGHT AFTER the parked TCSETSW
    const readPark = makeParkHarness()
    expect(controller.read(c2, s2.endpointId, 32, false, readPark.park)).toEqual({
      kind: "parked",
    })

    // Drain output -> TCSETSW completes, and image 2's reader stays parked (not dropped!)
    expect(controller.read(c1, m.endpointId, 16, true)).toMatchObject({ kind: "done", result: 1 })
    expect(drainPark.completed).toEqual({ result: 0, payload: undefined })
    expect(readPark.completed).toBeUndefined()

    // Now write a full line -> image 2's parked read completes with "hello\n"!
    expect(controller.write(c1, m.endpointId, enc.encode("hello\n"), true)).toEqual({
      kind: "done",
      result: 6,
    })
    expect(readPark.completed?.result).toBe(6)
    expect(dec.decode(readPark.completed?.payload)).toBe("hello\n")
    controller.dispose()
  })

  test("session authorization separates foreign-session mutations, rechecks parked waiters on resume, and rejects hung-up TIOCSCTTY", () => {
    const liveCallers = new Map<number, TtyCaller>()
    const tableBuf = allocateTtyTable()
    const signals: { kind: string; sid: number; pgid?: number; signal: number }[] = []
    const host: TtyControllerHost = {
      signalGroup(sid, pgid, signal) {
        signals.push({ kind: "group", sid, pgid, signal })
      },
      signalSessionLeader(sid, signal) {
        signals.push({ kind: "leader", sid, signal })
      },
      hasLiveGroupInSession: () => true,
      isSigttouIgnoredOrBlocked: () => false,
      resolveCaller: (imageKey) => liveCallers.get(imageKey),
    }
    const controller = new TtyController(tableBuf, host)
    const leader = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const child = makeCaller({ imageKey: 2, pid: 101, logicalPid: 101, pgid: 101, sid: 100 })
    const foreign = makeCaller({ imageKey: 3, pid: 200, logicalPid: 200, pgid: 200, sid: 200 })
    liveCallers.set(1, leader)
    liveCallers.set(2, child)
    liveCallers.set(3, foreign)

    const m = controller.openPtmx(leader, 0)
    controller.ioctl(leader, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))

    // Unattached peer setup (O_NOCTTY when pair.sid === 0) succeeds!
    const unattached = controller.openPeerByMaster(leader, m.endpointId, TtyOpenFlag.NOCTTY)
    const ws = new Uint8Array(8)
    encodeWinsize({ rows: 30, cols: 100, xpixel: 10, ypixel: 20 }, ws)
    expect(controller.ioctl(leader, unattached.endpointId, TtyIoctl.TIOCSWINSZ, 0, ws)).toEqual({
      kind: "done",
      result: 0,
    })

    // Attach to session 100 -> pixel-only winsize change sends SIGWINCH
    expect(
      controller.ioctl(leader, unattached.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0)),
    ).toEqual({ kind: "done", result: 0 })
    encodeWinsize({ rows: 30, cols: 100, xpixel: 999, ypixel: 20 }, ws)
    expect(controller.ioctl(leader, unattached.endpointId, TtyIoctl.TIOCSWINSZ, 0, ws)).toEqual({
      kind: "done",
      result: 0,
    })
    expect(signals).toEqual([{ kind: "group", sid: 100, pgid: 100, signal: Signal.SIGWINCH }])

    // Foreign-session slave opened with O_NOCTTY is rejected with EPERM on mutations!
    const fSlave = controller.openSlaveBySlot(foreign, m.slot, m.generation, TtyOpenFlag.NOCTTY)
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(createDefaultTermios(), tb)
    for (const req of [
      () => controller.ioctl(foreign, fSlave.endpointId, TtyIoctl.TCSETS, 0, tb),
      () => controller.ioctl(foreign, fSlave.endpointId, TtyIoctl.TIOCSWINSZ, 0, ws),
      () =>
        controller.ioctl(
          foreign,
          fSlave.endpointId,
          TtyIoctl.TCFLSH,
          TtyFlushSelector.TCIFLUSH,
          new Uint8Array(0),
        ),
      () => controller.ioctl(foreign, fSlave.endpointId, TtyIoctl.TCSBRK, 0, new Uint8Array(0)),
    ]) {
      try {
        req()
        throw new Error("expected EPERM")
      } catch (e) {
        expect((e as ProcessError).errno).toBe(EPERM)
      }
    }

    // Parked foreground read rechecks foreground pgid when TIOCSPGRP moves foreground to child (101)!
    controller.onSpawnProcess(leader.logicalPid, child.logicalPid, false)
    const oldFgRead = makeParkHarness()
    expect(controller.read(leader, unattached.endpointId, 32, false, oldFgRead.park)).toEqual({
      kind: "parked",
    })
    expect(
      controller.ioctl(leader, unattached.endpointId, TtyIoctl.TIOCSPGRP, 101, new Uint8Array(0)),
    ).toEqual({ kind: "done", result: 0 })
    // Old foreground reader wakes with TTY_JOB_CONTROL_RETRY (-1024, after SIGTTIN) and does NOT consume input written for pgid 101!
    expect(oldFgRead.completed).toEqual({
      result: TTY_JOB_CONTROL_RETRY,
      payload: undefined,
    })
    expect(signals.at(-1)).toEqual({ kind: "group", sid: 100, pgid: 100, signal: Signal.SIGTTIN })
    expect(controller.write(leader, m.endpointId, enc.encode("for-child\n"), true)).toEqual({
      kind: "done",
      result: 10,
    })
    const childSlave = controller.openSlaveBySlot(child, m.slot, m.generation, TtyOpenFlag.NOCTTY)
    const childRead = controller.read(child, childSlave.endpointId, 32, true)
    expect(childRead.kind).toBe("done")
    expect(childRead.kind === "done" && dec.decode(childRead.payload)).toBe("for-child\n")

    // Closing master -> hung-up slave is rejected by TIOCSCTTY with EIO and does not block acquiring a live terminal!
    controller.closeHold(leader.imageKey, m.endpointId)
    try {
      controller.ioctl(foreign, fSlave.endpointId, TtyIoctl.TIOCSCTTY, 0, new Uint8Array(0))
      throw new Error("expected EIO")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(EIO)
    }
    expect(controller.controllingSlotOf(foreign.logicalPid)).toBeUndefined()
    const mLive = controller.openPtmx(foreign, 0)
    controller.ioctl(foreign, mLive.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const sLive = controller.openPeerByMaster(foreign, mLive.endpointId, 0)
    expect(controller.controllingSlotOf(foreign.logicalPid)).toBe(sLive.slot)
    controller.dispose()
  })

  const openRawPair = (
    controller: TtyController,
    caller: TtyCaller,
    vmin: number,
    vtime: number,
  ) => {
    const m = controller.openPtmx(caller, 0)
    controller.ioctl(caller, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(caller, m.endpointId, 0)
    const raw = createDefaultTermios()
    raw.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    raw.cc[TermiosCC.VMIN] = vmin
    raw.cc[TermiosCC.VTIME] = vtime
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(raw, tb)
    controller.ioctl(caller, s.endpointId, TtyIoctl.TCSETS, 0, tb)
    return { m, s }
  }

  test("unrelated slave output does not restart raw inter-byte VTIME timer, and termios change invalidates old timer", () => {
    let nextTimerId = 1
    const timers = new Map<number, () => void>()
    const cleared: number[] = []
    const tableBuf = allocateTtyTable()
    const controller = new TtyController(tableBuf, {
      signalGroup() {},
      signalSessionLeader() {},
      hasLiveGroupInSession: () => true,
      isSigttouIgnoredOrBlocked: () => false,
      setTimeout: (cb) => {
        const id = nextTimerId++
        timers.set(id, cb)
        return id as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout: (handle) => {
        const id = handle as unknown as number
        cleared.push(id)
        timers.delete(id)
      },
    })
    const c = makeCaller()
    const { m, s } = openRawPair(controller, c, 4, 2)

    const p = makeParkHarness()
    expect(controller.read(c, s.endpointId, 16, false, p.park)).toEqual({ kind: "parked" })
    expect(timers.size).toBe(0)

    // First input byte arms timer #1
    controller.write(c, m.endpointId, enc.encode("a"), true)
    expect(Array.from(timers.keys())).toEqual([1])

    // Unrelated slave output write must NOT clear or rearm timer #1!
    controller.write(c, s.endpointId, enc.encode("output"), true)
    expect(Array.from(timers.keys())).toEqual([1])
    expect(cleared).toEqual([])

    // Second input byte resets inter-byte timer (#1 cleared -> #2 armed)
    controller.write(c, m.endpointId, enc.encode("b"), true)
    expect(Array.from(timers.keys())).toEqual([2])
    expect(cleared).toEqual([1])

    // Changing termios back to canonical invalidates timer #2 immediately
    const canon = createDefaultTermios()
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(canon, tb)
    controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb)
    expect(timers.size).toBe(0)
    expect(cleared).toEqual([1, 2])
    controller.dispose()
  })

  test("failed fdflags allocation leaves no leaked slot or ctty, and ordinary 64 KiB writes succeed as partial writes", () => {
    const { tableBuf, controller } = makeController()
    const c = makeCaller()
    const view = new TtyTableView(tableBuf)

    // Transport whose allocator always refuses control memory
    const failingTransport = createOwnerTtyTransport(
      view,
      (body) => {
        // Should NEVER be reached because fdflags pre-allocates before sending open!
        void body
        throw new Error("owner should not be called when fdflags allocation fails")
      },
      () => {
        throw new RangeError("control budget exhausted")
      },
    )
    expect(() => failingTransport.openpt(0)).toThrow(RangeError)
    expect(controller.liveCount).toBe(0)
    expect(controller.controllingSlotOf(c.logicalPid)).toBeUndefined()

    // Ordinary 64 KiB write through TtyEndpoint caps cleanly at TTY_WRITE_MAX_BYTES (65525)
    const { descriptors, abi } = createDirectAbi(controller, tableBuf, c)
    const okMem = abi.imports.tty_openpt!(0, 1024)
    expect(okMem).toBe(0)
    const mFd = 0 // first added fd in fresh DescriptorTable
    const mEntry = descriptors.get(mFd)!
    const master = mEntry.resource as TtyEndpoint
    expect(master.ioctl(TtyIoctl.TIOCSPTLCK, 0).result).toBe(0)
    const peerReply = master.ioctl(TtyIoctl.TIOCGPTPEER, 0)
    expect(peerReply.result).toBe(0)
    const slave = master.wrapPeer(decodeTtyEndpointReply(peerReply.payload), 0)

    // Write 65,536 bytes (full 64 KiB) to slave -> returns partial write of 65,525 bytes (not -E2BIG!)
    const big = new Uint8Array(65_536).fill(0x5a)
    const written = slave.tryWrite([big])
    expect(written).toBe(TTY_WRITE_MAX_BYTES)
    expect(written).toBe(65_525)
    slave.close()
    descriptors.dispose()
    controller.dispose()
  })

  test("cancelled parked write is pruned immediately without waiting for I/O readiness", () => {
    const { controller } = makeController()
    const c = makeCaller()
    const m = controller.openPtmx(c, 0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(c, m.endpointId, 0)

    // Fill output queue so slave write parks with a copied payload
    expect(controller.write(c, s.endpointId, new Uint8Array(65_536).fill(0x41), true)).toEqual({
      kind: "done",
      result: 65_536,
    })
    let cancelled = false
    const park: TtyParkContext = {
      onPark() {},
      tryClaim: () => !cancelled,
      complete() {},
      isCancelled: () => cancelled,
    }
    expect(controller.write(c, s.endpointId, new Uint8Array(4096).fill(0x42), false, park)).toEqual(
      {
        kind: "parked",
      },
    )
    expect(controller.parkedWaiterCount).toBe(1)

    cancelled = true
    controller.pruneCancelledWaiters()
    expect(controller.parkedWaiterCount).toBe(0)

    // Also prove CLAIMED -> PARKED signal race: first cancel sees CLAIMED (returns false),
    // owner transitions CLAIMED -> PARKED and bumps wake, second iteration cancels PARKED -> EINTR!
    const raceArea = allocateOwnerRequestArea()
    const raceDoorbell = new SharedArrayBuffer(8)
    const raceFault = new SharedArrayBuffer(4)
    const raceGuest = new OwnerRequestLane(raceArea, raceDoorbell)
    const raceOwner = new OwnerLaneView(raceArea)
    const raceTransport = createWorkerProcessTransport({ capacity: 4 })
    const raceState = workerProcessState(raceTransport)
    setSignalDisposition(raceState.signals.signalState, Signal.SIGINT, SignalDisposition.HANDLE)
    controlStore(
      raceState.signals.signalState,
      Signal.SIGINT,
      SignalDisposition.HANDLE | SIGNAL_PENDING,
    )
    controlStore(raceState.signals.interrupt, 0, 1)

    let cancelCalls = 0
    const raceLane = {
      checkIdle: () => raceGuest.checkIdle(),
      publish: (body: Uint8Array) => {
        const id = raceGuest.publish(body)
        // Simulate owner immediately claiming PENDING -> CLAIMED before guest tries to cancel!
        expect(raceOwner.claim()).toBeDefined()
        return id
      },
      result: (id: number) => raceGuest.result(id),
      reply: (id: number) => raceGuest.reply(id),
      cancel: (id: number) => {
        cancelCalls++
        const ok = raceGuest.cancel(id)
        if (cancelCalls === 1) {
          // First cancel observed CLAIMED and returned false; now owner parks and bumps wake!
          expect(ok).toBe(false)
          expect(raceOwner.park(id)).toBe(true)
          Atomics.add(raceState.wake, 0, 1)
        }
        return ok
      },
      cancelParked: (id: number) => raceGuest.cancelParked(id),
    }
    try {
      runOwnerTtyLaneBlocking(
        {
          owner: {
            lane: raceArea.lane,
            body: raceArea.body,
            doorbell: raceDoorbell,
            fault: raceFault,
            attachments: { postMessage() {} },
          },
          lane: raceLane,
          admission: raceState.imageAdmission,
          generation: raceTransport.generation,
          wake: raceState.wake,
          signals: raceState.signals,
          checkAlive() {},
          signalClaim: SignalClaim.MAIN,
        },
        encodeOwnerTtyRead(1, 16, false),
        true,
      )
      throw new Error("expected EINTR")
    } catch (e) {
      expect(e).toBeInstanceOf(ProcessError)
      expect((e as ProcessError).errno).toBe(EINTR)
    }
    expect(cancelCalls).toBe(2)
    expect(raceOwner.claimParked(1)).toBe(false)
    controller.dispose()
  })

  test("DevfsDriver /dev/pts/N lookup and stat track live TtyTable generations and reject closed/stale slots", async () => {
    const { tableBuf, controller } = makeController()
    const c = makeCaller({ uid: 1000, gid: 1000 })
    const devfs = new DevfsDriver({ ttyTable: tableBuf })
    const ctx = { contextKey: 1, uid: 1000, gid: 1000, umask: 0o022 }
    const ptsDir = await devfs.lookup(ctx, devfs.rootInode, enc.encode("pts"))
    expect(ptsDir).toBeDefined()

    // Before open -> ENOENT (undefined lookup)
    expect(await devfs.lookup(ctx, ptsDir!.inode.ino, enc.encode("0"))).toBeUndefined()

    // Open slot 0 (generation 1) -> lookup & stat succeed with matching uid/gid/mode/deviceId
    const m1 = controller.openPtmx(c, 0)
    const hit1 = await devfs.lookup(ctx, ptsDir!.inode.ino, enc.encode("0"))
    expect(hit1).toBeDefined()
    const st1 = await devfs.getattr(ctx, hit1!.inode.ino)
    expect(st1.kind).toBe("device")
    expect(st1.uid).toBe(1000)
    expect(st1.gid).toBe(1000)
    expect(st1.mode).toBe(0o620)
    expect(st1.deviceId).toBe("pts:0:1")
    expect(st1.rdev).toBe(136n << 8n)

    // Close master -> !openable -> lookup returns undefined and getattr on hit1 throws ENOENT
    controller.closeHold(c.imageKey, m1.endpointId)
    expect(await devfs.lookup(ctx, ptsDir!.inode.ino, enc.encode("0"))).toBeUndefined()
    await expect(devfs.getattr(ctx, hit1!.inode.ino)).rejects.toThrow(VfsErrnoError)
    try {
      await devfs.getattr(ctx, hit1!.inode.ino)
    } catch (e) {
      expect((e as VfsErrnoError).errno).toBe(Errno.ENOENT)
    }

    // Reuse slot 0 (generation 2) -> stale hit1 still fails ENOENT, fresh lookup gets pts:0:2
    const m2 = controller.openPtmx(c, 0)
    expect(m2.generation).toBe(2)
    await expect(devfs.getattr(ctx, hit1!.inode.ino)).rejects.toThrow(VfsErrnoError)
    const hit2 = await devfs.lookup(ctx, ptsDir!.inode.ino, enc.encode("0"))
    expect((await devfs.getattr(ctx, hit2!.inode.ino)).deviceId).toBe("pts:0:2")
    controller.dispose()
  })

  test("stale imageAdmission generation, invalid transfer adoption rejection, unsigned generations, and ID exhaustion", async () => {
    // 1. Unsigned u32 generation parity + exhaustion boundary
    const highBuf = allocateTtyTable()
    const highView = new TtyTableView(highBuf)
    const highCtrl = new TtyController(highBuf, {
      signalGroup() {},
      signalSessionLeader() {},
      hasLiveGroupInSession: () => true,
      isSigttouIgnoredOrBlocked: () => false,
      initialGeneration: 0x8000_0000,
    })
    const c = makeCaller()
    const highMaster = highCtrl.openPtmx(c, 0)
    expect(highMaster.generation).toBe(0x8000_0001)
    expect(highView.readSlot(0).generation).toBe(0x8000_0001)
    expect(highView.readiness(0, 0x8000_0001, "slave").hangup).toBe(false)
    highCtrl.dispose()

    const exhaustedEndpoints = new TtyController(allocateTtyTable(), {
      signalGroup() {},
      signalSessionLeader() {},
      hasLiveGroupInSession: () => true,
      isSigttouIgnoredOrBlocked: () => false,
      initialEndpointId: 0xffff_ffff,
    })
    try {
      exhaustedEndpoints.openPtmx(c, 0)
      throw new Error("expected ENOSPC")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(ENOSPC)
    }
    exhaustedEndpoints.dispose()

    const exhaustedGen = new TtyController(allocateTtyTable(), {
      signalGroup() {},
      signalSessionLeader() {},
      hasLiveGroupInSession: () => true,
      isSigttouIgnoredOrBlocked: () => false,
      initialGeneration: MAX_TTY_GENERATION,
    })
    try {
      exhaustedGen.openPtmx(c, 0)
      throw new Error("expected ENOSPC")
    } catch (e) {
      expect((e as ProcessError).errno).toBe(ENOSPC)
    }
    exhaustedGen.dispose()

    // 2. ProcessOwnerService: stale imageAdmission rejected on TTY ops + invalid transfer fails image outcome
    const service = new ProcessOwnerService({ postMessage() {} })
    const doorbell = new SharedArrayBuffer(8)
    const root = createWorkerProcessTransport({ capacity: 4 })
    const registry = new PipePublicationRegistry({ processCapacity: 4, cellsPerProcess: 4 })
    const ttyTable = allocateTtyTable()
    service.handle({ type: "doorbell", doorbell })
    service.handle({
      type: "root",
      key: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      contextKey: 0,
      identity: root.identity,
      pipeRegistry: registry.handle(),
      ttyTable,
      vfsAllocator: new SharedArrayBuffer(8),
    })
    const area1 = allocateOwnerRequestArea()
    service.handle({
      type: "image",
      key: 2,
      root: 1,
      directory: root.directory,
      slot: root.slot,
      pid: root.pid,
      generation: root.generation,
      contextKey: 1,
      caller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
      lane: area1.lane,
      body: area1.body,
    })
    try {
      const lane = new OwnerRequestLane(area1, doorbell)
      const call = async (body: Uint8Array) => {
        const id = lane.publish(body)
        const deadline = performance.now() + 2000
        while (lane.result(id) === undefined && performance.now() < deadline) await Bun.sleep(1)
        return lane.result(id)
      }
      // Advance imageAdmission past registered generation -> openpt and close return -ESRCH!
      const state = workerProcessState(root)
      controlStore(state.imageAdmission, 0, root.generation + 1)
      expect(await call(encodeOwnerTtyOpenpt(0))).toBe(-ESRCH)
      expect(await call(encodeOwnerTtyClose(1))).toBe(-ESRCH)

      // Registering an image with a bogus transferId fails its shared outcome cleanly!
      const badRoot = createWorkerProcessTransport({ capacity: 4 })
      service.handle({
        type: "root",
        key: 10,
        directory: badRoot.directory,
        slot: badRoot.slot,
        pid: badRoot.pid,
        contextKey: 0,
        identity: badRoot.identity,
        pipeRegistry: registry.handle(),
        ttyTable: allocateTtyTable(),
        vfsAllocator: new SharedArrayBuffer(8),
      })
      const area2 = allocateOwnerRequestArea()
      service.handle({
        type: "image",
        key: 11,
        root: 10,
        directory: badRoot.directory,
        slot: badRoot.slot,
        pid: badRoot.pid,
        generation: badRoot.generation,
        contextKey: 1,
        caller: { contextKey: 1, uid: 0, gid: 0, umask: 0o022 },
        lane: area2.lane,
        body: area2.body,
        ttyTransfers: [999_999],
      })
      expect(readOutcome(workerProcessState(badRoot).signals.outcome)?.kind).toBe("start-failed")
      service.handle({ type: "release-root", key: 10 })
    } finally {
      service.handle({ type: "retire-image", key: 2 })
      service.handle({ type: "release-root", key: 1 })
      service.stop()
    }
  })

  test("immediate TCSETS, parked TCSETSW, and parked TCSETSF commit cleanly without duplicate SIGINT delivery", () => {
    const { controller, signals } = makeController()
    const c = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const m = controller.openPtmx(c, 0)
    controller.ioctl(c, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const s = controller.openPeerByMaster(c, m.endpointId, 0)

    // Fill output queue completely so echoing ^C stays buffered in masterIngress
    expect(controller.write(c, s.endpointId, new Uint8Array(65_536).fill(0x58), true)).toEqual({
      kind: "done",
      result: 65_536,
    })
    expect(controller.write(c, m.endpointId, new Uint8Array([0x03]), true)).toEqual({
      kind: "done",
      result: 1,
    })
    expect(signals).toEqual([])

    // Immediate TCSETS disables ECHO -> ^C commits inside setTermios and delivers SIGINT ONCE (not twice)
    const noEcho = createDefaultTermios()
    noEcho.lflag &= ~TermiosLFlag.ECHO
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(noEcho, tb)
    expect(controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb)).toEqual({
      kind: "done",
      result: 0,
    })
    expect(signals).toEqual([{ kind: "group", sid: 100, pgid: 100, signal: Signal.SIGINT }])

    // Parked TCSETSW drains pending output and delivers SIGINT once total across drain + commit
    signals.length = 0
    const withEcho = createDefaultTermios()
    encodeTermios(withEcho, tb)
    expect(controller.ioctl(c, s.endpointId, TtyIoctl.TCSETS, 0, tb)).toEqual({
      kind: "done",
      result: 0,
    })
    expect(controller.write(c, m.endpointId, new Uint8Array([0x03]), true)).toEqual({
      kind: "done",
      result: 1,
    })
    const drainPark = makeParkHarness()
    encodeTermios(noEcho, tb)
    expect(controller.ioctl(c, s.endpointId, TtyIoctl.TCSETSW, 0, tb, drainPark.park)).toEqual({
      kind: "parked",
    })
    controller.read(c, m.endpointId, 65_536, true)
    controller.read(c, m.endpointId, 16, true)
    expect(drainPark.completed).toEqual({ result: 0, payload: undefined })
    expect(signals).toEqual([{ kind: "group", sid: 100, pgid: 100, signal: Signal.SIGINT }])

    // Parked TCSETSF drains pending output and discards unread canonical input on commit
    signals.length = 0
    expect(controller.write(c, m.endpointId, enc.encode("stale-line\n"), true)).toEqual({
      kind: "done",
      result: 11,
    })
    expect(controller.write(c, s.endpointId, enc.encode("pending-out"), true)).toEqual({
      kind: "done",
      result: 11,
    })
    const flushPark = makeParkHarness()
    encodeTermios(withEcho, tb)
    expect(controller.ioctl(c, s.endpointId, TtyIoctl.TCSETSF, 0, tb, flushPark.park)).toEqual({
      kind: "parked",
    })
    controller.read(c, m.endpointId, 64, true)
    expect(flushPark.completed).toEqual({ result: 0, payload: undefined })
    expect(signals).toEqual([])
    // Unread canonical line was discarded by TCSETSF
    expect(controller.read(c, s.endpointId, 32, true)).toEqual({ kind: "done", result: -EAGAIN })
    controller.dispose()
  })

  test("flushed first byte resets stale VMIN>0/VTIME>0 inter-byte timer so next lone byte does not complete immediately", () => {
    const { controller, timers, fireNextTimer } = makeController()
    const c = makeCaller()
    const { m, s } = openRawPair(controller, c, 4, 2)

    const p = makeParkHarness()
    expect(controller.read(c, s.endpointId, 16, false, p.park)).toEqual({ kind: "parked" })
    // Send 1 byte -> arms inter-byte timer
    controller.write(c, m.endpointId, enc.encode("a"), true)
    expect(timers.size).toBe(1)

    // Flush input -> cancels stale inter-byte timer!
    controller.ioctl(c, s.endpointId, TtyIoctl.TCFLSH, TtyFlushSelector.TCIFLUSH, new Uint8Array(0))
    expect(timers.size).toBe(0)
    expect(p.completed).toBeUndefined()

    // Send 1 fresh lone byte -> must stay parked and start a fresh timer (not return immediately!)
    controller.write(c, m.endpointId, enc.encode("b"), true)
    expect(p.completed).toBeUndefined()
    expect(timers.size).toBe(1)

    // TCIOFLUSH also cancels the stale inter-byte timer!
    controller.ioctl(
      c,
      s.endpointId,
      TtyIoctl.TCFLSH,
      TtyFlushSelector.TCIOFLUSH,
      new Uint8Array(0),
    )
    expect(timers.size).toBe(0)
    expect(p.completed).toBeUndefined()

    // Fresh byte after TCIOFLUSH starts a fresh timer and completes only when that timer fires
    controller.write(c, m.endpointId, enc.encode("c"), true)
    expect(p.completed).toBeUndefined()
    expect(timers.size).toBe(1)
    expect(fireNextTimer()).toBe(true)
    expect(p.completed?.result).toBe(1)
    expect(dec.decode(p.completed?.payload)).toBe("c")
    controller.dispose()
  })

  test("foreign-session inherited master cannot mutate attached terminal attributes, while unattached setup and TIOCSPTLCK still work", () => {
    const { controller } = makeController()
    const leader = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const foreign = makeCaller({ imageKey: 2, pid: 200, logicalPid: 200, pgid: 200, sid: 200 })

    const m = controller.openPtmx(leader, 0)
    controller.ioctl(leader, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    // Attach to session 100
    controller.openPeerByMaster(leader, m.endpointId, 0)

    // Transfer master to foreign session 200
    const tr = controller.retainTransfer(leader.imageKey, m.endpointId)
    const fm = controller.adoptTransfer(foreign.imageKey, tr.transferId)

    // Master-only lock ioctl still succeeds
    expect(
      controller.ioctl(foreign, fm.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0)),
    ).toEqual({ kind: "done", result: 0 })

    // Attached-terminal attribute mutations through foreign master fail EPERM!
    const tb = new Uint8Array(TERMIOS_BYTES)
    encodeTermios(createDefaultTermios(), tb)
    const ws = new Uint8Array(8)
    encodeWinsize({ rows: 40, cols: 120, xpixel: 0, ypixel: 0 }, ws)
    for (const op of [
      () => controller.ioctl(foreign, fm.endpointId, TtyIoctl.TCSETS, 0, tb),
      () => controller.ioctl(foreign, fm.endpointId, TtyIoctl.TIOCSWINSZ, 0, ws),
      () =>
        controller.ioctl(
          foreign,
          fm.endpointId,
          TtyIoctl.TCFLSH,
          TtyFlushSelector.TCIFLUSH,
          new Uint8Array(0),
        ),
      () => controller.ioctl(foreign, fm.endpointId, TtyIoctl.TCSBRK, 0, new Uint8Array(0)),
      () => controller.ioctl(foreign, fm.endpointId, TtyIoctl.TCXONC, 0, new Uint8Array(0)),
    ]) {
      try {
        op()
        throw new Error("expected EPERM")
      } catch (e) {
        expect((e as ProcessError).errno).toBe(EPERM)
      }
    }
    // Parked master TCSETSW drain rechecks session on resume: if caller moves to a foreign session, it fails EPERM!
    let dynamicSid = 100
    const dynCtrl = new TtyController(allocateTtyTable(), {
      signalGroup() {},
      signalSessionLeader() {},
      hasLiveGroupInSession: () => true,
      isSigttouIgnoredOrBlocked: () => false,
      resolveCaller: (imageKey) =>
        imageKey === 1
          ? makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: dynamicSid })
          : undefined,
    })
    const dm = dynCtrl.openPtmx(leader, 0)
    dynCtrl.ioctl(leader, dm.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const ds = dynCtrl.openPeerByMaster(leader, dm.endpointId, 0)
    expect(dynCtrl.write(leader, ds.endpointId, enc.encode("pending"), true)).toEqual({
      kind: "done",
      result: 7,
    })
    const drainPark = makeParkHarness()
    expect(dynCtrl.ioctl(leader, dm.endpointId, TtyIoctl.TCSETSW, 0, tb, drainPark.park)).toEqual({
      kind: "parked",
    })
    dynamicSid = 200 // moved to foreign session before drain completes!
    dynCtrl.read(leader, dm.endpointId, 64, true)
    expect(drainPark.completed).toEqual({ result: -EPERM, payload: undefined })
    dynCtrl.dispose()
    controller.dispose()
  })

  test("failed descriptor install on tty_open_peer and TIOCGPTPEER never acquires ctty or leaks holds, and worker death before install reclaims holds", () => {
    const { tableBuf, controller } = makeController()
    const c = makeCaller({ imageKey: 1, pid: 100, logicalPid: 100, pgid: 100, sid: 100 })
    const { abi, descriptors } = createDirectAbi(controller, tableBuf, c)
    expect(abi.imports.tty_openpt!(0, 1024)).toBe(0)
    const masterFd = 0
    const view = new DataView(descriptors.get(masterFd) ? new ArrayBuffer(8) : new ArrayBuffer(8))
    void view
    const master = descriptors.get(masterFd)!.resource as TtyEndpoint
    expect(master.ioctl(TtyIoctl.TIOCSPTLCK, 0).result).toBe(0)

    // Inject failure into descriptors.add -> BOTH tty_open_peer and TIOCGPTPEER must fail without acquiring ctty!
    const origAdd = descriptors.add.bind(descriptors)
    descriptors.add = () => {
      throw new ProcessError(48, "injected ENOMEM")
    }
    // A slave hold released on failure leaves the master hung up; a leaked one would not.
    expect(abi.imports.tty_open_peer!(masterFd, 0, 1028)).toBe(-48)
    expect(controller.controllingSlotOf(c.logicalPid)).toBeUndefined()
    expect(master.readiness().hangup).toBe(true)
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCGPTPEER, 0)).toBe(-48)
    expect(controller.controllingSlotOf(c.logicalPid)).toBeUndefined()
    expect(master.readiness().hangup).toBe(true)
    descriptors.add = origAdd

    // Death between peer open commit and descriptor install reclaims slave hold on retireImage (no ctty acquired)!
    const c2 = makeCaller({ imageKey: 2, pid: 200, logicalPid: 200, pgid: 200, sid: 200 })
    const m2 = controller.openPtmx(c2, 0)
    controller.ioctl(c2, m2.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
    const c3 = makeCaller({ imageKey: 3, pid: 300, logicalPid: 300, pgid: 300, sid: 300 })
    const tr = controller.retainTransfer(c2.imageKey, m2.endpointId)
    const m2InC3 = controller.adoptTransfer(c3.imageKey, tr.transferId)
    controller.openPeerByMaster(c3, m2InC3.endpointId, TtyOpenFlag.NOCTTY)
    // Slave is open now -> master is not hung up; c3 dies before installing descriptor or calling TIOCSCTTY
    expect(new TtyTableView(tableBuf).readSlot(m2.slot).master.hangup).toBe(false)
    controller.retireImage(c3.imageKey)
    expect(controller.controllingSlotOf(c3.logicalPid)).toBeUndefined()
    expect(new TtyTableView(tableBuf).readSlot(m2.slot).master.hangup).toBe(true)
    controller.retireImage(c2.imageKey)
    expect(controller.liveCount).toBe(1)
    expect(new TtyTableView(tableBuf).readSlot(m2.slot).live).toBe(false)
    descriptors.dispose()
    controller.dispose()
  })

  test("VfsKernelWorkerHost binds /dev/pts per root independently of parent exit and isolates two colliding roots", async () => {
    const host = new VfsKernelWorkerHost()
    try {
      await host.handleRequest({
        id: 1,
        type: "init",
        config: {
          mounts: [
            { at: "/", type: "tmpfs", createMountPoint: false },
            { at: "/dev", type: "devfs", createMountPoint: true },
          ],
        },
      })
      const tableA = allocateTtyTable()
      const tableB = allocateTtyTable()
      const ctrlA = new TtyController(tableA)
      const ctrlB = new TtyController(tableB)
      ctrlA.openPtmx(makeCaller({ imageKey: 1, uid: 1111, gid: 1111 }), 0)
      ctrlB.openPtmx(makeCaller({ imageKey: 2, uid: 2222, gid: 2222 }), 0)

      // Register Root A (pid 10), spawn intermediate parent (pid 11) -> grandchild (pid 12)
      await host.handleRequest({ id: 2, type: "setTtyTable", context: 10, buffer: tableA })
      await host.handleRequest({ id: 3, type: "initProcessCwd", context: 10, cwd: "/" })
      const epoch = 1
      const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
      Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, epoch)
      const laneId = 500
      const attached = await host.handleRequest({ id: 4, type: "attachAuthorityLane", laneId, sab })
      expect(attached.response.ok).toBe(true)
      const authority = new LaneKernel(sab, epoch)
      await authority.spawnFds(10, 11, [], { taskPid: 11 })
      await authority.spawnFds(11, 12, [], { taskPid: 12 })

      // Register Root B (pid 20) with colliding slot 0 / generation 1 (uid 2222)
      await host.handleRequest({ id: 6, type: "setTtyTable", context: 20, buffer: tableB })
      await host.handleRequest({ id: 7, type: "initProcessCwd", context: 20, cwd: "/" })

      // Exit intermediate parent (pid 11) in Root A!
      await host.handleRequest({ id: 8, type: "exitProcess", context: 11 })

      const engine = (
        host as unknown as {
          engine: {
            statPath(
              p: Uint8Array,
              o: { caller: { contextKey: number; uid: number; gid: number; umask: number } },
            ): Promise<{ kind: string; uid: number; gid: number; ino: bigint }>
          }
        }
      ).engine
      const pts0 = enc.encode("/dev/pts/0")

      // Grandchild (pid 12) STILL resolves Root A's /dev/pts/0 (uid 1111) after parent 11 exited!
      const stA = await engine.statPath(pts0, {
        caller: { contextKey: 12, uid: 1111, gid: 1111, umask: 0o022 },
      })
      expect(stA.kind).toBe("device")
      expect(stA.uid).toBe(1111)
      expect(stA.gid).toBe(1111)

      // Root B (pid 20) resolves Root B's /dev/pts/0 (uid 2222)!
      const stB = await engine.statPath(pts0, {
        caller: { contextKey: 20, uid: 2222, gid: 2222, umask: 0o022 },
      })
      expect(stB.kind).toBe("device")
      expect(stB.uid).toBe(2222)
      expect(stB.gid).toBe(2222)

      // Unbound foreign pid (99) NEVER sees Root A or Root B's /dev/pts/0 (even if only 1 table exists)!
      await host.handleRequest({ id: 9, type: "setTtyTable", context: 20, buffer: null })
      await expect(
        engine.statPath(pts0, { caller: { contextKey: 99, uid: 0, gid: 0, umask: 0o022 } }),
      ).rejects.toThrow(VfsErrnoError)

      ctrlA.dispose()
      ctrlB.dispose()
    } finally {
      await host.dispose()
    }
  })

  test("VfsKernelWorkerHost binds /dev/pts before stageContext actions, handles context-key parents, and cleans up on key retire, fork exit, fence, and staging failure", async () => {
    const host = new VfsKernelWorkerHost()
    const tableBuf = allocateTtyTable()
    const ctrl = new TtyController(tableBuf)
    ctrl.openPtmx(makeCaller({ imageKey: 1, uid: 1111, gid: 1111 }), 0)

    type HostInternals = {
      engine: {
        statPath(
          p: Uint8Array,
          o: { caller: { contextKey: number; uid: number; gid: number; umask: number } },
        ): Promise<{ kind: string; uid: number; gid: number }>
      }
      processTable: {
        getProcess(pid: number): { readonly contextKey: bigint } | undefined
      }
      supervisor: { readonly ownerEpoch: number }
      ttyTables: Map<number, unknown>
    }

    const internals = host as unknown as HostInternals
    const pts0 = enc.encode("/dev/pts/0")
    const statPts0 = (pid: number) =>
      internals.engine.statPath(pts0, {
        caller: { contextKey: pid, uid: 1111, gid: 1111, umask: 0o022 },
      })

    let authKernel: LaneKernel | undefined
    let nextId = 1
    try {
      await host.handleRequest({
        id: nextId++,
        type: "init",
        config: {
          mounts: [
            { at: "/", type: "tmpfs", createMountPoint: false },
            { at: "/dev", type: "devfs", createMountPoint: true },
          ],
        },
      })
      await host.handleRequest({
        id: nextId++,
        type: "setTtyTable",
        context: 10,
        buffer: tableBuf,
      })
      await host.handleRequest({
        id: nextId++,
        type: "initProcessCwd",
        context: 10,
        cwd: "/",
        caller: { contextKey: 10, uid: 1111, gid: 1111, umask: 0o022 },
      })
      const rootContextKey = internals.processTable.getProcess(10)!.contextKey

      // Attach a real authority lane
      const authLaneId = 500
      const authSab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
      Atomics.store(new Int32Array(authSab), WORD_OWNER_EPOCH, internals.supervisor.ownerEpoch)
      await host.handleRequest({
        id: nextId++,
        type: "attachAuthorityLane",
        laneId: authLaneId,
        sab: authSab,
      })
      authKernel = new LaneKernel(authSab, internals.supervisor.ownerEpoch)

      // 1. Pre-action binding & rollback on failed stageContext:
      // Opening /dev/pts/0 with directory: true in a stage action must hit ENOTDIR (NOT ENOENT -> proves /dev/pts was ALREADY bound during staging!),
      // and the failed staging must immediately roll back ttyTables!
      let stageErr: unknown
      try {
        await authKernel.stageContext({
          parentContext: 10,
          childContext: 11,
          actions: [
            {
              kind: "open",
              targetFd: 4,
              path: "/dev/pts/0",
              options: { access: "read", directory: true },
              cloexec: false,
              nonBlock: false,
            },
          ],
        })
      } catch (err) {
        stageErr = err
      }
      expect(stageErr).toBeDefined()
      expect((stageErr as { errno?: number }).errno).toBe(ENOTDIR)
      expect(internals.ttyTables.has(11)).toBe(false)
      await expect(statPts0(11)).rejects.toThrow(VfsErrnoError)

      // 2. stageContext with parentContextKey over authority lane binds child immediately,
      // and retireContext({ contextKey }) cleans up ttyTables + namespace (including idempotent repeat)!
      const stagedByKey = await authKernel.stageContext({
        parentContextKey: rootContextKey,
        childContext: 12,
      })
      expect(internals.ttyTables.has(12)).toBe(true)
      expect((await statPts0(12)).uid).toBe(1111)

      await authKernel.retireContext({ contextKey: stagedByKey.childContextKey })
      expect(internals.ttyTables.has(12)).toBe(false)
      await expect(statPts0(12)).rejects.toThrow(VfsErrnoError)
      // Late / idempotent retireContextByKey stays clean
      await authKernel.retireContext({ contextKey: stagedByKey.childContextKey })
      expect(internals.ttyTables.has(12)).toBe(false)

      // 3. stageContext with parentPid over authority lane + retireContext by contextKey
      const pidStaged = await authKernel.stageContext({
        parentContext: 10,
        childContext: 13,
      })
      expect(internals.ttyTables.has(13)).toBe(true)
      expect((await statPts0(13)).uid).toBe(1111)
      await authKernel.retireContext({ contextKey: pidStaged.childContextKey })
      expect(internals.ttyTables.has(13)).toBe(false)
      await expect(statPts0(13)).rejects.toThrow(VfsErrnoError)

      // 4. Real fork child over authority lane: inherits /dev/pts, stages successor by fork child contextKey,
      // and cleans up on forkExitChild("exec-commit"), forkExitChild("exit"), and fenceSpawnLane!
      const guestLaneId = 600
      const guestSab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
      Atomics.store(new Int32Array(guestSab), WORD_OWNER_EPOCH, internals.supervisor.ownerEpoch)
      const ch = new MessageChannel()
      await host.handleRequest({
        id: nextId++,
        type: "attachLane",
        laneId: guestLaneId,
        sab: guestSab,
        doorbellPort: ch.port1,
        context: 10,
        caller: { contextKey: 10, uid: 1111, gid: 1111, umask: 0o022 },
        generation: 1,
      })
      ch.port2.close()

      // 4a. forkEnterChild -> stageContext(parentContextKey = forkChildKey) -> forkExitChild("exec-commit")
      const forkKeyA = await authKernel.forkEnterChild(guestLaneId, 14, 14)
      expect(internals.ttyTables.has(14)).toBe(true)
      expect((await statPts0(14)).uid).toBe(1111)

      const forkStaged = await authKernel.stageContext({
        parentContextKey: forkKeyA,
        childContext: 15,
        sameTask: true,
      })
      expect(internals.ttyTables.has(15)).toBe(true)
      expect((await statPts0(15)).uid).toBe(1111)

      await authKernel.forkExitChild(guestLaneId, forkKeyA, "exec-commit")
      expect(internals.ttyTables.has(14)).toBe(false)
      await expect(statPts0(14)).rejects.toThrow(VfsErrnoError)
      // Idempotent second forkExitChild stays clean
      await authKernel.forkExitChild(guestLaneId, forkKeyA, "exec-commit")
      expect(internals.ttyTables.has(14)).toBe(false)
      // Retire the staged successor by key too
      await authKernel.retireContext({ contextKey: forkStaged.childContextKey })
      expect(internals.ttyTables.has(15)).toBe(false)

      // 4b. forkEnterChild -> forkExitChild("exit")
      const forkKeyB = await authKernel.forkEnterChild(guestLaneId, 16, 16)
      expect(internals.ttyTables.has(16)).toBe(true)
      await authKernel.forkExitChild(guestLaneId, forkKeyB, "exit")
      expect(internals.ttyTables.has(16)).toBe(false)
      await expect(statPts0(16)).rejects.toThrow(VfsErrnoError)

      // 4c. forkEnterChild + staged pending record swept by fenceSpawnLane(authLaneId)
      await authKernel.forkEnterChild(guestLaneId, 17, 17)
      await authKernel.stageContext({ parentContext: 10, childContext: 18 })
      expect(internals.ttyTables.has(17)).toBe(true)
      expect(internals.ttyTables.has(18)).toBe(true)
      await host.handleRequest({ id: nextId++, type: "fenceSpawnLane", laneId: authLaneId })
      expect(internals.ttyTables.has(17)).toBe(false)
      expect(internals.ttyTables.has(18)).toBe(false)
      await expect(statPts0(17)).rejects.toThrow(VfsErrnoError)
      await expect(statPts0(18)).rejects.toThrow(VfsErrnoError)

      // 5. Speculative context discard (failed initProcessCwd AND rollbackProcessCwd) retires ttyTables
      // so reusing the same PID without registering a table never exposes the discarded root's /dev/pts!
      await host.handleRequest({
        id: nextId++,
        type: "setTtyTable",
        context: 40,
        buffer: tableBuf,
      })
      const failedInit = await host.handleRequest({
        id: nextId++,
        type: "initProcessCwd",
        context: 40,
        cwd: "/missing",
      })
      expect(failedInit.response.ok).toBe(false)
      expect(internals.ttyTables.has(40)).toBe(false)
      await host.handleRequest({ id: nextId++, type: "initProcessCwd", context: 40, cwd: "/" })
      await expect(statPts0(40)).rejects.toThrow(VfsErrnoError)
      await host.handleRequest({ id: nextId++, type: "exitProcess", context: 40 })

      // Transaction rollback via rollbackProcessCwd also clears ttyTables across PID reuse
      await host.handleRequest({
        id: nextId++,
        type: "setTtyTable",
        context: 41,
        buffer: tableBuf,
      })
      const txResp = (await host.handleRequest({
        id: nextId++,
        type: "initProcessCwd",
        context: 41,
        cwd: "/",
      })) as { response: { ok: true; result: number } }
      await host.handleRequest({
        id: nextId++,
        type: "rollbackProcessCwd",
        txId: txResp.response.result,
      })
      expect(internals.ttyTables.has(41)).toBe(false)
      await host.handleRequest({ id: nextId++, type: "initProcessCwd", context: 41, cwd: "/" })
      await expect(statPts0(41)).rejects.toThrow(VfsErrnoError)
      await host.handleRequest({ id: nextId++, type: "exitProcess", context: 41 })

      // 6. Late setTtyTable after exitProcess (tombstoned PID) is ignored and never resurrects a binding!
      await host.handleRequest({
        id: nextId++,
        type: "setTtyTable",
        context: 41,
        buffer: tableBuf,
      })
      expect(internals.ttyTables.has(41)).toBe(false)
      await expect(statPts0(41)).rejects.toThrow(VfsErrnoError)
    } finally {
      if (authKernel) await authKernel.stopped()
      ctrl.dispose()
      await host.dispose()
    }
  })

  test("ProcessABI poll mixes TTY, pipe, and socket-stream descriptors coherently", () => {
    const { tableBuf, controller } = makeController()
    const c = makeCaller()
    const { abi, memory, descriptors } = createDirectAbi(controller, tableBuf, c)
    const view = new DataView(memory.buffer)

    expect(abi.imports.tty_openpt!(0, 1024)).toBe(0)
    const masterFd = view.getUint32(1024, true)
    view.setInt32(1032, 0, true)
    expect(abi.imports.tty_ioctl!(masterFd, TtyIoctl.TIOCSPTLCK, 1032)).toBe(0)
    expect(abi.imports.tty_open_peer!(masterFd, 0, 1028)).toBe(0)
    const slaveFd = view.getUint32(1028, true)

    expect(abi.imports.pipe!(1040)).toBe(0)
    const pipeReadFd = view.getUint32(1040, true)
    const pipeWriteFd = view.getUint32(1044, true)

    // Add a socket-kind Stream descriptor with its own shared notification cell
    let socketReady = false
    const socketNotify = new Int32Array(new SharedArrayBuffer(4))
    const socketFd = descriptors.add(
      describeResource({
        kind: "socket",
        notification: socketNotify,
        read: () => 0,
        tryRead: () => (socketReady ? 1 : -EAGAIN),
        write: () => 0,
        tryWrite: () => 0,
        readiness: () => ({
          readable: socketReady,
          writable: true,
          hangup: false,
          nbytes: socketReady ? 1 : 0,
        }),
      }),
      { rightsBase: (1n << 1n) | (1n << 6n) | (1n << 27n), rightsInheriting: 0n },
    )

    const writePollSub = (index: number, fd: number, tag: bigint) => {
      const base = 4096 + index * 16
      view.setUint32(base, 0, true) // kind 0 = readable
      view.setUint32(base + 4, fd, true)
      view.setBigUint64(base + 8, tag, true)
    }
    writePollSub(0, slaveFd, 101n)
    writePollSub(1, pipeReadFd, 202n)
    writePollSub(2, socketFd, 303n)

    // Nothing ready -> count 0
    expect(abi.imports.poll!(4096, 3, 0, 4608)).toBe(0)

    // Socket becomes readable -> only socket fires
    socketReady = true
    Atomics.add(socketNotify, 0, 1)
    expect(abi.imports.poll!(4096, 3, 0, 4608)).toBe(1)
    expect(view.getBigUint64(4608, true)).toBe(303n)

    // Pipe and TTY also become readable -> all 3 fire together!
    const bytes = new Uint8Array(memory.buffer)
    bytes[5000] = 0x70
    expect(abi.imports.write!(pipeWriteFd, 5000, 1)).toBe(1)
    bytes[5001] = 0x04 // ^D EOF on TTY
    expect(abi.imports.write!(masterFd, 5001, 1)).toBe(1)
    expect(abi.imports.poll!(4096, 3, 0, 4608)).toBe(3)

    descriptors.dispose()
    controller.dispose()
  })

  test("openSlaveBySlot enforces POSIX uid/gid/groups/mode permissions and TIOCGPTPEER honors RDONLY/WRONLY rights", () => {
    const { tableBuf, controller } = makeController()
    const owner = makeCaller({
      imageKey: 1,
      pid: 100,
      logicalPid: 100,
      pgid: 100,
      sid: 100,
      uid: 1000,
      gid: 1000,
    })
    const grp = makeCaller({
      imageKey: 2,
      pid: 101,
      logicalPid: 101,
      pgid: 101,
      sid: 101,
      uid: 2000,
      gid: 1000,
    })
    const suppGrp = makeCaller({
      imageKey: 3,
      pid: 102,
      logicalPid: 102,
      pgid: 102,
      sid: 102,
      uid: 2001,
      gid: 2001,
      groups: [1000],
    })
    const other = makeCaller({
      imageKey: 4,
      pid: 103,
      logicalPid: 103,
      pgid: 103,
      sid: 103,
      uid: 3000,
      gid: 3000,
    })
    const root = makeCaller({
      imageKey: 5,
      pid: 104,
      logicalPid: 104,
      pgid: 104,
      sid: 104,
      uid: 0,
      gid: 0,
    })

    const m = controller.openPtmx(owner, 0)
    controller.ioctl(owner, m.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))

    // Owner (0620) can open RDWR; group & supplementary group can open WRONLY only; other denied; root allowed.
    expect(controller.openSlaveBySlot(owner, m.slot, m.generation, TtyOpenFlag.NOCTTY).role).toBe(
      "slave",
    )
    expect(() => controller.openSlaveBySlot(grp, m.slot, m.generation, TtyOpenFlag.NOCTTY)).toThrow(
      ProcessError,
    )
    expect(() =>
      controller.openSlaveBySlot(
        grp,
        m.slot,
        m.generation,
        TtyOpenFlag.NOCTTY | TtyOpenFlag.RDONLY,
      ),
    ).toThrow(ProcessError)
    expect(
      controller.openSlaveBySlot(grp, m.slot, m.generation, TtyOpenFlag.NOCTTY | TtyOpenFlag.WRONLY)
        .role,
    ).toBe("slave")
    expect(
      controller.openSlaveBySlot(
        suppGrp,
        m.slot,
        m.generation,
        TtyOpenFlag.NOCTTY | TtyOpenFlag.WRONLY,
      ).role,
    ).toBe("slave")
    expect(() =>
      controller.openSlaveBySlot(
        other,
        m.slot,
        m.generation,
        TtyOpenFlag.NOCTTY | TtyOpenFlag.WRONLY,
      ),
    ).toThrow(ProcessError)
    expect(controller.openSlaveBySlot(root, m.slot, m.generation, TtyOpenFlag.NOCTTY).role).toBe(
      "slave",
    )

    // ProcessABI TIOCGPTPEER with RDONLY strips WRITE right; WRONLY strips READ right.
    const { abi, memory, descriptors } = createDirectAbi(controller, tableBuf, owner)
    const view = new DataView(memory.buffer)
    expect(abi.imports.tty_openpt!(0, 1024)).toBe(0)
    const mFd = view.getUint32(1024, true)
    view.setInt32(1032, 0, true)
    expect(abi.imports.tty_ioctl!(mFd, TtyIoctl.TIOCSPTLCK, 1032)).toBe(0)

    const roFd = abi.imports.tty_ioctl!(
      mFd,
      TtyIoctl.TIOCGPTPEER,
      TtyOpenFlag.NOCTTY | TtyOpenFlag.RDONLY,
    )
    expect(roFd).toBeGreaterThanOrEqual(0)
    expect(abi.imports.write!(roFd, 2048, 1)).toBe(-ENOTCAPABLE)

    const woFd = abi.imports.tty_ioctl!(
      mFd,
      TtyIoctl.TIOCGPTPEER,
      TtyOpenFlag.NOCTTY | TtyOpenFlag.WRONLY,
    )
    expect(woFd).toBeGreaterThanOrEqual(0)
    expect(abi.imports.read!(woFd, 2048, 1)).toBe(-ENOTCAPABLE)

    descriptors.dispose()
    controller.dispose()
  })

  test("shared devfs mount enforces one mount timestamp across roots, endpoints, and callback tables, and rejects unstamped or foreign tables", async () => {
    // 1. Direct callback-form DevfsDriver: tables attached via attachTtyTable share the mount timestamp
    // across /dev/ptmx, /dev/tty, /dev/pts/N, and TtyEndpoint.stat(); unstamped and foreign tables fail closed.
    const mountBootNs = 1_700_000_000_000_000_000n
    const tableA = allocateTtyTable()
    const tableUnstamped = allocateTtyTable()
    const tableForeign = allocateTtyTable()
    ensureTtyTableBootTime(tableForeign, 1_700_000_060_000_000_000n)

    const viewUnstamped = new TtyTableView(tableUnstamped)
    const viewForeign = new TtyTableView(tableForeign)
    const tablesByPid = new Map<number, TtyTableView>([
      [20, viewUnstamped],
      [30, viewForeign],
    ])
    const devfs = new DevfsDriver({
      bootTimeNs: mountBootNs,
      ttyTable: (caller) => tablesByPid.get(caller.contextKey),
    })
    const viewA = devfs.attachTtyTable(tableA)
    tablesByPid.set(10, viewA)
    expect(viewA.bootTimeNs).toBe(mountBootNs)
    expect(Atomics.load(new Int32Array(tableA), 14)).toBe(2)
    // Re-attaching the same table is a read-only no-op; attaching a foreign-mount table throws without writing.
    expect(devfs.attachTtyTable(tableA).bootTimeNs).toBe(mountBootNs)
    expect(Atomics.load(new Int32Array(tableA), 14)).toBe(2)
    expect(() => devfs.attachTtyTable(tableForeign)).toThrow(RangeError)
    expect(() => new DevfsDriver({ bootTimeNs: mountBootNs, ttyTable: tableForeign })).toThrow(
      RangeError,
    )
    expect(Atomics.load(new Int32Array(tableForeign), 14)).toBe(2)

    const ctrlA = new TtyController(tableA)
    const ctrlUnstamped = new TtyController(tableUnstamped)
    const ctrlForeign = new TtyController(tableForeign)
    try {
      const ttyCaller = makeCaller()
      const masterA = ctrlA.openPtmx(ttyCaller, 0)
      ctrlA.ioctl(ttyCaller, masterA.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
      const masterUnstamped = ctrlUnstamped.openPtmx(ttyCaller, 0)
      ctrlUnstamped.ioctl(
        ttyCaller,
        masterUnstamped.endpointId,
        TtyIoctl.TIOCSPTLCK,
        0,
        new Uint8Array(0),
      )
      const masterForeign = ctrlForeign.openPtmx(ttyCaller, 0)
      ctrlForeign.ioctl(
        ttyCaller,
        masterForeign.endpointId,
        TtyIoctl.TIOCSPTLCK,
        0,
        new Uint8Array(0),
      )

      const callerA = { contextKey: 10, uid: 1000, gid: 1000, umask: 0o022 }
      const callerUnstamped = { contextKey: 20, uid: 1000, gid: 1000, umask: 0o022 }
      const callerForeign = { contextKey: 30, uid: 1000, gid: 1000, umask: 0o022 }
      const callerNone = { contextKey: 40, uid: 1000, gid: 1000, umask: 0o022 }
      for (const ino of [5n, 7n]) {
        const a = await devfs.getattr(callerA, ino)
        const n = await devfs.getattr(callerNone, ino)
        expect(a.mtimeNs).toBe(mountBootNs)
        expect(n.mtimeNs).toBe(mountBootNs)
        expect(a.atimeNs).toBe(n.atimeNs)
        expect(a.ctimeNs).toBe(n.ctimeNs)
      }

      const ptsLookup = await devfs.lookup(callerA, 6n, enc.encode("0"))
      expect(ptsLookup).toBeDefined()
      expect(ptsLookup!.inode.mtimeNs).toBe(mountBootNs)
      const ptsAttr = await devfs.getattr(callerA, ptsLookup!.inode.ino)
      expect(ptsAttr.mtimeNs).toBe(mountBootNs)
      const epDirectA = createOwnerTtyTransport(viewA, () => {
        throw new Error("unused")
      }).wrapEndpoint(
        {
          slot: masterA.slot,
          generation: masterA.generation,
          endpointId: masterA.endpointId,
          role: "master",
        },
        0,
      )
      expect(epDirectA.stat().mtime).toBe(mountBootNs)

      // Unstamped and differently stamped callback tables are rejected with EINVAL on both lookup and getattr.
      for (const badCaller of [callerUnstamped, callerForeign]) {
        await expect(devfs.lookup(badCaller, 6n, enc.encode("0"))).rejects.toMatchObject({
          errno: Errno.EINVAL,
        })
        await expect(devfs.getattr(badCaller, ptsLookup!.inode.ino)).rejects.toMatchObject({
          errno: Errno.EINVAL,
        })
      }
    } finally {
      ctrlForeign.dispose()
      ctrlUnstamped.dispose()
      ctrlA.dispose()
    }

    // 2. VfsKernelWorkerHost stamps unstamped roots to the mount timestamp on setTtyTable and rejects foreign timestamps.
    const host = new VfsKernelWorkerHost()
    let nextId = 1
    try {
      await host.handleRequest({
        id: nextId++,
        type: "init",
        config: {
          mounts: [
            { at: "/", type: "tmpfs" },
            { at: "/dev", type: "devfs", createMountPoint: true },
          ],
        },
      })
      const rootA = allocateTtyTable()
      const rootB = allocateTtyTable()
      await host.handleRequest({ id: nextId++, type: "setTtyTable", context: 101, buffer: rootA })
      await host.handleRequest({ id: nextId++, type: "setTtyTable", context: 202, buffer: rootB })
      await host.handleRequest({ id: nextId++, type: "initProcessCwd", context: 101, cwd: "/" })
      await host.handleRequest({ id: nextId++, type: "initProcessCwd", context: 202, cwd: "/" })

      const foreignReject = await host.handleRequest({
        id: nextId++,
        type: "setTtyTable",
        context: 303,
        buffer: tableForeign,
      })
      expect(foreignReject.response.ok).toBe(false)
      expect(Atomics.load(new Int32Array(tableForeign), 14)).toBe(2)

      const vA = new TtyTableView(rootA)
      const vB = new TtyTableView(rootB)
      expect(vA.bootTimeNs).toBe(vB.bootTimeNs)
      expect(vA.bootTimeNs).toBeGreaterThan(0n)

      const internals = host as unknown as {
        engine: {
          statPath(
            path: Uint8Array,
            opts: { caller: { contextKey: number; uid: number; gid: number; umask: number } },
          ): Promise<{ atimeNs: bigint; mtimeNs: bigint; ctimeNs: bigint }>
        }
      }
      const ptmxStatA = await internals.engine.statPath(enc.encode("/dev/ptmx"), {
        caller: { contextKey: 101, uid: 1000, gid: 1000, umask: 0o022 },
      })
      const ptmxStatB = await internals.engine.statPath(enc.encode("/dev/ptmx"), {
        caller: { contextKey: 202, uid: 1000, gid: 1000, umask: 0o022 },
      })
      const ptmxStatNone = await internals.engine.statPath(enc.encode("/dev/ptmx"), {
        caller: { contextKey: 999, uid: 1000, gid: 1000, umask: 0o022 },
      })
      expect(ptmxStatA.mtimeNs).toBe(vA.bootTimeNs)
      expect(ptmxStatB.mtimeNs).toBe(vB.bootTimeNs)
      expect(ptmxStatNone.mtimeNs).toBe(vA.bootTimeNs)

      // Wrapped endpoints (including inherited child wrapping the same root TtyTable) report the exact mount timestamp.
      const epA = createOwnerTtyTransport(vA, () => {
        throw new Error("unused")
      }).wrapEndpoint({ slot: 0, generation: 1, endpointId: 1, role: "slave", viaCtty: true }, 0)
      const epB = createOwnerTtyTransport(vB, () => {
        throw new Error("unused")
      }).wrapEndpoint({ slot: 0, generation: 1, endpointId: 2, role: "master" }, 0)
      expect(epA.stat().mtime).toBe(ptmxStatA.mtimeNs)
      expect(epB.stat().mtime).toBe(ptmxStatB.mtimeNs)

      // 3. Deterministic interleaving: TtyController / TtyTableWriter never overwrites or races the devfs-owned bootTimeNs.
      const zeroRoot = allocateTtyTable()
      const viewZero = new TtyTableView(zeroRoot)
      expect(viewZero.bootTimeNs).toBe(0n)
      // Owner initializes TtyController BEFORE devfs stamps the mount timestamp.
      const ctrlBefore = new TtyController(zeroRoot)
      expect(viewZero.bootTimeNs).toBe(0n)
      const stampedNs = 0x18e2_3456_789a_bc00n
      ensureTtyTableBootTime(zeroRoot, stampedNs)
      expect(viewZero.bootTimeNs).toBe(stampedNs)
      // Owner publishes slot 0 updates AND creates another TtyController AFTER devfs stamped it -> timestamp stays intact!
      const owner = makeCaller()
      const master = ctrlBefore.openPtmx(owner, 0)
      expect(master.slot).toBe(0)
      expect(viewZero.bootTimeNs).toBe(stampedNs)
      const ctrlAfter = new TtyController(zeroRoot)
      expect(viewZero.bootTimeNs).toBe(stampedNs)
      ctrlAfter.dispose()
      ctrlBefore.dispose()
    } finally {
      await host.dispose()
    }
  })

  test("root registration stamps TTY boot time synchronously before owner or guest sees the table, even while VFS setTtyTable is held", async () => {
    const KernelWorker = kernelWorkerClass()
    let fakeFsWorker: InstanceType<typeof KernelWorker> | undefined
    let releaseSetTtyTable!: () => void
    const setTtyTableGate = new Promise<void>((resolve) => {
      releaseSetTtyTable = resolve
    })
    const heldSetTtyPids: number[] = []
    let markSetTtySeen!: () => void
    const firstSetTtySeen = new Promise<void>((resolve) => {
      markSetTtySeen = resolve
    })
    let markRootSetTtyDone!: () => void
    const rootSetTtyDone = new Promise<void>((resolve) => {
      markRootSetTtyDone = resolve
    })

    const ownerHelper = inProcessOwner()
    let ownerSeenBootNs: bigint | undefined
    let ownerSeenSeq: number | undefined
    let rootPidForDone: number | undefined

    const recordRootPost = (msg: unknown): void => {
      if (!msg || typeof msg !== "object") return
      if ((msg as { type?: string }).type !== "root") return
      const buf = (msg as { ttyTable?: SharedArrayBuffer }).ttyTable
      if (!buf) return
      ownerSeenBootNs = new TtyTableView(buf).bootTimeNs
      ownerSeenSeq = Atomics.load(new Int32Array(buf), 14)
    }

    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: {
        fs: () => {
          fakeFsWorker = new KernelWorker()
          const kernel = fakeFsWorker.kernel
          const origHandle = kernel.handleRequest.bind(kernel)
          kernel.handleRequest = async (req, deliver) => {
            if (req.type !== "setTtyTable") return origHandle(req, deliver)
            heldSetTtyPids.push(req.context)
            if (heldSetTtyPids.length === 1) markSetTtySeen()
            await setTtyTableGate
            const res = await origHandle(req, deliver)
            if (req.context === rootPidForDone) markRootSetTtyDone()
            return res
          }
          return fakeFsWorker as unknown as Worker
        },
        processOwner: () => {
          const worker = ownerHelper.source()
          const origPost = worker.postMessage.bind(worker)
          worker.postMessage = ((msg: unknown, transfer?: StructuredSerializeOptions) => {
            recordRootPost(msg)
            origPost(msg, transfer as Transferable[])
          }) as Worker["postMessage"]
          return worker
        },
      },
    })

    const controllerToDispose: TtyController[] = []
    try {
      await runtime.filesystem.ready()
      const service = await runtime.processes()
      const rootIdentity = runtime.filesystem.createIdentity()
      rootPidForDone = rootIdentity.contextKey
      const transport = createWorkerProcessTransport({
        pid: runtime.identities.pid(),
        job: runtime.identities.job(),
        identity: runtime.identities.buffer,
        cwd: "/",
      })
      transport.data = { filesystem: rootIdentity }
      await service.adoptRuntimeRoot(transport, { memory: [] })
      await firstSetTtySeen
      // Starting the owner channel flushes `{ type: "root", ttyTable }` to the process-owner worker
      // while the VFS worker's `setTtyTable` request is still blocked on `setTtyTableGate`.
      service.processOwner(transport.pid)

      const tableBuf = (
        transport.data as { readonly ttyTable: { readonly buffer: SharedArrayBuffer } }
      ).ttyTable.buffer
      const tableWords = new Int32Array(tableBuf)
      const tableView = new TtyTableView(tableBuf)

      // Process owner already observed the final devfs mount timestamp on `{ type: "root" }`
      // while the VFS worker's `setTtyTable` request is still blocked on `setTtyTableGate`.
      expect(ownerSeenBootNs).toBeDefined()
      expect(ownerSeenBootNs!).toBeGreaterThan(0n)
      expect(ownerSeenSeq).toBe(2)
      expect(tableView.bootTimeNs).toBe(ownerSeenBootNs!)
      expect(heldSetTtyPids).toContain(rootIdentity.contextKey)

      const internals = fakeFsWorker!.kernel as unknown as {
        engine: {
          statPath(
            path: Uint8Array,
            opts: { caller: { contextKey: number; uid: number; gid: number; umask: number } },
          ): Promise<{ atimeNs: bigint; mtimeNs: bigint; ctimeNs: bigint; rdev?: bigint }>
        }
      }
      const caller = { contextKey: rootIdentity.contextKey, uid: 1000, gid: 1000, umask: 0o022 }
      const ptmxStat = await internals.engine.statPath(enc.encode("/dev/ptmx"), { caller })
      const ttyStat = await internals.engine.statPath(enc.encode("/dev/tty"), { caller })
      expect(ptmxStat.mtimeNs).toBe(tableView.bootTimeNs)
      expect(ttyStat.mtimeNs).toBe(tableView.bootTimeNs)

      // Drive PTY opens and endpoint stats BEFORE the VFS worker processes `setTtyTable`:
      // master, peer-opened slave, and inherited /dev/tty endpoints all report the mount timestamp.
      const ctrl = new TtyController(tableBuf)
      controllerToDispose.push(ctrl)
      const ttyCaller = makeCaller({ pid: rootIdentity.contextKey, sid: rootIdentity.contextKey })
      const master = ctrl.openPtmx(ttyCaller, 0)
      ctrl.ioctl(ttyCaller, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
      const slave = ctrl.openPeerByMaster(ttyCaller, master.endpointId, 0)
      const endpointTransport = createOwnerTtyTransport(tableView, () => {
        throw new Error("unused")
      })
      const masterEp = endpointTransport.wrapEndpoint(
        {
          slot: master.slot,
          generation: master.generation,
          endpointId: master.endpointId,
          role: "master",
        },
        0,
      )
      const slaveEp = endpointTransport.wrapEndpoint(
        {
          slot: slave.slot,
          generation: slave.generation,
          endpointId: slave.endpointId,
          role: "slave",
        },
        0,
      )
      const inheritedCttyEp = endpointTransport.wrapEndpoint(
        {
          slot: slave.slot,
          generation: slave.generation,
          endpointId: slave.endpointId,
          role: "slave",
          viaCtty: true,
        },
        0,
      )

      for (const ep of [masterEp, slaveEp, inheritedCttyEp]) {
        const st = ep.stat()
        expect(st.atime).toBe(ptmxStat.mtimeNs)
        expect(st.mtime).toBe(ptmxStat.mtimeNs)
        expect(st.ctime).toBe(ptmxStat.mtimeNs)
      }

      // Release VFS `setTtyTable` and wait for it to finish; VFS skips rewriting because the timestamp matches.
      releaseSetTtyTable()
      await rootSetTtyDone
      expect(Atomics.load(tableWords, 14)).toBe(2)
      expect(tableView.bootTimeNs).toBe(ptmxStat.mtimeNs)

      const ptsStat = await internals.engine.statPath(enc.encode(`/dev/pts/${master.slot}`), {
        caller,
      })
      expect(ptsStat.mtimeNs).toBe(ptmxStat.mtimeNs)
      expect(masterEp.stat().mtime).toBe(ptsStat.mtimeNs)
      expect(slaveEp.stat().mtime).toBe(ptsStat.mtimeNs)
      expect(inheritedCttyEp.stat().mtime).toBe(ptsStat.mtimeNs)
      // Each endpoint reports the device number its devfs node reports, Linux's numbering:
      // ptmx 5:2, /dev/tty 5:0 and /dev/pts/N 136:N, in the dev_t layout libc decodes.
      expect(ptmxStat.rdev).toBe((5n << 8n) | 2n)
      expect(ttyStat.rdev).toBe(5n << 8n)
      expect(ptsStat.rdev).toBe((136n << 8n) | BigInt(master.slot))
      expect(masterEp.stat().rdev).toBe(ptmxStat.rdev)
      expect(slaveEp.stat().rdev).toBe(ptsStat.rdev)
      expect(inheritedCttyEp.stat().rdev).toBe(ttyStat.rdev)

      // Direct SharedFilesystem.setTtyTable stamps synchronously once per buffer even across child PIDs.
      const directFs = new SharedFilesystem({
        storage: "memory",
        worker: () => new KernelWorker() as unknown as Worker,
      })
      try {
        await directFs.ready()
        const sharedBuf = allocateTtyTable()
        const sharedWords = new Int32Array(sharedBuf)
        directFs.setTtyTable(10, sharedBuf)
        const stamped = new TtyTableView(sharedBuf).bootTimeNs
        expect(stamped).toBeGreaterThan(0n)
        expect(Atomics.load(sharedWords, 14)).toBe(2)
        directFs.setTtyTable(11, sharedBuf)
        expect(Atomics.load(sharedWords, 14)).toBe(2)
        expect(new TtyTableView(sharedBuf).bootTimeNs).toBe(stamped)
        const foreignBuf = allocateTtyTable()
        ensureTtyTableBootTime(foreignBuf, stamped + 60_000_000_000n)
        expect(() => directFs.setTtyTable(12, foreignBuf)).toThrow(RangeError)
        expect(Atomics.load(new Int32Array(foreignBuf), 14)).toBe(2)
      } finally {
        await directFs.dispose()
      }
    } finally {
      releaseSetTtyTable()
      for (const ctrl of controllerToDispose) ctrl.dispose()
      await runtime.dispose()
    }
  })
})
