// Row harness. A row has a stable ID (the ledger and the divergence list name rows by ID), runs
// under a hang cap, records its observed carrier and evidence, and leaves no server, target or
// socket behind. A known divergence runs as a named exception: the row asserts the recorded
// TypeScript result instead of skipping.
import { expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { stopAll, selectedKind, type RunningServer } from "../launcher.ts";
import type { Carrier, Diagnostics } from "../contract.ts";
import { closeTargets, type Target } from "./targets.ts";
import { terminateAll } from "./websocket.ts";

export interface Divergence {
  readonly row: string;
  readonly server: "typescript";
  /** Set when only one TypeScript runtime diverges (B1 under Bun). */
  readonly runtime?: "node" | "bun";
  readonly summary: string;
  readonly typescript: string;
  readonly native: string;
  readonly enforcedFrom: string;
}

const divergences: readonly Divergence[] = JSON.parse(
  readFileSync(new URL("../divergences.json", import.meta.url), "utf8"),
).divergences;

/** The divergence recorded for `id` on the selected server, if any. */
export function divergence(id: string): Divergence | undefined {
  const runtime = process.env.WAFFLE_RELAY_TS_RUNTIME ?? "node";
  return divergences.find(
    (entry) =>
      entry.row === id &&
      entry.server === selectedKind() &&
      (!entry.runtime || entry.runtime === runtime),
  );
}

export interface RowContext {
  readonly id: string;
  /** Records the carrier the row actually used. WebTransport rows force that carrier. */
  carrier(value: Carrier): void;
  /** Adds named evidence to the row's record. */
  evidence(key: string, value: unknown): void;
  /** The divergence this row runs under, when the selected server has one. */
  readonly divergence: Divergence | undefined;
}

let current: { id: string; carriers: Set<Carrier>; evidence: Record<string, unknown> } | undefined;

/** Time a row's cleanup gets beyond its own hang cap: a server's 25-second stop cap, then targets. */
const RELEASE_MS = 35_000;

/**
 * Declares a conformance row. `ms` is the hang cap; a hang fails the row. Every row, passing or not
 * and in whichever file, then terminates its sockets, stops its servers and closes its targets, and a
 * passing row must have done that itself. This runs inside the test rather than in a module-level
 * `afterEach`, which Bun attaches only to the first test file that imports this module.
 */
export function row(
  id: string,
  title: string,
  body: (context: RowContext) => Promise<void>,
  ms = 30_000,
): void {
  test(
    `[${id}] ${title}`,
    async () => {
      const record = { id, carriers: new Set<Carrier>(), evidence: {} as Record<string, unknown> };
      current = record;
      const started = performance.now();
      const context: RowContext = {
        id,
        carrier: (value) => record.carriers.add(value),
        evidence: (key, value) => {
          record.evidence[key] = value;
        },
        divergence: divergence(id),
      };
      const failure = await failureOf(async () => {
        await withinCap(body(context), ms, id);
        if (!record.carriers.size) throw new Error(`row ${id} recorded no carrier`);
      });
      const left = await release();
      const clean = left.sockets === 0 && left.servers.length === 0;
      writeResult({
        row: id,
        server: selectedKind(),
        runtime:
          process.env.WAFFLE_RELAY_TS_RUNTIME ??
          (selectedKind() === "typescript" ? "node" : "native"),
        carriers: Array.from(record.carriers),
        divergence: divergence(id)?.summary,
        outcome: failure === undefined && clean ? "pass" : "fail",
        ms: Math.round(performance.now() - started),
        evidence: record.evidence,
      });
      current = undefined;
      if (failure !== undefined) throw failure;
      expect(left).toEqual({ sockets: 0, servers: [] });
    },
    ms + RELEASE_MS,
  );
}

/** The error `run` throws, or `undefined` when it completes. */
async function failureOf(run: () => Promise<void>): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return error ?? new Error("row failed without an error");
  }
}

/** Fails once `ms` pass; the row's servers are then stopped, which ends whatever it awaited. */
async function withinCap(work: Promise<void>, ms: number, id: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`row ${id} did not finish within ${ms} ms`)), ms);
  });
  try {
    await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Terminates every client socket, stops every server and closes every target the row left. */
async function release(): Promise<{ sockets: number; servers: string[] }> {
  const sockets = terminateAll();
  const servers = await stopAll();
  await closeTargets();
  return { sockets, servers };
}

function writeResult(value: object): void {
  const file = process.env.CONFORMANCE_RESULTS;
  if (file) appendFileSync(file, JSON.stringify(value) + "\n");
}

/** A3: no active streams, sessions or leases on the server, and every target socket closed. */
export async function expectClean(
  server: RunningServer,
  targets: readonly Target[] = [],
  ms = 10_000,
): Promise<Diagnostics> {
  const value = await server.until(
    (snapshot) =>
      snapshot.activeStreams === 0 &&
      (snapshot.activeSessions ?? 0) === 0 &&
      (snapshot.activeLeases ?? 0) === 0 &&
      snapshot.flows.length === 0,
    ms,
    "server cleanup (A3)",
  );
  for (const entry of targets) await entry.settled(entry.accepted.length, ms);
  return value;
}

/** Fails unless `promise` settles within `ms`. */
export async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The row currently running, for helpers that record evidence. */
export function currentRow(): string | undefined {
  return current?.id;
}
