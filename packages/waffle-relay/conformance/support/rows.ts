// Row harness. A row has a stable ID (the ledger and the divergence list name rows by ID), runs
// under a hang cap, records its observed carrier and evidence, and leaves no server, target or
// socket behind. A known divergence runs as a named exception: the row asserts the recorded
// TypeScript result instead of skipping.
import { test } from "bun:test";
import { appendFileSync, readFileSync, writeSync } from "node:fs";
import { stopAll, selectedKind, type RunningServer } from "../launcher.ts";
import type { Carrier, Diagnostics } from "../contract.ts";
import { asError, describe } from "./describe.ts";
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

/** Each cleanup's cap; one that runs longer ends the run. */
const CLEANUP_MS = Number(process.env.CONFORMANCE_CLEANUP_MS ?? 20_000);
if (!(CLEANUP_MS > 0)) throw new RangeError("CONFORMANCE_CLEANUP_MS must be a positive number");
/** Each cleanup's cap while the run is ending. */
const FATAL_CLEANUP_MS = 2000;
/** Once the run is ending, the process exits within this, whatever is still pending. */
const WATCHDOG_MS = 10_000;
/**
 * Bun's own per-test timeout, set out of reach: if it fired, Bun would start the next row while
 * this one's teardown still ran. The body's cap and each cleanup's cap end the run instead.
 */
const BUN_TIMEOUT_MS = 86_400_000;
const listed = process.env.CONFORMANCE_LIST_IDS;

interface RowOwner extends Owner {
  readonly cleanups: (() => unknown)[];
}

interface ActiveRow {
  readonly owner: RowOwner;
  record(): Record<string, unknown>;
  published: boolean;
}

/** The row whose body or teardown is running. Rows run one at a time. */
let active: ActiveRow | undefined;
/** Cleanup registered after its row ended; the ending run drains it. */
const lateCleanups: (() => unknown)[] = [];

/**
 * Registers cleanup for something the row created that the harness does not track (pages, client
 * state). It belongs to the row whose body registered it. Registered after that row ended, it is
 * an anomaly: the run ends, and its teardown runs the cleanup.
 */
export function onTeardown(cleanup: () => unknown): void {
  const owner = currentOwner() as RowOwner | undefined;
  if (!owner) throw new Error("onTeardown outside a row");
  if (!owner.closed) {
    owner.cleanups.push(cleanup);
    return;
  }
  // Already ending: the drain may be past the late list, so run it now, bounded.
  if (ending) return void attempt(cleanup, FATAL_CLEANUP_MS);
  lateCleanups.push(cleanup);
  owner.late("cleanup registered after the row ended");
}

/**
 * Declares a conformance row. `ms` is the body's hang cap. The row owns its servers, sockets,
 * targets and registered cleanup: anything still running when the body returns fails the row.
 * Teardown runs before the result is published and before the next row starts. Every anomaly (the
 * cap, a cleanup past its own cap, anything created after the row ended) ends the run: see `fatal`.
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
  test(`[${id}] ${title}`, () => run(id, body, ms), BUN_TIMEOUT_MS);
}

type Settled = { readonly error?: Error; readonly stalled?: true };

/** Runs `fn` under a cap, catching a synchronous throw and a rejection alike. Never throws. */
async function attempt(fn: () => unknown, ms: number): Promise<Settled> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<Settled>((resolve) => {
    timer = setTimeout(() => resolve({ stalled: true }), ms);
  });
  const settled = (async (): Promise<Settled> => {
    try {
      await fn();
      return {};
    } catch (error) {
      return { error: asError(error) };
    }
  })();
  try {
    return await Promise.race([settled, cap]);
  } finally {
    clearTimeout(timer);
  }
}

/** A promise that never settles: the run is ending and the process exits on its own. */
const halt = () => new Promise<never>(() => {});

const TIMED_OUT = Symbol("row timed out");

async function run(id: string, body: (context: RowContext) => Promise<void>, ms: number) {
  if (ending) return halt();
  const evidence: Record<string, unknown> = {};
  const carriers = new Set<Carrier>();
  const started = performance.now();
  // Failure is a list, never inferred from the thrown value: `throw false` fails the row.
  const errors: Error[] = [];
  const owner: RowOwner = {
    id,
    closed: false,
    cleanups: [],
    late: (what) => void fatal(`row ${id}: ${what}`),
  };
  const state: ActiveRow = {
    owner,
    published: false,
    record: () => ({
      row: id,
      server: selectedKind(),
      runtime:
        process.env.WAFFLE_RELAY_TS_RUNTIME ??
        (selectedKind() === "typescript" ? "node" : "native"),
      carriers: Array.from(carriers),
      divergence: divergence(id)?.summary,
      ms: Math.round(performance.now() - started),
      evidence,
    }),
  };
  active = state;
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
  try {
    const outcome = await Promise.race([runOwned(owner, () => body(context)), deadline]);
    if (outcome === TIMED_OUT) return fatal(`row ${id} hit its ${ms} ms hang cap`);
    if (!carriers.size) throw new Error(`row ${id} recorded no carrier`);
  } catch (error) {
    errors.push(asError(error));
  } finally {
    clearTimeout(timer);
  }
  owner.closed = true;
  const torn = await teardown(owner);
  if (torn.stalled)
    return fatal(`row ${id}: ${torn.stalled} did not settle within ${CLEANUP_MS} ms`);
  errors.push(...torn.errors);
  if (torn.sockets || torn.servers.length)
    errors.push(new Error(`row ${id} left resources running: ${JSON.stringify(torn)}`));
  if (ending) return halt();
  state.published = true;
  active = undefined;
  writeResult({ ...state.record(), outcome: errors.length ? "fail" : "pass" });
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, `row ${id}: ${errors.length} failures`);
}

/**
 * The row's cleanup (newest first, one at a time, each under CLEANUP_MS), then its sockets,
 * servers and targets. Returns the errors, or the first step that stalled.
 */
async function teardown(owner: RowOwner) {
  const errors: Error[] = [];
  // One at a time: later cleanup may use what earlier entries created (client state in a page).
  for (let cleanup = owner.cleanups.pop(); cleanup; cleanup = owner.cleanups.pop()) {
    const settled = await attempt(cleanup, CLEANUP_MS);
    if (settled.stalled) return { errors, stalled: "a cleanup", sockets: 0, servers: [] };
    if (settled.error) errors.push(settled.error);
  }
  const sockets = terminateAll(owner);
  let servers: string[] = [];
  const stopped = await attempt(async () => {
    servers = await stopAll(owner);
  }, CLEANUP_MS);
  if (stopped.stalled) return { errors, stalled: "stopping servers", sockets, servers };
  if (stopped.error) errors.push(stopped.error);
  const closed = await attempt(() => closeTargets(owner), CLEANUP_MS);
  if (closed.stalled) return { errors, stalled: "closing targets", sockets, servers };
  if (closed.error) errors.push(closed.error);
  return { errors, stalled: undefined, sockets, servers };
}

let ending: Promise<never> | undefined;

/** Writes to a file descriptor at once; nothing after this may be lost to a pending stream. */
function say(fd: number, text: string): void {
  try {
    writeSync(fd, text);
  } catch {}
}

/**
 * The only way a run ends early. Any anomaly (a row past its hang cap, a cleanup past its cap,
 * anything created or registered after its row ended) comes here. It writes the active row's
 * failing result and a FATAL line at once, sets the exit status, arms a watchdog that exits
 * regardless, runs a bounded teardown of everything the run owns (the active row's cleanup and any
 * late cleanup first; errors are only logged) and exits 1. No later row starts or passes. A second
 * call only logs.
 */
export function fatal(reason: string): Promise<never> {
  if (ending) {
    say(2, `FATAL (while ending) ${reason}\n`);
    return ending;
  }
  // The latch, the exit status and the watchdog come first, so nothing below can skip them.
  ending = halt();
  process.exitCode = 1;
  setTimeout(() => process.exit(1), WATCHDOG_MS);
  const row = active && !active.published ? active : undefined;
  // Its body may still be running: from here on it creates nothing that is not torn down below.
  if (active) active.owner.closed = true;
  if (row) row.published = true;
  say(2, `FATAL ${reason}\n`);
  try {
    writeResult({ ...(row?.record() ?? { row: "run" }), outcome: "fail", fatal: reason });
  } catch (error) {
    say(2, `FATAL: could not write the result: ${describe(error)}\n`);
  }
  void (async () => {
    const cleanups = (row?.owner.cleanups.splice(0).reverse() ?? []).concat(lateCleanups.splice(0));
    for (const cleanup of cleanups.concat(abortCleanups())) {
      const settled = await attempt(cleanup, FATAL_CLEANUP_MS);
      if (settled.stalled) say(2, `FATAL teardown: a cleanup did not settle\n`);
      if (settled.error) say(2, `FATAL teardown: ${settled.error.message}\n`);
    }
    // Twice: a late creation can land while the first pass runs; it stays tracked until taken.
    for (const pass of [1, 2]) {
      await attempt(() => terminateAll(), FATAL_CLEANUP_MS);
      const stopped = await attempt(() => stopAll(), FATAL_CLEANUP_MS * 3);
      if (stopped.error || stopped.stalled)
        say(2, `FATAL teardown ${pass}: servers did not stop\n`);
      await attempt(() => closeTargets(), FATAL_CLEANUP_MS);
    }
    process.exit(1);
  })();
  return ending;
}

/** Appends a result line; evidence that cannot be serialized is replaced by a note, not lost. */
function writeResult(value: Record<string, unknown>): void {
  const file = process.env.CONFORMANCE_RESULTS;
  if (!file) return;
  let line: string;
  try {
    line = JSON.stringify(value);
  } catch (error) {
    line = JSON.stringify({ ...value, evidence: `unserializable: ${describe(error)}` });
  }
  appendFileSync(file, line + "\n");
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
