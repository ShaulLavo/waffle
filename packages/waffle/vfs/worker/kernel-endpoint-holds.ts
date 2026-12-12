import type { PipeSharedHandle } from "../../proc/pipes.js"
import type { FifoPipe, FifoPipes } from "../kernel/fifo.js"
import type { PipeRing } from "../../core/filesystem.js"
import {
  HeldEndpointKind,
  type EndpointHoldHooks,
  type EndpointRetirement,
  type HeldPipeRing,
} from "../kernel/endpoint-holds.js"
import type { PipeRingRelay, PipeRingSource } from "./pipe-ring-relay.js"
import type { PageRequests } from "./page-request.js"
import { PipeRingEventType, TerminalEventType, type KernelEventSink } from "./protocol.js"

/**
 * The fs kernel's endpoint holds. Once the page serves the kernel's endpoint requests, lanes hand
 * the kernel the rings of the pipe ends and the holds of the terminal endpoints they install. The
 * relay that moves pipe bytes for another realm and releases retired ring references is loaded on
 * its first use, and maps each pipe from the page only while it needs it. A retired terminal's
 * hold goes back through the page to the process owner that keeps it.
 */
export class KernelEndpointHolds implements EndpointHoldHooks {
  private served = false
  private relay: Promise<PipeRingRelay> | undefined
  private loaded: PipeRingRelay | undefined

  constructor(
    private readonly emit: () => KernelEventSink | undefined,
    private readonly active: () => boolean,
    private readonly page: PageRequests,
  ) {}

  /** The page serves the kernel's endpoint requests from now. */
  serve(): void {
    this.served = true
  }

  holdsEndpoints(): boolean {
    return this.served && this.active()
  }

  retire(retirement: EndpointRetirement): Promise<void> {
    const release =
      retirement.kind === HeldEndpointKind.TERMINAL
        ? retirement.unpinned.then(() => {
            const { endpointId, installer } = retirement
            this.emit()?.({ type: TerminalEventType.RELEASED, endpointId, installer })
          })
        : this.server().then((relay) => relay.retire(retirement))
    // Ordinary closes report faults asynchronously. Staged rollback also needs the rejection.
    void release.catch((error: unknown) => this.fault(error))
    return release
  }

  ended(holdId: bigint): void {
    this.loaded?.ended(holdId)
  }

  /** A spawn child's or exec successor's own reference, reserved through the pipe relay. */
  async inherit(
    source: HeldPipeRing,
    pid: number,
    holdId: bigint,
  ): Promise<Omit<PipeRing, "directoryWake">> {
    const relay = await this.server()
    const { ring, installer, direction } = source
    return relay.reserve({ ring, installer, direction }, pid, holdId)
  }

  /** Where FIFO pipes come from, once the page serves its pipes. */
  fifoPipes(): FifoPipes | undefined {
    return this.holdsEndpoints() ? this.fifos : undefined
  }

  private readonly fifos: FifoPipes = {
    create: (opener, user) => this.createFifo(opener, user),
    releaseHeld: async (user, reservation, unpinned) =>
      (await this.server()).releaseHeld(user, reservation, unpinned),
    ended: (user) => this.ended(user),
    fault: (error) => this.fault(error),
  }

  /**
   * A new FIFO pipe from the page, mapped for `user` alone. The relay loads first, so a pipe the
   * page made and charged is always adopted, and ending `user` returns it.
   */
  private async createFifo(opener: number, user: bigint): Promise<FifoPipe | undefined> {
    const relay = await this.server()
    const handle = await this.page.ask<PipeSharedHandle>((request) => ({
      type: PipeRingEventType.CREATE,
      opener,
      request,
    }))
    return handle && relay.adoptFifo(handle, user)
  }

  /** The pipe relay, loaded on first use. */
  server(): Promise<PipeRingRelay> {
    this.relay ??= import("./pipe-ring-relay.js").then(({ PipeRingRelay }) => {
      this.loaded = new PipeRingRelay(this.source())
      return this.loaded
    })
    return this.relay
  }

  /** A release that cannot happen leaks a ring reference or a terminal hold: the page reports it. */
  private fault(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.emit()?.({ type: PipeRingEventType.FAULT, message })
  }

  private source(): PipeRingSource {
    return {
      map: (pipeId, installer) => this.request(pipeId, installer),
      unmap: (pipeId) => this.emit()?.({ type: PipeRingEventType.RELEASED, pipeId }),
    }
  }

  private request(pipeId: string, installer: number): Promise<PipeSharedHandle | undefined> {
    return this.page.ask<PipeSharedHandle>((request) => ({
      type: PipeRingEventType.REQUEST,
      pipeId,
      installer,
      request,
    }))
  }
}
