// Group 3, DNS and transport grants (ADR 008): `POST /v1/dns` against a loopback upstream that
// records every question, and the transport-qualified token claims on the TCP route.
import { expect } from "bun:test";
import { createRelayConnect } from "../../src/tcp-client.ts";
import { createNodeFetch } from "../../src/node-fetch.ts";
import { launch, type RunningServer, type ServerSpec } from "../launcher.ts";
import type { Destination } from "../contract.ts";
import {
  DnsClass,
  Ede,
  Rcode,
  RecordType,
  decode,
  encodeQuery,
  rdata,
  record,
  upstream,
  type Upstream,
  type Zone,
} from "../support/dns.ts";
import { expectClean, row } from "../support/rows.ts";
import { echo, target } from "../support/targets.ts";
import { mint, type Claims } from "../support/token.ts";
import { open } from "../support/websocket.ts";

const DB = "db.conformance.test";
const UDP = "dns.conformance.test";
const WWW = "www.conformance.test";
const REBIND = "rebind.conformance.test";
const ALIAS_PRIVATE = "alias-private.conformance.test";
const OVERRIDE = "private.conformance.test";
const SLOW = "slow.conformance.test";
/** A name the public classifier admits: two labels under an ordinary TLD, served by the lab. */
const PUBLIC = "public.relay-lab.net";
/** Names `dns.public` never admits unless listed, each served by the lab upstream. */
const PRIVATE_NAMES = ["printer", "nas.lan", "unlisted.conformance.test", "db.example"] as const;
const CYCLE = "cycle.conformance.test";
const NON_IN = "non-in.conformance.test";
const COMPETING = "competing.conformance.test";
const NINE_HOPS = "nine.conformance.test";
const EIGHT_HOPS = "eight.conformance.test";
const DNS_MESSAGE = "application/dns-message";
/** The EDNS Padding option code (RFC 7830). */
const EDNS_PADDING = 12;
/** The PTR question type. */
const PTR = 12;

const operator: readonly Destination[] = [
  { host: DB, port: 5432 },
  { host: UDP, port: 53, udp: true },
  { host: WWW, port: 443 },
  { host: REBIND, port: 443 },
  { host: ALIAS_PRIVATE, port: 443 },
  { host: SLOW, port: 443 },
  { host: OVERRIDE, port: 80, connect: { host: "127.0.0.1", port: 9 } },
  { host: CYCLE, port: 443 },
  { host: NON_IN, port: 443 },
  { host: COMPETING, port: 443 },
  { host: NINE_HOPS, port: 443 },
  { host: EIGHT_HOPS, port: 443 },
];

const alias = (owner: string, target: string, dnsClass?: number) =>
  record(owner, RecordType.CNAME, rdata.name(target), dnsClass);
const address = (owner: string, ip: string) => record(owner, RecordType.A, rdata.a(ip));

/** `hops` CNAME links from `question` through `hop-N` names, ending at an A record. */
function chainOf(question: string, hops: number) {
  const names = Array.from({ length: hops }, (_, hop) => `hop-${hop + 1}.cdn.test`);
  const owners = [question].concat(names);
  const links = names.map((target, hop) => alias(owners[hop] as string, target));
  return links.concat([address(owners[hops] as string, "8.8.8.8")]);
}

const privateZone: Zone = Object.fromEntries(
  PRIVATE_NAMES.map((name) => [
    name,
    { [RecordType.TXT]: { answers: [record(name, RecordType.TXT, rdata.txt("internal"))] } },
  ]),
);

const glue = record("ns.conformance.test", RecordType.A, rdata.a("8.8.4.4"));
const zone: Zone = {
  [DB]: {
    [RecordType.A]: {
      answers: [
        record(DB, RecordType.A, rdata.a("8.8.8.8")),
        record(DB, RecordType.HINFO, Uint8Array.from([1, 120, 1, 121])),
        record("evil.conformance.test", RecordType.A, rdata.a("1.2.3.4")),
      ],
      authority: [record("conformance.test", RecordType.NS, rdata.name("ns.conformance.test"))],
      additional: [glue],
    },
    [RecordType.TXT]: { answers: [record(DB, RecordType.TXT, rdata.txt("v=relay"))] },
    [RecordType.MX]: { answers: [record(DB, RecordType.MX, rdata.mx(10, "mx.conformance.test"))] },
  },
  [UDP]: { [RecordType.A]: { answers: [record(UDP, RecordType.A, rdata.a("8.8.4.4"))] } },
  [WWW]: {
    [RecordType.A]: {
      answers: [
        record(WWW, RecordType.CNAME, rdata.name("edge.cdn.test")),
        record("edge.cdn.test", RecordType.A, rdata.a("8.8.4.4")),
        record("other.cdn.test", RecordType.A, rdata.a("9.9.9.9")),
      ],
    },
  },
  [REBIND]: {
    [RecordType.A]: { answers: [record(REBIND, RecordType.A, rdata.a("10.0.0.7"))] },
    [RecordType.AAAA]: { answers: [record(REBIND, RecordType.AAAA, rdata.aaaa("::1"))] },
  },
  [ALIAS_PRIVATE]: {
    [RecordType.A]: {
      answers: [
        record(ALIAS_PRIVATE, RecordType.CNAME, rdata.name("internal.cdn.test")),
        record("internal.cdn.test", RecordType.A, rdata.a("192.168.1.1")),
      ],
    },
  },
  [OVERRIDE]: { [RecordType.A]: { answers: [record(OVERRIDE, RecordType.A, rdata.a("10.0.0.8"))] } },
  [SLOW]: { [RecordType.A]: { drop: true } },
  [PUBLIC]: { [RecordType.A]: { answers: [record(PUBLIC, RecordType.A, rdata.a("8.8.8.8"))] } },
  [CYCLE]: {
    [RecordType.A]: {
      answers: [alias(CYCLE, "loop.cdn.test"), alias("loop.cdn.test", CYCLE)],
    },
  },
  [NON_IN]: {
    [RecordType.A]: {
      answers: [
        alias(NON_IN, "chaos.cdn.test"),
        alias("chaos.cdn.test", "edge.cdn.test", DnsClass.CH),
        address("edge.cdn.test", "8.8.4.4"),
      ],
    },
  },
  [COMPETING]: {
    [RecordType.A]: {
      answers: [
        alias(COMPETING, "first.cdn.test"),
        alias(COMPETING, "second.cdn.test"),
        address("first.cdn.test", "8.8.8.8"),
        address("second.cdn.test", "8.8.4.4"),
      ],
    },
  },
  [NINE_HOPS]: { [RecordType.A]: { answers: chainOf(NINE_HOPS, 9) } },
  [EIGHT_HOPS]: { [RecordType.A]: { answers: chainOf(EIGHT_HOPS, 8) } },
  ...privateZone,
};

interface DnsSetup {
  readonly server: RunningServer;
  readonly upstream: Upstream;
}

async function dnsServer(spec: Partial<ServerSpec> = {}): Promise<DnsSetup> {
  const fixture = await upstream(zone);
  const server = await launch({
    destinations: operator,
    nameservers: [fixture.address],
    ...spec,
    limits: { connectTimeoutMs: 2000, attemptsPerMinute: 1000, ...spec.limits },
  });
  return { server, upstream: fixture };
}

interface Ask {
  readonly token?: string | null;
  readonly origin?: string | null;
  readonly contentType?: string;
  readonly method?: string;
}

async function ask(server: RunningServer, body: Uint8Array<ArrayBuffer> | null, options: Ask = {}) {
  const token = options.token === undefined ? mint(server.secret) : options.token;
  const origin = options.origin === undefined ? server.origin : options.origin;
  const response = await fetch(new URL("v1/dns", server.endpoint), {
    method: options.method ?? "POST",
    headers: {
      ...(origin ? { origin } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": options.contentType ?? DNS_MESSAGE,
    },
    ...(body ? { body } : {}),
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { status: response.status, type: response.headers.get("content-type"), bytes };
}

async function query(server: RunningServer, name: string, type: number, claims?: Claims) {
  const reply = await ask(server, encodeQuery(name, type), {
    token: mint(server.secret, claims),
  });
  expect({ status: reply.status, type: reply.type }).toEqual({ status: 200, type: DNS_MESSAGE });
  return decode(reply.bytes);
}

/** The reply's Answer section as `name type` lines with A addresses spelled out. */
function answers(reply: ReturnType<typeof decode>): string[] {
  return reply.answers.map((entry) =>
    entry.type === RecordType.A
      ? `${entry.name} A ${Array.from(entry.data).join(".")}`
      : `${entry.name} ${entry.type}`,
  );
}

function refusal(reply: ReturnType<typeof decode>) {
  return { rcode: reply.rcode, ede: reply.ede, answers: reply.answers.length };
}

const PROHIBITED = { rcode: Rcode.NXDOMAIN, ede: Ede.PROHIBITED, answers: 0 };
const BLOCKED = { rcode: Rcode.NXDOMAIN, ede: Ede.BLOCKED, answers: 0 };

async function finish({ server }: DnsSetup): Promise<void> {
  await expectClean(server);
  await server.stop();
}

row(
  "g3.dns-answer-rebuilt",
  "a reply keeps only the question's supported records; Authority and Additional are dropped",
  async (context) => {
    const setup = await dnsServer();
    context.carrier("websocket");
    const reply = await query(setup.server, "DB.Conformance.Test", RecordType.A);
    expect({
      id: reply.id,
      rcode: reply.rcode,
      questions: reply.questions,
      answers: answers(reply),
      authority: reply.authority.length,
      additional: reply.additional.map((entry) => entry.type),
      ede: reply.ede,
    }).toEqual({
      id: 0x2a2a,
      rcode: Rcode.NOERROR,
      // The client's own question, spelled as it was asked.
      questions: [{ name: "DB.Conformance.Test", type: RecordType.A }],
      answers: [`${DB} A 8.8.8.8`],
      authority: 0,
      additional: [RecordType.OPT],
      ede: undefined,
    });
    expect(setup.upstream.questions).toEqual([`${DB}/${RecordType.A}`]);
    // Without OPT in the request, the reply carries none.
    const plain = await ask(setup.server, encodeQuery(DB, RecordType.A, { edns: false }));
    expect(decode(plain.bytes).additional).toEqual([]);
    await finish(setup);
  },
);

row(
  "g3.dns-cname-chain",
  "a CNAME chain is kept from the question name; off-chain records are dropped",
  async (context) => {
    const setup = await dnsServer();
    context.carrier("websocket");
    const reply = await query(setup.server, WWW, RecordType.A);
    expect(answers(reply)).toEqual([
      `${WWW} ${RecordType.CNAME}`,
      "edge.cdn.test A 8.8.4.4",
    ]);
    await finish(setup);
  },
);

row(
  "g3.dns-cname-invalid",
  "a CNAME cycle, a non-IN link, competing targets or a ninth hop is SERVFAIL with no records",
  async (context) => {
    const setup = await dnsServer();
    context.carrier("websocket");
    const servfail = { rcode: Rcode.SERVFAIL, ede: undefined, answers: 0 };
    const invalid = [
      await query(setup.server, CYCLE, RecordType.A),
      await query(setup.server, NON_IN, RecordType.A),
      await query(setup.server, COMPETING, RecordType.A),
      await query(setup.server, NINE_HOPS, RecordType.A),
    ];
    expect(invalid.map(refusal)).toEqual([servfail, servfail, servfail, servfail]);
    // Eight hops is the longest chain that answers.
    const eight = answers(await query(setup.server, EIGHT_HOPS, RecordType.A));
    expect(eight.length).toBe(9);
    expect(eight.at(-1)).toBe("hop-8.cdn.test A 8.8.8.8");
    await finish(setup);
  },
);

row(
  "g3.dns-record-types",
  "TXT and MX answer; an unsupported question type gets NOTIMP with no upstream query",
  async (context) => {
    const setup = await dnsServer();
    context.carrier("websocket");
    const text = await query(setup.server, DB, RecordType.TXT);
    const mail = await query(setup.server, DB, RecordType.MX);
    expect([answers(text), answers(mail)]).toEqual([
      [`${DB} ${RecordType.TXT}`],
      [`${DB} ${RecordType.MX}`],
    ]);
    const https = await query(setup.server, DB, RecordType.HTTPS);
    expect(refusal(https)).toEqual({ rcode: Rcode.NOTIMP, ede: undefined, answers: 0 });
    expect(setup.upstream.questions).toEqual([
      `${DB}/${RecordType.TXT}`,
      `${DB}/${RecordType.MX}`,
    ]);
    await finish(setup);
  },
);

row(
  "g3.dns-rebinding",
  "a non-global A or AAAA answer, direct or through a CNAME, is NXDOMAIN with EDE 15",
  async (context) => {
    const setup = await dnsServer();
    context.carrier("websocket");
    const replies = [
      await query(setup.server, REBIND, RecordType.A),
      await query(setup.server, REBIND, RecordType.AAAA),
      await query(setup.server, ALIAS_PRIVATE, RecordType.A),
    ];
    expect(replies.map(refusal)).toEqual([BLOCKED, BLOCKED, BLOCKED]);
    await finish(setup);
  },
);

row(
  "g3.dns-override-name",
  "an override name answers with the resolver's view, private address included",
  async (context) => {
    const setup = await dnsServer();
    context.carrier("websocket");
    const reply = await query(setup.server, OVERRIDE, RecordType.A);
    expect(answers(reply)).toEqual([`${OVERRIDE} A 10.0.0.8`]);
    // An override name still needs token scope.
    const excluded = await query(setup.server, OVERRIDE, RecordType.A, {
      dst: [{ host: DB, port: 5432 }],
    });
    expect(refusal(excluded)).toEqual(PROHIBITED);
    expect(setup.upstream.questions).toEqual([`${OVERRIDE}/${RecordType.A}`]);
    await finish(setup);
  },
);

row(
  "g3.dns-token-excluded-strict",
  "strict scope: a token-excluded or unlisted name is NXDOMAIN with EDE 18 and no upstream query",
  async (context) => {
    const setup = await dnsServer();
    context.carrier("websocket");
    const scoped = { dst: [{ host: DB, port: 5432 }] };
    const replies = [
      await query(setup.server, UDP, RecordType.A, scoped),
      await query(setup.server, PUBLIC, RecordType.A),
      await query(setup.server, "localhost", RecordType.A),
    ];
    expect(replies.map(refusal)).toEqual([PROHIBITED, PROHIBITED, PROHIBITED]);
    // The EDE travels in OPT: a request without EDNS gets the bare NXDOMAIN.
    const plain = await ask(setup.server, encodeQuery(PUBLIC, RecordType.A, { edns: false }));
    const bare = decode(plain.bytes);
    expect([refusal(bare), bare.additional]).toEqual([
      { rcode: Rcode.NXDOMAIN, ede: undefined, answers: 0 },
      [],
    ]);
    expect(setup.upstream.questions).toEqual([]);
    await finish(setup);
  },
);

row(
  "g3.dns-token-excluded-public",
  "dns.public: any public name resolves, but a scoped token still excludes it with no upstream query",
  async (context) => {
    const setup = await dnsServer({ publicDns: true });
    context.carrier("websocket");
    expect(answers(await query(setup.server, PUBLIC, RecordType.A))).toEqual([
      `${PUBLIC} A 8.8.8.8`,
    ]);
    const scoped = { dst: [{ host: DB, port: 5432 }] };
    const replies = [
      await query(setup.server, PUBLIC, RecordType.A, scoped),
      await query(setup.server, UDP, RecordType.A, scoped),
      await query(setup.server, "printer.local", RecordType.A),
      await query(setup.server, "1.0.0.10.in-addr.arpa", PTR),
    ];
    expect(replies.map(refusal)).toEqual([PROHIBITED, PROHIBITED, PROHIBITED, PROHIBITED]);
    expect(setup.upstream.questions).toEqual([`${PUBLIC}/${RecordType.A}`]);
    await finish(setup);
  },
);

row(
  "g3.dns-public-private-names",
  "dns.public never opens a single-label, reserved or private-network name the operator does not list",
  async (context) => {
    const setup = await dnsServer({ publicDns: true });
    context.carrier("websocket");
    const replies = [];
    for (const name of PRIVATE_NAMES) replies.push(await query(setup.server, name, RecordType.TXT));
    expect(replies.map(refusal)).toEqual(PRIVATE_NAMES.map(() => PROHIBITED));
    expect(setup.upstream.questions).toEqual([]);
    // A listed name under a reserved suffix still resolves.
    expect(answers(await query(setup.server, DB, RecordType.A))).toEqual([`${DB} A 8.8.8.8`]);
    await finish(setup);
  },
);

row(
  "g3.dns-claim-scope",
  "DNS scope follows absent, empty, UDP-only and mixed claims",
  async (context) => {
    const setup = await dnsServer({ publicDns: true });
    context.carrier("websocket");
    const resolves = async (name: string, claims: Claims) =>
      (await query(setup.server, name, RecordType.A, claims)).ede === undefined;
    const udpOnly = { dst: [], udp: [{ host: UDP, port: 53 }] };
    const udpWithOperatorTcp = { udp: [{ host: UDP, port: 53 }] };
    const empty = { dst: [], udp: [] };
    const mixed = { dst: [{ host: DB, port: 5432 }], udp: [{ host: UDP, port: 53 }] };
    expect({
      udpOnly: [await resolves(UDP, udpOnly), await resolves(DB, udpOnly)],
      udpWithOperatorTcp: [
        await resolves(DB, udpWithOperatorTcp),
        await resolves(PUBLIC, udpWithOperatorTcp),
      ],
      empty: [await resolves(DB, empty), await resolves(PUBLIC, empty)],
      mixed: [await resolves(DB, mixed), await resolves(UDP, mixed), await resolves(WWW, mixed)],
    }).toEqual({
      udpOnly: [true, false],
      // An absent `dst` keeps the operator's TCP names, not every public name.
      udpWithOperatorTcp: [true, false],
      empty: [false, false],
      mixed: [true, true, false],
    });
    expect(setup.upstream.questions).toEqual([
      `${UDP}/${RecordType.A}`,
      `${DB}/${RecordType.A}`,
      `${DB}/${RecordType.A}`,
      `${UDP}/${RecordType.A}`,
    ]);
    await finish(setup);
  },
);

/** A query padded with an EDNS Padding option to exactly `size` bytes. */
function padded(size: number): Uint8Array<ArrayBuffer> {
  const base = Buffer.from(encodeQuery(DB, RecordType.A));
  const option = Buffer.alloc(size - base.length);
  option.writeUInt16BE(EDNS_PADDING, 0);
  option.writeUInt16BE(option.length - 4, 2);
  const message = Buffer.concat([base, option]);
  // The OPT record ends the base query; its RDLENGTH is the base's last two bytes.
  message.writeUInt16BE(option.length, base.length - 2);
  return Uint8Array.from(message);
}

function withHeader(message: Uint8Array, offset: number, value: number): Uint8Array<ArrayBuffer> {
  const bytes = Buffer.from(message);
  bytes.writeUInt16BE(value, offset);
  return Uint8Array.from(bytes);
}

row(
  "g3.dns-malformed",
  "auth, Origin, method, media type, size and message shape are refused before any upstream query",
  async (context) => {
    const setup = await dnsServer();
    const { server } = setup;
    context.carrier("websocket");
    const good = encodeQuery(DB, RecordType.A);
    const twoQuestions = withHeader(
      Buffer.concat([good.subarray(0, -11), good.subarray(12, -11), good.subarray(-11)]),
      4,
      2,
    );
    const chaos = Buffer.from(good);
    chaos.writeUInt16BE(3, good.length - 13);
    const statuses = {
      noBearer: (await ask(server, good, { token: null })).status,
      badToken: (await ask(server, good, { token: "v1.abc.def" })).status,
      wrongOrigin: (await ask(server, good, { origin: "http://evil.example" })).status,
      get: (await ask(server, null, { method: "GET" })).status,
      json: (await ask(server, good, { contentType: "application/json" })).status,
      oversize: (await ask(server, padded(4097))).status,
      garbage: (await ask(server, Uint8Array.from([1, 2, 3]))).status,
      trailingByte: (await ask(server, Uint8Array.from(Buffer.concat([good, Buffer.from([0])])))).status,
      twoQuestions: (await ask(server, twoQuestions)).status,
      response: (await ask(server, withHeader(good, 2, 0x8100))).status,
      chaosClass: (await ask(server, Uint8Array.from(chaos))).status,
    };
    expect(statuses).toEqual({
      noBearer: 401,
      badToken: 401,
      wrongOrigin: 403,
      get: 405,
      json: 415,
      oversize: 413,
      garbage: 400,
      trailingByte: 400,
      twoQuestions: 400,
      response: 400,
      chaosClass: 400,
    });
    expect(setup.upstream.questions).toEqual([]);
    const preflight = await fetch(new URL("v1/dns", server.endpoint), {
      method: "OPTIONS",
      headers: { origin: server.origin },
    });
    expect({
      status: preflight.status,
      origin: preflight.headers.get("access-control-allow-origin"),
      headers: preflight.headers.get("access-control-allow-headers"),
    }).toEqual({ status: 204, origin: server.origin, headers: "authorization, content-type" });
    // The largest accepted message answers.
    const largest = await ask(server, padded(4096));
    expect([largest.status, decode(largest.bytes).rcode]).toEqual([200, Rcode.NOERROR]);
    expect(setup.upstream.questions).toEqual([`${DB}/${RecordType.A}`]);
    await finish(setup);
  },
);

row(
  "g3.dns-limits",
  "DNS requests share the subject's per-minute attempts and concurrency",
  async (context) => {
    const setup = await dnsServer({
      limits: { attemptsPerMinute: 3, maxConnectionsPerSubject: 1, connectTimeoutMs: 1500 },
    });
    context.carrier("websocket");
    const token = mint(setup.server.secret, { sub: "dns-limits" });
    // A query whose upstream never answers holds the subject's one concurrent slot until the
    // exchange budget ends in SERVFAIL.
    const slow = ask(setup.server, encodeQuery(SLOW, RecordType.A), { token });
    await setup.server.until(() => setup.upstream.questions.length > 0, 5000, "slow query sent");
    const concurrent = await ask(setup.server, encodeQuery(DB, RecordType.A), { token });
    const held = await slow;
    expect([concurrent.status, held.status, decode(held.bytes).rcode]).toEqual([
      429,
      200,
      Rcode.SERVFAIL,
    ]);
    // Two attempts used; the third is admitted and the fourth exceeds the minute.
    const third = await ask(setup.server, encodeQuery(DB, RecordType.A), { token });
    const fourth = await ask(setup.server, encodeQuery(DB, RecordType.A), { token });
    expect([third.status, fourth.status]).toEqual([200, 429]);
    expect(JSON.parse(Buffer.from(fourth.bytes).toString())).toEqual({ code: "limit" });
    await finish(setup);
  },
);

row(
  "g3.dns-client-resolve",
  "the published client resolves through the route under Bun with createNodeFetch",
  async (context) => {
    const setup = await dnsServer();
    context.carrier("websocket");
    const client = createRelayConnect({
      endpoint: setup.server.endpoint,
      getToken: () => mint(setup.server.secret, { dst: [{ host: DB, port: 5432 }] }),
      fetch: createNodeFetch(setup.server.origin),
      carriers: ["websocket"],
    });
    try {
      const signal = new AbortController().signal;
      const answered = decode(await client.resolve(encodeQuery(DB, RecordType.A), signal));
      const excluded = decode(await client.resolve(encodeQuery(UDP, RecordType.A), signal));
      expect([answers(answered), refusal(excluded)]).toEqual([[`${DB} A 8.8.8.8`], PROHIBITED]);
    } finally {
      await client.close();
    }
    await finish(setup);
  },
);

async function grantServer() {
  const destination = await target(echo);
  const server = await launch({
    destinations: [
      destination.destination(DB, 5432),
      { ...destination.destination(UDP, 53), udp: true },
    ],
  });
  return { server, destination };
}

async function openCode(server: RunningServer, host: string, port: number, claims: Claims) {
  const result = await open(server, { host, port }, { token: mint(server.secret, claims) });
  if (!result.ok) return result.code;
  result.stream.fin();
  return `close:${(await result.stream.close()).code}`;
}

row(
  "g3.udp-grant-tcp",
  "a UDP-only token opens no TCP, even to its UDP entry; absent `dst` keeps the TCP allowlist",
  async (context) => {
    const { server, destination } = await grantServer();
    context.carrier("websocket");
    const udpOnly = { dst: [], udp: [{ host: UDP, port: 53 }] };
    const udpWithOperatorTcp = { udp: [{ host: UDP, port: 53 }] };
    const tcpOnly = { dst: [{ host: UDP, port: 53 }], udp: [] };
    expect({
      udpOnlyToTcpEntry: await openCode(server, DB, 5432, udpOnly),
      udpOnlyToUdpEntry: await openCode(server, UDP, 53, udpOnly),
      udpWithOperatorTcp: await openCode(server, DB, 5432, udpWithOperatorTcp),
      tcpOnly: await openCode(server, UDP, 53, tcpOnly),
    }).toEqual({
      udpOnlyToTcpEntry: "relay-auth",
      udpOnlyToUdpEntry: "relay-auth",
      udpWithOperatorTcp: "close:1000",
      tcpOnly: "close:1000",
    });
    await expectClean(server, [destination]);
    expect(destination.accepted).toHaveLength(2);
    await server.stop();
  },
);

row(
  "g3.udp-grant-issuer",
  "the issuer writes both claims: a UDP-only mint carries dst: [] and opens no TCP",
  async (context) => {
    const destination = await target(echo);
    const server = await launch({
      destinations: [
        destination.destination(DB, 5432),
        { ...destination.destination(UDP, 53), udp: true },
      ],
      issuer: { ttlSeconds: 60, destinations: [{ host: DB, port: 5432 }], udp: [{ host: UDP, port: 53 }] },
    });
    context.carrier("websocket");
    const issue = (body: unknown) =>
      fetch(new URL("v1/tcp/token", server.endpoint), {
        method: "POST",
        headers: { origin: server.origin, authorization: `Bearer ${server.issuerCredential!}` },
        body: JSON.stringify(body),
      });
    const minted = await issue({ sub: "u", dst: [], udp: [{ host: "DNS.Conformance.Test.", port: 53 }] });
    expect(minted.status).toBe(200);
    const { token } = (await minted.json()) as { token: string };
    const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
    expect({ dst: claims.dst, udp: claims.udp }).toEqual({
      dst: [],
      udp: [{ host: UDP, port: 53 }],
    });
    const refused = await open(server, { host: DB, port: 5432 }, { token });
    expect(refused.ok ? "open" : refused.code).toBe("relay-auth");
    // A TCP-only mint writes `udp: []`.
    const tcp = await issue({ sub: "t", dst: [{ host: DB, port: 5432 }] });
    const tcpClaims = JSON.parse(
      Buffer.from(((await tcp.json()) as { token: string }).token.split(".")[1]!, "base64url").toString(),
    );
    expect(tcpClaims.udp).toEqual([]);
    // UDP outside the issuer's UDP scope, including a TCP-only entry, is refused.
    expect((await issue({ sub: "u", dst: [], udp: [{ host: DB, port: 5432 }] })).status).toBe(401);
    await expectClean(server, [destination]);
    expect(destination.accepted).toHaveLength(0);
    await server.stop();
  },
);

row(
  "g3.udp-grant-issuer-config",
  "an issuer UDP scope naming a TCP-only entry fails at startup",
  async (context) => {
    context.carrier("websocket");
    let failure: unknown;
    try {
      const server = await launch({
        destinations: [{ host: DB, port: 5432 }],
        issuer: { ttlSeconds: 60, destinations: [], udp: [{ host: DB, port: 5432 }] },
      });
      await server.stop();
    } catch (error) {
      failure = error;
    }
    expect(String(failure)).toContain("exited before ready");
  },
);
