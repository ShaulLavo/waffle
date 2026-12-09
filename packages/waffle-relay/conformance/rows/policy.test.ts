// Group 3 on loopback: tokens, Origin, destination keys, mail ports, issuer and discovery.
// DNS rows (canary, mixed and incomplete answers) need the lab resolver and live in lab/.
import { expect } from "bun:test";
import { launch, type RunningServer } from "../launcher.ts";
import { expectClean, row } from "../support/rows.ts";
import { echo, target, type Target } from "../support/targets.ts";
import { mint } from "../support/token.ts";
import { open, type OpenOptions } from "../support/websocket.ts";

const HOST = "relay.conformance.test";

async function refusal(
  server: RunningServer,
  destination: { host: string; port: number },
  options: OpenOptions,
): Promise<string> {
  const result = await open(server, destination, options);
  if (result.ok) {
    result.stream.terminate();
    return `open:${JSON.stringify(result.reply.remote)}`;
  }
  return result.code;
}

async function echoOnce(server: RunningServer, host: string, port: number): Promise<string> {
  const result = await open(server, { host, port });
  if (!result.ok) return result.code;
  const chunks: Uint8Array[] = [];
  result.stream.setReader((bytes) => chunks.push(bytes.slice()));
  await result.stream.write(new TextEncoder().encode("ping"));
  result.stream.fin();
  const closed = await result.stream.close();
  return `${Buffer.concat(chunks).toString()}:${closed.code}`;
}

async function policyServer(): Promise<{ server: RunningServer; destination: Target }> {
  const destination = await target(echo);
  const server = await launch({
    destinations: [
      destination.destination(HOST),
      destination.destination("db.conformance.test", 5432),
    ],
  });
  return { server, destination };
}

const tokenCases: [string, (secret: string) => string, { host: string; port: number }, string][] = [
  ["wrong-secret", () => mint("w".repeat(64)), { host: HOST, port: 9000 }, "relay-auth"],
  [
    "expired",
    (secret) => mint(secret, { exp: Math.floor(Date.now() / 1000) - 1 }),
    { host: HOST, port: 9000 },
    "relay-auth",
  ],
  [
    "exp-over-24h",
    (secret) => mint(secret, { exp: Math.floor(Date.now() / 1000) + 90_000 }),
    { host: HOST, port: 9000 },
    "relay-auth",
  ],
  ["garbage", () => "v1.abc.def", { host: HOST, port: 9000 }, "relay-auth"],
  [
    "scope-excludes-target",
    (secret) => mint(secret, { dst: [{ host: "db.conformance.test", port: 5432 }] }),
    { host: HOST, port: 9000 },
    "relay-auth",
  ],
  [
    "scope-cannot-widen",
    (secret) => mint(secret, { dst: [{ host: "admin.conformance.test", port: 80 }] }),
    { host: "admin.conformance.test", port: 80 },
    "destination-denied",
  ],
];
for (const [label, token, destination, expected] of tokenCases)
  row(`g3.token-${label}`, `token ${label}: ${expected}, no target accept`, async (context) => {
    const { server, destination: fixture } = await policyServer();
    context.carrier("websocket");
    expect(await refusal(server, destination, { token: token(server.secret) })).toBe(expected);
    await expectClean(server);
    expect(fixture.accepted).toHaveLength(0);
    await server.stop();
  });

row(
  "g3.token-scoped-open",
  "a token scoped to the target opens; scope matching uses canonical keys",
  async (context) => {
    const { server, destination } = await policyServer();
    context.carrier("websocket");
    const token = mint(server.secret, { dst: [{ host: HOST, port: 9000 }] });
    const result = await open(server, { host: "Relay.Conformance.Test.", port: 9000 }, { token });
    expect(result.ok).toBe(true);
    if (result.ok) {
      result.stream.fin();
      expect((await result.stream.close()).code).toBe(1000);
    }
    await expectClean(server, [destination]);
    await server.stop();
  },
);

for (const [label, origin] of [
  ["missing", null],
  ["null", "null"],
  ["other", "http://evil.example"],
  ["trailing-slash", "http://127.0.0.1:43912/"],
  ["duplicate", ["http://127.0.0.1:43912", "http://127.0.0.1:43912"]],
] as const)
  row(
    `g3.origin-${label}`,
    `Origin ${label}: relay-origin before any target socket`,
    async (context) => {
      const { server, destination } = await policyServer();
      context.carrier("websocket");
      expect(await refusal(server, { host: HOST, port: 9000 }, { origin })).toBe("relay-origin");
      await expectClean(server);
      expect(destination.accepted).toHaveLength(0);
      await server.stop();
    },
  );

for (const [label, host, port] of [
  ["unlisted-name", "admin.conformance.test", 9000],
  ["unlisted-port", HOST, 9001],
  ["ipv4-loopback-literal", "127.0.0.1", 9000],
  ["ipv4-private-literal", "10.0.0.1", 80],
  ["metadata-literal", "169.254.169.254", 80],
  ["mapped-ipv6-literal", "::ffff:127.0.0.1", 9000],
  ["ipv6-loopback-literal", "::1", 9000],
  ["alternate-ipv4-hex", "0x7f.1", 9000],
  ["alternate-ipv4-octal", "0177.0.0.1", 9000],
  ["alternate-ipv4-integer", "2130706433", 9000],
  ["mail-25", HOST, 25],
  ["mail-587", HOST, 587],
] as const)
  row(
    `g3.destination-${label}`,
    `destination ${label}: destination-denied, no target accept`,
    async (context) => {
      const { server, destination } = await policyServer();
      context.carrier("websocket");
      expect(await refusal(server, { host, port }, {})).toBe("destination-denied");
      await expectClean(server);
      expect(destination.accepted).toHaveLength(0);
      await server.stop();
    },
  );

row(
  "g3.destination-canonical",
  "case and one trailing dot canonicalize to the allowed key; remote is the override",
  async (context) => {
    const { server, destination } = await policyServer();
    context.carrier("websocket");
    const result = await open(server, { host: "RELAY.conformance.TEST.", port: 9000 });
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.reply.remote).toEqual({
      address: "127.0.0.1",
      port: destination.port,
      family: "IPv4",
    });
    result.stream.fin();
    expect((await result.stream.close()).code).toBe(1000);
    await destination.settled(1);
    // The accepted socket's local endpoint is the reply's remote.
    expect(destination.accepted[0]!.local).toEqual({
      address: "127.0.0.1",
      port: destination.port,
    });
    await expectClean(server, [destination]);
    await server.stop();
  },
);

for (const [label, entry] of [
  [
    "requested",
    { host: "mail.conformance.test", port: 25, connect: { host: "127.0.0.1", port: 9 } },
  ],
  [
    "override",
    { host: "mail.conformance.test", port: 2525, connect: { host: "127.0.0.1", port: 587 } },
  ],
] as const)
  row(
    `g3.mail-config-${label}`,
    `mail port in the ${label} destination without allowMail fails at startup`,
    async (context) => {
      context.carrier("websocket");
      let failure: unknown;
      try {
        const server = await launch({ destinations: [entry] });
        await server.stop();
      } catch (error) {
        failure = error;
      }
      expect(String(failure)).toContain("exited before ready");
    },
  );

row(
  "g3.mail-allowed",
  "allowMail admits a requested mail port to an operator override",
  async (context) => {
    const destination = await target(echo);
    const server = await launch({
      destinations: [
        {
          host: "mail.conformance.test",
          port: 587,
          connect: { host: "127.0.0.1", port: destination.port },
          allowMail: true,
        },
      ],
    });
    context.carrier("websocket");
    expect(await echoOnce(server, "mail.conformance.test", 587)).toBe("ping:1000");
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g3.issuer",
  "issuer: a valid request mints a token that opens; invalid requests are refused",
  async (context) => {
    const destination = await target(echo);
    const allowed = { host: HOST, port: 9000 };
    const server = await launch({
      destinations: [
        destination.destination(HOST),
        destination.destination("db.conformance.test", 5432),
      ],
      issuer: { ttlSeconds: 60, destinations: [allowed] },
    });
    context.carrier("websocket");
    const request = (
      bearer: string | undefined,
      body: unknown,
      origin: string | null = server.origin,
      method = "POST",
    ) =>
      fetch(new URL("v1/tcp/token", server.endpoint), {
        method,
        headers: {
          ...(origin ? { origin } : {}),
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      });
    const credential = server.issuerCredential!;
    const statuses = {
      tcpTokenAsBearer: (await request(mint(server.secret), { sub: "a", dst: [allowed] })).status,
      noBearer: (await request(undefined, { sub: "a", dst: [allowed] })).status,
      outsideIssuerScope: (
        await request(credential, { sub: "a", dst: [{ host: "db.conformance.test", port: 5432 }] })
      ).status,
      badBody: (await request(credential, { dst: [allowed] })).status,
      wrongOrigin: (await request(credential, { sub: "a", dst: [allowed] }, "http://evil.example"))
        .status,
      get: (await request(credential, undefined, server.origin, "GET")).status,
    };
    expect(statuses).toEqual({
      tcpTokenAsBearer: 401,
      noBearer: 401,
      outsideIssuerScope: 401,
      badBody: 401,
      wrongOrigin: 403,
      get: 405,
    });
    const minted = await request(credential, { sub: "issued-subject", dst: [allowed] });
    expect(minted.status).toBe(200);
    const { token } = (await minted.json()) as { token: string };
    const result = await open(server, allowed, { token });
    expect(result.ok).toBe(true);
    if (result.ok) {
      result.stream.fin();
      expect((await result.stream.close()).code).toBe(1000);
    }
    // The minted token is scoped: it cannot open the other allowed destination.
    expect(await refusal(server, { host: "db.conformance.test", port: 5432 }, { token })).toBe(
      "relay-auth",
    );
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g3.issuer-token-limit",
  "issuer: a token that just fits the open header is issued and opens; a larger one is refused",
  async (context) => {
    const destination = await target(echo);
    // Equal-length names, so every granted destination frames the token the same way.
    const names = Array.from(
      { length: 120 },
      (_, index) => `n${String(index).padStart(3, "0")}-${"x".repeat(58)}.conformance.test`,
    );
    const scope = names.map((host) => ({ host, port: 9000 }));
    const server = await launch({
      destinations: names.map((name) => destination.destination(name)),
      issuer: { ttlSeconds: 60, destinations: scope },
    });
    context.carrier("websocket");
    const limit = 8192;
    const exp = Math.floor(Date.now() / 1000) + 60;
    // The open header a client sends with this token, at the widest window.
    const header = (token: string, host: string) =>
      Buffer.byteLength(JSON.stringify({ v: 1, token, host, port: 9000, window: 262144 }));
    // The issuer always writes both scope claims; this request asks for no UDP.
    const size = (sub: string, dst: typeof scope) =>
      header(mint(server.secret, { exp, sub, dst, udp: [] }), dst[0]!.host);
    // The widest scope that fits with a one-character subject, then the longest subject that fits.
    let count = 1;
    while (count < scope.length && size("s", scope.slice(0, count + 1)) <= limit) count++;
    const dst = scope.slice(0, count);
    let sub = "s";
    while (sub.length <= 128 && size(`${sub}s`, dst) <= limit) sub += "s";
    context.evidence("boundary", { count, sub: sub.length, header: size(sub, dst) });
    expect(count).toBeLessThan(scope.length);
    expect(sub.length).toBeLessThanOrEqual(128);
    const issue = async (body: { sub: string; dst: typeof scope }) => {
      const response = await fetch(new URL("v1/tcp/token", server.endpoint), {
        method: "POST",
        headers: {
          origin: server.origin,
          authorization: `Bearer ${server.issuerCredential!}`,
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, string> };
    };
    const fits = await issue({ sub, dst });
    expect(fits.status).toBe(200);
    expect(header(fits.body.token!, dst[0]!.host)).toBeLessThanOrEqual(limit);
    const opened = await open(server, dst.at(-1)!, { token: fits.body.token! });
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      opened.stream.fin();
      expect((await opened.stream.close()).code).toBe(1000);
    }
    const refused = {
      longerSubject: await issue({ sub: `${sub}s`, dst }),
      widerScope: await issue({ sub: "s", dst: scope.slice(0, count + 1) }),
    };
    expect(refused).toEqual({
      longerSubject: { status: 401, body: { code: "limit" } },
      widerScope: { status: 401, body: { code: "limit" } },
    });
    await expectClean(server, [destination]);
    await server.stop();
  },
);

row(
  "g3.discovery-and-health",
  "health, readiness and WebSocket-only discovery",
  async (context) => {
    const { server } = await policyServer();
    context.carrier("websocket");
    const session = (bearer?: string) =>
      fetch(new URL("v1/tcp/session", server.endpoint), {
        method: "POST",
        headers: {
          origin: server.origin,
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
      });
    const discovered = await session(mint(server.secret));
    expect({
      status: discovered.status,
      cache: discovered.headers.get("cache-control"),
      body: await discovered.json(),
      unauthenticated: (await session()).status,
      health: (await fetch(new URL("healthz", server.endpoint))).status,
      ready: (await fetch(new URL("readyz", server.endpoint))).status,
    }).toEqual({
      status: 200,
      cache: "no-store",
      body: { v: 1, webtransport: null },
      unauthenticated: 401,
      health: 200,
      ready: 200,
    });
    await server.stop();
  },
);
