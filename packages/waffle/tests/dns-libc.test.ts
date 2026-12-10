import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createSocket, type Socket } from "node:dgram";
import { createRing } from "../browser/net/ring.js";
import { DNS, dnsCases, exchangeMismatches, HOSTS_PATH } from "./dns-cases.js";
import { answer, framed, header, query, Rcode, RrType, type Zone } from "./dns-lab.js";
import { DnsWorld, type DnsTransport } from "./dns-world.js";
import { runOk, withLibcRuntime, type Launcher, type LibcRuntime } from "./libc-egress-runtime.js";

// musl's resolver in a real C program asks the kernel forwarder at 127.0.0.1:53, which forwards
// to the `resolve` egress of the program's record; under Bun each record's lab zone is a DNS
// server on this host's loopback. tooling/test-wasi-libc.ts builds the fixtures.
const fixtures = process.env.WAFFLE_LIBC_FIXTURES;
const HOST = "127.0.0.1";
const FIXTURE = "libc-dns.wasm";
const ABORT_WAIT_MS = 30_000;

/** Host UDP DNS servers, one per lab zone, and a client socket per exchange. */
function hostDnsTransport(): DnsTransport {
  const servers = new Map<Zone, Promise<{ socket: Socket; port: number }>>();
  const serve = (zone: Zone) => {
    const socket = createSocket("udp4");
    socket.on("message", (message, from) => {
      const answered = answer(zone, new Uint8Array(message));
      if (!answered) return;
      setTimeout(() => socket.send(answered.message, from.port, from.address), answered.delayMs);
    });
    return new Promise<{ socket: Socket; port: number }>((resolve) =>
      socket.bind(0, HOST, () => resolve({ socket, port: socket.address().port })),
    );
  };
  return {
    async exchange(zone, sent, signal) {
      let server = servers.get(zone);
      if (!server) servers.set(zone, (server = serve(zone)));
      const { port } = await server;
      const client = createSocket("udp4");
      return new Promise<Uint8Array>((resolve, reject) => {
        const done = () => {
          signal.removeEventListener("abort", aborted);
          client.close();
        };
        const aborted = () => {
          done();
          reject(new Error("aborted"));
        };
        signal.addEventListener("abort", aborted, { once: true });
        client.on("message", (message) => {
          done();
          resolve(new Uint8Array(message));
        });
        client.send(sent, port, HOST);
      });
    },
    dispose() {
      for (const server of servers.values()) void server.then(({ socket }) => socket.close());
      servers.clear();
    },
  };
}

let world: DnsWorld;

beforeEach(() => {
  world = new DnsWorld(hostDnsTransport());
});

afterEach(() => world.dispose());

function launchers(programs: (typeof dnsCases)[number]["programs"]): Launcher[] {
  return programs.map((program) => ({
    path: program.path,
    fixture: FIXTURE,
    ...(program.tag ? { egress: world.egress(program.tag, program.who!) } : {}),
  }));
}

async function writeHosts(runtime: LibcRuntime, hosts: string): Promise<void> {
  await runtime.filesystem.mkdirp("/etc");
  await runtime.filesystem.writeFile(HOSTS_PATH, new TextEncoder().encode(hosts));
}

async function runCase(dnsCase: (typeof dnsCases)[number]): Promise<void> {
  const outputs: string[] = [];
  await withLibcRuntime(fixtures!, launchers(dnsCase.programs), async (runtime) => {
    if (dnsCase.hosts !== undefined) await writeHosts(runtime, dnsCase.hosts);
    const runs = dnsCase.runs.map((run) => runOk(runtime, run.path, run.args));
    outputs.push(...(await Promise.all(runs)));
  });
  expect(outputs).toEqual(dnsCase.runs.map((run) => run.stdout));
  const counts = (name: string) => world.callsFor(name).length;
  expect(exchangeMismatches(dnsCase.exchanges, counts)).toEqual([]);
  if (dnsCase.name === "two roots") {
    expect(world.calls.map((call) => call.tag).toSorted()).toEqual(["A", "B"]);
  }
}

/** Start a lookup whose exchange never answers, and resolve once the guest is waiting on it. */
async function startPendingLookup(runtime: LibcRuntime): Promise<{ run: Promise<unknown> }> {
  const asking = Promise.withResolvers<void>();
  const announced = (seen: string) => {
    if (seen.includes("asking")) asking.resolve();
  };
  const run = runOk(runtime, DNS, ["announce", "slow.test"], announced).catch(() => undefined);
  await asking.promise;
  const started = await world.until(() => world.callsFor("slow.test").length > 0, ABORT_WAIT_MS);
  expect(started).toBe(true);
  expect(world.callsFor("slow.test")[0]!.aborted).toBe(false);
  return { run };
}

/** A query a ring helper sends to port 53 and the reply it reads, without process egress. */
async function helperExchange(runtime: LibcRuntime): Promise<Uint8Array> {
  const network = await runtime.network();
  const helper = network.createHelper({
    ring: createRing(),
    fetch: async () => new Response("unused"),
  });
  const received: Uint8Array[] = [];
  const connection = helper.connect(53, {
    data: (bytes) => void received.push(bytes.slice()),
    end: () => {},
    error: () => {},
  });
  expect(connection).not.toBeNull();
  connection!.write(framed(query("a.test", RrType.A, { id: 77 })));
  expect(await world.until(() => received.length > 0, ABORT_WAIT_MS)).toBe(true);
  connection!.close();
  helper.dispose();
  return received[0]!.subarray(2);
}

const record = [{ path: DNS, tag: "A", who: "192.0.2.1" }];

describe.skipIf(!fixtures)(
  "name resolution through the kernel forwarder (bun run test:libc)",
  () => {
    for (const dnsCase of dnsCases) test(dnsCase.name, () => runCase(dnsCase), 60_000);

    test("runtime disposal with a reply pending aborts the exchange", async () => {
      let run: Promise<unknown> | undefined;
      await withLibcRuntime(fixtures!, launchers(record), async (runtime) => {
        run = (await startPendingLookup(runtime)).run;
      });
      await run;
      expect(world.callsFor("slow.test").every((call) => call.aborted)).toBe(true);
    }, 60_000);

    test("a ring helper's connection to the forwarder gets SERVFAIL", async () => {
      await withLibcRuntime(fixtures!, launchers(record), async (runtime) => {
        // A guest lane first, which installs the forwarder.
        expect(await runOk(runtime, DNS, ["name", "v4.test"])).toBe("v4.test: 192.0.2.11\n");
        const reply = await helperExchange(runtime);
        expect(header(reply)).toMatchObject({ id: 77, rcode: Rcode.ServFail });
      });
      expect(world.callsFor("a.test")).toEqual([]);
    }, 60_000);
  },
);
