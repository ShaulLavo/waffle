import type { PipeRing } from "../../core/filesystem.js"
import type { PipeDirection } from "../../core/slot-kind.js"
import { ProcessError } from "../../core/control/errors.js"
import {
  PipeErrno,
  type PipeEndpoint,
  type PipeReservation,
  type PipeSharedHandle,
} from "../../proc/pipes.js"
import { KERNEL_FIFO_HOLDER_PID } from "../../proc/identity.js"
import { SharedPipe } from "../../proc/pipe/shared-pipe.js"
import type { FifoPipe, FifoReservation } from "../kernel/fifo.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js"
import type { PipeEndRetirement } from "../kernel/endpoint-holds.js"
import {
  ENDPOINT_POLL_NBYTES_SHIFT,
  EndpointIoOp,
  EndpointReadiness,
} from "../transport/lane-layout.js"

/** Where the kernel maps the pipes whose rings it holds: the page that attached them. */
export interface PipeRingSource {
  /**
   * The pipe's shared state, once the root of fs context `installer`, which installed an end of
   * it, attached it; `undefined` once nothing serves it.
   */
  map(pipeId: string, installer: number): Promise<PipeSharedHandle | undefined>
  /** The kernel no longer maps the pipe. */
  unmap(pipeId: string): void
}

interface PipeTargetEnd {
  readonly ring: PipeRing
  readonly direction: PipeDirection
  /**
   * The user of the pipe's mapping the target relays for: a table's hold of the end
   * (`HeldPipeRing.holdId`), or a FIFO's node. A parent and the child it spawned share the end's
   * description but hold it apart, so one's last close never unmaps the other's.
   */
  readonly user: bigint
}

/** An end a lane installed, whose pipe is mapped on first use. */
export interface InstalledPipeTarget extends PipeTargetEnd {
  /** The fs context whose lane installed the end. */
  readonly installer: number
  readonly adopted?: undefined
}

/**
 * An end of a pipe adopted for `user` (a FIFO's node), never mapped on use: once that user ended,
 * the target fails closed.
 */
interface AdoptedPipeTarget extends PipeTargetEnd {
  readonly adopted: true
  /**
   * Whether the FIFO has a writer open. Linux's `pipe_read` returns 0 only with no writers, so a
   * read that meets an earlier writer's end of file while one is open waits instead.
   */
  readonly writerOpen: () => boolean
}

/** A held pipe end a relayed transfer goes to. */
export type PipeRelayTarget = InstalledPipeTarget | AdoptedPipeTarget

/** An `ENDPOINT_IO` reply: `res`, and how many bytes of the reply payload it filled. */
export interface RelayReply {
  readonly res: bigint
  readonly replyBytes: number
}

/** The page no longer serves a pipe whose ring reference the kernel must release. */
class PipeRingFault extends Error {
  constructor(pipeId: string) {
    super(`Pipe ${pipeId} is not served to the kernel, so a ring reference it holds leaked`)
    this.name = "PipeRingFault"
  }
}

interface MappedPipe {
  readonly pipe: Promise<SharedPipe | undefined>
  /** Holds and FIFO nodes that may still relay through or release by this mapping. */
  readonly users: Set<bigint>
}

/**
 * The kernel's side of the endpoint relay: it maps the pipes whose rings it holds for lanes,
 * moves bytes for a lane whose realm cannot map them, reserves a spawn child's or exec successor's
 * own reference, and releases a retired end's reference. A pipe is mapped on first need and
 * unmapped once no hold that touched it remains. The page checks the installer of each map it is
 * asked for, so holds that name a pipe the kernel already maps share that mapping, and a refused
 * map is asked again.
 */
export class PipeRingRelay {
  private readonly pipes = new Map<string, MappedPipe>()
  private readonly users = new Map<bigint, string>()

  constructor(private readonly source: PipeRingSource) {}

  /** Pipes the relay maps now. */
  get mapped(): number {
    return this.pipes.size
  }

  /** One nonblocking transfer on `target`'s ring. */
  async serve(
    target: PipeRelayTarget,
    op: number,
    request: Uint8Array,
    count: number,
    reply: Uint8Array,
  ): Promise<RelayReply> {
    const pipe = await (target.adopted ? this.adopted(target.user) : this.use(target))
    if (!pipe) throw new VfsErrnoError(Errno.ENOTSUP, "The pipe is not served to the kernel")
    const writerOpen = target.adopted ? target.writerOpen : undefined
    return transfer(pipe.view(pipeReservation(target)), op, request, count, reply, writerOpen)
  }

  /**
   * Release a retired end's ring reference once nothing pins the end. Rejects when the page no
   * longer serves the pipe, so the reference could not be released.
   */
  retire(retirement: PipeEndRetirement): Promise<void> {
    return this.release(retirement)
  }

  /**
   * One more reference on `source`'s pipe for process `pid`, in `source`'s direction, for the new
   * hold `user`: map the pipe under `source`'s installer, then reserve. `user` then shares the
   * mapping until it ends. Rejects with the kernel's errno when the page does not serve the pipe
   * or `pid` cannot reserve on it, ending `user` first.
   */
  async reserve(
    source: Omit<InstalledPipeTarget, "user">,
    pid: number,
    user: bigint,
  ): Promise<Omit<PipeRing, "directoryWake">> {
    try {
      const pipe = await this.use({ ...source, user })
      if (!pipe) throw new VfsErrnoError(Errno.ENOTSUP, "The pipe is not served to the kernel")
      const reservation = pipe.reserve(pid, source.direction)
      return {
        pipeId: reservation.pipeId,
        pid: reservation.pid,
        slot: reservation.slot,
        incarnation: reservation.incarnation,
      }
    } catch (error) {
      this.ended(user)
      throw reserveError(error)
    }
  }

  /**
   * Map pipe `handle`, which the page made for the kernel, for `user` alone: a FIFO's node, whose
   * ends' reservations it releases through `releaseHeld` and which ends the mapping itself.
   */
  adoptFifo(handle: PipeSharedHandle, user: bigint): FifoPipe {
    const pipe = new SharedPipe(handle)
    this.pipes.set(handle.id, { pipe: Promise.resolve(pipe), users: new Set([user]) })
    this.users.set(user, handle.id)
    return fifoPipe(pipe)
  }

  /**
   * Release `reservation` on the pipe `user` adopted once nothing pins its end. It never ends
   * `user`, whose other reservations may still hold the pipe. Rejects when `user` maps nothing,
   * so the reference could not be released.
   */
  async releaseHeld(
    user: bigint,
    reservation: FifoReservation,
    unpinned: Promise<void>,
  ): Promise<void> {
    const pipe = await this.adopted(user)
    if (!pipe) throw new PipeRingFault(reservation.ring.pipeId)
    await unpinned
    pipe.release(pipeReservation(reservation))
  }

  /** The pipe `user` adopted, while it maps it. */
  private adopted(user: bigint): Promise<SharedPipe | undefined> {
    const pipeId = this.users.get(user)
    return (
      (pipeId === undefined ? undefined : this.pipes.get(pipeId)?.pipe) ??
      Promise.resolve(undefined)
    )
  }

  /** The kernel no longer holds `user`'s ring. */
  ended(user: bigint): void {
    const pipeId = this.users.get(user)
    if (pipeId === undefined) return
    this.users.delete(user)
    const mapped = this.pipes.get(pipeId)
    mapped?.users.delete(user)
    if (!mapped || mapped.users.size > 0) return
    this.pipes.delete(pipeId)
    this.source.unmap(pipeId)
  }

  private async release(retirement: PipeEndRetirement): Promise<void> {
    try {
      const pipe = await this.use({ ...retirement, user: retirement.holdId })
      if (!pipe) throw new PipeRingFault(retirement.ring.pipeId)
      await retirement.unpinned
      pipe.release(pipeReservation(retirement))
    } finally {
      this.ended(retirement.holdId)
    }
  }

  private use({ ring, user, installer }: InstalledPipeTarget): Promise<SharedPipe | undefined> {
    const pipeId = ring.pipeId
    const mapped = this.pipes.get(pipeId) ?? this.map(pipeId, installer)
    mapped.users.add(user)
    this.users.set(user, pipeId)
    return mapped.pipe
  }

  /**
   * Ask the page for pipe `pipeId` on behalf of `installer`. A mapping it serves is shared by every
   * hold that names the pipe until the last one ends. A refusal answers only the holds already
   * waiting on it and is not kept: the page refuses an installer, not a pipe, so the next hold
   * that names the pipe asks again.
   */
  private map(pipeId: string, installer: number): MappedPipe {
    const users = new Set<bigint>()
    const pipe = this.source.map(pipeId, installer).then((handle) => {
      if (handle) return new SharedPipe(handle)
      this.refused(pipeId, users)
      return undefined
    })
    const mapped = { pipe, users }
    this.pipes.set(pipeId, mapped)
    return mapped
  }

  /** Forget the refused mapping whose holds are `users`, if it is still the current one. */
  private refused(pipeId: string, users: Set<bigint>): void {
    if (this.pipes.get(pipeId)?.users !== users) return
    this.pipes.delete(pipeId)
    for (const user of users) this.users.delete(user)
  }
}

/**
 * A read into `into`. A FIFO's relay stops a held reader's delivery at each writer's last close and
 * restarts it on a later pump, so the reader can meet that stop after the next writer opened: while
 * a writer is open it is no end of file, and the read would block until the relay delivers again.
 */
function read(
  end: PipeEndpoint,
  into: Uint8Array,
  writerOpen: (() => boolean) | undefined,
): RelayReply {
  const result = end.tryRead([into])
  if (result !== 0 || into.byteLength === 0 || !writerOpen?.()) {
    return { res: BigInt(result), replyBytes: Math.max(result, 0) }
  }
  end.requestDelivery()
  return { res: BigInt(-PipeErrno.AGAIN), replyBytes: 0 }
}

function transfer(
  end: PipeEndpoint,
  op: number,
  request: Uint8Array,
  count: number,
  reply: Uint8Array,
  writerOpen: (() => boolean) | undefined,
): RelayReply {
  if (op === EndpointIoOp.READ) return read(end, reply.subarray(0, count), writerOpen)
  if (op === EndpointIoOp.WRITE) return { res: BigInt(end.tryWrite([request])), replyBytes: 0 }
  if (op !== EndpointIoOp.POLL) throw new VfsErrnoError(Errno.EINVAL, `Unknown relay op ${op}`)
  const state = end.readiness()
  let bits = 0
  if (state.readable) bits |= EndpointReadiness.READABLE
  if (state.writable) bits |= EndpointReadiness.WRITABLE
  if (state.hangup) bits |= EndpointReadiness.HANGUP
  return {
    res: BigInt(bits) | (BigInt(state.nbytes ?? 0) << ENDPOINT_POLL_NBYTES_SHIFT),
    replyBytes: 0,
  }
}

/** The pipe's reservation for `ring`, reserved in `direction`. */
export function pipeReservation({
  ring,
  direction,
}: {
  readonly ring: PipeRing
  readonly direction: PipeDirection
}): PipeReservation {
  return {
    pipeId: ring.pipeId,
    pid: ring.pid,
    mode: direction,
    slot: ring.slot,
    incarnation: ring.incarnation,
  }
}

/** `pipe` as a FIFO's node reserves on it: every reservation is the kernel FIFO holder's. */
export function fifoPipe(pipe: SharedPipe): FifoPipe {
  return {
    get closed() {
      return pipe.closed
    },
    present: (direction) => pipe.holderPresent(KERNEL_FIFO_HOLDER_PID, direction),
    async reserve(direction, signal) {
      try {
        const reservation = await pipe.reopenHolderSlot(KERNEL_FIFO_HOLDER_PID, direction, signal)
        return reservation && fifoReservation(reservation)
      } catch (error) {
        throw kernelError(error)
      }
    },
    release: (reservation) => pipe.release(pipeReservation(reservation)),
  }
}

/** The kernel's errno for each refusal the pipe layer reports in WASI numbering. */
const KERNEL_ERRNO: Readonly<Record<number, ErrnoCode>> = {
  [PipeErrno.AGAIN]: Errno.EAGAIN,
  [PipeErrno.BADF]: Errno.EBADF,
  [PipeErrno.INTR]: Errno.EINTR,
  [PipeErrno.INVAL]: Errno.EINVAL,
  [PipeErrno.NFILE]: Errno.ENFILE,
  [PipeErrno.PIPE]: Errno.EPIPE,
}

/** A pipe-layer refusal (the holder's slot or the registry ran out: `ENFILE`) as the kernel's. */
function kernelError(error: unknown): unknown {
  if (!(error instanceof ProcessError)) return error
  return new VfsErrnoError(KERNEL_ERRNO[error.errno] ?? Errno.EIO, error.message)
}

/**
 * A refused reservation as the kernel's errno: a pipe-layer refusal by its own errno, and a pid
 * the pipe no longer admits (revoked, or a malformed one) as `EBADF`, as the process owner refuses
 * a spawn's pipe end it cannot reserve for the child.
 */
function reserveError(error: unknown): unknown {
  if (error instanceof VfsErrnoError || error instanceof ProcessError) return kernelError(error)
  const message = error instanceof Error ? error.message : String(error)
  return new VfsErrnoError(Errno.EBADF, message)
}

function fifoReservation(reservation: PipeReservation): FifoReservation {
  return {
    ring: {
      pipeId: reservation.pipeId,
      pid: reservation.pid,
      slot: reservation.slot,
      incarnation: reservation.incarnation,
      directoryWake: false,
    },
    direction: reservation.mode,
  }
}
