import type { PipeSharedHandle } from "../../proc/pipes.js";
import type { PipeEndRetirement, PipeRingHooks } from "../kernel/pipe-ring-holds.js";
import type { PipeRingRelay, PipeRingSource } from "./pipe-ring-relay.js";
import { askPage } from "./page-request.js";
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
    return askPage(this.emit(), this.active(), (reply) => ({
      type: PipeRingEventType.REQUEST,
      pipeId,
      installer,
      reply,
    }));
  }
}
