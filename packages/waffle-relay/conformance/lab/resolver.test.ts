// Lab rows: resolver policy (group 3) and B1 (group 1), run by conformance/lab/run.ts inside the
// lab network. Names resolve through the scripted lab resolver; the canary proves where a dial
// went, or that a denial dialled nothing.
import { expect } from "bun:test";
import { launch } from "../launcher.ts";
import { expectClean, row } from "../support/rows.ts";
import { open } from "../support/websocket.ts";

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

interface Accept {
  readonly port: number;
  readonly local: { address: string; port: number };
}
const accepted = async (): Promise<Accept[]> =>
  (await fetch(`http://${lab.canary}:8080/accepted`)).json() as Promise<Accept[]>;
const named = (host: string) => ({ host, port: 80 });

row(
  "g3.dns.canary-dial",
  "a name resolving to one public address dials it; the reply's remote is the accepted socket's local endpoint",
  async (context) => {
    const server = await launch({ destinations: [named("canary.qual.test")] });
    context.carrier("websocket");
    const before = (await accepted()).length;
    const result = await open(server, named("canary.qual.test"));
    if (!result.ok) throw new Error(JSON.stringify(result));
    const greeting: Uint8Array[] = [];
    result.stream.setReader((bytes) => greeting.push(bytes));
    await result.stream.until(() => result.stream.peerFin, 10_000, "canary greeting and FIN");
    result.stream.fin();
    expect((await result.stream.close()).code).toBe(1000);
    const now = await accepted();
    expect(now.length).toBe(before + 1);
    expect(Buffer.concat(greeting).toString()).toBe("canary\n");
    expect(result.reply.remote).toEqual({ address: lab.canary, port: 80, family: "IPv4" });
    expect(now.at(-1)!.local).toEqual({ address: lab.canary, port: 80 });
    await expectClean(server);
    await server.stop();
  },
);

for (const [label, host, code] of [
  ["loopback-answer", "loop.qual.test", "destination-denied"],
  ["private-answer", "private.qual.test", "destination-denied"],
  ["metadata-answer", "metadata.qual.test", "destination-denied"],
  ["mapped-answer", "mapped.qual.test", "destination-denied"],
  ["mixed-answers", "mixed.qual.test", "destination-denied"],
  ["mixed-families", "mixed-family.qual.test", "destination-denied"],
  ["empty-answer", "empty.qual.test", "dns-failed"],
  ["nxdomain", "nonexistent.qual.test", "dns-failed"],
  ["incomplete-lookup", "incomplete.qual.test", "dns-failed"],
] as const)
  row(`g3.dns.${label}`, `${host} is denied with ${code} and dials nothing`, async (context) => {
    const server = await launch({ destinations: [named(host)] });
    context.carrier("websocket");
    const before = (await accepted()).length;
    const result = await open(server, named(host));
    const observed = result.ok ? "opened" : result.code;
    context.evidence("observed", observed);
    if (result.ok) {
      result.stream.fin();
      await result.stream.close();
    }
    if (context.divergence) {
      // Recorded TypeScript result: getaddrinfo returns the family that answered and the open dials it.
      expect(observed).toBe("opened");
      expect((await accepted()).length).toBe(before + 1);
    } else {
      expect(observed).toBe(code);
      await Bun.sleep(300);
      expect((await accepted()).length).toBe(before);
    }
    await expectClean(server);
    await server.stop();
  });

// late.qual.test answers after 4 s. The lab resolver gives up after 2 s (resolv.conf `timeout:2
// attempts:1`), so the deadline that fires first decides the reply. Each order has one exact
// outcome; in both, the late answer never dials and the open ends with one log entry.
for (const [label, connectTimeoutMs, code, within] of [
  ["resolver-deadline", 3000, "dns-failed", [1500, 3000]],
  ["opening-deadline", 1000, "target-timeout", [900, 2000]],
] as const)
  row(
    `g3.dns.late-answer-${label}`,
    `the ${label.replace("-", " ")} fires first on a 4 s answer: ${code} in time, no late dial, one log entry`,
    async (context) => {
      const server = await launch({
        destinations: [named("late.qual.test")],
        limits: { connectTimeoutMs },
      });
      context.carrier("websocket");
      const before = (await accepted()).length;
      const started = performance.now();
      const result = await open(server, named("late.qual.test"), { ms: 10_000 });
      const elapsed = performance.now() - started;
      const observed = result.ok ? "opened" : result.code;
      context.evidence("denial", { code: observed, ms: Math.round(elapsed) });
      expect(observed).toBe(code);
      expect(elapsed).toBeGreaterThanOrEqual(within[0]);
      expect(elapsed).toBeLessThan(within[1]);
      // The answer arrives at 4 s; give it time to be (wrongly) used.
      await Bun.sleep(Math.max(0, 5000 - elapsed));
      expect((await accepted()).length).toBe(before);
      await expectClean(server);
      context.evidence("logs", server.logs);
      expect(server.logs.filter((entry) => entry.event === "open")).toEqual([]);
      expect(server.logs).toHaveLength(1);
      await server.stop();
    },
  );

row(
  "g1.b1-ehostunreach",
  "B1: an on-link address with no host is reported as target-unreachable",
  async (context) => {
    const server = await launch({
      destinations: [
        { host: "unreachable.qual.test", port: 80, connect: { host: lab.unreachable, port: 80 } },
      ],
      limits: { connectTimeoutMs: 10_000 },
    });
    context.carrier("websocket");
    const result = await open(server, named("unreachable.qual.test"), { ms: 15_000 });
    const observed = result.ok ? "opened" : result.code;
    context.evidence("observed", observed);
    // Recorded TypeScript result under Bun: EHOSTUNREACH is reported as target-refused.
    expect(observed).toBe(context.divergence ? "target-refused" : "target-unreachable");
    await expectClean(server);
    await server.stop();
  },
  30_000,
);
