import type { VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  type CanonicalOfd,
  FD_RIGHT_LOCK,
  FD_RIGHT_POLL,
  PollEvent,
  pollDescriptors,
  type FsContextTable,
  type PollTarget,
} from "../kernel/index.js"
import type { SharedCursorBinding } from "../kernel/endpoint-resource.js"
import type { SlotKindValue } from "../kernel/slot-table.js"
import { LockStyle } from "../locks.js"
import type { CallerContext } from "../types.js"
import {
  Dup2Flag,
  EndpointInstallFlag,
  FcntlFdCmd,
  FcntlLockCmd,
  LANE_PAYLOAD_BYTES,
  NarrowGrantFlag,
  OpenFlagBit,
  ReplyFlagBit,
  VfsOpcode,
  type LaneView,
} from "./lane-layout.js"
import { POLL_EVENTS_OFFSET, POLL_RECORD_BYTES } from "./codec.js"
import { decodeCursorId, decodePipeRings } from "./pipe-ring-wire.js"
import type { PipeRing } from "../../core/filesystem.js"
import { SlotKind } from "../../core/slot-kind.js"
import {
  assertDescriptionFits,
  decodeSlotCloses,
  encodePipeSlotDescriptions,
  encodeSlotDescription,
  packGenerationStep,
} from "./slot-description.js"
import { decodePathBytes, writePathBytes } from "../../core/path-bytes.js"
import { OfdResourceKind } from "../kernel/ofd.js"
import type { LaneDescriptors } from "./lane-descriptors.js"
import type { EndpointRelease, PipeRingBinding, TerminalBinding } from "../kernel/endpoint-holds.js"

export interface Phase2OpRequest {
  readonly opcode: number
  readonly flags: number
  readonly arg0: bigint
  readonly arg1: bigint
  readonly arg2: bigint
  readonly payload: Uint8Array
  readonly caller: CallerContext
}

export interface Phase2DispatchHost {
  readonly descriptors?: LaneDescriptors | undefined
  readonly engine: VfsEngine
  readonly processTable: FsContextTable
  canAdmit(): boolean
  finishOk(res: bigint, payloadLen: number, replyFlags?: number, replyEpoch?: number): void
  /**
   * Reply, handing the lane `releases` to perform (`ReplyFlagBit.RELEASE_HERE` when any). The
   * kernel keeps them until the lane's next request, and releases them itself if the lane goes
   * away first.
   */
  finishReleasing(res: bigint, payloadLen: number, releases: readonly EndpointRelease[]): void
  finishError(errno: number, replyFlags?: number, replyEpoch?: number): void
  currentNamespaceEpoch(): number
  getPayloadView(): Uint8Array
  bumpNamespaceEpoch(): void
}

const LOCK_TYPE_BY_CODE = ["unlock", "shared", "exclusive"] as const
const LOCK_WHENCE_BY_CODE = ["set", "current", "end"] as const

/** Dispatch Phase 2 canonical opcodes (`dup2`, `fcntl`, `chdir`/`getcwd`, `umask`, `poll`). */
export async function dispatchPhase2Op(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.DUP2:
      handleDup2(host, context, req)
      return true
    case VfsOpcode.DESCRIBE_SLOT:
      handleDescribeSlot(host, context, req)
      return true
    case VfsOpcode.NARROW_GRANT:
      handleNarrowGrant(host, context, req)
      return true
    case VfsOpcode.INSTALL_ENDPOINT:
      handleInstallEndpoint(host, context, req)
      return true
    case VfsOpcode.INSTALL_PIPE:
      handleInstallPipe(host, context, req)
      return true
    case VfsOpcode.CLOSE_MANY:
      handleCloseMany(host, context, req)
      return true
    case VfsOpcode.RESERVE_FD:
      host.processTable.requireProcess(context).fds.reserveFd(Number(req.arg0))
      host.finishOk(0n, 0)
      return true
    case VfsOpcode.FCNTL_FD:
      handleFcntlFd(host, context, req)
      return true
    case VfsOpcode.FCNTL_LOCK:
      await handleFcntlLock(host, context, req, signal)
      return true
    case VfsOpcode.CHDIR:
      await handleChdir(host, context, req)
      return true
    case VfsOpcode.FCHDIR:
      await handleFchdir(host, context, req)
      return true
    case VfsOpcode.GETCWD:
      await handleGetcwd(host, context)
      return true
    case VfsOpcode.SYSTEM_INFO: {
      const { cpus, release } = host.processTable.systemInfo
      host.finishOk(BigInt(cpus), writePathBytes(release, host.getPayloadView()))
      return true
    }
    case VfsOpcode.UMASK:
      host.finishOk(BigInt(host.processTable.exchangeUmask(context, Number(req.arg0 & 0o777n))), 0)
      return true
    case VfsOpcode.POLL:
      await handlePoll(host, context, req, signal)
      return true
    default:
      return false
  }
}

function handleDup2(host: Phase2DispatchHost, context: number, req: Phase2OpRequest): void {
  const proc = host.processTable.requireProcess(context)
  const oldFd = Number(req.arg0)
  const newFd = Number(req.arg1)
  const expectedSrcIncarnation = Number((req.arg2 >> 32n) & 0xffff_ffffn) || undefined
  let installed = 0
  let length = 0
  // Describing runs inside the scope, so a failure there leaves any decided release to the kernel.
  const release = proc.fds.releasing((req.flags & Dup2Flag.REPLACED_HELD) !== 0, () => {
    installed =
      (req.flags & Dup2Flag.PARK) !== 0
        ? proc.fds.park(oldFd, expectedSrcIncarnation)
        : dup2Into(proc, oldFd, newFd, req, expectedSrcIncarnation)
    // The reply carries the new slot's exact grant, so the guest binds it without a second call.
    length = encodeSlotDescription(proc.fds.describe(installed), host.getPayloadView())
  })
  host.finishReleasing(BigInt(installed), length, release ? [release] : [])
}

function dup2Into(
  proc: ReturnType<Phase2DispatchHost["processTable"]["requireProcess"]>,
  oldFd: number,
  newFd: number,
  req: Phase2OpRequest,
  expectedSrcIncarnation: number | undefined,
): number {
  const isDup3 = (req.flags & Dup2Flag.DUP3) !== 0
  const move = (req.flags & Dup2Flag.MOVE) !== 0
  const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0
  const expectedDestIncarnation = Number(req.arg2 & 0xffff_ffffn) || undefined
  return proc.fds.dup2(oldFd, newFd, {
    cloexec,
    isDup3,
    move,
    ...(expectedSrcIncarnation !== undefined ? { expectedSrcIncarnation } : {}),
    ...(expectedDestIncarnation !== undefined ? { expectedDestIncarnation } : {}),
  })
}

/** A guest-supplied expected slot incarnation; `0` accepts any. */
function expectedSlotIncarnation(value: number | bigint): number | undefined {
  const incarnation = Number(BigInt.asUintN(32, BigInt(value)))
  return incarnation === 0 ? undefined : incarnation
}

function handleDescribeSlot(host: Phase2DispatchHost, context: number, req: Phase2OpRequest): void {
  const proc = host.processTable.requireProcess(context)
  const description = proc.fds.describe(Number(req.arg0), expectedSlotIncarnation(req.arg1))
  const length = encodeSlotDescription(description, host.getPayloadView())
  host.finishOk(BigInt(description.fd), length)
}

function handleNarrowGrant(host: Phase2DispatchHost, context: number, req: Phase2OpRequest): void {
  const proc = host.processTable.requireProcess(context)
  const preopen = req.payload.byteLength > 0 ? decodePathBytes(req.payload) : undefined
  const payload = host.getPayloadView()
  assertDescriptionFits(preopen, payload.byteLength)
  const description = proc.fds.narrowGrant(Number(req.arg0 & 0xffff_ffffn), req.arg1, req.arg2, {
    ...(preopen === undefined ? {} : { preopen }),
    expectedIncarnation: expectedSlotIncarnation(req.arg0 >> 32n),
    kernelRights: (req.flags & NarrowGrantFlag.KERNEL_RIGHTS) !== 0,
  })
  const length = encodeSlotDescription(description, payload)
  host.finishOk(BigInt(description.fd), length)
}

function handleInstallEndpoint(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): void {
  const proc = host.processTable.requireProcess(context)
  const exact = (req.flags & EndpointInstallFlag.EXACT_FD) !== 0
  const target = exact ? Number(BigInt.asUintN(32, req.arg0 >> 32n)) : undefined
  if (req.flags & EndpointInstallFlag.VACANT_ONLY) {
    if (target === undefined) throw new VfsErrnoError(Errno.EINVAL, "Missing endpoint target")
    if (proc.fds.get(target)) throw new VfsErrnoError(Errno.EEXIST, "Descriptor already open")
  }
  const kind = (req.flags & EndpointInstallFlag.KIND_MASK) as SlotKindValue
  const endpointId = Number(BigInt.asUintN(32, req.arg0))
  const fd = proc.fds.installEndpoint(
    {
      kind,
      endpointId,
      secondary: (req.flags & EndpointInstallFlag.SECONDARY) !== 0,
      viaCtty: (req.flags & EndpointInstallFlag.VIA_CTTY) !== 0,
      cloexec: (req.flags & EndpointInstallFlag.CLOEXEC) !== 0,
      grant: { base: BigInt.asUintN(64, req.arg1), inheriting: BigInt.asUintN(64, req.arg2) },
      ...installPayload(kind, endpointId, req.flags, req.payload, context),
    },
    target,
  )
  host.descriptors?.opened(fd)
  host.finishOk(BigInt(fd), encodeSlotDescription(proc.fds.describe(fd), host.getPayloadView()))
}

/**
 * What an `INSTALL_ENDPOINT` hands the kernel: a pipe end's ring, a terminal endpoint's hold
 * (`EndpointInstallFlag.HELD`), or a synthetic file's cursor, bound to the installing `context`,
 * whose lane sent the pipe's notice, keeps the terminal's hold or posted the cursor's cell.
 */
function installPayload(
  kind: SlotKindValue,
  endpointId: number,
  flags: number,
  payload: Uint8Array,
  context: number,
): {
  readonly ring?: PipeRingBinding
  readonly terminal?: TerminalBinding
  readonly cursor?: SharedCursorBinding
} {
  if (kind === SlotKind.TTY) {
    if ((flags & EndpointInstallFlag.HELD) === 0) return {}
    return { terminal: { endpointId, installer: context } }
  }
  if (kind === SlotKind.PIPE) {
    const [ring] = decodePipeRings(payload, 1)
    return { ring: ring && { ring, installer: context } }
  }
  if (kind !== SlotKind.DEVICE) return {}
  const id = decodeCursorId(payload)
  return id === undefined ? {} : { cursor: { id, installer: context } }
}

function handleInstallPipe(host: Phase2DispatchHost, context: number, req: Phase2OpRequest): void {
  const proc = host.processTable.requireProcess(context)
  const [read, write] = decodePipeRings(req.payload, 2)
  const bound = (ring: PipeRing) => ({ ring, installer: context })
  const [readFd, writeFd] = proc.fds.installPipe({
    cloexec: (req.flags & EndpointInstallFlag.CLOEXEC) !== 0,
    readBase: BigInt.asUintN(64, req.arg0),
    writeBase: BigInt.asUintN(64, req.arg1),
    ...(read && write ? { rings: [bound(read), bound(write)] as const } : {}),
  })
  const length = encodePipeSlotDescriptions(
    proc.fds.describe(readFd),
    proc.fds.describe(writeFd),
    host.getPayloadView(),
  )
  host.finishOk(BigInt(readFd) | (BigInt(writeFd) << 32n), length)
}

/**
 * Close each listed slot that still holds its expected incarnation; skip the rest. The reply
 * payload holds one verdict byte per entry: `ReplyFlagBit.RELEASE_HERE` when the lane releases
 * that held entry's ring now.
 */
function handleCloseMany(host: Phase2DispatchHost, context: number, req: Phase2OpRequest): void {
  const proc = host.processTable.requireProcess(context)
  const slots = decodeSlotCloses(req.payload, Number(BigInt.asUintN(32, req.arg0)))
  const verdicts = host.getPayloadView().subarray(0, slots.length)
  verdicts.fill(0)
  let closed = 0
  let failure: unknown
  const releases: EndpointRelease[] = []
  // Each slot closes on its own, as single closes do: one failure never strands the rest.
  for (let index = 0; index < slots.length; index++) {
    const slot = slots[index]!
    try {
      let current = false
      const release = proc.fds.releasing(slot.held === true, () => {
        current = proc.fds.closeIfCurrent(slot.fd, expectedSlotIncarnation(slot.incarnation))
      })
      if (current) closed++
      if (!release) continue
      verdicts[index] = ReplyFlagBit.RELEASE_HERE
      releases.push(release)
    } catch (error) {
      failure ??= error
    }
  }
  if (failure === undefined) {
    host.finishReleasing(BigInt(closed), verdicts.byteLength, releases)
    return
  }
  // The reply carries the first failure's errno and no verdicts, so the kernel releases those.
  for (const release of releases) release.reclaim()
  throw failure
}

function handleFcntlFd(host: Phase2DispatchHost, context: number, req: Phase2OpRequest): void {
  const proc = host.processTable.requireProcess(context)
  const fd = Number(req.arg0)
  const cmd = req.flags
  const expectedIncarnation = req.arg2 !== 0n ? Number(req.arg2) : undefined
  if (cmd === FcntlFdCmd.F_DUPFD || cmd === FcntlFdCmd.F_DUPFD_CLOEXEC) {
    const res = proc.fds.dup(
      fd,
      {
        minFd: Number(req.arg1),
        cloexec: cmd === FcntlFdCmd.F_DUPFD_CLOEXEC,
        ...(expectedIncarnation !== undefined
          ? { expectedSrcIncarnation: expectedIncarnation }
          : {}),
      },
      host.descriptors,
    )
    host.finishOk(BigInt(res), 0)
    return
  }
  if (cmd === FcntlFdCmd.F_GETFD) {
    host.finishOk(BigInt(proc.fds.getFdFlags(fd)), 0)
    return
  }
  if (cmd === FcntlFdCmd.F_SETFD) {
    const step = proc.fds.setFdFlags(fd, Number(req.arg1), expectedIncarnation)
    host.finishOk(packGenerationStep(step), 0)
    return
  }
  if (cmd === FcntlFdCmd.F_GETFL) {
    host.finishOk(BigInt(proc.fds.getStatusFlags(fd, host.descriptors)), 0)
    return
  }
  if (cmd === FcntlFdCmd.F_SETFL) {
    const step = proc.fds.setStatusFlags(
      fd,
      Number(req.arg1),
      expectedIncarnation,
      host.descriptors,
    )
    host.finishOk(packGenerationStep(step), 0)
    return
  }
  throw new VfsErrnoError(Errno.EINVAL, `Unsupported fcntl fd cmd ${cmd}`)
}

async function handleFcntlLock(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(context)
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_LOCK, host.descriptors)
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "fcntl record locks require a VFS file descriptor")
  }
  const cmd = req.flags & 0xff
  const typeCode = (req.flags >>> 8) & 0xff
  const whenceCode = (req.flags >>> 16) & 0x3
  const extraBits = req.flags >>> 18
  const lockType = LOCK_TYPE_BY_CODE[typeCode]
  if (!lockType) throw new VfsErrnoError(Errno.EINVAL, `Invalid fcntl lock type ${typeCode}`)
  const whence = extraBits === 0 ? LOCK_WHENCE_BY_CODE[whenceCode] : undefined
  if (!whence) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid fcntl lock whence ${req.flags >>> 16}`)
  }
  const isPosixCmd =
    cmd === FcntlLockCmd.POSIX_SETLK ||
    cmd === FcntlLockCmd.POSIX_SETLKW ||
    cmd === FcntlLockCmd.POSIX_GETLK
  const isOfdCmd =
    cmd === FcntlLockCmd.OFD_SETLK ||
    cmd === FcntlLockCmd.OFD_SETLKW ||
    cmd === FcntlLockCmd.OFD_GETLK
  if (!isPosixCmd && !isOfdCmd) {
    throw new VfsErrnoError(Errno.EINVAL, `Unsupported fcntl lock cmd ${cmd}`)
  }
  const style: "posix" | "ofd" = isOfdCmd ? LockStyle.OFD : LockStyle.POSIX
  const start = BigInt.asIntN(64, req.arg1)
  const length = BigInt.asIntN(64, req.arg2)
  const file = entry.ofd.resource.file
  const holder = { pid: proc.fds.lockOwnerPid, fdId: entry.slotId }

  if (cmd === FcntlLockCmd.POSIX_GETLK || cmd === FcntlLockCmd.OFD_GETLK) {
    if (lockType === "unlock") throw new VfsErrnoError(Errno.EINVAL, "F_GETLK forbids unlock")
    await handleFcntlGetLock(
      host,
      entry.ofd,
      file,
      { style, type: lockType, whence, start, length },
      holder,
    )
    return
  }

  const wait = cmd === FcntlLockCmd.POSIX_SETLKW || cmd === FcntlLockCmd.OFD_SETLKW
  entry.ofd.pinIo()
  try {
    await file.lock({ style, type: lockType, whence, start, length, wait, signal }, holder)
    host.finishOk(0n, 0)
  } finally {
    await entry.ofd.unpinIo()
  }
}

async function handleFcntlGetLock(
  host: Phase2DispatchHost,
  ofd: CanonicalOfd,
  file: Extract<CanonicalOfd["resource"], { readonly kind: "vfs" }>["file"],
  request: {
    readonly style: "posix" | "ofd"
    readonly type: "shared" | "exclusive"
    readonly whence: "set" | "current" | "end"
    readonly start: bigint
    readonly length: bigint
  },
  holder: { readonly pid: number; readonly fdId: bigint },
): Promise<void> {
  ofd.pinIo()
  try {
    const conflict = await file.getLock(request, holder)
    if (!conflict) {
      host.finishOk(0n, 0)
      return
    }
    const dst = host.getPayloadView()
    const view = new DataView(dst.buffer, dst.byteOffset, 24)
    view.setInt32(0, conflict.type === "exclusive" ? 2 : 1, true)
    view.setInt32(4, conflict.pid, true)
    view.setBigInt64(8, conflict.start, true)
    view.setBigInt64(16, conflict.length, true)
    host.finishOk(1n, 24)
  } finally {
    await ofd.unpinIo()
  }
}

async function handleChdir(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  await host.processTable.chdir(context, req.payload)
  host.bumpNamespaceEpoch()
  host.finishOk(0n, 0)
}

async function handleFchdir(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
): Promise<void> {
  await host.processTable.fchdir(context, Number(req.arg0), host.descriptors)
  host.bumpNamespaceEpoch()
  host.finishOk(0n, 0)
}

async function handleGetcwd(host: Phase2DispatchHost, context: number): Promise<void> {
  const cwd = await host.processTable.getcwd(context)
  if (cwd.byteLength > LANE_PAYLOAD_BYTES) {
    throw new VfsErrnoError(Errno.ERANGE, "cwd exceeds lane payload")
  }
  host.getPayloadView().set(cwd, 0)
  host.finishOk(BigInt(cwd.byteLength), cwd.byteLength)
}

async function handlePoll(
  host: Phase2DispatchHost,
  context: number,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(context)
  const count = Number(req.arg0)
  const timeoutMs = Number(req.arg1)
  if (!Number.isInteger(count) || count < 0 || count * POLL_RECORD_BYTES > req.payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid poll descriptor array")
  }
  const srcView = new DataView(
    req.payload.buffer,
    req.payload.byteOffset,
    count * POLL_RECORD_BYTES,
  )
  const retained: CanonicalOfd[] = []
  const targets: PollTarget[] = []
  try {
    for (let i = 0; i < count; i++) {
      const fd = srcView.getInt32(i * POLL_RECORD_BYTES, true)
      const events = srcView.getInt32(i * POLL_RECORD_BYTES + POLL_EVENTS_OFFSET, true)
      if (fd < 0) continue
      const entry = proc.fds.get(fd, host.descriptors)
      if (!entry || entry.ofd.isClosed || (entry.rights & FD_RIGHT_POLL) === 0n) {
        targets.push({
          fd,
          events,
          readiness: () => PollEvent.POLLNVAL,
          subscribe: () => () => {},
        })
        continue
      }
      entry.ofd.pinIo()
      retained.push(entry.ofd)
      const ofd = entry.ofd
      targets.push({
        fd,
        events,
        readiness: () => ofd.readiness(),
        subscribe: () => () => {},
      })
    }
    const results = await pollDescriptors(targets, {
      ...(timeoutMs >= 0 ? { timeoutMs } : {}),
      signal,
    })
    const dst = host.getPayloadView()
    const replyBytes = results.length * POLL_RECORD_BYTES
    const outView = new DataView(dst.buffer, dst.byteOffset, replyBytes)
    for (let i = 0; i < results.length; i++) {
      outView.setInt32(i * POLL_RECORD_BYTES, results[i]!.fd, true)
      outView.setInt32(i * POLL_RECORD_BYTES + POLL_EVENTS_OFFSET, results[i]!.revents, true)
    }
    host.finishOk(BigInt(results.length), replyBytes)
  } finally {
    for (const ofd of retained) {
      await ofd.unpinIo()
    }
  }
}

export function createPhase2HostAdapter(
  view: LaneView,
  engine: VfsEngine,
  processTable: FsContextTable,
  canAdmit: () => boolean,
  finishOk: (res: bigint, payloadLen: number, replyFlags?: number, replyEpoch?: number) => void,
  finishReleasing: Phase2DispatchHost["finishReleasing"],
  finishError: (errno: number, replyFlags?: number, replyEpoch?: number) => void,
  currentNamespaceEpoch: () => number,
  bumpNamespaceEpoch: () => void,
  descriptors?: LaneDescriptors,
): Phase2DispatchHost {
  return {
    descriptors,
    engine,
    processTable,
    canAdmit,
    finishOk,
    finishReleasing,
    finishError,
    currentNamespaceEpoch,
    getPayloadView: () => view.payload,
    bumpNamespaceEpoch,
  }
}
