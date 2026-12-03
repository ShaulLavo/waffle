// Group 7 bench: drives the selected server through the launcher and measures throughput, server
// CPU per GiB, sequential open latency and an open burst. The server, every target and every
// client run in separate processes (bench/endpoint.ts), so each one's CPU is measured apart.
// Bytes are counted where they land (the target for uploads, the client for downloads); the
// receiver hashes them in a worker thread off its receive loop. The measured interval runs from
// `go` to the receipt of the last payload byte, and every CPU figure covers that same interval:
// each endpoint samples its own CPU and the server's at its last byte, so FIN, close and the digest
// fall outside it. Bytes, EOF, close code and digest are then checked one by one, the digest
// against one computed before the interval.
//
// A run is rejected, and reports no numbers, unless every open, byte, digest and close completed
// and every endpoint process kept headroom: its main thread busy under HEADROOM of the interval.
// A saturated generator or target would measure itself, not the server.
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
import { launch, selectedKind, stopAll, type RunningServer } from "../launcher.ts";
import { newSeed } from "../support/payload.ts";
import { mint } from "../support/token.ts";
import { benchDigest, FRAME, processCpu } from "./stream.ts";

/** Largest share of the interval an endpoint's main thread may be busy. */
export const HEADROOM = 0.8;
const HOST = "bench.conformance.test";
const ENDPOINT = new URL("./endpoint.ts", import.meta.url).pathname;
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1]!);
const scenarios = (args.get("--scenarios") ?? "up1,down1,up8,down8,latency,burst").split(",");
const totalBytes = Math.round(Number(args.get("--gib") ?? 1) * 2 ** 30);
const windowBytes = Number(args.get("--window") ?? 262144);
if (windowBytes < FRAME) throw new RangeError(`--window must be at least ${FRAME}`);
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

interface Load {
  readonly role: string;
  /** Main-thread cores over the interval: the headroom rule. */
  readonly mainCores: number;
  /** Whole-process cores, hashing threads included. */
  readonly totalCores: number;
}

interface Measured {
  readonly scenario: string;
  readonly bytes?: number;
  readonly seconds: number;
  readonly mibPerSecond?: number;
  readonly cpuSeconds: number;
  readonly cpuPerGiB?: number;
  readonly latencyMs?: { p50: number; p99: number; max: number };
  readonly rssBytes: number;
  readonly serverCores: number;
  /** Every endpoint process, with its load; all under HEADROOM or the run is rejected. */
  readonly endpoints: readonly Load[];
  readonly headroom: { readonly limit: number; readonly busiest: number };
}

function rssBytes(pid: number): number {
  const text = readFileSync(`/proc/${pid}/status`, "utf8");
  const line = text.split("\n").find((entry) => entry.startsWith("VmRSS:"));
  return Number(line?.split(/\s+/)[1] ?? 0) * 1024;
}

type Cpu = ReturnType<typeof processCpu>;

/**
 * CPU of the server and every endpoint over the interval, with the headroom rule applied. `after`
 * holds each process's CPU at the interval's end, sampled where it ended; a process without an
 * entry is read now.
 */
function loads(
  relay: RunningServer,
  endpoints: readonly Endpoint[],
  before: Map<number, Cpu>,
  after: Map<number, Cpu>,
  seconds: number,
) {
  const used = (pid: number) => {
    const now = after.get(pid) ?? processCpu(pid);
    const then = before.get(pid)!;
    return { total: now.total - then.total, main: now.main - then.main };
  };
  const server = used(relay.pid);
  const measured = endpoints.map((entry) => {
    const value = used(entry.child.pid!);
    return { role: entry.role, mainCores: value.main / seconds, totalCores: value.total / seconds };
  });
  const busiest = Math.max(...measured.map((entry) => entry.mainCores));
  const saturated = measured.filter((entry) => entry.mainCores >= HEADROOM);
  if (saturated.length)
    throw new Error(
      `no headroom: ${saturated.map((entry) => `${entry.role} main thread at ${entry.mainCores.toFixed(2)} cores`).join(", ")} (limit ${HEADROOM})`,
    );
  return { server, endpoints: measured, headroom: { limit: HEADROOM, busiest } };
}

function snapshot(pids: readonly number[]) {
  return new Map(pids.map((pid) => [pid, processCpu(pid)] as const));
}

async function transfer(
  scenario: string,
  direction: "up" | "down",
  streams: number,
): Promise<Measured> {
  const perStream = Math.floor(totalBytes / streams / FRAME) * FRAME;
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
  const clients = seeds.map((seed, i) =>
    endpoint(
      `client ${i}`,
      ["client", direction, String(seed), String(perStream)],
      clientEnv(relay, 9000 + i),
    ),
  );
  await Promise.all(clients.map((entry) => entry.next("ready", 30_000)));
  await Promise.all(targets.map((entry) => entry.go(relay.pid)));
  const all = targets.concat(clients);
  const before = snapshot([relay.pid].concat(all.map((entry) => entry.child.pid!)));
  const start = performance.timeOrigin + performance.now();
  await Promise.all(clients.map((entry) => entry.go(relay.pid)));
  const receivers = direction === "up" ? targets : clients;
  const senders = direction === "up" ? clients : targets;
  const ends = await Promise.all(all.map((entry) => entry.next("last", 600_000)));
  const received = await Promise.all(receivers.map((entry) => entry.next("done", 60_000)));
  const sent = await Promise.all(senders.map((entry) => entry.next("done", 60_000)));
  // The interval ends at the latest receiver's last byte; the server's CPU is the one sampled there.
  const receiverEnds = ends.filter((_, i) => receivers.includes(all[i]!));
  const finish = receiverEnds.reduce((a, b) => (Number(b.at) > Number(a.at) ? b : a));
  const seconds = (Number(finish.at) - start) / 1000;
  const after = new Map(all.map((entry, i) => [entry.child.pid!, ends[i]!.self as Cpu] as const));
  after.set(relay.pid, finish.server as Cpu);
  const load = loads(relay, all, before, after, seconds);
  const rss = rssBytes(relay.pid);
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
  };
}

async function opens(scenario: "latency" | "burst"): Promise<Measured> {
  const count = 200;
  const target = endpoint("target", ["target", "sink"]);
  const port = Number((await target.next("ready", 30_000)).port);
  const relay = await launch({
    destinations: [{ host: HOST, port: 9000, connect: { host: "127.0.0.1", port } }],
    limits,
  });
  const client = endpoint("client", ["client", scenario, String(count)], clientEnv(relay, 9000));
  await client.next("ready", 30_000);
  const before = snapshot([relay.pid, target.child.pid!, client.child.pid!]);
  const started = performance.now();
  await client.go(relay.pid);
  // Opening and closing is the workload here, so the interval ends when the last stream closed.
  const done = await client.next("done", 120_000);
  const eofs = await Promise.all(Array.from({ length: count }, () => target.next("done", 30_000)));
  const seconds = (performance.now() - started) / 1000;
  const load = loads(relay, [target, client], before, new Map(), seconds);
  const rss = rssBytes(relay.pid);
  if (eofs.some((entry) => entry.bytes !== 0))
    throw new Error(`${scenario}: a target received bytes`);
  const times = (done.times as number[]).toSorted((a, b) => a - b);
  if (times.length !== count) throw new Error(`${scenario}: ${times.length} of ${count} opens`);
  await relay.stop();
  target.child.kill();
  client.child.kill();
  const at = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))]!;
  return {
    scenario,
    seconds,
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
  server: selectedKind(),
  runtime:
    process.env.WAFFLE_RELAY_TS_RUNTIME ?? (selectedKind() === "typescript" ? "node" : "native"),
  window: windowBytes,
  gib: totalBytes / 2 ** 30,
  scenarios,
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
  result.rejected = error instanceof Error ? error.message : String(error);
  result.rows = [];
} finally {
  for (const child of children) child.kill("SIGKILL");
  await stopAll();
  result.host.loadAfter = loadavg();
}
const text = JSON.stringify(result, null, 2) + "\n";
if (args.get("--output")) writeFileSync(args.get("--output")!, text);
process.stdout.write(text);
process.exit(result.rejected ? 1 : 0);
