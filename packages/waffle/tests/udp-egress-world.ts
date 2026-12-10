// The peers and the datagram egress `libc-udp-egress.c` talks to. Guests address the peers at
// 198.51.100.7; the egress maps each virtual port to a peer endpoint of a transport, which is
// real host UDP (`node:dgram`) under Bun and an in-page switch in browsers.
import {
  NetConnectError,
  type NetDatagramAssociation,
  type NetDatagramEgress,
  type NetDatagramTarget,
  type NetworkEgress,
} from "../browser/net/outbound.js";
import { IpFamily } from "../browser/net/net-constants.js";
import type { PeerAddr } from "../browser/net/protocol.js";

const PEER_HOST = "198.51.100.7";
/** Virtual ports of the three peers. */
export const PeerPort = { Echo: 7000, Control: 7001, Probe: 7002 } as const;
type PeerPort = (typeof PeerPort)[keyof typeof PeerPort];
/** The burst the echo peer answers "burst" with. */
const BURST = { count: 16, bytes: 1000, fill: 0x62 } as const;
const PROBE_WAIT_MS = 30_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const Message = {
  Burst: "burst",
  Ready: "ready",
  Released: "released",
  Held: "held",
} as const;

/** One endpoint of a transport: sends to another endpoint's transport port. */
export interface TransportSocket {
  readonly port: number;
  send(bytes: Uint8Array, port: number): void;
  close(): void;
}

/** Moves datagrams between endpoints, each named by its transport port. */
export interface UdpTransport {
  open(onMessage: (bytes: Uint8Array, from: number) => void): Promise<TransportSocket>;
}

/** First port of the in-page switch's endpoints. */
const PAGE_FIRST_PORT = 40_000;

/** An in-page switch: each send arrives in a later task, as a network delivery would. */
export function pageTransport(): UdpTransport {
  const endpoints = new Map<number, (bytes: Uint8Array, from: number) => void>();
  let next = PAGE_FIRST_PORT;
  return {
    async open(onMessage) {
      const port = next++;
      endpoints.set(port, onMessage);
      return {
        port,
        send(bytes, to) {
          const copy = bytes.slice();
          setTimeout(() => endpoints.get(to)?.(copy, port), 0);
        },
        close() {
          endpoints.delete(port);
        },
      };
    },
  };
}

/** One association the egress opened: its record's tag and what happened to it. */
export interface OpenedAssociation {
  readonly tag: string;
  readonly family: 4 | 6;
  closed: boolean;
}

class Signal {
  private waiters: (() => void)[] = [];

  notify(): void {
    for (const wake of this.waiters.splice(0)) wake();
  }

  /** Resolves true once `ready()` holds, or false after `timeoutMs`. */
  async until(ready: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!ready()) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return true;
  }
}

export class UdpEgressWorld {
  readonly opened: OpenedAssociation[] = [];
  /** Burst datagrams any association handed to the kernel. */
  private burstDelivered = 0;
  private gateOpen = true;
  private readonly changed = new Signal();
  private readonly peers = new Map<PeerPort, TransportSocket>();
  private readonly virtualPorts = new Map<number, PeerPort>();
  private readonly sockets = new Set<TransportSocket>();

  constructor(private readonly transport: UdpTransport) {}

  async start(): Promise<void> {
    await this.listen(PeerPort.Echo, (bytes, reply) => this.echo(bytes, reply));
    await this.listen(PeerPort.Control, (_bytes, reply) => void this.control(reply));
    await this.listen(PeerPort.Probe, (_bytes, reply) => void this.probe(reply));
  }

  /** Hold the carrier closed: every association refuses sends until `openGate()`. */
  closeGate(): void {
    this.gateOpen = false;
  }

  openGate(): void {
    this.gateOpen = true;
    this.changed.notify();
  }

  /** Resolves once every opened association closed, or false after `timeoutMs`. */
  allClosed(timeoutMs: number): Promise<boolean> {
    return this.changed.until(() => this.opened.every((entry) => entry.closed), timeoutMs);
  }

  /** A record whose datagram egress opens associations tagged `tag`. */
  egress(tag: string): NetworkEgress {
    const datagram: NetDatagramEgress = {
      open: async (family, signal) => {
        if (signal.aborted) throw new NetConnectError("ECONNRESET", "aborted");
        const entry: OpenedAssociation = { tag, family, closed: false };
        const association = new WorldAssociation(this, entry);
        await association.start();
        this.opened.push(entry);
        return association;
      },
    };
    return { datagram };
  }

  dispose(): void {
    for (const socket of this.sockets) socket.close();
    this.sockets.clear();
  }

  /** @internal */
  get open(): boolean {
    return this.gateOpen;
  }

  /** @internal */
  waitOpen(): Promise<boolean> {
    return this.changed.until(() => this.gateOpen, PROBE_WAIT_MS);
  }

  /** @internal */
  async connect(onMessage: (bytes: Uint8Array, from: number) => void): Promise<TransportSocket> {
    const socket = await this.transport.open(onMessage);
    this.sockets.add(socket);
    return socket;
  }

  /** @internal */
  peerPort(virtual: number): number | undefined {
    return this.peers.get(virtual as PeerPort)?.port;
  }

  /** @internal */
  virtualPort(transportPort: number): number | undefined {
    return this.virtualPorts.get(transportPort);
  }

  /** @internal */
  delivered(bytes: Uint8Array): void {
    if (bytes.byteLength === BURST.bytes) this.burstDelivered++;
    this.changed.notify();
  }

  /** @internal */
  closed(entry: OpenedAssociation, socket: TransportSocket): void {
    entry.closed = true;
    socket.close();
    this.sockets.delete(socket);
    this.changed.notify();
  }

  private async listen(
    port: PeerPort,
    handle: (bytes: Uint8Array, reply: (bytes: Uint8Array) => void) => void,
  ): Promise<void> {
    const socket: TransportSocket = await this.connect((bytes, from) =>
      handle(bytes, (answer) => socket.send(answer, from)),
    );
    this.peers.set(port, socket);
    this.virtualPorts.set(socket.port, port);
  }

  private echo(bytes: Uint8Array, reply: (bytes: Uint8Array) => void): void {
    if (decoder.decode(bytes) !== Message.Burst) return reply(bytes);
    for (let i = 0; i < BURST.count; i++) reply(new Uint8Array(BURST.bytes).fill(BURST.fill));
  }

  private async control(reply: (bytes: Uint8Array) => void): Promise<void> {
    await this.changed.until(() => this.burstDelivered >= BURST.count, PROBE_WAIT_MS);
    reply(encoder.encode(Message.Ready));
  }

  private async probe(reply: (bytes: Uint8Array) => void): Promise<void> {
    const first = this.opened[0];
    const released = await this.changed.until(
      () => first !== undefined && first.closed,
      PROBE_WAIT_MS,
    );
    reply(encoder.encode(released ? Message.Released : Message.Held));
  }
}

class WorldAssociation implements NetDatagramAssociation {
  private socket: TransportSocket | undefined;
  private handler: ((from: PeerAddr, bytes: Uint8Array) => void) | undefined;
  private readonly ended = Promise.withResolvers<NetConnectError | undefined>();

  constructor(
    private readonly world: UdpEgressWorld,
    private readonly entry: OpenedAssociation,
  ) {}

  get closed(): Promise<NetConnectError | undefined> {
    return this.ended.promise;
  }

  async start(): Promise<void> {
    this.socket = await this.world.connect((bytes, from) => this.receive(bytes, from));
  }

  trySend(target: NetDatagramTarget, bytes: Uint8Array): boolean {
    if (!this.world.open) return false;
    const port = target.host === PEER_HOST ? this.world.peerPort(target.port) : undefined;
    // The page's network drops datagrams to hosts it does not know, as an Internet path does.
    if (port !== undefined) this.socket?.send(bytes, port);
    return true;
  }

  async writable(): Promise<void> {
    await this.world.waitOpen();
  }

  onDatagram(handler: (from: PeerAddr, bytes: Uint8Array) => void): void {
    this.handler = handler;
  }

  close(): void {
    if (this.entry.closed || !this.socket) return;
    this.world.closed(this.entry, this.socket);
    this.ended.resolve(undefined);
  }

  private receive(bytes: Uint8Array, from: number): void {
    const port = this.world.virtualPort(from);
    if (port === undefined || this.entry.closed) return;
    this.handler?.({ address: PEER_HOST, family: IpFamily.V4, port }, bytes);
    this.world.delivered(bytes);
  }
}
