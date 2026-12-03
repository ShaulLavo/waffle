// Row harness. A row has a stable ID (the ledger and the divergence list name rows by ID), runs
// under a hang cap, records its observed carrier and evidence, and leaves no server, target or
// socket behind. A known divergence runs as a named exception: the row asserts the recorded
// TypeScript result instead of skipping.
import { afterEach, expect, test } from "bun:test";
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
let lastPassed = false;

/** Declares a conformance row. `ms` is the hang cap; a hang fails the row. */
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
      let outcome = "pass";
      lastPassed = false;
      try {
        await body({
          id,
          carrier: (value) => record.carriers.add(value),
          evidence: (key, value) => {
            record.evidence[key] = value;
          },
          divergence: divergence(id),
        });
        if (!record.carriers.size) throw new Error(`row ${id} recorded no carrier`);
        lastPassed = true;
      } catch (error) {
        outcome = "fail";
        throw error;
      } finally {
        writeResult({
          row: id,
          server: selectedKind(),
          runtime:
            process.env.WAFFLE_RELAY_TS_RUNTIME ??
            (selectedKind() === "typescript" ? "node" : "native"),
          carriers: Array.from(record.carriers),
          divergence: divergence(id)?.summary,
          outcome,
          ms: Math.round(performance.now() - started),
          evidence: record.evidence,
        });
        current = undefined;
      }
    },
    ms,
  );
}

function writeResult(value: object): void {
  const file = process.env.CONFORMANCE_RESULTS;
  if (file) appendFileSync(file, JSON.stringify(value) + "\n");
}

afterEach(async () => {
  const sockets = terminateAll();
  const servers = await stopAll();
  await closeTargets();
  // A row that passed must have closed its streams and stopped its servers itself.
  if (lastPassed) expect({ sockets, servers }).toEqual({ sockets: 0, servers: [] });
});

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
