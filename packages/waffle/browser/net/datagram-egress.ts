// The outbound UDP association of one datagram socket. It opens through the egress record of the
// socket's first external send and stays bound to that record. It holds the datagrams the socket
// committed until the page's carrier takes them, and hands received datagrams back synchronously.
// The socket's open file description owns it: last close, namespace retirement and runtime
// disposal release it.
import {
  netErrorErrno,
  type NetDatagramAssociation,
  type NetDatagramEgress,
  type NetDatagramTarget,
  type NetworkEgress,
} from "./outbound.js";
import type { PeerAddr } from "./protocol.js";

/** Committed datagrams one socket holds for its carrier, alongside the `SO_SNDBUF` byte bound. */
export const EGRESS_RECORDS = 64;

/** `open` family of an association. */
export const EgressFamily = { V4: 4, V6: 6 } as const;
export type EgressFamily = (typeof EgressFamily)[keyof typeof EgressFamily];

/** What a link needs from its socket. */
export interface EgressLinkHost {
  /** The socket's `SO_SNDBUF`: the bytes of committed datagrams its link holds. */
  readonly sndBuf: number;
  /** A datagram arrived from `from`; the socket filters and queues it, or drops it whole. */
  received(from: PeerAddr, bytes: Uint8Array): void;
  /** The carrier took committed datagrams, so a parked sender may find room. */
  drained(): void;
  /** The association failed or closed under the socket; `errno` becomes its pending error. */
  ended(link: DatagramEgressLink, errno: number): void;
}

interface Committed {
  readonly target: NetDatagramTarget;
  readonly bytes: Uint8Array;
}

/** The failure code page code attached to an error, if any. */
function failureCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function closeQuietly(association: NetDatagramAssociation): void {
  try {
    association.close();
  } catch {
    // The association is gone either way; page code failing to close it changes nothing here.
  }
}

export class DatagramEgressLink {
  private readonly committed: Committed[] = [];
  private committedBytes = 0;
  private association: NetDatagramAssociation | undefined;
  /** Waiting for the carrier's `writable()` before handing over more. */
  private waiting = false;
  private released = false;
  private readonly opening = new AbortController();

  constructor(
    /** The egress record the association opens with; only that record may send on it. */
    readonly record: NetworkEgress,
    private readonly family: EgressFamily,
    private readonly host: EgressLinkHost,
  ) {}

  /**
   * Ask the page for the association. The socket installs the link and commits its first
   * datagram before this runs, so an adapter that throws synchronously fails the link the same
   * way as a rejected open: the datagram is dropped and the failure becomes a pending error.
   */
  open(egress: NetDatagramEgress): void {
    void this.attach(egress);
  }

  private async attach(egress: NetDatagramEgress): Promise<void> {
    let association: NetDatagramAssociation;
    try {
      association = await egress.open(this.family, this.opening.signal);
    } catch (error) {
      this.fail(failureCode(error));
      return;
    }
    if (this.released) {
      closeQuietly(association);
      return;
    }
    this.association = association;
    association.onDatagram((from, bytes) => {
      if (!this.released) this.host.received(from, bytes);
    });
    association.closed.then(
      (error) => this.fail(error?.code),
      (error: unknown) => this.fail(failureCode(error)),
    );
    this.flush();
  }

  /** Whether one more datagram fits: under the record bound and under `SO_SNDBUF` bytes. */
  get room(): boolean {
    return this.committed.length < EGRESS_RECORDS && this.committedBytes < this.host.sndBuf;
  }

  /**
   * Whether `SO_SNDBUF` growing from `previous` lets a refused datagram fit: the queue holds
   * something (an empty one admits any datagram), a record slot is free, and the byte bound moved
   * up to at least what is committed, where a zero-length datagram already fits.
   */
  grewFrom(previous: number): boolean {
    const count = this.committed.length;
    if (count === 0 || count >= EGRESS_RECORDS) return false;
    return this.host.sndBuf > previous && this.committedBytes <= this.host.sndBuf;
  }

  /**
   * Commit one datagram, or refuse it while the queue is full. An empty queue admits any size.
   * A committed datagram is never reported retryable: the carrier takes it, or it is dropped
   * with the association.
   */
  commit(target: NetDatagramTarget, bytes: Uint8Array): boolean {
    if (this.released) return false;
    const count = this.committed.length;
    const fits =
      count === 0 ||
      (count < EGRESS_RECORDS && this.committedBytes + bytes.byteLength <= this.host.sndBuf);
    if (!fits) return false;
    this.committed.push({ target, bytes: bytes.slice() });
    this.committedBytes += bytes.byteLength;
    this.flush();
    return true;
  }

  /** Hand committed datagrams to the carrier while it is under its threshold. */
  private flush(): void {
    const association = this.association;
    if (!association || this.waiting) return;
    let sent = 0;
    // Release empties the queue, so a failure inside `trySend` also ends the loop.
    while (this.committed.length > 0) {
      const head = this.committed[0]!;
      if (!this.trySend(association, head)) break;
      this.committed.shift();
      this.committedBytes -= head.bytes.byteLength;
      sent++;
    }
    if (this.committed.length > 0) this.waitWritable(association);
    if (sent > 0) this.host.drained();
  }

  private trySend(association: NetDatagramAssociation, datagram: Committed): boolean {
    try {
      return association.trySend(datagram.target, datagram.bytes);
    } catch (error) {
      this.fail(failureCode(error));
      return false;
    }
  }

  private waitWritable(association: NetDatagramAssociation): void {
    this.waiting = true;
    const resume = () => {
      this.waiting = false;
      this.flush();
    };
    Promise.resolve()
      .then(() => association.writable())
      .then(resume, (error: unknown) => this.fail(failureCode(error)));
  }

  /** The association failed or closed under the socket: drop what is committed and report. */
  private fail(code: string | undefined): void {
    if (this.released) return;
    this.release();
    this.host.ended(this, netErrorErrno(code));
  }

  /** Release everything: drop committed datagrams, abort an open in flight, close the carrier. */
  release(): void {
    if (this.released) return;
    this.released = true;
    this.committed.length = 0;
    this.committedBytes = 0;
    this.opening.abort();
    const association = this.association;
    this.association = undefined;
    if (association) closeQuietly(association);
  }
}
