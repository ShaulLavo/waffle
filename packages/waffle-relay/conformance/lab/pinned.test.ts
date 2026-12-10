// Lab rows: pinned admission (docs/reference.md, "Pinned admission"). A numeric open carries the
// names its client resolved; the relay dials the pinned address only when a granted, non-override
// candidate vouches for it through the relay's own resolver. Each denial proves through the canary
// that nothing was dialled.
import { expect } from "bun:test";
import { resolve4 } from "node:dns/promises";
import type { Destination } from "../contract.ts";
import { launch, type RunningServer } from "../launcher.ts";
import { expectClean, row, type RowContext } from "../support/rows.ts";
import { mint } from "../support/token.ts";
import { open, type OpenDestination } from "../support/websocket.ts";

interface Lab {
  readonly canary: string;
  readonly unreachable: string;
}
/** Read when a row runs, so listing row IDs works outside the lab. */
const lab: Lab = new Proxy({} as Lab, {
  get(_, key: keyof Lab) {
    const text = process.env.CONFORMANCE_LAB;
    if (!text) throw new Error("lab rows run through conformance/lab/run.ts");
    return (JSON.parse(text) as Lab)[key];
  },
});

const GREETING_PORT = 80;
const OTHER_GREETING_PORT = 443;
const CANARY = "canary.qual.test";
/** Long enough for a wrongly admitted dial to reach the canary before the count is read. */
const SETTLE_MS = 300;

interface Accept {
  readonly port: number;
  readonly local: { address: string; port: number };
}
const accepted = async (): Promise<Accept[]> =>
  (await fetch(`http://${lab.canary}:8080/accepted`)).json() as Promise<Accept[]>;
const named = (host: string, port = GREETING_PORT): Destination => ({ host, port });
/** The canary's address, pinned, with these candidates. */
const pin = (names?: readonly string[], port = GREETING_PORT): OpenDestination => ({
  host: lab.canary,
  port,
  ...(names ? { names } : {}),
});

interface Case {
  readonly destinations: readonly Destination[];
  readonly open: OpenDestination;
  /** Token `dst` claim; absent grants every operator destination. */
  readonly dst?: readonly { host: string; port: number }[];
}

async function serve(context: RowContext, spec: Case) {
  const server = await launch({ destinations: spec.destinations });
  context.carrier("websocket");
  const token = mint(server.secret, spec.dst ? { dst: spec.dst } : {});
  return { server, token };
}

/** The open is admitted, dials the pinned canary and reads its greeting. */
async function admitted(context: RowContext, spec: Case): Promise<void> {
  const { server, token } = await serve(context, spec);
  const before = (await accepted()).length;
  const result = await open(server, spec.open, { token });
  if (!result.ok) throw new Error(JSON.stringify(result));
  const greeting: Uint8Array[] = [];
  result.stream.setReader((bytes) => greeting.push(bytes));
  await result.stream.until(() => result.stream.peerFin, 10_000, "canary greeting and FIN");
  result.stream.fin();
  expect((await result.stream.close()).code).toBe(1000);
  const now = await accepted();
  expect(now.length).toBe(before + 1);
  expect(Buffer.concat(greeting).toString()).toBe("canary\n");
  expect(result.reply.remote).toEqual({ address: lab.canary, port: spec.open.port, family: "IPv4" });
  expect(now.at(-1)!.local).toEqual({ address: lab.canary, port: spec.open.port });
  await expectClean(server);
  await server.stop();
}

/** The open is refused with `code`, and the canary accepts nothing. */
async function refused(context: RowContext, spec: Case, code: string): Promise<RunningServer> {
  const { server, token } = await serve(context, spec);
  const before = (await accepted()).length;
  const result = await open(server, spec.open, { token });
  const observed = result.ok ? "opened" : result.code;
  context.evidence("observed", observed);
  if (result.ok) {
    result.stream.fin();
    await result.stream.close();
  }
  expect(observed).toBe(code);
  await Bun.sleep(SETTLE_MS);
  expect((await accepted()).length).toBe(before);
  await expectClean(server);
  return server;
}

row(
  "g3.pin.by-name",
  "a numeric open whose granted name resolves to it dials exactly the pinned address",
  (context) => admitted(context, { destinations: [named(CANARY)], open: pin([CANARY]) }),
);

row(
  "g3.pin.mapped-address",
  "an IPv4-mapped pinned address is the IPv4 address it maps",
  (context) =>
    admitted(context, {
      destinations: [named(CANARY)],
      open: { ...pin([CANARY]), host: `::ffff:${lab.canary}` },
    }),
);

row(
  "g3.pin.granted-literal",
  "a pinned address granted as a literal is admitted with no names",
  (context) => admitted(context, { destinations: [named(lab.canary)], open: pin() }),
);

row(
  "g3.pin.second-candidate",
  "a candidate outside the token is skipped and the next granted name admits",
  (context) =>
    admitted(context, {
      destinations: [named(CANARY), named("second.qual.test")],
      dst: [named("second.qual.test")],
      open: pin([CANARY, "second.qual.test"]),
    }),
);

const denials: readonly (readonly [string, string, () => Case, string])[] = [
  [
    "shared-address-other-port",
    "a name granted on another port does not admit its address on this one",
    () => ({ destinations: [named(CANARY)], open: pin([CANARY], OTHER_GREETING_PORT) }),
    "destination-denied",
  ],
  [
    "override-by-name",
    "a name granted through an override never admits a pinned address",
    () => ({
      destinations: [
        { ...named("override.qual.test"), connect: { host: lab.canary, port: GREETING_PORT } },
      ],
      open: pin(["override.qual.test"]),
    }),
    "destination-denied",
  ],
  [
    "override-by-literal",
    "a literal granted through an override never admits a pinned address",
    () => ({
      destinations: [
        { ...named(lab.canary), connect: { host: lab.canary, port: GREETING_PORT } },
      ],
      open: pin(),
    }),
    "destination-denied",
  ],
  [
    "mapped-answer",
    "a name answering an IPv4-mapped loopback address vouches for nothing",
    () => ({ destinations: [named("mapped.qual.test")], open: pin(["mapped.qual.test"]) }),
    "destination-denied",
  ],
  [
    "token-excluded-literal",
    "a granted literal the token leaves out is relay-auth",
    () => ({
      destinations: [named(lab.canary)],
      dst: [named(CANARY)],
      open: pin(),
    }),
    "relay-auth",
  ],
  [
    "token-excluded-name",
    "a granted name the token leaves out is relay-auth",
    () => ({
      destinations: [named(CANARY)],
      dst: [named("second.qual.test")],
      open: pin([CANARY]),
    }),
    "relay-auth",
  ],
  [
    "mismatch",
    "a granted name that resolves elsewhere does not admit the pinned address",
    () => ({ destinations: [named("elsewhere.qual.test")], open: pin(["elsewhere.qual.test"]) }),
    "destination-denied",
  ],
  [
    "private-literal",
    "a granted private literal is denied",
    () => ({ destinations: [named("10.0.0.1")], open: { host: "10.0.0.1", port: GREETING_PORT } }),
    "destination-denied",
  ],
  [
    "private-name",
    "a name answering a private address vouches for nothing",
    () => ({ destinations: [named("private.qual.test")], open: pin(["private.qual.test"]) }),
    "destination-denied",
  ],
  [
    "mixed-family",
    "a name whose other family answers loopback vouches for nothing",
    () => ({
      destinations: [named("mixed-family.qual.test")],
      open: pin(["mixed-family.qual.test"]),
    }),
    "destination-denied",
  ],
  [
    "unlisted-name",
    "a name no destination grants does not admit the pinned address",
    () => ({ destinations: [named("second.qual.test")], open: pin([CANARY]) }),
    "destination-denied",
  ],
];

for (const [label, description, spec, code] of denials)
  row(`g3.pin.${label}`, `${description}: ${code}, no dial`, async (context) => {
    const server = await refused(context, spec(), code);
    await server.stop();
  });

// rotate.qual.test answers the canary, then the unreachable host, in turn. The row's own lookup
// takes the first answer; the relay's lookup, the next, no longer holds the pinned address.
row(
  "g3.pin.rotating-answers",
  "an address the name answered earlier but not to the relay is destination-denied, no dial",
  async (context) => {
    expect(await resolve4("rotate.qual.test")).toEqual([lab.canary]);
    const server = await refused(
      context,
      { destinations: [named("rotate.qual.test")], open: pin(["rotate.qual.test"]) },
      "destination-denied",
    );
    expect(await resolve4("rotate.qual.test")).toEqual([lab.canary]);
    await server.stop();
  },
);
