// One bound UDP port of the virtual namespace. Rust owns the port table and the whole-record
// receive queue; this edge only forwards calls and the first-record and failure events.
import type { NetworkModule } from "./owner.js";
import { IpFamily } from "./net-constants.js";
import type { NetworkEgress } from "./outbound.js";
import type { PeerAddr } from "./protocol.js";
import { formatIpv6Bytes, parseIpv4Bytes, parseIpv6Bytes } from "./socket-lane-layout.js";

/** `net_udp_send` results. */
export const DatagramDelivery = {
  /** The receiver had no room: the whole record is gone, as UDP drops it. */
  Dropped: 0,
  Queued: 1,
  /** Queued into an empty queue: the receiver turned readable. */
  First: 2,
} as const;
export type DatagramDelivery = (typeof DatagramDelivery)[keyof typeof DatagramDelivery];

/** Source family values of `net_udp_send` and of the module's encoded addresses. */
const SourceFamily = { V4: 4, V6: 6 } as const;
/** An encoded address: family (u32 LE), port (u32 LE), then the 4- or 16-byte address. */
const ADDRESS_PORT_OFFSET = 4;
const ADDRESS_IP_OFFSET = 8;
const IPV6_BYTES = 16;
/** `net_udp_send` takes the source address as four big-endian 32-bit words. */
const WORD_BYTES = Uint32Array.BYTES_PER_ELEMENT;

/** A source address as `net_udp_send` takes it: its family, then four big-endian words. */
type SourceWords = readonly [number, number, number, number, number];

function encodeSource(source: Omit<PeerAddr, "port">): SourceWords | undefined {
  const v4 = source.family === IpFamily.V4;
  const bytes = v4 ? parseIpv4Bytes(source.address) : parseIpv6Bytes(source.address);
  if (!bytes) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (index: number) => {
    const offset = index * WORD_BYTES;
    return offset < bytes.byteLength ? view.getUint32(offset) : 0;
  };
  return [v4 ? SourceFamily.V4 : SourceFamily.V6, word(0), word(1), word(2), word(3)];
}

/** Every loopback delivery names one of these sources, so they are encoded once. */
const LOOPBACK_SOURCES = new Map(
  Array.from(
    [
      { address: "127.0.0.1", family: IpFamily.V4 },
      { address: "::1", family: IpFamily.V6 },
      { address: "::ffff:127.0.0.1", family: IpFamily.V6 },
    ],
    (source) => [source.address, encodeSource(source)!] as const,
  ),
);

/** Decode the source of a queued record from the module's encoded address. */
function recordSource(bytes: Uint8Array): PeerAddr {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const port = data.getUint32(ADDRESS_PORT_OFFSET, true);
  if (data.getUint32(0, true) === SourceFamily.V4) {
    const at = ADDRESS_IP_OFFSET;
    const address = `${bytes[at]}.${bytes[at + 1]}.${bytes[at + 2]}.${bytes[at + 3]}`;
    return { address, family: IpFamily.V4, port };
  }
  const ip = bytes.subarray(ADDRESS_IP_OFFSET, ADDRESS_IP_OFFSET + IPV6_BYTES);
  return { address: formatIpv6Bytes(ip), family: IpFamily.V6, port };
}

/** The bound socket's side of its port. */
export interface DatagramReceiver {
  /** The source it sees for `family` traffic from `port`, or undefined when it refuses it. */
  sourceFor(family: IpFamily, port: number): PeerAddr | undefined;
  /** The first record arrived in an empty queue. */
  readable(): void;
  /**
   * A kernel service's port takes each datagram itself instead of queueing it, with the sending
   * socket's binding and the egress record its process held at the send.
   */
  serve?(
    source: PeerAddr,
    bytes: Uint8Array,
    binding: DatagramPort,
    egress: NetworkEgress | undefined,
  ): void;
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
  private readonly closeWatchers = new Set<() => void>();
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
   * `from` and `egress` are the sending socket's binding and its process's record; a kernel
   * service's port hands the datagram to the service with them.
   */
  deliver(
    family: IpFamily,
    port: number,
    bytes: Uint8Array,
    from?: DatagramPort,
    egress?: NetworkEgress,
  ): DatagramDelivery | undefined {
    if (!this.live) return undefined;
    const source = this.receiver.sourceFor(family, port);
    if (!source) return undefined;
    if (!this.receiver.serve) return this.queue(source, bytes);
    if (!from) return DatagramDelivery.Dropped;
    this.receiver.serve(source, bytes, from, egress);
    return DatagramDelivery.Queued;
  }

  /** Call `watcher` once when this port closes or fails. Returns the unsubscribe. */
  watchClose(watcher: () => void): () => void {
    if (!this.live) {
      watcher();
      return () => {};
    }
    this.closeWatchers.add(watcher);
    return () => this.closeWatchers.delete(watcher);
  }

  private ended(): void {
    const watchers = Array.from(this.closeWatchers);
    this.closeWatchers.clear();
    for (const watcher of watchers) watcher();
  }

  /** Queue one datagram from `source` as the receiver sees it, or drop it whole. */
  queue(source: PeerAddr, bytes: Uint8Array): DatagramDelivery {
    if (!this.live) return DatagramDelivery.Dropped;
    const words = LOOPBACK_SOURCES.get(source.address) ?? encodeSource(source);
    if (!words) return DatagramDelivery.Dropped;
    const [family, a, b, c, d] = words;
    const result = this.guard(
      () => this.module.send("net_udp_send", bytes, this.id, family, source.port, a, b, c, d),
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
    return { length: head.status, source: recordSource(head.bytes) };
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

  /** Terminal module failure: queued records are lost and the module is never called again. */
  fail(): void {
    this.failed = true;
    this.ended();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.release();
    if (!this.failed) this.guard(() => this.module.call("net_udp_close", this.id), 0);
    this.ended();
  }
}
