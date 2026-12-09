// The DNS rows' loopback upstream and the small DNS message codec the rows speak, written from
// RFC 1035, 6891 and 8914 rather than from the relay's own code. The upstream answers from a
// scripted zone, records every question it receives (so a row can assert that no query left the
// relay), and closes with its row.
import { createSocket } from "node:dgram";
import { ipv6Bytes } from "../lab/dns.ts";
import { onTeardown } from "./rows.ts";

export const RecordType = {
  A: 1,
  NS: 2,
  CNAME: 5,
  HINFO: 13,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  OPT: 41,
  HTTPS: 65,
} as const;
export const Rcode = { NOERROR: 0, FORMERR: 1, SERVFAIL: 2, NXDOMAIN: 3, NOTIMP: 4 } as const;
export const DnsClass = { IN: 1, CH: 3 } as const;
/** RFC 8914 info codes. */
export const Ede = { BLOCKED: 15, PROHIBITED: 18 } as const;

const HEADER_BYTES = 12;
const EDE_OPTION = 15;
const QR = 0x8000;
const AUTHORITATIVE = 0x0400;
const RECURSION_DESIRED = 0x0100;
const RECURSION_AVAILABLE = 0x0080;
const RCODE_MASK = 0x000f;
const POINTER = 0xc0;
const OPT_PAYLOAD = 1232;
const TTL = 60;

export interface DnsRecord {
  readonly name: string;
  readonly type: number;
  readonly data: Uint8Array;
  readonly dnsClass: number;
}

/** One scripted reply: its code and the three record sections, or no reply at all. */
export interface Scripted {
  readonly drop?: boolean;
  readonly rcode?: number;
  readonly answers?: readonly DnsRecord[];
  readonly authority?: readonly DnsRecord[];
  readonly additional?: readonly DnsRecord[];
}

/** Replies by lowercase name, then by question type. A missing name is NXDOMAIN. */
export type Zone = Readonly<Record<string, Readonly<Record<number, Scripted>>>>;

export const rdata = {
  a: (address: string): Uint8Array => Uint8Array.from(address.split(".").map(Number)),
  aaaa: (address: string): Uint8Array => new Uint8Array(ipv6Bytes(address)),
  name: (name: string): Uint8Array => encodeName(name),
  txt: (text: string): Uint8Array => Uint8Array.from([text.length].concat(Array.from(Buffer.from(text)))),
  mx: (preference: number, exchange: string): Uint8Array =>
    Buffer.concat([u16(preference), encodeName(exchange)]),
};

export function record(
  name: string,
  type: number,
  data: Uint8Array,
  dnsClass: number = DnsClass.IN,
): DnsRecord {
  return { name, type, data, dnsClass };
}

function u16(value: number): Buffer {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(value);
  return bytes;
}

function encodeName(name: string): Buffer {
  const labels = name.split(".").filter((label) => label.length > 0);
  return Buffer.concat(
    labels.map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])).concat([
      Buffer.from([0]),
    ]),
  );
}

function encodeRecord(entry: DnsRecord): Buffer {
  const fixed = Buffer.alloc(10);
  fixed.writeUInt16BE(entry.type, 0);
  fixed.writeUInt16BE(entry.dnsClass, 2);
  fixed.writeUInt32BE(TTL, 4);
  fixed.writeUInt16BE(entry.data.length, 8);
  return Buffer.concat([encodeName(entry.name), fixed, entry.data]);
}

export interface QueryOptions {
  readonly id?: number;
  /** Adds an OPT record, so the reply can carry an Extended DNS Error. Default true. */
  readonly edns?: boolean;
}

/** A recursive query with one class-IN question. */
export function encodeQuery(
  name: string,
  type: number,
  options: QueryOptions = {},
): Uint8Array<ArrayBuffer> {
  const edns = options.edns ?? true;
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt16BE(options.id ?? 0x2a2a, 0);
  header.writeUInt16BE(RECURSION_DESIRED, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(edns ? 1 : 0, 10);
  const question = Buffer.concat([encodeName(name), u16(type), u16(DnsClass.IN)]);
  const opt = Buffer.concat([Buffer.from([0]), u16(RecordType.OPT), u16(OPT_PAYLOAD), Buffer.alloc(6)]);
  return Uint8Array.from(Buffer.concat([header, question].concat(edns ? [opt] : [])));
}

export interface DecodedRecord {
  readonly name: string;
  readonly type: number;
  readonly data: Uint8Array;
}

export interface Decoded {
  readonly id: number;
  readonly flags: number;
  readonly rcode: number;
  readonly questions: readonly { readonly name: string; readonly type: number }[];
  readonly answers: readonly DecodedRecord[];
  readonly authority: readonly DecodedRecord[];
  readonly additional: readonly DecodedRecord[];
  /** The Extended DNS Error info code in the reply's OPT, if any. */
  readonly ede?: number;
}

class Reader {
  offset = HEADER_BYTES;
  constructor(readonly bytes: Buffer) {}

  name(): string {
    const labels: string[] = [];
    let offset = this.offset;
    let jumped = false;
    for (let hops = 0; hops < 128; hops++) {
      const length = this.bytes[offset]!;
      if (length === 0) {
        if (!jumped) this.offset = offset + 1;
        return labels.join(".");
      }
      if ((length & POINTER) === POINTER) {
        if (!jumped) this.offset = offset + 2;
        jumped = true;
        offset = this.bytes.readUInt16BE(offset) & 0x3fff;
        continue;
      }
      labels.push(this.bytes.subarray(offset + 1, offset + 1 + length).toString("latin1"));
      offset += length + 1;
    }
    throw new Error("name compression loop");
  }

  u16(): number {
    const value = this.bytes.readUInt16BE(this.offset);
    this.offset += 2;
    return value;
  }

  record(): DecodedRecord {
    const name = this.name();
    const type = this.u16();
    this.offset += 6;
    const length = this.u16();
    const data = new Uint8Array(this.bytes.subarray(this.offset, this.offset + length));
    this.offset += length;
    return { name, type, data };
  }
}

export function decode(message: Uint8Array): Decoded {
  const bytes = Buffer.from(message);
  const reader = new Reader(bytes);
  const count = (index: number) => bytes.readUInt16BE(4 + 2 * index);
  const questions = Array.from({ length: count(0) }, () => {
    const name = reader.name();
    const type = reader.u16();
    reader.u16();
    return { name, type };
  });
  const section = (length: number) => Array.from({ length }, () => reader.record());
  const answers = section(count(1));
  const authority = section(count(2));
  const additional = section(count(3));
  const flags = bytes.readUInt16BE(2);
  const opt = additional.find((entry) => entry.type === RecordType.OPT);
  return {
    id: bytes.readUInt16BE(0),
    flags,
    rcode: flags & RCODE_MASK,
    questions,
    answers,
    authority,
    additional,
    ...(opt ? edeFrom(opt.data) : {}),
  };
}

function edeFrom(options: Uint8Array): { ede?: number } {
  const bytes = Buffer.from(options);
  for (let offset = 0; offset + 4 <= bytes.length; ) {
    const code = bytes.readUInt16BE(offset);
    const length = bytes.readUInt16BE(offset + 2);
    if (code === EDE_OPTION) return { ede: bytes.readUInt16BE(offset + 4) };
    offset += 4 + length;
  }
  return {};
}

export interface Upstream {
  readonly address: { readonly host: string; readonly port: number };
  /** Every question received, in order, as `name/type`. */
  readonly questions: string[];
}

/** Starts the loopback upstream for the current row. It closes in the row's teardown. */
export async function upstream(zone: Zone): Promise<Upstream> {
  const socket = createSocket("udp4");
  const questions: string[] = [];
  socket.on("message", (message, peer) => {
    const query = decode(message);
    const question = query.questions[0];
    if (!question) return;
    const name = question.name.toLowerCase();
    questions.push(`${name}/${question.type}`);
    const scripted = zone[name]?.[question.type] ?? (zone[name] ? {} : { rcode: Rcode.NXDOMAIN });
    if (scripted.drop) return;
    socket.send(answer(message, scripted), peer.port, peer.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  onTeardown(() => new Promise<void>((resolve) => socket.close(() => resolve())));
  return { address: { host: "127.0.0.1", port: socket.address().port }, questions };
}

function answer(query: Buffer, scripted: Scripted): Buffer {
  const reader = new Reader(query);
  reader.name();
  const questionEnd = reader.offset + 4;
  const answers = scripted.answers ?? [];
  const authority = scripted.authority ?? [];
  const additional = scripted.additional ?? [];
  const header = Buffer.alloc(HEADER_BYTES);
  query.copy(header, 0, 0, 2);
  const flags = QR | AUTHORITATIVE | RECURSION_AVAILABLE | (query.readUInt16BE(2) & RECURSION_DESIRED);
  header.writeUInt16BE(flags | (scripted.rcode ?? Rcode.NOERROR), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(authority.length, 8);
  header.writeUInt16BE(additional.length, 10);
  const records = answers.concat(authority, additional).map(encodeRecord);
  return Buffer.concat([header, query.subarray(HEADER_BYTES, questionEnd)].concat(records));
}
