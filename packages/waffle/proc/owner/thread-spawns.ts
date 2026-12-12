import type { DirectoryHandle } from "../directory.js"
import { PromiseConstructor } from "../intrinsics.ts"
import { ProcessErrno, ProcessError } from "../types.js"
import type { OwnerThreads, ThreadAdmission, ThreadImage, ThreadReservation } from "./threads.ts"

/** What the page needs to build the image of a reserved thread. */
export interface ThreadLaunchPayload {
  /** Names this spawn in the page's `ADMIT_THREAD` and `THREAD_FAILED`; issued by the owner. */
  readonly ticket: number
  /** The epoch's main image: the thread shares its process, credentials and TTY holder. */
  readonly mainImage: number
  readonly pid: number
  readonly tid: number
  /** The guest's `wasi_thread_start` argument, passed through unread. */
  readonly startArg: number
}

/** The image that asked for the thread, as the owner registered it. */
export interface ThreadSpawnCaller {
  readonly key: number
  /** The epoch's main image key. */
  readonly holder: number
  readonly handle: DirectoryHandle
  readonly generation: number
}

interface PendingThreadSpawn {
  readonly ticket: number
  readonly caller: number
  readonly threads: OwnerThreads
  readonly reservation: ThreadReservation
  readonly settle: (result: number) => void
  /** The image the page bound to the reservation. */
  image?: number
}

/**
 * The `thread-spawn` requests the owner is serving. Each holds its thread reservation under an
 * owner-issued ticket, never rebuilt from `(pid, tid)`, so a page message for a spawn that already
 * ended finds nothing. A spawn's result is the thread id once the image reports its start section
 * ran, or a negated errno: `EAGAIN` when the page could not build or start the image, `ESRCH` when
 * the caller retired first.
 */
export class OwnerThreadSpawns {
  #nextTicket = 1
  readonly #pending = new Map<number, PendingThreadSpawn>()
  readonly #byImage = new Map<number, PendingThreadSpawn>()

  /**
   * Reserve a thread id in the caller's epoch. Throws `EAGAIN` as `reserveThread` does; otherwise
   * returns the page's launch payload and the caller's eventual result.
   */
  begin(
    threads: OwnerThreads,
    caller: ThreadSpawnCaller,
    startArg: number,
  ): { readonly payload: ThreadLaunchPayload; readonly result: Promise<number> } {
    const reservation = threads.reserveThread(caller.handle, caller.generation)
    const ticket = this.#nextTicket++
    const { promise, resolve } = PromiseConstructor.withResolvers<number>()
    this.#pending.set(ticket, {
      ticket,
      caller: caller.key,
      threads,
      reservation,
      settle: resolve,
    })
    const payload = {
      ticket,
      mainImage: caller.holder,
      pid: reservation.pid,
      tid: reservation.tid,
      startArg,
    }
    return { payload, result: promise }
  }

  /**
   * Bind the page's image to the spawn's reservation in process `pid`. Throws `EAGAIN` when the
   * ticket names no unbound spawn. A pending spawn whose bind is refused, because `pid` is another
   * process or the reservation's epoch closed, ends with `EAGAIN` and its reservation dropped.
   */
  bind(ticket: number, pid: number, admission: ThreadAdmission): ThreadImage {
    const spawn = this.#pending.get(ticket)
    if (!spawn || spawn.image !== undefined)
      throw new ProcessError(ProcessErrno.AGAIN, "thread spawn ticket names no unbound spawn")
    let image: ThreadImage
    try {
      if (spawn.reservation.pid !== pid)
        throw new ProcessError(ProcessErrno.AGAIN, "thread spawn ticket names another process")
      image = spawn.threads.bindThread(spawn.reservation, admission)
    } catch (error) {
      spawn.threads.dropReservation(spawn.reservation)
      this.#finish(spawn, -ProcessErrno.AGAIN)
      throw error
    }
    spawn.image = image.key
    this.#byImage.set(image.key, spawn)
    return image
  }

  /**
   * Image `key` reports that its start section ran. Answers its spawn with the thread id when the
   * thread set accepts the report, then lets the image enter; any other report is ignored.
   */
  ready(key: number): boolean {
    const spawn = this.#byImage.get(key)
    const image = spawn?.threads.ready(key, spawn.reservation.epoch)
    if (!spawn || !image) return false
    this.#finish(spawn, image.tid)
    spawn.threads.enter(image)
    return true
  }

  /** The seal dropped unbound reservations. No late start report may answer a spawn. */
  seal(threads: OwnerThreads, pid: number, epoch: number): void {
    for (const spawn of this.#pending.values()) {
      if (
        spawn.threads !== threads ||
        spawn.reservation.pid !== pid ||
        spawn.reservation.epoch !== epoch
      )
        continue
      this.#finish(spawn, -ProcessErrno.AGAIN)
    }
  }

  /** The page could not build the image for `ticket` before binding it: drop the reservation. */
  failed(ticket: number): void {
    const spawn = this.#pending.get(ticket)
    if (!spawn || spawn.image !== undefined) return
    spawn.threads.dropReservation(spawn.reservation)
    this.#finish(spawn, -ProcessErrno.AGAIN)
  }

  /**
   * Image `key` retired. A spawn whose image retired before its start report answers `EAGAIN`;
   * a spawn whose caller retired answers `ESRCH` and drops a reservation nothing bound.
   */
  retired(key: number): void {
    const bound = this.#byImage.get(key)
    if (bound) this.#finish(bound, -ProcessErrno.AGAIN)
    for (const spawn of Array.from(this.#pending.values())) {
      if (spawn.caller !== key) continue
      if (spawn.image === undefined) spawn.threads.dropReservation(spawn.reservation)
      this.#finish(spawn, -ProcessErrno.SRCH)
    }
  }

  #finish(spawn: PendingThreadSpawn, result: number): void {
    this.#pending.delete(spawn.ticket)
    if (spawn.image !== undefined) this.#byImage.delete(spawn.image)
    spawn.settle(result)
  }
}
