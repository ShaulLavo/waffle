// One bound UDP port of the virtual namespace. Rust owns the port table and the whole-record
// receive queue; this edge only forwards calls and the first-record and failure events.
import { moduleAddress } from "./address.js";
import type { NetworkModule } from "./owner.js";
import { IpFamily } from "./net-constants.js";
import type { PeerAddr } from "./protocol.js";

/** `net_udp_send` results. */
export const DatagramDelivery = {
  /** The receiver had no room: the whole record is gone, as UDP drops it. */
  Dropped: 0,
  Queued: 1,
  /** Queued into an empty queue: the receiver turned readable. */
  First: 2,
} as const;
export type DatagramDelivery = (typeof DatagramDelivery)[keyof typeof DatagramDelivery];

/** Module address kinds of the loopback sources a receiver can see. */
const SourceKind = {
  "127.0.0.1": 4,
  "::1": 6,
  "::ffff:127.0.0.1": 46,
} as const satisfies Record<string, number>;
type DatagramSource = keyof typeof SourceKind;

/** The bound socket's side of its port. */
export interface DatagramReceiver {
  /** The source it sees for `family` traffic from `port`, or undefined when it refuses it. */
  sourceFor(family: IpFamily, port: number): PeerAddr | undefined;
  /** The first record arrived in an empty queue. */
  readable(): void;
  /** The network module failed; queued records are lost. Called at most once. */
  reset(): void;
}

/** A queued record's payload length and the source its receiver sees. */
export interface DatagramHead {
  readonly length: number;
  readonly source: PeerAddr;
}

type Guard = <T>(operation: () => T, failed: T) => T;

export class DatagramPort {
  private closed = false;
  private failed = false;
  constructor(
    private readonly module: NetworkModule,
    private readonly id: number,
    /** The bound address, wildcard included, with its port. */
    readonly local: PeerAddr,
    private readonly receiver: DatagramReceiver,
    private readonly guard: Guard,
    private readonly release: () => void,
  ) {}

  get live(): boolean {
    return !this.closed && !this.failed;
  }

  /** Receive buffer in bytes; records already queued stay. */
  limit(bytes: number): void {
    if (!this.live) return;
    this.guard(() => this.module.call("net_udp_limit", this.id, bytes), 0);
  }

  /**
   * Queue one datagram of `family` traffic from loopback port `port`, or drop it whole when the
   * receiver is full. Undefined when no socket here accepts it, the case ICMP reports as refused.
   */
  deliver(family: IpFamily, port: number, bytes: Uint8Array): DatagramDelivery | undefined {
    if (!this.live) return undefined;
    const source = this.receiver.sourceFor(family, port);
    if (!source) return undefined;
    const kind = SourceKind[source.address as DatagramSource];
    const result = this.guard(
      () => this.module.send("net_udp_send", bytes, this.id, kind, source.port),
      DatagramDelivery.Dropped,
    );
    if (result === DatagramDelivery.First) this.receiver.readable();
    if (result === DatagramDelivery.First || result === DatagramDelivery.Queued) return result;
    return DatagramDelivery.Dropped;
  }

  /** The oldest record, or undefined when none is queued. */
  head(): DatagramHead | undefined {
    if (!this.live) return undefined;
    const head = this.guard(() => this.module.addressOf("net_udp_head", this.id), undefined);
    if (!head || head.status < 0) return undefined;
    return { length: head.status, source: moduleAddress(head.bytes) };
  }

  /** Copy at most `length` payload bytes of the oldest record, taking the record if `consume`. */
  take(length: number, consume: boolean): Uint8Array {
    if (!this.live) return new Uint8Array(0);
    const bytes = this.guard(
      () => this.module.read("net_udp_take", this.id, length, consume ? 1 : 0),
      0,
    );
    return typeof bytes === "number" ? new Uint8Array(0) : bytes;
  }

  /** Terminal module failure: report a reset once and never call the module again. */
  fail(): DatagramReceiver | undefined {
    if (!this.live) return undefined;
    this.failed = true;
    return this.receiver;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.release();
    if (!this.failed) this.guard(() => this.module.call("net_udp_close", this.id), 0);
  }
}
