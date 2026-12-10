import type { PipeSharedHandle } from "../../proc/pipes.js";
import type { FifoPipe, FifoPipes } from "../kernel/fifo.js";
import type { PipeEndRetirement, PipeRingHooks } from "../kernel/pipe-ring-holds.js";
import type { PipeRingRelay, PipeRingSource } from "./pipe-ring-relay.js";
import type { PageRequests } from "./page-request.js";
import { PipeRingEventType, type KernelEventSink } from "./protocol.js";

/**
 * The fs kernel's pipe-ring holds. Once the page serves the pipes it attached, lanes hand the
 * kernel the rings of the pipe ends they install; the relay that moves their bytes for another
 * realm and releases retired references is loaded on its first use, and maps each pipe from the
 * page only while it needs it.
 */
export class KernelPipeRings implements PipeRingHooks {
  private served = false;
  private relay: Promise<PipeRingRelay> | undefined;
  private loaded: PipeRingRelay | undefined;

  constructor(
    private readonly emit: () => KernelEventSink | undefined,
    private readonly active: () => boolean,
    private readonly page: PageRequests,
  ) {}

  /** The page serves its pipes from now. */
  serve(): void {
    this.served = true;
  }

  holdsRings(): boolean {
    return this.served && this.active();
  }

  retire(retirement: PipeEndRetirement): void {
    this.server()
      .then((relay) => relay.retire(retirement))
      .catch((error: unknown) => this.fault(error));
  }

  ended(descriptionId: bigint): void {
    this.loaded?.ended(descriptionId);
  }

  /** Where FIFO pipes come from, once the page serves its pipes. */
  fifoPipes(): FifoPipes | undefined {
    return this.holdsRings() ? this.fifos : undefined;
  }

  private readonly fifos: FifoPipes = {
    create: (opener, user) => this.createFifo(opener, user),
    releaseHeld: async (user, reservation, unpinned) =>
      (await this.server()).releaseHeld(user, reservation, unpinned),
    ended: (user) => this.ended(user),
    fault: (error) => this.fault(error),
  };

  /**
   * A new FIFO pipe from the page, mapped for `user` alone. The relay loads first, so a pipe the
   * page made and charged is always adopted, and ending `user` returns it.
   */
  private async createFifo(opener: number, user: bigint): Promise<FifoPipe | undefined> {
    const relay = await this.server();
    const handle = await this.page.ask<PipeSharedHandle>((request) => ({
      type: PipeRingEventType.CREATE,
      opener,
      request,
    }));
    return handle && relay.adoptFifo(handle, user);
  }

  /** The relay, loaded on first use. */
  server(): Promise<PipeRingRelay> {
    this.relay ??= import("./pipe-ring-relay.js").then(({ PipeRingRelay }) => {
      this.loaded = new PipeRingRelay(this.source());
      return this.loaded;
    });
    return this.relay;
  }

  /** A release that cannot happen leaks a ring reference: the page reports it. */
  private fault(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.emit()?.({ type: PipeRingEventType.FAULT, message });
  }

  private source(): PipeRingSource {
    return {
      map: (pipeId, installer) => this.request(pipeId, installer),
      unmap: (pipeId) => this.emit()?.({ type: PipeRingEventType.RELEASED, pipeId }),
    };
  }

  private request(pipeId: string, installer: number): Promise<PipeSharedHandle | undefined> {
    return this.page.ask((request) => ({
      type: PipeRingEventType.REQUEST,
      pipeId,
      installer,
      request,
    }));
  }
}
