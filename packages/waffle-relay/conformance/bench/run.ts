import { fileURLToPath } from "node:url";
// Group 7 bench: drives the selected server through the launcher and measures throughput, server
// CPU per GiB, sequential open latency and an open burst. The server, every target and every
// client run in separate processes (bench/endpoint.ts), so each one's CPU is measured apart.
// Bytes are counted where they land (the target for uploads, the client for downloads); the
// receiver hashes them in a worker thread off its receive loop. The measured interval runs from
// `go` to the receipt of the last payload byte, and every CPU figure covers that same interval:
// each endpoint samples its own CPU and the server's at its last byte, so FIN, close and the digest
// fall outside it. Bytes, EOF, close code and digest are then checked one by one, the digest
// against one computed before the interval. Each endpoint's headroom is its CPU over its own
// interval, go to its own last byte (bench/load.ts); the server's is over the scenario's.
//
// The open scenarios repeat rounds of OPENS opens (sequential for latency, all at once for burst)
// until the client has run for MIN_HEADROOM_SECONDS, so their CPU interval can be judged too; the
// percentiles cover every open.
//
// A run is rejected, and reports no numbers, unless every open, byte, digest and close completed.
// Each scenario's `headroom` names every endpoint whose main thread was busy HEADROOM or more of
// its interval (`saturated`, with its cores) and every interval shorter than MIN_HEADROOM_SECONDS
// (`unjudged`). A saturated generator or target measures itself, not the server, so its numbers
// understate the server; bench/paired.ts decides what that means for each role.
//
//   bun conformance/bench/run.ts [--scenarios up1,down1,up8,down8,latency,burst] [--gib 1]
//     [--window 262144] [--output result.json]
//
// Server selection is the suite's (WAFFLE_RELAY_CONFORMANCE_SERVER and friends). Host-level memory
// envelopes for gate B come from a held host; see conformance/README.md.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { createInterface } from "node:readline";
import { launch, stopAll, type RunningServer } from "../launcher.ts";
import { serverRole } from "../support/role.ts";
import { newSeed } from "../support/payload.ts";
import { mint } from "../support/token.ts";
import { endpointLoads, MIN_HEADROOM_SECONDS, type Cpu, type Load } from "./load.ts";
import { benchDigest, processCpu } from "./stream.ts";
import { perStreamBytes, workload } from "./workload.ts";
import { describe } from "../support/describe.ts";

const HOST = "bench.conformance.test";
const ENDPOINT = fileURLToPath(new URL("./endpoint.ts", import.meta.url));
const argv = process.argv.slice(2);
const output = argv.includes("--output") ? argv[argv.indexOf("--output") + 1] : undefined;
const requested = workload(argv);
const { scenarios, totalBytes, window: windowBytes } = requested;
/** Opens per round; also the burst width. */
const OPENS = 200;
const limits = {
  maxConnections: 20_000,
  maxConnectionsPerSubject: 20_000,
  attemptsPerMinute: 1_000_000,
  windowBytes,
};

interface Endpoint {
  readonly role: string;
  readonly child: ChildProcess;
  /** Next JSON line from the process, skipping none. */
  next(event: string, ms: number): Promise<Record<string, unknown>>;
  /** Sends `go <server pid>` and waits for `armed`. */
  go(serverPid: number): Promise<unknown>;
}

const children = new Set<ChildProcess>();

function endpoint(role: string, argv: string[], env: Record<string, string> = {}): Endpoint {
  const child = spawn("bun", [ENDPOINT].concat(argv), {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  const lines: Record<string, unknown>[] = [];
  const waiters: (() => void)[] = [];
  createInterface({ input: child.stdout! }).on("line", (line) => {
    lines.push(JSON.parse(line));
    for (const wake of waiters.splice(0)) wake();
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  void exited.then(() => {
    for (const wake of waiters.splice(0)) wake();
  });
  return {
    role,
    child,
    async next(event, ms) {
      const deadline = performance.now() + ms;
      for (;;) {
        const line = lines.shift();
        if (line?.event === "error") throw new Error(`${role}: ${String(line.error)}`);
        if (line && line.event !== event)
          throw new Error(`${role}: expected ${event}, got ${JSON.stringify(line)}`);
        if (line) return line;
        if (child.exitCode !== null)
          throw new Error(`${role} exited ${child.exitCode} before ${event}`);
        const left = deadline - performance.now();
        if (left <= 0) throw new Error(`${role}: no ${event} within ${ms} ms`);
        await Promise.race([
          new Promise<void>((resolve) => waiters.push(resolve)),
          Bun.sleep(Math.min(left, 1000)),
        ]);
      }
    },
    go(serverPid) {
      child.stdin!.write(`go ${serverPid}\n`);
      return this.next("armed", 30_000);
    },
  };
}

function clientEnv(relay: RunningServer, port: number): Record<string, string> {
  return {
    BENCH_URL: relay.endpoint.replace(/^http/, "ws") + "v1/tcp",
    BENCH_ORIGIN: relay.origin,
    BENCH_TOKEN: mint(relay.secret),
    BENCH_HOST: HOST,
    BENCH_PORT: String(port),
    BENCH_WINDOW: String(windowBytes),
  };
}

interface Measured {
  readonly scenario: string;
  readonly bytes?: number;
  readonly seconds: number;
  readonly mibPerSecond?: number;
  readonly cpuSeconds: number;
  readonly cpuPerGiB?: number;
  readonly latencyMs?: { p50: number; p99: number; max: number };
  /** Open scenarios: opens measured, rounds run and opens in flight at once. */
  readonly opens?: { count: number; rounds: number; width: number };
  readonly rssBytes: number;
  readonly serverCores: number;
  /** Every endpoint process, with its load; `headroom` names the saturated and unjudged ones. */
  readonly endpoints: readonly Load[];
  readonly headroom: ReturnType<typeof endpointLoads>["headroom"];
  /**
   * Transfers: where the interval ended against the first FIN a receiver saw, in ms from go.
   * FIN after the boundary shows FIN was not timed.
   */
  readonly boundary?: { readonly lastByteMs: number; readonly firstFinMs: number };
}

function rssBytes(pid: number): number {
  const text = readFileSync(`/proc/${pid}/status`, "utf8");
  const line = text.split("\n").find((entry) => entry.startsWith("VmRSS:"));
  return Number(line?.split(/\s+/)[1] ?? 0) * 1024;
}

/** Server CPU over the scenario, and every endpoint's load over its own interval. */
function loads(
  serverPid: number,
  endpoints: readonly Endpoint[],
  before: Map<number, Cpu>,
  start: number,
  ends: { server: Cpu; endpoints: readonly { at: number; cpu: Cpu }[] },
) {
  const serverBefore = before.get(serverPid)!;
  const server = {
    total: ends.server.total - serverBefore.total,
    main: ends.server.main - serverBefore.main,
  };
  const samples = endpoints.map((entry, i) => ({
    role: entry.role,
    at: ends.endpoints[i]!.at,
    before: before.get(entry.child.pid!)!,
    after: ends.endpoints[i]!.cpu,
  }));
  return { server, ...endpointLoads(start, samples) };
}

function snapshot(pids: readonly number[]) {
  return new Map(pids.map((pid) => [pid, processCpu(pid)] as const));
}

async function transfer(
  scenario: string,
  direction: "up" | "down",
  streams: number,
): Promise<Measured> {
  const perStream = perStreamBytes(totalBytes, streams);
  const seeds = Array.from({ length: streams }, () => newSeed());
  // Expected digests come before the measured interval.
  const expected = seeds.map((seed) => benchDigest(seed, perStream));
  const targets = seeds.map((seed, i) =>
    endpoint(
      `target ${i}`,
      direction === "up"
        ? ["target", "sink", String(perStream)]
        : ["target", "push", String(seed), String(perStream)],
    ),
  );
  const ports = await Promise.all(
    targets.map(async (entry) => Number((await entry.next("ready", 30_000)).port)),
  );
  const relay = await launch({
    destinations: ports.map((port, i) => ({
      host: HOST,
      port: 9000 + i,
      connect: { host: "127.0.0.1", port },
    })),
    limits,
  });
  const serverPid = relay.measurementPid();
  const clients = seeds.map((seed, i) =>
    endpoint(
      `client ${i}`,
      ["client", direction, String(seed), String(perStream)],
      clientEnv(relay, 9000 + i),
    ),
  );
  await Promise.all(clients.map((entry) => entry.next("ready", 30_000)));
  await Promise.all(targets.map((entry) => entry.go(serverPid)));
  const all = targets.concat(clients);
  const before = snapshot([serverPid].concat(all.map((entry) => entry.child.pid!)));
  const start = performance.timeOrigin + performance.now();
  await Promise.all(clients.map((entry) => entry.go(serverPid)));
  const receivers = direction === "up" ? targets : clients;
  const senders = direction === "up" ? clients : targets;
  const ends = await Promise.all(all.map((entry) => entry.next("last", 600_000)));
  const received = await Promise.all(receivers.map((entry) => entry.next("done", 60_000)));
  const sent = await Promise.all(senders.map((entry) => entry.next("done", 60_000)));
  // The interval ends at the latest receiver's last byte; the server's CPU is the one sampled there.
  const receiverEnds = ends.filter((_, i) => receivers.includes(all[i]!));
  const finish = receiverEnds.reduce((a, b) => (Number(b.at) > Number(a.at) ? b : a));
  const seconds = (Number(finish.at) - start) / 1000;
  const load = loads(serverPid, all, before, start, {
    server: finish.server as Cpu,
    endpoints: ends.map((end) => ({ at: Number(end.at), cpu: end.self as Cpu })),
  });
  const firstFin = Math.min(...received.map((entry) => Number(entry.finAt)));
  const rss = rssBytes(serverPid);
  const closes = (direction === "up" ? sent : received).map((entry) => entry.closeCode);
  received.forEach((outcome, i) => {
    const eof = direction === "up" ? outcome.eof : outcome.fin;
    const checks: [string, unknown, unknown][] = [
      ["bytes", outcome.bytes, perStream],
      ["EOF", eof, true],
      ["close code", closes[i], 1000],
      ["digest", outcome.digest, expected[i]],
    ];
    for (const [what, got, want] of checks)
      if (got !== want)
        throw new Error(
          `${scenario} stream ${i}: ${what} ${String(got)}, expected ${String(want)}`,
        );
  });
  await relay.stop();
  for (const entry of all) entry.child.kill();
  const bytes = perStream * streams;
  return {
    scenario,
    bytes,
    seconds,
    mibPerSecond: bytes / 2 ** 20 / seconds,
    cpuSeconds: load.server.total,
    cpuPerGiB: load.server.total / (bytes / 2 ** 30),
    rssBytes: rss,
    serverCores: load.server.total / seconds,
    endpoints: load.endpoints,
    headroom: load.headroom,
    boundary: { lastByteMs: seconds * 1000, firstFinMs: firstFin - start },
  };
}

async function opens(scenario: "latency" | "burst"): Promise<Measured> {
  const target = endpoint("target", ["target", "sink"]);
  const port = Number((await target.next("ready", 30_000)).port);
  const relay = await launch({
    destinations: [{ host: HOST, port: 9000, connect: { host: "127.0.0.1", port } }],
    limits,
  });
  const serverPid = relay.measurementPid();
  const client = endpoint(
    "client",
    ["client", scenario, String(OPENS), String(MIN_HEADROOM_SECONDS)],
    clientEnv(relay, 9000),
  );
  await client.next("ready", 30_000);
  const before = snapshot([serverPid, target.child.pid!, client.child.pid!]);
  const started = performance.timeOrigin + performance.now();
  await client.go(serverPid);
  // Opening and closing is the workload here, so the interval ends when the last stream closed.
  const done = await client.next("done", 120_000);
  const times = (done.times as number[]).toSorted((a, b) => a - b);
  const rounds = Number(done.rounds);
  if (!(rounds >= 1) || times.length !== rounds * OPENS)
    throw new Error(`${scenario}: ${times.length} opens in ${rounds} rounds of ${OPENS}`);
  const eofs = await Promise.all(times.map(() => target.next("done", 30_000)));
  const ended = performance.timeOrigin + performance.now();
  const seconds = (ended - started) / 1000;
  const load = loads(serverPid, [target, client], before, started, {
    server: processCpu(serverPid),
    endpoints: [target, client].map((entry) => ({ at: ended, cpu: processCpu(entry.child.pid!) })),
  });
  const rss = rssBytes(serverPid);
  if (eofs.some((entry) => entry.bytes !== 0))
    throw new Error(`${scenario}: a target received bytes`);
  await relay.stop();
  target.child.kill();
  client.child.kill();
  const at = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))]!;
  return {
    scenario,
    seconds,
    opens: { count: times.length, rounds, width: scenario === "burst" ? OPENS : 1 },
    cpuSeconds: load.server.total,
    latencyMs: { p50: at(0.5), p99: at(0.99), max: times.at(-1)! },
    rssBytes: rss,
    serverCores: load.server.total / seconds,
    endpoints: load.endpoints,
    headroom: load.headroom,
  };
}

const result: {
  server: string;
  runtime: string;
  window: number;
  gib: number;
  scenarios: string[];
  /** Host CPUs and load average before and after: a busy shared host explains noisy numbers. */
  host: { cpus: number; loadBefore: number[]; loadAfter?: number[] };
  rows: Measured[];
  rejected?: string;
} = {
  ...serverRole(),
  window: windowBytes,
  gib: requested.gib,
  scenarios: Array.from(scenarios),
  host: { cpus: availableParallelism(), loadBefore: loadavg() },
  rows: [],
};
try {
  for (const scenario of scenarios) {
    const match = /^(up|down)(\d+)$/.exec(scenario);
    if (match)
      result.rows.push(await transfer(scenario, match[1] as "up" | "down", Number(match[2])));
    else if (scenario === "latency" || scenario === "burst")
      result.rows.push(await opens(scenario));
    else throw new TypeError(`unknown scenario ${scenario}`);
  }
} catch (error) {
  result.rejected = describe(error);
  result.rows = [];
} finally {
  for (const child of children) child.kill("SIGKILL");
  await stopAll();
  result.host.loadAfter = loadavg();
}
const text = JSON.stringify(result, null, 2) + "\n";
if (output) writeFileSync(output, text);
process.stdout.write(text);
process.exit(result.rejected ? 1 : 0);
