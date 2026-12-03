// Group 7 bench: drives the selected server through the launcher and measures throughput, server
// CPU per GiB, sequential open latency and an open burst. Bytes are counted where they land (the
// target for uploads, the client for downloads) with a digest per stream. A run is rejected unless
// every open, byte, digest and close completed; a rejected run reports no numbers.
//
//   bun conformance/bench/run.ts [--scenarios up1,down1,up8,down8,latency,burst] [--gib 1]
//     [--window 262144] [--output result.json]
//
// Server selection is the suite's (WAFFLE_RELAY_CONFORMANCE_SERVER and friends). Host-level memory
// envelopes for gate B come from a held host; see conformance/README.md.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { launch, selectedKind, stopAll } from "../launcher.ts";
import { fillPayload, newSeed } from "../support/payload.ts";
import { closeTargets, sink, target, type Handler } from "../support/targets.ts";
import { open, terminateAll } from "../support/websocket.ts";

const HOST = "bench.conformance.test";
const CHUNK = 1 << 20;
const STAMP = 65536;
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1]!);
const scenarios = (args.get("--scenarios") ?? "up1,down1,up8,down8,latency,burst").split(",");
const totalBytes = Math.round(Number(args.get("--gib") ?? 1) * 2 ** 30);
const windowBytes = Number(args.get("--window") ?? 262144);
const limits = {
  maxConnections: 20_000,
  maxConnectionsPerSubject: 20_000,
  attemptsPerMinute: 1_000_000,
  windowBytes,
};

/** Bench payload: a seeded block with the chunk offset stamped every 64 KiB, so reordered or
 * duplicated chunks change the digest while generation stays a copy. */
function benchStream(seed: number) {
  const block = fillPayload(seed, 0, new Uint8Array(CHUNK));
  return (offset: number, length: number): Uint8Array => {
    const bytes = block.slice(0, length);
    const view = new DataView(bytes.buffer);
    for (let at = 0; at + 8 <= length; at += STAMP) view.setFloat64(at, offset + at);
    return bytes;
  };
}

function expectedDigest(seed: number, length: number): string {
  const next = benchStream(seed);
  const hash = createHash("sha256");
  for (let offset = 0; offset < length; offset += CHUNK)
    hash.update(next(offset, Math.min(CHUNK, length - offset)));
  return hash.digest("hex");
}

function cpuSeconds(pid: number): number {
  const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
  return (Number(fields[11]) + Number(fields[12])) / 100;
}

function rssBytes(pid: number): number {
  const line = readFileSync(`/proc/${pid}/status`, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith("VmRSS:"));
  return Number(line?.split(/\s+/)[1] ?? 0) * 1024;
}

const pushBench =
  (seed: number, length: number): Handler =>
  ({ socket }) => {
    const next = benchStream(seed);
    let offset = 0;
    const pump = () => {
      while (offset < length) {
        const size = Math.min(CHUNK, length - offset);
        const more = socket.write(next(offset, size));
        offset += size;
        if (!more) return void socket.once("drain", pump);
      }
      socket.end();
    };
    pump();
    return "half-open";
  };

interface Measured {
  readonly scenario: string;
  readonly bytes?: number;
  readonly seconds: number;
  readonly mibPerSecond?: number;
  readonly cpuSeconds: number;
  readonly cpuPerGiB?: number;
  readonly latencyMs?: { p50: number; p99: number; max: number };
  readonly rssBytes: number;
  /** Load-generator CPU over the same interval, for the headroom rule. */
  readonly clientCpuSeconds: number;
}

const clientCpu = () => {
  const usage = process.cpuUsage();
  return (usage.user + usage.system) / 1e6;
};

async function transfer(
  scenario: string,
  direction: "up" | "down",
  streams: number,
): Promise<Measured> {
  const perStream = Math.floor(totalBytes / streams);
  const seeds = Array.from({ length: streams }, () => newSeed());
  const destinations = await Promise.all(
    seeds.map((seed) => target(direction === "up" ? sink : pushBench(seed, perStream))),
  );
  const relay = await launch({
    destinations: destinations.map((entry, i) => entry.destination(HOST, 9000 + i)),
    limits,
  });
  const cpu = cpuSeconds(relay.pid);
  const client = clientCpu();
  const started = performance.now();
  const outcomes = await Promise.all(
    seeds.map(async (seed, i) => {
      const result = await open(relay, { host: HOST, port: 9000 + i }, { window: windowBytes });
      if (!result.ok) throw new Error(`open ${i} failed: ${result.code}`);
      const stream = result.stream;
      const hash = createHash("sha256");
      let received = 0;
      stream.setReader((bytes) => {
        hash.update(bytes);
        received += bytes.length;
      });
      if (direction === "up") {
        const next = benchStream(seed);
        for (let offset = 0; offset < perStream; offset += CHUNK)
          await stream.write(next(offset, Math.min(CHUNK, perStream - offset)), 120_000);
      } else await stream.until(() => stream.peerFin, 600_000, `download ${i}`);
      stream.fin();
      const closed = await stream.close(60_000);
      if (direction === "up") {
        await destinations[i]!.settled(1, 60_000);
        const accepted = destinations[i]!.accepted[0]!;
        return { bytes: accepted.bytes, digest: accepted.digest, code: closed.code };
      }
      return { bytes: received, digest: hash.digest("hex"), code: closed.code };
    }),
  );
  const seconds = (performance.now() - started) / 1000;
  const used = cpuSeconds(relay.pid) - cpu;
  const clientCpuSeconds = clientCpu() - client;
  const rss = rssBytes(relay.pid);
  outcomes.forEach((outcome, i) => {
    const expected = { bytes: perStream, digest: expectedDigest(seeds[i]!, perStream), code: 1000 };
    if (JSON.stringify(outcome) !== JSON.stringify(expected))
      throw new Error(
        `${scenario} stream ${i} incomplete: ${JSON.stringify(outcome)} expected ${JSON.stringify(expected)}`,
      );
  });
  await relay.stop();
  await Promise.all(destinations.map((entry) => entry.close()));
  const bytes = perStream * streams;
  return {
    scenario,
    bytes,
    seconds,
    mibPerSecond: bytes / 2 ** 20 / seconds,
    cpuSeconds: used,
    cpuPerGiB: used / (bytes / 2 ** 30),
    rssBytes: rss,
    clientCpuSeconds,
  };
}

async function opens(scenario: "latency" | "burst"): Promise<Measured> {
  const destination = await target(sink);
  const relay = await launch({ destinations: [destination.destination(HOST)], limits });
  const count = 200;
  const cpu = cpuSeconds(relay.pid);
  const client = clientCpu();
  const started = performance.now();
  const once = async () => {
    const begin = performance.now();
    const result = await open(relay, { host: HOST, port: 9000 }, { window: windowBytes });
    const ms = performance.now() - begin;
    if (!result.ok) throw new Error(`${scenario} open failed: ${result.code}`);
    result.stream.fin();
    const closed = await result.stream.close(30_000);
    if (closed.code !== 1000) throw new Error(`${scenario} close ${closed.code}`);
    return ms;
  };
  const times: number[] = [];
  if (scenario === "latency") for (let i = 0; i < count; i++) times.push(await once());
  else times.push(...(await Promise.all(Array.from({ length: count }, once))));
  const seconds = (performance.now() - started) / 1000;
  await destination.settled(count, 30_000);
  if (destination.accepted.some((entry) => !entry.eof))
    throw new Error(`${scenario}: a target connection did not reach EOF`);
  const used = cpuSeconds(relay.pid) - cpu;
  const clientCpuSeconds = clientCpu() - client;
  const rss = rssBytes(relay.pid);
  await relay.stop();
  await destination.close();
  times.sort((a, b) => a - b);
  const at = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))]!;
  return {
    scenario,
    seconds,
    cpuSeconds: used,
    latencyMs: { p50: at(0.5), p99: at(0.99), max: times.at(-1)! },
    rssBytes: rss,
    clientCpuSeconds,
  };
}

const result: {
  server: string;
  runtime: string;
  window: number;
  gib: number;
  rows: Measured[];
  rejected?: string;
} = {
  server: selectedKind(),
  runtime:
    process.env.WAFFLE_RELAY_TS_RUNTIME ?? (selectedKind() === "typescript" ? "node" : "native"),
  window: windowBytes,
  gib: totalBytes / 2 ** 30,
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
  terminateAll();
  await stopAll();
  await closeTargets();
}
const text = JSON.stringify(result, null, 2) + "\n";
if (args.get("--output")) writeFileSync(args.get("--output")!, text);
process.stdout.write(text);
process.exit(result.rejected ? 1 : 0);
