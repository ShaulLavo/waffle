import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { RuntimeNetworkLookupError, type RuntimeNetworkLookupResult } from "../index.js";
import { LookupHint } from "../browser/net/lookup/name-lookup.js";
import type { NetworkEgress } from "../browser/net/outbound.js";
import { DNS, HOSTS_PATH } from "./dns-cases.js";
import { CAP } from "./dns-lab.js";
import { DnsWorld, pageDnsTransport } from "./dns-world.js";
import { runOk, withLibcRuntime, type LibcRuntime } from "./libc-egress-runtime.js";

// RuntimeNetwork.lookup must answer what a guest's getaddrinfo answers in the same runtime, with
// the same egress record and the same /etc/hosts bytes: the same addresses, scopes, order and
// error. Each query runs in the libc-dns fixture (musl's resolver) and through the page API, and
// the two print the same rows. tooling/test-wasi-libc.ts builds the fixture.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;
const FIXTURE = "libc-dns.wasm";
/** Rows per guest run, so a run's stdout stays under the runner's 4 KiB limit. */
const BATCH = 3;
/** musl waits out its resolv.conf timeout (5 s) when no reply is accepted. */
const TIMEOUT_CASE_MS = 60_000;

/** One getaddrinfo call: name, family (0, 4 or 6) and `ai_flags`. */
type Query = readonly [name: string, family: 0 | 4 | 6, flags: number];

const MAPPED = LookupHint.V4Mapped;
const ALL = LookupHint.V4Mapped | LookupHint.All;
const INERT = LookupHint.Passive | LookupHint.CanonName | LookupHint.NumericServ;

/** A physical hosts file with musl's parsing corners; its last line has no newline. */
const HOSTS = [
  "127.0.0.1 localhost",
  "::1 localhost",
  "192.0.2.5 mix.test",
  "fe80::5 mix.test",
  "2001:db8::5 mix.test",
  "::1 mix.test",
  "192.0.2.71 hash.test#comment",
  // fgets reads 511 bytes, so the address starts the line's second piece.
  `x${" ".repeat(510)}192.0.2.73 split.test`,
  // ...and here the name lands in a second piece that starts with no address.
  `192.0.2.74 ${"x".repeat(600)} long.test`,
  "192.0.2.75 nul.test\0 after.test",
  "fe80::7%3 scoped.test",
  "fe80::8%lan scoped.test",
  "fe80::8%lan badscope.test",
  "10.0.0.9 v4only.test",
]
  .concat(Array.from({ length: CAP + 1 }, (_, i) => `192.0.2.${100 + i} cap.host`))
  .concat(["192.0.2.77 eof.test"])
  .join("\n");

const QUERIES: readonly Query[] = [
  ["localhost", 0, 0],
  ["localhost", 4, 0],
  ["localhost", 6, MAPPED],
  ["mix.test", 0, 0],
  ["mix.test", 4, 0],
  ["mix.test", 6, MAPPED],
  ["mix.test", 6, ALL],
  ["hash.test", 0, 0],
  ["split.test", 0, 0],
  ["long.test", 0, 0],
  ["nul.test", 0, 0],
  ["after.test", 0, 0],
  ["scoped.test", 0, 0],
  ["badscope.test", 0, 0],
  ["v4only.test", 6, 0],
  ["eof.test", 0, 0],
  ["cap.host", 0, 0],
  ["fe80::1%1", 0, 0],
  ["fe80::1%eth0", 0, 0],
  ["fe80::1%4294967296", 0, 0],
  ["fe80::1%1", 4, 0],
  ["127.1", 0, 0],
  ["0x7f.1", 0, 0],
  ["4294967296", 0, 0],
  ["0:0:1:0:0:1:1:1", 0, 0],
  ["1:2:3:4:5:6:1.2.3.4", 0, 0],
  ["::FFFF:1.2.3.4", 0, 0],
  ["1:2:3:4:5:6:7::", 0, 0],
  ["::2:3:4:5:6:7:8", 0, 0],
  ["1::", 0, 0],
  [":1::", 0, 0],
  ["1:2:3:4:5:6:7:8:9", 0, 0],
  ["::1.2.3.04", 0, 0],
  ["017.0x10.1", 0, 0],
  ["1.2.3.4.5", 0, 0],
  ["a.test", 0, 0],
  ["a.test", 6, MAPPED],
  ["a.test", 6, ALL],
  ["A.TEST.", 0, 0],
  ["a..test", 0, 0],
  ["many.test", 0, 0],
  ["many.test", 6, MAPPED],
  ["many.test", 6, ALL],
  ["wide.test", 4, 0],
  ["wide.test", 0, 0],
  ["v4.test", 6, 0],
  ["nx.test", 0, 0],
  ["127.1", 0, 0x40],
  ["127.1", 0, INERT],
  ["a.test", 0, LookupHint.NumericHost],
];

let world: DnsWorld;

beforeEach(() => {
  world = new DnsWorld(pageDnsTransport());
});

afterEach(() => world.dispose());

/** The fixture's row format: " addr" or " [addr%scope]" per answer, or the error name. */
function row(name: string, answer: readonly RuntimeNetworkLookupResult[] | string): string {
  if (typeof answer === "string") return `${name}: ${answer}\n`;
  const addresses = answer.map(({ address, family, scopeId }) => {
    if (family === 4) return ` ${address}`;
    return ` [${address}${scopeId === undefined ? "" : `%${scopeId}`}]`;
  });
  return `${name}:${addresses.join("")}\n`;
}

async function pageRows(
  runtime: LibcRuntime,
  egress: NetworkEgress,
  queries: readonly Query[],
): Promise<string> {
  const network = await runtime.network();
  const rows: string[] = [];
  for (const [name, family, hints] of queries) {
    const answer = await network.lookup(name, { family, hints, egress }).catch((error: unknown) => {
      if (error instanceof RuntimeNetworkLookupError) return error.code;
      throw error;
    });
    rows.push(row(name, answer));
  }
  return rows.join("");
}

async function guestRows(runtime: LibcRuntime, queries: readonly Query[]): Promise<string> {
  const outputs: string[] = [];
  for (let at = 0; at < queries.length; at += BATCH) {
    const args = queries
      .slice(at, at + BATCH)
      .flatMap(([name, family, flags]) => [name, String(family), String(flags)]);
    outputs.push(await runOk(runtime, DNS, ["gai"].concat(args)));
  }
  return outputs.join("");
}

const GUEST = "guest";
const PAGE = "page";

/**
 * Run `queries` in the guest and through the page API, each side with its own egress record from
 * `egress` (so a zone that changes its answers over time starts afresh for each), and compare.
 */
async function expectParity(
  egress: (tag: string) => NetworkEgress,
  queries: readonly Query[],
): Promise<void> {
  const guestEgress = egress(GUEST);
  const fixture = { path: DNS, fixture: FIXTURE, egress: guestEgress };
  await withLibcRuntime(fixtures!, [fixture], async (runtime) => {
    await runtime.filesystem.mkdirp("/etc");
    await runtime.filesystem.writeFile(HOSTS_PATH, new TextEncoder().encode(HOSTS));
    const guest = await guestRows(runtime, queries);
    expect(await pageRows(runtime, egress(PAGE), queries)).toBe(guest);
    // The rows say something: a guest that printed nothing would match an empty page.
    expect(guest.split("\n").length).toBe(queries.length + 1);
  });
}

/** How many exchanges the forwarder made for each of `names`, for one side. */
function exchanges(tag: string, names: readonly string[]): number[] {
  return names.map((name) => world.callsFor(name).filter((call) => call.tag === tag).length);
}

/** A datagram egress no test sends through: `connect` only checks that it exists. */
const unusedDatagram = {
  open: () => Promise.reject(new Error("no datagram leaves this test")),
};

describe.skipIf(!fixtures)(
  "RuntimeNetwork.lookup matches guest getaddrinfo (bun run test:libc)",
  () => {
    test("without datagram egress, so only loopback destinations are usable", async () => {
      await expectParity((tag) => world.egress(tag, "192.0.2.1"), QUERIES);
    }, 120_000);

    test("with datagram egress, so the kernel's source addresses order every answer", async () => {
      await expectParity(
        (tag) => ({ ...world.egress(tag, "192.0.2.1"), datagram: unusedDatagram }),
        QUERIES,
      );
    }, 120_000);

    test(
      "a SERVFAIL reply is retried, at once and again in the timeout's second half",
      async () => {
        const flaky = ["flaky1.test", "flaky2.test", "flaky3.test"];
        const queries = flaky
          .map((name): Query => [name, 4, 0])
          .concat(flaky.map((name): Query => [name, 0, 0]));
        await expectParity((tag) => world.egress(tag, "192.0.2.1"), queries);
        // The same retries, not only the same answers.
        expect(exchanges(PAGE, flaky)).toEqual(exchanges(GUEST, flaky));
        expect(exchanges(GUEST, flaky)).toEqual([5, 7, 9]);
      },
      TIMEOUT_CASE_MS,
    );

    test(
      "a refused or always-SERVFAIL reply is a temporary failure, as musl's timeout makes it",
      async () => {
        const failing = ["refused.test", "servfail.test"];
        const queries = failing.map((name): Query => [name, 4, 0]);
        await expectParity((tag) => world.egress(tag, "192.0.2.1"), queries);
        expect(exchanges(PAGE, failing)).toEqual(exchanges(GUEST, failing));
        expect(exchanges(GUEST, failing)).toEqual([2, 6]);
      },
      TIMEOUT_CASE_MS,
    );
  },
);
