import type { MemberLease } from "../../group/state.js";
import type { LaunchedTicket } from "../../memory/reservations.js";
import { readOutcome, startStatus } from "../../proc/outcome.js";
import { ProcessErrno, ProcessError, type ProcessContext } from "../../proc/types.js";
import { graphicsLaunchRetention, retainAllocationReceipts } from "../display/launch-retention.js";
import type { GraphicsGrant } from "../display/protocol.js";
import type { GuestOperationBinding, ObservedPreview1Bootstrap } from "../operations/protocol.js";
import { markStart, startMessage, type ProcessStartRecord } from "../process-start.js";
import type { RuntimeWorkerMessage, RuntimeWorkerRequest } from "../worker.js";
import type { ReadyWorkerPool } from "./worker-pool.js";
import type { WorkerSource } from "../worker/source.js";

/** Caps the wait for a signalled guest that never polls or reaches a fatal checkpoint. */
const STOP_UNWIND_MS = 1000;

interface ImageMessages {
  message(data: RuntimeWorkerMessage): void;
  error(event: ErrorEvent): void;
  publicationFailed(): void;
}

/** Owns one native Worker and the allocation receipt for that image. */
export class WorkerImage {
  #worker?: Worker;
  #launched?: LaunchedTicket;
  #guestEnded = false;
  #posted = false;
  /** The Worker has posted a message, so it handled the bootstrap and holds its ports. */
  #reported = false;
  #retiredUnstarted = false;
  #endGuest?: () => void;

  constructor(
    private readonly start: ProcessStartRecord,
    private readonly memory: BigInt64Array,
    private readonly context: Pick<ProcessContext, "outcome">,
  ) {}

  construct(
    pool: ReadyWorkerPool,
    source: WorkerSource,
    commit: () => LaunchedTicket,
    graphics: GraphicsGrant | undefined,
    report: (error: unknown) => void,
  ): void {
    const worker = (this.#worker = pool.take(source));
    markStart(this.start, "worker-constructed");
    const launched = (this.#launched = commit());
    if (graphics)
      retainAllocationReceipts(worker, launched, graphicsLaunchRetention(graphics), report);
  }

  publish(
    request: RuntimeWorkerRequest,
    group: ReturnType<MemberLease["launch"]> | undefined,
    operations: GuestOperationBinding | undefined,
    events: ImageMessages,
  ): void {
    const worker = this.#worker;
    if (!worker) throw new Error("Worker image has no acquired worker");
    worker.onmessage = ({ data }: MessageEvent<RuntimeWorkerMessage>) => {
      this.#reported = true;
      startMessage(this.start, data, this.memory, this.context.outcome);
      if (guestFinished(data?.type)) this.endGuest();
      events.message(data);
    };
    worker.onerror = (event) => {
      this.endGuest();
      events.error(event);
    };
    try {
      if (readOutcome(this.context.outcome))
        throw new ProcessError(ProcessErrno.SRCH, "process exited before worker publication");
      const ports: Transferable[] = [request.filesystem.port];
      if (request.notifications) ports.push(request.notifications.port);
      if (request.network) ports.push(request.network.port);
      if (request.graphics) ports.push(request.graphics.port);
      const bootstrap: RuntimeWorkerRequest | ObservedPreview1Bootstrap = operations
        ? [request, operations]
        : request;
      worker.postMessage(bootstrap, group ? ports.concat(group.transfer) : ports);
      this.#posted = true;
      markStart(this.start, "start-posted");
    } catch (error) {
      events.publicationFailed();
      throw error;
    }
  }

  get acquired(): boolean {
    return this.#worker !== undefined;
  }

  get guestEnded(): boolean {
    return this.#guestEnded;
  }

  controlAllocated(buffer: SharedArrayBuffer): void {
    this.#launched?.controlAllocated(buffer);
  }

  retireAllocation(): void {
    this.#launched?.stopped();
  }

  stopFailed(errors: readonly unknown[]): void {
    this.#launched?.failed(errors);
  }

  /**
   * Terminates a Worker that was handed its bootstrap but has not reported starting, so it never
   * handles it, and reports whether this image was retired that way. Firefox never finishes
   * terminating a Worker that handles a transferred MessagePort whose peer already closed: the
   * port waits forever to entangle. The broker calls this before it releases the peer of any
   * port the bootstrap carried; a guest that reported its start already holds its ports.
   */
  retireUnstarted(): boolean {
    if (this.#retiredUnstarted) return true;
    const worker = this.#worker;
    if (!worker || !this.#posted || this.#reported || this.guestEntered()) return false;
    this.#retiredUnstarted = true;
    worker.terminate();
    return true;
  }

  async terminate(
    replacing: boolean,
    group: MemberLease | undefined,
    signalStop: () => void,
  ): Promise<void> {
    const worker = this.#worker;
    if (!worker) return;
    let ended: void | Promise<void> = undefined;
    // A busy Wasm thread cannot reliably be terminated on iOS Safari. Select SIGKILL
    // and allow bounded unwind first. Exec replacement stops the image without ending
    // the process. See "Stop polling" in docs/host-abi.md.
    if (!replacing) {
      signalStop();
      const unwinding = this.guestUnwound(group);
      if (unwinding) await unwinding;
    }
    try {
      // retireUnstarted() already terminated it; terminate exactly once.
      if (!this.#retiredUnstarted) ended = worker.terminate();
    } finally {
      group?.stopRequested();
    }
    await ended;
    worker.onmessage = null;
    worker.onerror = null;
    this.#worker = undefined;
  }

  private endGuest(): void {
    this.#guestEnded = true;
    this.#endGuest?.();
  }

  private guestEntered(): boolean {
    try {
      return startStatus(this.context.outcome) === 0;
    } catch {
      return false;
    }
  }

  private guestUnwound(group: MemberLease | undefined): Promise<void> | undefined {
    if (this.#guestEnded || !this.guestEntered()) return;
    // SIGKILL does not wake a group futex. Close its wait record so a timed or sibling
    // wake before terminate() throws instead of resuming guest code.
    if (group?.closeParked()) return;
    const unwound = Promise.withResolvers<void>();
    const cap = setTimeout(unwound.resolve, STOP_UNWIND_MS);
    this.#endGuest = unwound.resolve;
    return unwound.promise.finally(() => {
      clearTimeout(cap);
      this.#endGuest = undefined;
    });
  }
}

/** Messages posted once the guest can no longer run. */
function guestFinished(type: RuntimeWorkerMessage["type"] | undefined): boolean {
  return (
    type === "exit" || type === "error" || type === "cleanup-error" || type === "observation-error"
  );
}
