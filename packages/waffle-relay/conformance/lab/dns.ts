// Scripted lab resolver: answers A and AAAA per name from a JSON table, rotates through listed
// answers, or fails one family on purpose (SERVFAIL, a dropped query, a late answer). Authoritative for everything it is asked;
// nothing leaves the lab. Usage: bun dns.ts <table.json> [port=53]
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";

/**
 * An address list, or a failure for this family. `delay` answers late (resolver timeout rows);
 * `rotate` answers its lists in turn, one per query for this name and family, then starts over.
 */
export type Answer =
  | readonly string[]
  | "servfail"
  | "drop"
  | { readonly delay: number; readonly addresses: readonly string[] }
  | { readonly rotate: readonly (readonly string[])[] };
export type Table = Readonly<Record<string, { readonly A?: Answer; readonly AAAA?: Answer }>>;

const A = 1;
const AAAA = 28;
/**
 * Every answer's TTL. Nonzero, as real answers are: a client's resolver keeps a name it learned
 * from a zero-TTL answer for no time at all (Waffle's kernel name hints, for one).
 */
const TTL_SECONDS = 60;

function questionEnd(message: Buffer): number {
  let offset = 12;
  while (message[offset]! !== 0) offset += message[offset]! + 1;
  return offset + 5;
}

function questionName(message: Buffer): string {
  const labels: string[] = [];
  for (let offset = 12; message[offset]! !== 0; offset += message[offset]! + 1)
    labels.push(message.subarray(offset + 1, offset + 1 + message[offset]!).toString("latin1"));
  return labels.join(".").toLowerCase();
}

export function ipv6Bytes(address: string): Buffer {
  const [head = "", tail = ""] = address.split("::");
  const parts = (text: string) => (text ? text.split(":") : []);
  const last = parts(address.includes("::") ? tail : head).at(-1) ?? "";
  const v4 = isIPv4(last) ? Buffer.from(last.split(".").map(Number)) : undefined;
  const groups = (text: string) =>
    parts(text)
      .filter((part) => !isIPv4(part))
      .map((part) => Number.parseInt(part, 16));
  const left = groups(head);
  const right = address.includes("::") ? groups(tail) : [];
  const fill = 8 - (v4 ? 2 : 0) - left.length - right.length;
  const words = left.concat(
    Array.from({ length: address.includes("::") ? fill : 0 }, () => 0),
    right,
  );
  const bytes = Buffer.alloc(16);
  words.forEach((word, index) => bytes.writeUInt16BE(word, index * 2));
  if (v4) v4.copy(bytes, 12);
  return bytes;
}

function reply(query: Buffer, rcode: number, type: number, addresses: readonly string[]): Buffer {
  const end = questionEnd(query);
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  header.writeUInt16BE(0x8400 | (query.readUInt16BE(2) & 0x0100) | 0x0080 | rcode, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(rcode ? 0 : addresses.length, 6);
  const records = rcode
    ? []
    : addresses.map((address) => {
        const data = type === A ? Buffer.from(address.split(".").map(Number)) : ipv6Bytes(address);
        const record = Buffer.alloc(12);
        record.writeUInt16BE(0xc00c, 0);
        record.writeUInt16BE(type, 2);
        record.writeUInt16BE(1, 4);
        record.writeUInt32BE(TTL_SECONDS, 6);
        record.writeUInt16BE(data.length, 10);
        return Buffer.concat([record, data]);
      });
  return Buffer.concat([header, query.subarray(12, end)].concat(records));
}

/** The next of `lists` for `key`, advancing its turn in `turns`. */
function rotation(turns: Map<string, number>, key: string, lists: readonly (readonly string[])[]) {
  const turn = turns.get(key) ?? 0;
  turns.set(key, turn + 1);
  return lists[turn % lists.length] ?? [];
}

/**
 * The response for one query, a delay before sending it, or null to drop it. `turns` holds the
 * rotation position per name and family across queries.
 */
export function answer(
  table: Table,
  query: Buffer,
  turns: Map<string, number> = new Map(),
): { delay: number; message: Buffer } | null {
  const type = query.readUInt16BE(questionEnd(query) - 4);
  const name = questionName(query);
  const entry = table[name];
  if (!entry) return { delay: 0, message: reply(query, 3, type, []) };
  if (type !== A && type !== AAAA) return { delay: 0, message: reply(query, 0, type, []) };
  const result = type === A ? entry.A : entry.AAAA;
  if (result === "drop") return null;
  if (result === "servfail") return { delay: 0, message: reply(query, 2, type, []) };
  if (result === undefined) return { delay: 0, message: reply(query, 0, type, []) };
  if ("delay" in result)
    return { delay: result.delay, message: reply(query, 0, type, result.addresses) };
  if ("rotate" in result) {
    const addresses = rotation(turns, `${name}/${type}`, result.rotate);
    return { delay: 0, message: reply(query, 0, type, addresses) };
  }
  return { delay: 0, message: reply(query, 0, type, result) };
}

if (import.meta.main) {
  const table: Table = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
  const socket = createSocket("udp4");
  const turns = new Map<string, number>();
  socket.on("message", (message, peer) => {
    const result = answer(table, message, turns);
    console.log(
      JSON.stringify({
        name: questionName(message),
        type: message.readUInt16BE(questionEnd(message) - 4),
        result: result ? "answered" : "dropped",
      }),
    );
    if (!result) return;
    setTimeout(() => socket.send(result.message, peer.port, peer.address), result.delay);
  });
  socket.bind(Number(process.argv[3] ?? 53), "0.0.0.0", () =>
    console.log(JSON.stringify({ event: "ready" })),
  );
  process.on("SIGTERM", () => process.exit(0));
}
