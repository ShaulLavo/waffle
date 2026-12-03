// Row harness. A row has a stable ID (the ledger and the divergence list name rows by ID), runs
// under a hang cap, records its observed carrier and evidence, and leaves no server, target or
// socket behind. A known divergence runs as a named exception: the row asserts the recorded
// TypeScript result instead of skipping.
import { test } from "bun:test";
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
let teardowns: (() => Promise<unknown>)[] = [];
/** Time the harness allows teardown after the row's own hang cap. */
const TEARDOWN_MS = 60_000;
const listed = process.env.CONFORMANCE_LIST_IDS;

/** Registers cleanup for something the row created that the harness does not track (pages). */
export function onTeardown(cleanup: () => Promise<unknown>): void {
  teardowns.push(cleanup);
}

/**
 * Declares a conformance row. `ms` is the hang cap: a body still running after it fails the row.
 * The row owns its servers, sockets and pages: anything still running when the body returns fails
 * the row. Teardown always runs, and the result is published only after it finishes.
 */
export function row(
  id: string,
  title: string,
  body: (context: RowContext) => Promise<void>,
  ms = 30_000,
): void {
  if (listed) {
    appendFileSync(listed, id + "\n");
    test.skip(`[${id}] ${title}`, () => {});
    return;
  }
  test(`[${id}] ${title}`, () => run(id, body, ms), ms + TEARDOWN_MS);
}

async function run(id: string, body: (context: RowContext) => Promise<void>, ms: number) {
  const record = { id, carriers: new Set<Carrier>(), evidence: {} as Record<string, unknown> };
  current = record;
  teardowns = [];
  const started = performance.now();
  let failure: unknown;
  try {
    await within(
      body({
        id,
        carrier: (value) => record.carriers.add(value),
        evidence: (key, value) => {
          record.evidence[key] = value;
        },
        divergence: divergence(id),
      }),
      ms,
      `row ${id}`,
    );
    if (!record.carriers.size) throw new Error(`row ${id} recorded no carrier`);
  } catch (error) {
    failure = error;
  }
  try {
    const left = await teardown();
    if (!failure && (left.sockets || left.servers.length))
      failure = new Error(`row ${id} left resources running: ${JSON.stringify(left)}`);
  } catch (error) {
    failure ??= error;
  }
  writeResult({
    row: id,
    server: selectedKind(),
    runtime:
      process.env.WAFFLE_RELAY_TS_RUNTIME ?? (selectedKind() === "typescript" ? "node" : "native"),
    carriers: Array.from(record.carriers),
    divergence: divergence(id)?.summary,
    outcome: failure ? "fail" : "pass",
    ms: Math.round(performance.now() - started),
    evidence: record.evidence,
  });
  current = undefined;
  if (failure) throw failure;
}

/** Row-registered cleanup (newest first, in sequence), then sockets, servers and targets. Reports what the row left running. */
async function teardown(): Promise<{ sockets: number; servers: string[] }> {
  // In reverse registration order, one at a time: later cleanup may use what earlier rows of the
  // list created (a page's client state before the page itself).
  const errors: unknown[] = [];
  for (const cleanup of teardowns.splice(0).reverse())
    await cleanup().catch((error) => errors.push(error));
  const sockets = terminateAll();
  const servers = await stopAll();
  await closeTargets();
  if (errors.length) throw errors[0];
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
  // The TypeScript server cannot count WebTransport sessions or leases; a native server must.
  const counted = (value: number | null) =>
    server.kind === "native" ? value === 0 : (value ?? 0) === 0;
  const value = await server.until(
    (snapshot) =>
      snapshot.activeStreams === 0 &&
      counted(snapshot.activeSessions) &&
      counted(snapshot.activeLeases) &&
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
