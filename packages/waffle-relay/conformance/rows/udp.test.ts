// Group 3, UDP over WebSocket (ADR 008): `GET /v1/udp` refuses a token without a UDP grant, carries
// the largest frame in its message cap and closes on anything over it or malformed, and counts
// every admission attempt, denied or not, against the subject's minute. Every peer here is denied,
// so no datagram leaves the host.
import { expect } from "bun:test";
import { createNodeWebSocket } from "../../src/node-websocket.ts";
import { createRelayConnect } from "../../src/tcp-client.ts";
import { UdpFamily } from "../../src/udp-protocol.ts";
import { launch } from "../launcher.ts";
import type { Destination } from "../contract.ts";
import { RecordType, rdata, record, upstream } from "../support/dns.ts";
import { row } from "../support/rows.ts";
import { mint } from "../support/token.ts";
import {
  UDP_MAX_IPV4_PAYLOAD,
  UDP_MAX_MESSAGE,
  UDP_MAX_NAME,
  UDP_MAX_PAYLOAD,
  nameOf,
  openUdp,
  outbound,
} from "../support/udp.ts";
import { open } from "../support/websocket.ts";

const ECHO = "echo.conformance.test";
const DB = "db.conformance.test";
/** Public literals the rows address. No row's grant admits them. */
const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:4700:4700::1111";
const ANSWER = "8.8.8.8";
/** The open-refused close code; the policy-violation close code. */
const OPEN_REFUSED = 4001;
const POLICY = 1008;

const operator: readonly Destination[] = [
  { host: ECHO, port: 7, udp: true },
  { host: DB, port: 5432 },
];

row(
  "g3.udp-grant",
  "a token without a UDP grant is refused at the open; one with it opens",
  async (context) => {
    context.carrier("websocket");
    const server = await launch({ destinations: operator });
    const tokens = {
      "tcp-only": mint(server.secret, { dst: [{ host: DB, port: 5432 }] }),
      "empty udp": mint(server.secret, { udp: [] }),
      "no claims": mint(server.secret),
    };
    for (const [label, token] of Object.entries(tokens)) {
      const result = await openUdp(server, 4, { token });
      expect({ label, ok: result.ok }).toEqual({ label, ok: false });
      if (result.ok) continue;
      expect(result.code).toBe("relay-auth");
      expect((await result.closed).code).toBe(OPEN_REFUSED);
    }
    const granted = await openUdp(server, 4, {
      token: mint(server.secret, { udp: [{ host: ECHO, port: 7 }] }),
    });
    expect(granted.ok).toBe(true);
    if (!granted.ok) return;
    await server.until((value) => value.udp.associations === 1, 5000, "one association");
    granted.association.ws.close(1000);
    expect((await granted.association.closed).code).toBe(1000);
    await server.until((value) => value.udp.associations === 0, 5000, "association released");
    await server.stop();
  },
);

row(
  "g3.udp-frame-cap",
  "the largest frame (two 253-byte names, 65,527 payload bytes) is read; one byte more closes",
  async (context) => {
    context.carrier("websocket");
    const server = await launch({ destinations: operator });
    const token = mint(server.secret, { udp: [{ host: ECHO, port: 7 }] });
    const result = await openUdp(server, 6, { token });
    if (!result.ok) throw new Error(`open refused: ${result.code}`);
    const { association } = result;
    const names = [nameOf(UDP_MAX_NAME, "a.test"), nameOf(UDP_MAX_NAME, "b.test")];
    const peer = { host: PUBLIC_V6, port: 7, names };
    const largest = outbound(peer, new Uint8Array(UDP_MAX_PAYLOAD));
    expect(largest.byteLength).toBe(UDP_MAX_MESSAGE);
    association.raw(largest);
    await association.settle();
    // Read whole and judged: the names are outside the grant, so the peer is denied.
    await server.until((value) => value.udp.denied === 1, 5000, "largest frame judged");
    association.raw(new Uint8Array(UDP_MAX_MESSAGE + 1));
    expect((await association.closed).code).toBe(POLICY);
    await server.stop();
  },
);

row(
  "g3.udp-malformed",
  "a malformed frame, a payload over its peer family's maximum or a text message closes the association",
  async (context) => {
    context.carrier("websocket");
    const server = await launch({ destinations: operator });
    const token = mint(server.secret, { udp: [{ host: ECHO, port: 7 }] });
    const zeroPort = outbound({ host: PUBLIC_V4, port: 1 }, new Uint8Array(1));
    zeroPort.writeUInt16BE(0, 1);
    const badFamily = outbound({ host: PUBLIC_V4, port: 7 }, new Uint8Array(1));
    badFamily[3] = 5;
    const v6OnV4 = outbound({ host: PUBLIC_V6, port: 7 }, new Uint8Array(1));
    // One byte over what an IPv4 socket can send; the relay refuses it before any admission.
    const overIpv4 = outbound({ host: PUBLIC_V4, port: 7 }, new Uint8Array(UDP_MAX_IPV4_PAYLOAD + 1));
    for (const message of [zeroPort, badFamily, v6OnV4, overIpv4, "text"]) {
      const result = await openUdp(server, 4, { token });
      if (!result.ok) throw new Error(`open refused: ${result.code}`);
      result.association.ws.send(message);
      expect((await result.association.closed).code).toBe(POLICY);
    }
    await server.until((value) => value.udp.associations === 0, 5000, "associations released");
    expect((await server.diagnostics()).udp.sent).toBe(0);
    await server.stop();
  },
);

row(
  "g3.udp-attempts",
  "every UDP admission, denied or refused, counts against the subject's minute it shares with TCP",
  async (context) => {
    context.carrier("websocket");
    const dns = await upstream({
      [ECHO]: { [RecordType.A]: { answers: [record(ECHO, RecordType.A, rdata.a(ANSWER))] } },
    });
    // The open is the first attempt; three denied datagrams use the rest of the minute.
    const attemptsPerMinute = 4;
    const server = await launch({
      destinations: operator,
      nameservers: [dns.address],
      limits: { attemptsPerMinute },
    });
    context.evidence("limits", { attemptsPerMinute });
    // One subject for both routes; without `sub` each token is its own subject.
    const sub = "udp-attempts";
    const token = mint(server.secret, { sub, udp: [{ host: ECHO, port: 7 }] });
    const result = await openUdp(server, 4, { token });
    if (!result.ok) throw new Error(`open refused: ${result.code}`);
    const { association } = result;
    // The name answers with another address, so the literal it vouches for is denied.
    const peer = { host: PUBLIC_V4, port: 7, names: [ECHO] };
    for (let index = 0; index < 3; index++) {
      association.send(peer, new Uint8Array([index]));
      await association.settle();
      await server.until((value) => value.udp.denied === index + 1, 5000, `denial ${index + 1}`);
    }
    expect(dns.questions).toContain(`${ECHO}/${RecordType.A}`);
    const asked = dns.questions.length;
    association.send(peer, new Uint8Array([3]));
    await association.settle();
    const after = await server.until((value) => value.udp.rateLimited === 1, 5000, "rate limited");
    expect(after.udp).toMatchObject({ denied: 3, sent: 0 });
    // Refused before admission: no question left the relay.
    expect(dns.questions).toHaveLength(asked);
    const tcp = await open(
      server,
      { host: DB, port: 5432 },
      { token: mint(server.secret, { sub }) },
    );
    expect(tcp.ok ? "ok" : tcp.code).toBe("limit");
    association.ws.close(1000);
    await association.closed;
    await server.stop();
  },
);

row(
  "g3.udp-client",
  "the published client's Node adapter carries the largest frame and revocation resets the association",
  async (context) => {
    context.carrier("websocket");
    const server = await launch({ destinations: operator });
    const client = createRelayConnect({
      endpoint: server.endpoint,
      getToken: () => mint(server.secret, { udp: [{ host: ECHO, port: 7 }] }),
      webSocket: createNodeWebSocket(server.origin),
      carriers: ["websocket"],
    });
    try {
      const signal = new AbortController().signal;
      const association = await client.datagram.open(UdpFamily.V6, signal);
      const names = [nameOf(UDP_MAX_NAME, "a.test"), nameOf(UDP_MAX_NAME, "b.test")];
      const target = { host: PUBLIC_V6, port: 7, names };
      expect(association.trySend(target, new Uint8Array(UDP_MAX_PAYLOAD))).toBe(true);
      await server.until((value) => value.udp.denied === 1, 5000, "largest frame judged");
      client.revoke();
      expect(await association.closed).toMatchObject({ code: "ECONNRESET" });
      await server.until((value) => value.udp.associations === 0, 5000, "association released");
    } finally {
      await client.close();
    }
    await server.stop();
  },
);
