import type { AttachmentPortMessage, SpawnAttachment } from "../../proc/owner/attachment.js";
import type { PipeNoticeDisposition } from "../../proc/owner/service.js";
import { ProcessErrno, ProcessError } from "../../proc/types.js";

/** Only an engine that drops posted port messages reaches this; no protocol step waits on it. */
const ATTACHMENT_LOSS_MS = 60_000;

export interface AttachmentJoinsHost {
  /** The canonical attach of a pipe notice under the image's admitted root. */
  attachPipe(handle: unknown, rootPid: number): PipeNoticeDisposition;
  /** False once the root the image was admitted under is released. */
  rootLive(rootPid: number): boolean;
  /** Forward the notice's terminal disposition to the owner. */
  forward(image: number, seq: number, disposition: PipeNoticeDisposition): void;
  /** Pipe notices the image counted on its lane, read after its stop settled. */
  announced(image: number): number;
  /** The latest request id the image published, for the attachment window. */
  published(image: number): number;
  /** The image's `settlePorts` step: terminate a Worker that never claimed its bootstrap. */
  settlePorts(image: number): void;
  /** An attachment arrived on the port; the page-side sender's originals can be aliased. */
  received?(image: number, id: number, attachment: SpawnAttachment): void;
  /** A pipe notice arrived; the handle to attach, the page-side sender's original if any. */
  pipeReceived?(image: number, handle: unknown): unknown;
  report(error: unknown): void;
  readonly lossMs?: number;
}

interface Waiting {
  resolve(attachment: SpawnAttachment): void;
  reject(error: unknown): void;
}

interface Join {
  readonly key: number;
  readonly rootPid: number;
  readonly port: MessagePort;
  state: "open" | "violated";
  /** The highest request id with a disposition: a payload or a refusal. */
  disposedThrough: number;
  /** The last request id the port delivered, by attach or withdrawn. */
  portThrough: number;
  readonly stored: Map<number, SpawnAttachment>;
  readonly waiting: Map<number, Waiting>;
  /** Pipe notices dispatched; the sequence number of the last one. */
  dispatched: number;
  stopSettled: boolean;
  ownerSettled: boolean;
  deadline?: ReturnType<typeof setTimeout>;
}

function violation(key: number): ProcessError {
  return new ProcessError(ProcessErrno.INVAL, `image ${key} broke the attachment protocol`);
}

/**
 * The page's receipt join for every image's attachment port. Per image it merges two
 * id-ordered streams: the guest's attachments and withdrawals on the port, and the owner's
 * dispositions on its page channel. It also serves the image's pipe notices, which outlive
 * the image while its root lives. Its one release is the only place a page end closes.
 */
export class AttachmentJoins {
  private readonly joins = new Map<number, Join>();

  constructor(private readonly host: AttachmentJoinsHost) {}

  get size(): number {
    return this.joins.size;
  }

  has(key: number): boolean {
    return this.joins.has(key);
  }

  /** The page's end of a new image's attachment port, bound to the root it was admitted under. */
  open(key: number, rootPid: number, port: MessagePort): void {
    const join: Join = {
      key,
      rootPid,
      port,
      state: "open",
      disposedThrough: 0,
      portThrough: 0,
      stored: new Map(),
      waiting: new Map(),
      dispatched: 0,
      stopSettled: false,
      ownerSettled: false,
    };
    this.joins.set(key, join);
    port.onmessage = (event: MessageEvent) => {
      if (this.joins.get(key) !== join) return;
      try {
        this.message(join, event.data as AttachmentPortMessage);
      } catch (error) {
        this.host.report(error);
      }
    };
  }

  private message(join: Join, message: AttachmentPortMessage): void {
    if (message?.type === "pipe") return this.pipe(join, message.handle);
    if (message?.type !== "attach" && message?.type !== "withdrawn") return;
    if (join.state === "violated") return;
    const id = message.id;
    if (!Number.isSafeInteger(id) || id < 1) return this.violate(join);
    // The port has passed a waiting payload's id without its attachment.
    for (const waiting of join.waiting.keys()) if (waiting < id) return this.violate(join);
    if (message.type === "withdrawn") {
      if (id < join.portThrough) return this.violate(join);
      join.portThrough = id;
      join.stored.delete(id);
      return;
    }
    if (id <= join.portThrough) return this.violate(join);
    join.portThrough = id;
    this.host.received?.(join.key, id, message.attachment);
    const waiting = join.waiting.get(id);
    if (waiting) {
      join.waiting.delete(id);
      waiting.resolve(message.attachment);
      return this.settle(join);
    }
    // A refused request's attachment, or one the owner never claimed before settling.
    if (id <= join.disposedThrough || join.ownerSettled) return;
    if (id > this.host.published(join.key) + 1) return this.violate(join);
    join.stored.set(id, message.attachment);
  }

  private pipe(join: Join, handle: unknown): void {
    const seq = ++join.dispatched;
    let disposition: PipeNoticeDisposition = "rejected";
    try {
      if (this.host.rootLive(join.rootPid))
        disposition = this.host.attachPipe(
          this.host.pipeReceived?.(join.key, handle) ?? handle,
          join.rootPid,
        );
    } catch {
      disposition = "rejected";
    }
    try {
      this.host.forward(join.key, seq, disposition);
    } finally {
      this.settle(join);
    }
  }

  /**
   * A launch payload for request `id` of image `key`. Resolves to its attachment, or to
   * undefined when it needs none; rejects when the page refuses it as a start failure.
   */
  payload(key: number, id: number, needsAttachment: boolean): Promise<SpawnAttachment | undefined> {
    const join = this.joins.get(key);
    if (!join) {
      if (!needsAttachment) return Promise.resolve(undefined);
      return Promise.reject(new ProcessError(ProcessErrno.SRCH, "attachment join is released"));
    }
    if (join.state === "violated") return Promise.reject(violation(key));
    this.disposed(join, id);
    if (!needsAttachment) return Promise.resolve(undefined);
    const stored = join.stored.get(id);
    if (stored) {
      join.stored.delete(id);
      return Promise.resolve(stored);
    }
    // The port delivered a later id first: this attachment was never sent.
    if (join.portThrough > id) {
      this.violate(join);
      return Promise.reject(violation(key));
    }
    const { promise, resolve, reject } = Promise.withResolvers<SpawnAttachment>();
    join.waiting.set(id, { resolve, reject });
    return promise;
  }

  /** The owner refused request `id`: its attachment, if it arrives, is discarded. */
  refused(key: number, id: number): void {
    const join = this.joins.get(key);
    if (join) this.disposed(join, id);
  }

  private disposed(join: Join, id: number): void {
    if (id > join.disposedThrough) join.disposedThrough = id;
    for (const stored of join.stored.keys()) if (stored < id) join.stored.delete(stored);
  }

  /** Every disposition for the image has arrived: drop what the owner never claimed. */
  ownerSettled(key: number): void {
    const join = this.joins.get(key);
    if (!join) return;
    join.ownerSettled = true;
    for (const stored of join.stored.keys())
      if (stored > join.disposedThrough) join.stored.delete(stored);
    this.settle(join);
  }

  /** The image's Worker stop settled, or a page-hosted image retired. */
  stopSettled(key: number): void {
    const join = this.joins.get(key);
    if (!join) return;
    join.stopSettled = true;
    this.settle(join);
  }

  /** Owner fault or runtime disposal: refuse what waits and release every join at once. */
  releaseAll(error: unknown): void {
    for (const join of Array.from(this.joins.values())) this.release(join, error);
  }

  private violate(join: Join): void {
    join.state = "violated";
    const error = violation(join.key);
    const waiting = Array.from(join.waiting.values());
    join.waiting.clear();
    join.stored.clear();
    for (const entry of waiting) entry.reject(error);
    this.settle(join);
  }

  /** The normal release, once the image and the owner are both done with the port. */
  private settle(join: Join): void {
    if (!join.stopSettled || !join.ownerSettled || this.joins.get(join.key) !== join) return;
    if (join.waiting.size === 0 && join.dispatched >= this.host.announced(join.key)) {
      this.release(join);
      return;
    }
    join.deadline ??= setTimeout(() => this.lost(join), this.host.lossMs ?? ATTACHMENT_LOSS_MS);
  }

  private lost(join: Join): void {
    if (this.joins.get(join.key) !== join) return;
    const counts = `${join.waiting.size} waiting, ${join.dispatched} of ${this.host.announced(join.key)} notices`;
    this.host.report(new Error(`attachment port lost for image ${join.key}: ${counts}`));
    this.release(join, new ProcessError(ProcessErrno.SRCH, "attachment port lost"));
  }

  private release(join: Join, error?: unknown): void {
    if (this.joins.get(join.key) !== join) return;
    this.joins.delete(join.key);
    try {
      this.host.settlePorts(join.key);
    } catch (settleError) {
      this.host.report(settleError);
    }
    if (join.deadline !== undefined) clearTimeout(join.deadline);
    const waiting = Array.from(join.waiting.values());
    join.waiting.clear();
    join.stored.clear();
    join.port.onmessage = null;
    join.port.close();
    const refusal = error ?? new ProcessError(ProcessErrno.SRCH, "attachment join is released");
    for (const entry of waiting) entry.reject(refusal);
  }
}
