import type { PipeSharedHandle } from "../../proc/pipes.js";
import {
  HeldEndpointKind,
  type EndpointHoldHooks,
  type EndpointRetirement,
} from "../kernel/endpoint-holds.js";
import type { PipeRingRelay, PipeRingSource } from "./pipe-ring-relay.js";
import type { PageRequests } from "./page-request.js";
import { PipeRingEventType, TerminalEventType, type KernelEventSink } from "./protocol.js";

/**
 * The fs kernel's endpoint holds. Once the page serves the kernel's endpoint requests, lanes hand
 * the kernel the rings of the pipe ends and the holds of the terminal endpoints they install. The
 * relay that moves pipe bytes for another realm and releases retired ring references is loaded on
 * its first use, and maps each pipe from the page only while it needs it. A retired terminal's
 * hold goes back through the page to the process owner that keeps it.
 */
export class KernelEndpointHolds implements EndpointHoldHooks {
  private served = false;
  private relay: Promise<PipeRingRelay> | undefined;
  private loaded: PipeRingRelay | undefined;

  constructor(
    private readonly emit: () => KernelEventSink | undefined,
    private readonly active: () => boolean,
    private readonly page: PageRequests,
  ) {}

  /** The page serves the kernel's endpoint requests from now. */
  serve(): void {
    this.served = true;
  }

  holdsEndpoints(): boolean {
    return this.served && this.active();
  }

  retire(retirement: EndpointRetirement): void {
    if (retirement.kind === HeldEndpointKind.TERMINAL) {
      const { endpointId, installer } = retirement;
      retirement.unpinned
        .then(() => this.emit()?.({ type: TerminalEventType.RELEASED, endpointId, installer }))
        .catch((error: unknown) => this.fault(error));
      return;
    }
    this.server()
      .then((relay) => relay.retire(retirement))
      .catch((error: unknown) => this.fault(error));
  }

  ended(descriptionId: bigint): void {
    this.loaded?.ended(descriptionId);
  }

  /** The pipe relay, loaded on first use. */
  server(): Promise<PipeRingRelay> {
    this.relay ??= import("./pipe-ring-relay.js").then(({ PipeRingRelay }) => {
      this.loaded = new PipeRingRelay(this.source());
      return this.loaded;
    });
    return this.relay;
  }

  /** A release that cannot happen leaks a ring reference or a terminal hold: the page reports it. */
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
    return this.page.ask<PipeSharedHandle>((request) => ({
      type: PipeRingEventType.REQUEST,
      pipeId,
      installer,
      request,
    }));
  }
}
