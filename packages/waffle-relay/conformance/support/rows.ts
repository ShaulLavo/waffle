// Row harness. A row has a stable ID (the ledger and the divergence list name rows by ID), runs
// under a hang cap, records its observed carrier and evidence, and leaves no server, target or
// socket behind. A known divergence runs as a named exception: the row asserts the recorded
// TypeScript result instead of skipping.
import { test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { stopAll, selectedKind, type RunningServer } from "../launcher.ts";
import type { Carrier, Diagnostics } from "../contract.ts";
import { abortCleanups, currentOwner, runOwned, type Owner } from "./ownership.ts";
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

/** Time the harness allows teardown after the row's own hang cap. */
const TEARDOWN_MS = 60_000;
const listed = process.env.CONFORMANCE_LIST_IDS;

interface RowOwner extends Owner {
  readonly cleanups: (() => unknown)[];
}

/**
 * Registers cleanup for something the row created that the harness does not track (pages, client
 * state). It belongs to the row whose body registered it. Registered after that row ended, it runs
 * at once and the arrival counts against that row (see `run`).
 */
export function onTeardown(cleanup: () => unknown): void {
  const owner = currentOwner() as RowOwner | undefined;
  if (!owner) throw new Error("onTeardown outside a row");
  if (!owner.closed) {
    owner.cleanups.push(cleanup);
    return;
  }
  owner.late("cleanup registered after the row ended");
  void attempt(cleanup);
}

/**
 * Declares a conformance row. `ms` is the hang cap. The row owns its servers, sockets, targets
 * and registered cleanup: anything still running when the body returns fails the row. Teardown
 * always runs, and the result is published only after it. A row that hits its hang cap ends the
 * whole run (see `abortRun`).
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

/** Any thrown or rejected value, falsy ones included, as an Error that names it. */
function asError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(`rejected with ${typeof value} ${String(value)}`);
}

/** Runs `fn`, catching a synchronous throw and a rejection alike; returns what it threw. */
async function attempt(fn: () => unknown): Promise<Error | undefined> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return asError(error);
  }
}

const TIMED_OUT = Symbol("row timed out");

async function run(id: string, body: (context: RowContext) => Promise<void>, ms: number) {
  const evidence: Record<string, unknown> = {};
  const carriers = new Set<Carrier>();
  const started = performance.now();
  // Failure is a list, never inferred from the thrown value: `throw false` fails the row.
  const errors: Error[] = [];
  const fail = (error: unknown) => errors.push(asError(error));
  let published = false;
  const result = () => ({
    row: id,
    server: selectedKind(),
    runtime:
      process.env.WAFFLE_RELAY_TS_RUNTIME ?? (selectedKind() === "typescript" ? "node" : "native"),
    carriers: Array.from(carriers),
    divergence: divergence(id)?.summary,
    ms: Math.round(performance.now() - started),
    evidence,
  });
  const owner: RowOwner = {
    id,
    closed: false,
    cleanups: [],
    // Before the result is published a late arrival fails this row; after it, the run.
    late: (what) => {
      if (!published) return void fail(new Error(`row ${id}: ${what}`));
      void abortRun({ ...result(), outcome: "fail", late: what }, `row ${id}: ${what}`);
    },
  };
  const context: RowContext = {
    id,
    carrier: (value) => carriers.add(value),
    evidence: (key, value) => {
      evidence[key] = value;
    },
    divergence: divergence(id),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  let timedOut = false;
  try {
    const outcome = await Promise.race([runOwned(owner, () => body(context)), deadline]);
    timedOut = outcome === TIMED_OUT;
    if (timedOut) throw new Error(`row ${id} did not settle within ${ms} ms`);
    if (!carriers.size) throw new Error(`row ${id} recorded no carrier`);
  } catch (error) {
    fail(error);
  } finally {
    clearTimeout(timer);
  }
  owner.closed = true;
  const torn = await teardown(owner);
  for (const error of torn.errors) fail(error);
  if (torn.sockets || torn.servers.length)
    fail(new Error(`row ${id} left resources running: ${JSON.stringify(torn)}`));
  const outcome = errors.length ? "fail" : "pass";
  published = true;
  if (timedOut)
    return abortRun({ ...result(), outcome }, `row ${id} hit its ${ms} ms hang cap`, errors);
  writeResult({ ...result(), outcome });
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, `row ${id}: ${errors.length} failures`);
}

/** The row's cleanup (newest first, in sequence), then its sockets, servers and targets. */
async function teardown(owner: RowOwner) {
  const errors: Error[] = [];
  const keep = (error: Error | undefined) => error && errors.push(error);
  // One at a time: later cleanup may use what earlier entries created (client state in a page).
  for (const cleanup of owner.cleanups.splice(0).reverse()) keep(await attempt(cleanup));
  const sockets = terminateAll(owner);
  let servers: string[] = [];
  keep(
    await attempt(async () => {
      servers = await stopAll(owner);
    }),
  );
  keep(await attempt(() => closeTargets(owner)));
  return { errors, sockets, servers };
}

let aborting: Promise<never> | undefined;

/**
 * Ends the run: a row hit its hang cap (its body may still be running), or code of a published row
 * created something. Records the row as failed, starts no further row, tears down everything the
 * run owns and exits non-zero. A late body is then only cleanup work, never a later pass.
 */
function abortRun(record: object, reason: string, errors: readonly Error[] = []): Promise<never> {
  aborting ??= (async () => {
    writeResult({ ...record, outcome: "fail", aborted: reason });
    process.stderr.write(`conformance run aborted: ${reason}\n`);
    for (const error of errors) process.stderr.write(`${error.stack ?? error.message}\n`);
    terminateAll();
    await attempt(() => stopAll());
    await attempt(() => closeTargets());
    for (const cleanup of abortCleanups()) await attempt(cleanup);
    process.exit(1);
  })();
  return aborting;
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
