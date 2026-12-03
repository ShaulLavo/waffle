import {
  reportChunk,
  reportChunkLength,
  reportEventByteLimit,
  reportQueuedByteLimit,
  type ReportIdentity,
} from "./report-chunks.js";
import { formatHostError, heartbeatBudgetMs, record, resultByteLimit } from "./protocol.js";
import {
  hostReply,
  reportingDetailLimit,
  type HostReply,
  type ReportingFailure,
} from "./report-control.js";
type ControlFailure = {
  run: string;
  doc: string;
  path: string;
  method: string;
  error: string;
  abort: string | null;
} & ({ phase: "transport"; status: null } | { phase: "reply"; status: number });
function controlError(error: unknown): string {
  try {
    if (error instanceof DOMException) return `${error.name}: ${error.message}`.slice(0, 1024);
  } catch {
    // A hostile exception must not replace the rejected control request.
  }
  return formatHostError(error).slice(0, 1024);
}
function controlFailureKind(
  response: Response | undefined,
  reading: boolean,
  signal: AbortSignal,
  budgetMs: number,
): string {
  if (signal.aborted) return `no complete reply within ${budgetMs} ms`;
  if (!response || reading) return "transport failure";
  if (!response.ok) return `HTTP ${response.status}`;
  return `malformed HTTP ${response.status} reply`;
}
export type Observation = {
  doc: string;
  ackedThrough: number;
  pending: number;
  failure: string | null;
  retired: boolean;
  controlFailure: ControlFailure | null;
};
declare global {
  interface Window {
    __pageRunner: Observation;
  }
}
export class OrderedReporter<B extends object> {
  readonly clock = {
    now: performance.now.bind(performance),
    timeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    interval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    abortTimeout: AbortSignal.timeout.bind(AbortSignal),
    abortAny: AbortSignal.any.bind(AbortSignal),
  };
  readonly observation: Observation = {
    doc: crypto.randomUUID(),
    ackedThrough: -1,
    pending: 0,
    failure: null,
    retired: false,
    controlFailure: null,
  };
  private readonly encoder = new TextEncoder();
  private readonly encode = this.encoder.encode.bind(this.encoder);
  private readonly admission = new AbortController();
  private readonly delivery = new AbortController();
  private converting = false;
  private failureCategory: ReportingFailure | null = null;
  get signal(): AbortSignal {
    return this.admission.signal;
  }
  closeAdmission(category: ReportingFailure, detail: string, cause?: unknown): void {
    this.failureCategory ??= category;
    this.observation.failure ??= detail;
    if (!this.signal.aborted) this.admission.abort(new Error(detail, { cause }));
  }
  cancelDelivery(detail: string, cause?: unknown): void {
    this.closeAdmission("cancelled", detail, cause);
    if (!this.delivery.signal.aborted) this.delivery.abort(new Error(detail, { cause }));
  }
  private queuedBytes = 0;
  private sequence = 0;
  private tail = Promise.resolve();
  private heartbeatBusy = false;
  private heartbeatEnabled = false;
  private heartbeatTask: Promise<void> | undefined;
  private controlCount = 0;
  private controlDrain = Promise.resolve();
  private controlSettled: (() => void) | undefined;
  get controlsPending(): number {
    return this.controlCount + Number(this.heartbeatBusy);
  }
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(
    readonly run: string,
    readonly post: (input: string, init: RequestInit) => Promise<Response> = globalThis.fetch.bind(
      globalThis,
    ),
    readonly retryMs = 10_000,
    readonly identity: { token?: string; role?: string } = {},
    /** The host's heartbeat budget. Each control request may wait this long for its reply. */
    readonly heartbeatMs = heartbeatBudgetMs,
  ) {}
  send(body: B): Promise<void> {
    return this.sendSnapshot(() => body);
  }
  sendSnapshot(snapshot: () => B | null): Promise<void> {
    if (this.converting) {
      this.closeAdmission("conversion", "Reporter conversion reentry refused");
      return Promise.reject(this.signal.reason);
    }
    if (this.signal.aborted) return Promise.reject(this.signal.reason);
    if (this.observation.retired) return Promise.reject(new Error("Document retired"));
    if (this.observation.pending >= 64) {
      this.closeAdmission("capacity", "Reporter outbox capacity exceeded");
      return Promise.reject(this.signal.reason);
    }
    this.observation.pending++;
    this.converting = true;
    let encoded: string;
    let bytes: number;
    let identity: ReportIdentity;
    try {
      const body = snapshot();
      this.signal.throwIfAborted();
      if (body === null) {
        this.observation.pending--;
        return Promise.resolve();
      }
      identity = {
        run: this.run,
        doc: this.observation.doc,
        seq: this.sequence,
        token: this.identity.token,
      };
      encoded = JSON.stringify({
        ...body,
        run: this.run,
        doc: this.observation.doc,
        seq: this.sequence,
      });
      this.signal.throwIfAborted();
      bytes = this.encode(encoded).byteLength;
      if (bytes > reportEventByteLimit) throw new Error("Report event exceeds 4 MiB");
      if (this.queuedBytes + bytes > reportQueuedByteLimit) {
        this.closeAdmission("capacity", "Reporter queued byte capacity exceeded");
        throw this.signal.reason;
      }
      if (bytes > resultByteLimit) {
        const snapshot: unknown = JSON.parse(encoded);
        if (
          !record(snapshot) ||
          (snapshot.token !== undefined && typeof snapshot.token !== "string")
        )
          throw new Error("Invalid chunked report identity");
        identity.token = snapshot.token;
      }
      if (bytes > resultByteLimit) this.checkEnvelope(reportChunk(encoded, identity, bytes, 0));
      this.signal.throwIfAborted();
    } catch (error) {
      this.observation.pending--;
      this.closeAdmission("conversion", "Reporter snapshot conversion or encoding failed");
      return Promise.reject(error);
    } finally {
      this.converting = false;
    }
    this.queuedBytes += bytes;
    this.sequence++;
    const next = this.tail.then(() => this.deliverReport(encoded, bytes, identity));
    const owned = next.finally(() => {
      this.observation.pending--;
      this.queuedBytes -= bytes;
    });
    this.tail = owned.catch((error: unknown) => {
      this.cancelDelivery("Reporter delivery failed");
      throw error;
    });
    void this.tail.catch(() => {});
    return owned;
  }
  private checkEnvelope(encoded: string): void {
    if (this.encode(encoded).byteLength > resultByteLimit)
      throw new Error("Report envelope exceeds 48 KiB");
  }
  private async deliverReport(
    encoded: string,
    bytes: number,
    identity: ReportIdentity,
  ): Promise<void> {
    const seq = identity.seq;
    const deadline = this.clock.now() + this.retryMs;
    if (bytes <= resultByteLimit) return this.deliver(encoded, seq, deadline);
    for (let offset = 0; offset < encoded.length; offset += reportChunkLength) {
      const part = reportChunk(encoded, identity, bytes, offset);
      this.checkEnvelope(part);
      const end = Math.min(encoded.length, offset + reportChunkLength);
      await this.deliver(part, end === encoded.length ? seq : seq - 1, deadline, end);
    }
    this.observation.ackedThrough = seq;
  }
  private async deliver(
    encoded: string,
    seq: number,
    deadline: number,
    offset?: number,
  ): Promise<void> {
    let last: unknown;
    while (this.clock.now() < deadline) {
      try {
        this.delivery.signal.throwIfAborted();
        await this.attempt(encoded, seq, offset);
        return;
      } catch (error) {
        this.delivery.signal.throwIfAborted();
        last = error;
      }
      await new Promise((resolve) => this.clock.timeout(resolve, 100));
    }
    throw new Error(`Report acknowledgement lost: ${String(last)}`);
  }
  private async attempt(encoded: string, seq: number, offset?: number): Promise<void> {
    const response = await this.post("/report", {
      method: "POST",
      body: encoded,
      signal: this.clock.abortAny([
        this.delivery.signal,
        this.clock.abortTimeout(Math.min(1500, this.retryMs)),
      ]),
    });
    const ack: unknown = await response.json();
    if (!response.ok || !record(ack) || ack.ackedThrough !== seq || ack.offset !== offset)
      throw new Error("Invalid collector acknowledgement");
    this.delivery.signal.throwIfAborted();
    if (offset === undefined) this.observation.ackedThrough = seq;
  }
  startHeartbeat(interval = 1000): void {
    this.heartbeatEnabled = true;
    this.timer = this.clock.interval(() => {
      if (!this.heartbeatEnabled || this.heartbeatBusy || this.observation.retired) return;
      this.heartbeatBusy = true;
      this.heartbeatTask = this.heartbeat();
    }, interval);
  }
  private async heartbeat(): Promise<void> {
    try {
      await this.control("/heartbeat", {
        method: "POST",
        body: JSON.stringify({
          kind: "heartbeat",
          run: this.run,
          doc: this.observation.doc,
          ...this.identity,
          failure: this.failureCategory,
          detail: this.observation.failure?.slice(0, reportingDetailLimit) ?? null,
        }),
      });
    } catch {
      // control() already cancelled delivery with this failure's own reason.
    } finally {
      this.heartbeatBusy = false;
    }
  }
  /**
   * A busy host or page may answer late, but the host declares the document lost once its heartbeat
   * budget passes without contact. Waiting exactly that long tolerates every reply the host still
   * accepts, and a host that is gone or answers malformed still fails without waiting. Every failure
   * cancels delivery here, with a reason naming its kind, elapsed time and rejection.
   */
  async control(url: string, init: Omit<RequestInit, "signal"> = {}): Promise<HostReply> {
    const signal = this.clock.abortTimeout(this.heartbeatMs);
    const started = this.clock.now();
    if (this.controlCount++ === 0) {
      const idle = Promise.withResolvers<void>();
      this.controlDrain = idle.promise;
      this.controlSettled = idle.resolve;
    }
    let response: Response | undefined;
    let reading = false;
    try {
      response = await this.post(url, { ...init, signal });
      if (!response.ok) {
        // The status line already decides an error reply; never wait on its body.
        void response.body?.cancel().catch(() => {});
        throw new Error(`Collector control reply has HTTP status ${response.status}`);
      }
      // Reading the body and parsing it fail differently: a reset or abort mid-body is transport.
      reading = true;
      const text = await response.text();
      reading = false;
      return this.hostReply(text);
    } catch (error) {
      const method = init.method ?? "GET";
      this.controlFailed({ url, method, started, signal, response, reading, error });
      throw error;
    } finally {
      if (--this.controlCount === 0) this.controlSettled?.();
    }
  }
  private controlFailed(failure: {
    url: string;
    method: string;
    started: number;
    signal: AbortSignal;
    response: Response | undefined;
    reading: boolean;
    error: unknown;
  }): void {
    const { url, method, signal, response, error } = failure;
    const path = url.split("?")[0] ?? url;
    const elapsed = Math.round(this.clock.now() - failure.started);
    this.observation.controlFailure ??= {
      run: this.run,
      doc: this.observation.doc,
      path,
      method,
      error: controlError(error),
      abort: signal.aborted ? controlError(signal.reason) : null,
      ...(response
        ? { phase: "reply", status: response.status }
        : { phase: "transport", status: null }),
    };
    const label = path === "/heartbeat" ? "Collector heartbeat" : `Collector control ${path}`;
    const kind = controlFailureKind(response, failure.reading, signal, this.heartbeatMs);
    this.cancelDelivery(
      `${label} failed after ${elapsed} ms (${kind}): ${controlError(error)}`,
      error,
    );
  }
  private hostReply(text: string): HostReply {
    let reply: unknown;
    try {
      reply = JSON.parse(text);
    } catch {
      // The parse error can quote the body, which may be private; the kind names the fault.
      throw new Error("Collector control reply is not JSON");
    }
    if (!hostReply(reply)) throw new Error("Collector control reply does not match its schema");
    if (reply.kind === "cancelled") this.cancelDelivery("Collector cancelled reporting");
    return reply;
  }
  stop(): Promise<void> {
    this.heartbeatEnabled = false;
    this.clock.clearInterval(this.timer);
    return Promise.all([this.controlDrain, this.heartbeatTask]).then(() => {});
  }
  drain(): Promise<void> {
    return this.tail;
  }
}
