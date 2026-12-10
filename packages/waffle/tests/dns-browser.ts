import { createRing } from "../browser/net/ring.js";
import { DNS, dnsCases, exchangeMismatches, HOSTS_PATH, type DnsCase } from "./dns-cases.js";
import { framed, header, query, Rcode, RrType } from "./dns-lab.js";
import { DnsWorld, pageDnsTransport } from "./dns-world.js";
import { pageRuntime, registerEgressProgram, type PageRuntime } from "./egress-page-programs.js";

const decoder = new TextDecoder();
const OUTPUT_LIMIT = 4096;
const RUN_DEADLINE_MS = 60_000;
const WAIT_MS = 30_000;
/** Cases with their own flow beside `dnsCases`. */
export const DnsFlow = { Dispose: "dispose", RingHelper: "ring helper" } as const;

export interface DnsCaseReport {
  readonly name: string;
  readonly exits: readonly unknown[];
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
  /** What the case found wrong besides the runs' own results; empty when it passed. */
  readonly problems: readonly string[];
}

type Runtime = PageRuntime;

async function register(
  runtime: Runtime,
  world: DnsWorld,
  programs: DnsCase["programs"],
  source: Uint8Array,
): Promise<void> {
  for (const program of programs) {
    const record = program.tag === undefined ? undefined : world.egress(program.tag, program.who!);
    await registerEgressProgram(runtime, program.path, source, record);
  }
}

function run(
  runtime: Runtime,
  path: string,
  args: readonly string[],
  onStdout?: (seen: string) => void,
) {
  let seen = "";
  return runtime.run(path, Array.from(args), {
    stdout: {
      limitBytes: OUTPUT_LIMIT,
      onChunk: (bytes): undefined => {
        seen += decoder.decode(bytes);
        onStdout?.(seen);
      },
    },
    stderr: { limitBytes: OUTPUT_LIMIT },
    deadlineMs: RUN_DEADLINE_MS,
  });
}

async function runCase(
  runtime: Runtime,
  world: DnsWorld,
  dnsCase: DnsCase,
): Promise<DnsCaseReport> {
  if (dnsCase.hosts !== undefined) {
    await runtime.filesystem.mkdirp("/etc");
    await runtime.filesystem.writeFile(HOSTS_PATH, new TextEncoder().encode(dnsCase.hosts));
  }
  const results = await Promise.all(
    dnsCase.runs.map((entry) => run(runtime, entry.path, entry.args)),
  );
  const counts = (name: string) => world.callsFor(name).length;
  return {
    name: dnsCase.name,
    exits: results.map((result) => result.exit),
    stdout: results.map((result) => decoder.decode(result.stdout.bytes)),
    stderr: results.map((result) => decoder.decode(result.stderr.bytes)),
    problems: exchangeMismatches(dnsCase.exchanges, counts),
  };
}

/** The guest waits on an exchange that never answers; disposal must abort it. */
async function runDispose(runtime: Runtime, world: DnsWorld): Promise<string[]> {
  const asking = Promise.withResolvers<void>();
  const running = run(runtime, DNS, ["announce", "slow.test"], (seen) => {
    if (seen.includes("asking")) asking.resolve();
  }).catch(() => undefined);
  await asking.promise;
  const asked = await world.until(() => world.callsFor("slow.test").length > 0, WAIT_MS);
  await runtime.dispose();
  await running;
  const aborted = world.callsFor("slow.test").every((call) => call.aborted);
  return [asked ? "" : "no exchange started", aborted ? "" : "the exchange was not aborted"].filter(
    Boolean,
  );
}

/** A ring helper's connection carries no process record, so the forwarder answers SERVFAIL. */
async function runRingHelper(runtime: Runtime, world: DnsWorld): Promise<string[]> {
  const first = await run(runtime, DNS, ["name", "v4.test"]);
  const network = await runtime.network();
  const helper = network.createHelper({ ring: createRing(), fetch: async () => new Response("") });
  const received: Uint8Array[] = [];
  const connection = helper.connect(53, {
    data: (bytes) => void received.push(bytes.slice()),
    end: () => {},
    error: () => {},
  });
  connection?.write(framed(query("a.test", RrType.A, { id: 77 })));
  const answered = await world.until(() => received.length > 0, WAIT_MS);
  connection?.close();
  helper.dispose();
  const reply = answered ? header(received[0]!.subarray(2)) : undefined;
  return [
    decoder.decode(first.stdout.bytes) === "v4.test: 192.0.2.11\n" ? "" : "the guest lookup failed",
    reply?.id === 77 && reply.rcode === Rcode.ServFail
      ? ""
      : `helper reply ${JSON.stringify(reply)}`,
    world.callsFor("a.test").length === 0 ? "" : "the helper's query reached a record",
  ].filter(Boolean);
}

/** @browserEntry Runs one `libc-dns` case in real browser Workers with in-page lab zones. */
export async function runDnsCase(name: string, source: Uint8Array): Promise<DnsCaseReport> {
  const world = new DnsWorld(pageDnsTransport());
  const runtime = pageRuntime();
  try {
    const dnsCase = dnsCases.find((candidate) => candidate.name === name);
    const programs = dnsCase?.programs ?? [{ path: DNS, tag: "A", who: "192.0.2.1" }];
    await register(runtime, world, programs, source);
    if (dnsCase) return await runCase(runtime, world, dnsCase);
    const flows = { [DnsFlow.Dispose]: runDispose, [DnsFlow.RingHelper]: runRingHelper };
    const flow = flows[name as keyof typeof flows];
    if (!flow) throw new Error(`unknown case ${name}`);
    const problems = await flow(runtime, world);
    return { name, exits: [], stdout: [], stderr: [], problems };
  } finally {
    await runtime.dispose();
    world.dispose();
  }
}
