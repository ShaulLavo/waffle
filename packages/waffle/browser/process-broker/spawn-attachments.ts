import {
  AttachmentPortType,
  type AttachmentPortMessage,
  type SpawnAttachment,
} from "../../proc/owner/attachment.js";
import type { PipeNoticeDisposition } from "../../proc/owner/service.js";
import { ProcessErrno, ProcessError } from "../../proc/types.js";

/** Only an engine that drops posted port messages reaches this; no protocol step waits on it. */
const ATTACHMENT_LOSS_MS = 60_000;

/**
 * How long a stopping image's counted messages may take to arrive before its Worker is
 * terminated. Firefox discards port messages a Worker posted just before terminate(), so a
 * fenced stop waits for what the image counted. Firefox delivers them with a p99 near 3 ms
 * (max 3.6 ms over 600 runs); Chromium's worst p99 is 17 ms while the image spins.
 */
export const ATTACHMENT_DRAIN_MS = 50;

export interface AttachmentJoinsHost {
  /** The canonical attach of a pipe notice under the image's admitted root. */
  attachPipe(handle: unknown, rootPid: number): PipeNoticeDisposition;
  /** False once the root the image was admitted under is released. */
  rootLive(rootPid: number): boolean;
  /** A synthetic file's offset cell a guest of root `rootPid` posted for the kernel to relay. */
  postCursor?(rootPid: number, cursorId: unknown, cell: unknown): void;
  /** The kernel refused the slot cursor `cursorId` was posted for. */
  withdrawCursor?(cursorId: unknown): void;
  /**
   * An image of root `rootPid` had a counted notice dispatched, or its join released and took
   * any undelivered ones with it: `noticesArrived` may have changed.
   */
  noticed?(rootPid: number): void;
  /** Forward the notice's terminal disposition to the owner. */
  forward(image: number, seq: number, disposition: PipeNoticeDisposition): void;
  /** Notices (pipe notices and cursor posts) the image counted on its lane. */
  announced(image: number): number;
  /** The latest request id the image marked as having posted its attachment. */
  attached(image: number): number;
  /** The latest request id the image published, for the attachment window. */
  published(image: number): number;
  /** The image's `settlePorts` step: terminate a Worker that never claimed its bootstrap. */
  settlePorts(image: number): void;
  /** The join released: nothing reads the image's lane for it any more. */
  released?(image: number): void;
  /** An attachment arrived on the port; the page-side sender's originals can be aliased. */
  received?(image: number, id: number, attachment: SpawnAttachment): void;
  /** Pipe notice `seq` arrived on the port; the page-side sender's originals can be aliased. */
  receivedPipe?(image: number, seq: number, handle: unknown): void;
  report(error: unknown): void;
  readonly lossMs?: number;
}

interface Waiting {
  resolve(attachment: SpawnAttachment): void;
  reject(error: unknown): void;
}

/** What a stopping image had counted: its drain waits for no more than this. */
interface DrainTarget {
  readonly attached: number;
  readonly announced: number;
}

interface Drain {
  readonly target: DrainTarget;
  readonly done: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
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
  /** Counted notices dispatched, pipe notices and cursor posts; the sequence number of the last. */
  dispatched: number;
  stopSettled: boolean;
  ownerSettled: boolean;
  deadline?: ReturnType<typeof setTimeout>;
  drain?: Drain;
  /** Set when the Worker ended with counted messages undelivered: what it had counted. */
  abandoned?: DrainTarget;
}

function violation(key: number): ProcessError {
  return new ProcessError(ProcessErrno.INVAL, `image ${key} broke the attachment protocol`);
}

/**
 * The page's receipt join for every image's attachment port. Per image it merges two
 * id-ordered streams: the guest's attachments and withdrawals on the port, and the owner's
 * dispositions on its page channel. It also serves the image's pipe notices and cursor posts,
 * which outlive the image while its root lives. Its one release is the only place a page end closes.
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

  /**
   * Every live image of root `rootPid`, or of every root when `undefined`, has had each notice it
   * counted so far dispatched. A released join's undelivered notices are gone for good.
   */
  noticesArrived(rootPid: number | undefined): boolean {
    for (const join of this.joins.values()) {
      if (rootPid !== undefined && join.rootPid !== rootPid) continue;
      if (join.dispatched < this.host.announced(join.key)) return false;
    }
    return true;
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
      this.drained(join);
    };
  }

  private message(join: Join, message: AttachmentPortMessage): void {
    if (message?.type === AttachmentPortType.PIPE) return this.pipe(join, message.handle);
    if (message?.type === AttachmentPortType.CURSOR) return this.cursor(join, message);
    if (message?.type === AttachmentPortType.CURSOR_WITHDRAWN)
      return this.notice(join, () => this.withdrawn(message.cursor));
    if (
      message?.type !== AttachmentPortType.ATTACH &&
      message?.type !== AttachmentPortType.WITHDRAWN
    )
      return;
    if (join.state === "violated") return;
    const id = message.id;
    if (!Number.isSafeInteger(id) || id < 1) return this.violate(join);
    // The port has passed a waiting payload's id without its attachment.
    for (const waiting of join.waiting.keys()) if (waiting < id) return this.violate(join);
    if (message.type === AttachmentPortType.WITHDRAWN) {
      if (id < join.portThrough) return this.violate(join);
      join.portThrough = id;
      join.stored.delete(id);
      return;
    }
    if (id <= join.portThrough) return this.violate(join);
    join.portThrough = id;
    // Arrived after its stop's drain gave up on it: the payload was refused already.
    if (join.abandoned && id <= join.abandoned.attached) return;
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

  /** A synthetic file's offset cell, kept for the kernel while the image's root lives. */
  private cursor(join: Join, message: { readonly cursor: unknown; readonly cell: unknown }): void {
    this.notice(join, () => {
      if (!this.host.rootLive(join.rootPid)) return "rejected";
      this.host.postCursor?.(join.rootPid, message.cursor, message.cell);
      return "accepted";
    });
  }

  private withdrawn(cursor: unknown): PipeNoticeDisposition {
    this.host.withdrawCursor?.(cursor);
    return "accepted";
  }

  private pipe(join: Join, handle: unknown): void {
    this.notice(join, (seq) => {
      try {
        this.host.receivedPipe?.(join.key, seq, handle);
      } catch (error) {
        this.host.report(error);
      }
      if (!this.host.rootLive(join.rootPid)) return "rejected";
      return this.host.attachPipe(handle, join.rootPid);
    });
  }

  /**
   * One counted notice: it takes the next sequence number, and its disposition is forwarded to the
   * owner, whose pipe fence compares what was dispatched with what the image counted.
   */
  private notice(join: Join, dispose: (seq: number) => PipeNoticeDisposition): void {
    const seq = ++join.dispatched;
    let disposition: PipeNoticeDisposition = "rejected";
    try {
      disposition = dispose(seq);
    } catch {
      disposition = "rejected";
    }
    try {
      this.host.forward(join.key, seq, disposition);
    } finally {
      this.settle(join);
      this.noticed(join);
    }
  }

  private noticed(join: Join): void {
    try {
      this.host.noticed?.(join.rootPid);
    } catch (error) {
      this.host.report(error);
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
    const alreadyDisposed = id <= join.disposedThrough;
    this.disposed(join, id);
    if (!needsAttachment) return Promise.resolve(undefined);
    const stored = join.stored.get(id);
    if (stored) {
      join.stored.delete(id);
      return Promise.resolve(stored);
    }
    if (join.abandoned && id <= join.abandoned.attached) return Promise.reject(lost());
    // The port delivered this id (or a later one) already, or this id was already claimed/refused.
    if (join.portThrough >= id || alreadyDisposed || join.waiting.has(id)) {
      this.violate(join);
      return Promise.reject(violation(key));
    }
    const { promise, resolve, reject } = Promise.withResolvers<SpawnAttachment>();
    join.waiting.set(id, { resolve, reject });
    return promise;
  }

  /** The owner refused request `id`: its attachment, stored or still to arrive, is discarded. */
  refused(key: number, id: number): void {
    const join = this.joins.get(key);
    if (!join) return;
    this.disposed(join, id);
    join.stored.delete(id);
  }

  /** Non-fallible disposition advance (e.g. preset-outcome FORK_EXIT): never rejects or waits. */
  advanceDisposed(key: number, id: number): void {
    const join = this.joins.get(key);
    if (!join) return;
    this.disposed(join, id);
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
    // No attachment is joined any more; a drain still waits for the counted pipe notices.
    this.drained(join);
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
    const noticed =
      join.abandoned !== undefined || join.dispatched >= this.host.announced(join.key);
    if (join.waiting.size === 0 && noticed) {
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
    this.endDrain(join);
    const waiting = Array.from(join.waiting.values());
    join.waiting.clear();
    join.stored.clear();
    join.port.onmessage = null;
    join.port.close();
    const refusal = error ?? new ProcessError(ProcessErrno.SRCH, "attachment join is released");
    for (const entry of waiting) entry.reject(refusal);
    this.host.released?.(join.key);
    this.noticed(join);
  }

  /**
   * A stopping image's Worker is about to be terminated, and the image can no longer have a
   * request admitted. Waits at most `capMs` for the attachments and pipe notices it had
   * counted so far; nothing it counts later is waited for. Returns undefined, with no wait and
   * no timer, when nothing counted is missing or `capMs` is 0. Call `terminated` after the
   * Worker ends.
   */
  drain(key: number, capMs: number): Promise<void> | undefined {
    const join = this.joins.get(key);
    if (!join || capMs <= 0) return undefined;
    const target = this.counted(join);
    if (arrived(join, target)) return undefined;
    this.endDrain(join);
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(() => this.endDrain(join), capMs);
    join.drain = { target, done: resolve, timer };
    return promise;
  }

  /**
   * The image's Worker has ended, so its counts are final. Whatever it counted and the port
   * has not delivered was lost with it: refuse at once every payload waiting on, or still to
   * claim, such an attachment, and stop waiting for such notices.
   */
  terminated(key: number): void {
    const join = this.joins.get(key);
    if (!join) return;
    const target = this.counted(join);
    if (arrived(join, target)) return;
    join.abandoned = target;
    for (const [id, waiting] of Array.from(join.waiting)) {
      if (id > target.attached) continue;
      join.waiting.delete(id);
      waiting.reject(lost());
    }
    this.settle(join);
  }

  /** What the image has counted so far: posted attachments and pipe notices. */
  private counted(join: Join): DrainTarget {
    return { attached: this.host.attached(join.key), announced: this.host.announced(join.key) };
  }

  private drained(join: Join): void {
    if (join.drain && arrived(join, join.drain.target)) this.endDrain(join);
  }

  private endDrain(join: Join): void {
    const drain = join.drain;
    if (!drain) return;
    join.drain = undefined;
    clearTimeout(drain.timer);
    drain.done();
  }
}

/**
 * Every message counted by `target` has been dispatched on the port. A violated join joins no
 * attachment, so only its pipe notices are waited for.
 */
function arrived(join: Join, target: DrainTarget): boolean {
  const attachments = join.state === "violated" || join.portThrough >= target.attached;
  return attachments && join.dispatched >= target.announced;
}

function lost(): ProcessError {
  return new ProcessError(ProcessErrno.SRCH, "attachment was lost when its image stopped");
}
