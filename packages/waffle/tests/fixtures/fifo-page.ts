import { PipeDirection } from "../../core/slot-kind.js"
import { KERNEL_FIFO_HOLDER_PID } from "../../proc/identity.js"
import { PipeController, PipePublicationRegistry } from "../../proc/pipes.js"
import { SharedPipe } from "../../proc/pipe/shared-pipe.js"
import { fifoPipe, pipeReservation } from "../../vfs/worker/pipe-ring-relay.js"
import type { FifoPipe, FifoPipes, FifoReservation } from "../../vfs/kernel/fifo.js"

/** The page side: it makes each pipe under one holder row and disposes it once it is let go. */
export class FifoPage implements FifoPipes {
  readonly registry = new PipePublicationRegistry()
  readonly pipes = new Map<bigint, { controller: PipeController; shared: SharedPipe }>()
  readonly endedUsers: bigint[] = []
  readonly faults: unknown[] = []
  readonly openers: number[] = []
  onCreate?: () => void
  onEnd?: () => void
  onAbsent?: (direction: PipeDirection) => void
  created = 0
  /** Reservations released, once each release finished. */
  released = 0
  /** Holds each `CREATE` until it settles. */
  gate: Promise<void> | undefined
  /** Holds each write-side reservation until it settles. */
  writerReserveGate: Promise<void> | undefined
  failRelease = false

  constructor() {
    this.registry.registerProcess(KERNEL_FIFO_HOLDER_PID)
  }

  async create(opener: number, user: bigint): Promise<FifoPipe | undefined> {
    this.openers.push(opener)
    this.onCreate?.()
    await this.gate
    this.created++
    const controller = new PipeController({ registry: this.registry, reopenable: true })
    const shared = new SharedPipe(controller.sharedHandle())
    this.pipes.set(user, { controller, shared })
    const pipe = fifoPipe(shared)
    return {
      get closed() {
        return pipe.closed
      },
      present: (direction) => {
        const present = pipe.present(direction)
        if (!present) this.onAbsent?.(direction)
        return present
      },
      release: (reservation) => pipe.release(reservation),
      reserve: async (direction, signal) => {
        if (direction === PipeDirection.WRITE) await this.writerReserveGate
        return pipe.reserve(direction, signal)
      },
    }
  }

  async releaseHeld(
    user: bigint,
    reservation: FifoReservation,
    unpinned: Promise<void>,
  ): Promise<void> {
    const pipe = this.pipes.get(user)
    if (!pipe || this.failRelease) throw new Error(`pipe ${reservation.ring.pipeId} is not mapped`)
    await unpinned
    pipe.shared.release(pipeReservation(reservation))
    this.released++
  }

  ended(user: bigint): void {
    this.endedUsers.push(user)
    this.pipes.get(user)?.controller.dispose()
    this.pipes.delete(user)
    this.onEnd?.()
  }

  fault(error: unknown): void {
    this.faults.push(error)
  }

  dispose(): void {
    for (const { controller } of this.pipes.values()) controller.dispose()
  }
}
