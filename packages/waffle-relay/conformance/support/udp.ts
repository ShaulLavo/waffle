// An independent UDP protocol v1 client for `GET /v1/udp`, written from docs/reference.md ("UDP
// protocol v1"). It imports no relay code, so it can drive any server.
import { isIPv4 } from "node:net";
import { WebSocket } from "ws";
import type { RunningServer } from "../launcher.ts";
import { mint } from "./token.ts";
import { trackSocket, type CloseResult } from "./websocket.ts";

/** The route's message cap in both directions. */
export const UDP_MAX_MESSAGE = 66056;
export const UDP_MAX_PAYLOAD = 65527;
/** The largest payload to or from an IPv4 peer: IPv4's length also counts its 20-byte header. */
export const UDP_MAX_IPV4_PAYLOAD = 65507;
export const UDP_MAX_NAME = 253;
const DATAGRAM = 0;
const FAMILY = { 4: 4, 6: 6 } as const;
const OPEN_MS = 15_000;

/** One outbound datagram's peer: an IP literal, and up to two names that may admit it. */
export interface UdpPeer {
  readonly host: string;
  readonly port: number;
  readonly names?: readonly string[];
}

export type UdpOpen =
  | { readonly ok: true; readonly association: WireAssociation }
  | {
      readonly ok: false;
      readonly code: string;
      readonly closed: Promise<CloseResult>;
    };

/** Opens one association and resolves after its reply, or with `carrier-closed` before one. */
export function openUdp(
  server: RunningServer,
  family: 4 | 6,
  options: { readonly token?: string } = {},
): Promise<UdpOpen> {
  const url = server.endpoint.replace(/^http/, "ws") + "v1/udp";
  const ws = new WebSocket(url, { headers: { Origin: server.origin }, perMessageDeflate: false });
  const closed = trackSocket(ws);
  ws.binaryType = "nodebuffer";
  return new Promise<UdpOpen>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("UDP open hung")), OPEN_MS);
    const done = (result: UdpOpen) => {
      clearTimeout(timer);
      resolve(result);
    };
    ws.once("open", () =>
      ws.send(JSON.stringify({ v: 1, token: options.token ?? mint(server.secret), family })),
    );
    void closed.then(() => done({ ok: false, code: "carrier-closed", closed }));
    ws.once("message", (data: Buffer, binary: boolean) => {
      const reply = binary ? {} : (JSON.parse(data.toString()) as Record<string, unknown>);
      if (reply.ok === true) done({ ok: true, association: new WireAssociation(ws, closed) });
      else done({ ok: false, code: String(reply.code), closed });
    });
  });
}

/** One open association. */
export class WireAssociation {
  constructor(
    readonly ws: WebSocket,
    readonly closed: Promise<CloseResult>,
  ) {}

  send(peer: UdpPeer, payload: Uint8Array): void {
    this.ws.send(outbound(peer, payload));
  }

  /** Sends raw bytes as one binary message. */
  raw(message: Uint8Array): void {
    this.ws.send(message);
  }

  /** Round-trips a ping, so every message sent before it has been read by the server. */
  settle(): Promise<void> {
    return new Promise((resolve) => {
      this.ws.once("pong", () => resolve());
      this.ws.ping();
    });
  }
}

/** One outbound frame: type, port, family, address, names, payload. */
export function outbound(peer: UdpPeer, payload: Uint8Array): Buffer {
  const address = addressBytes(peer.host);
  const names = (peer.names ?? []).map((name) => Buffer.from(name, "ascii"));
  const head = Buffer.alloc(1 + 2 + 1);
  head[0] = DATAGRAM;
  head.writeUInt16BE(peer.port, 1);
  head[3] = address.length === 4 ? FAMILY[4] : FAMILY[6];
  const labelled = names.flatMap((name) => [Buffer.from([name.length]), name]);
  return Buffer.concat(
    [head, address, Buffer.from([names.length])].concat(labelled, [Buffer.from(payload)]),
  );
}

function addressBytes(host: string): Buffer {
  if (isIPv4(host)) return Buffer.from(host.split(".").map(Number));
  const [head = "", tail] = host.split("::");
  const groups = (text: string) => (text ? text.split(":") : []);
  const missing = 8 - groups(head).length - groups(tail ?? "").length;
  const all = groups(head).concat(
    Array.from({ length: tail === undefined ? 0 : missing }, () => "0"),
    groups(tail ?? ""),
  );
  const bytes = Buffer.alloc(16);
  all.forEach((group, index) => bytes.writeUInt16BE(parseInt(group, 16), index * 2));
  return bytes;
}

/** A name of exactly `length` bytes, in labels of at most 63 bytes, under `suffix`. */
export function nameOf(length: number, suffix: string): string {
  let name = suffix;
  for (let room = length - name.length; room > 0; room = length - name.length) {
    // Never leave one byte: a label needs two, itself and its dot.
    const label = room === 65 ? 62 : Math.min(63, room - 1);
    name = `${"a".repeat(label)}.${name}`;
  }
  return name;
}
