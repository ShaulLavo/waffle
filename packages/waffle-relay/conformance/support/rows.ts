// Row harness. A row has a stable ID (the ledger and the divergence list name rows by ID), runs
// under a hang cap, records its observed carrier and evidence, and leaves no server, target or
// socket behind. A known divergence runs as a named exception: the row asserts the recorded
// TypeScript result instead of skipping.
import { test } from "bun:test";
import { appendFileSync, readFileSync, writeSync } from "node:fs";
import { stopAll, selectedKind, type RunningServer } from "../launcher.ts";
import type { Carrier, Diagnostics } from "../contract.ts";
import { asError, describe } from "./describe.ts";
import { currentOwner, runOwned, type Owner } from "./ownership.ts";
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

/** Each cleanup's cap; one that runs longer ends the process. */
const CLEANUP_MS = Number(process.env.CONFORMANCE_CLEANUP_MS ?? 20_000);
if (!(CLEANUP_MS > 0)) throw new RangeError("CONFORMANCE_CLEANUP_MS must be a positive number");
/**
 * Bun's own per-test timeout, set out of reach: if it fired, Bun would start the next row while
 * this one's teardown still ran. The body's cap and each cleanup's cap end the process instead.
 */
const BUN_TIMEOUT_MS = 86_400_000;
const listed = process.env.CONFORMANCE_LIST_IDS;

/**
 * `hosted` (default; relay:check and hosted CI) runs every protocol and teardown row with small
 * trial counts. `qualification` (test:conformance:qualification) adds the long load rows, the live
 * bench control and the full trial count.
 */
export const PROFILE = process.env.CONFORMANCE_PROFILE ?? "hosted";
if (PROFILE !== "hosted" && PROFILE !== "qualification")
  throw new TypeError("CONFORMANCE_PROFILE is hosted or qualification");

/** Fast close-integrity trials per row: CONFORMANCE_TRIALS, else 10 to qualify and 2 hosted. */
export const TRIALS = Number(
  process.env.CONFORMANCE_TRIALS ?? (PROFILE === "qualification" ? 10 : 2),
);
if (!(Number.isInteger(TRIALS) && TRIALS > 0))
  throw new RangeError("CONFORMANCE_TRIALS must be a positive integer");

interface RowOwner extends Owner {
  readonly cleanups: (() => unknown)[];
}

interface ActiveRow {
  readonly id: string;
  readonly owner: RowOwner;
  /** Set once the row's result line is appended. */
  published: boolean;
}

/** The row whose body, teardown or result is in progress. Rows run one at a time. */
let active: ActiveRow | undefined;

/**
 * Registers cleanup for something the row created that the harness does not track (pages, client
 * state). It belongs to the row whose body registered it. Registered after that row ended, it is
 * an anomaly and ends the process.
 */
export function onTeardown(cleanup: () => unknown): void {
  const owner = currentOwner() as RowOwner | undefined;
  if (!owner) throw new Error("onTeardown outside a row");
  if (owner.closed) owner.late("cleanup registered after the row ended");
  owner.cleanups.push(cleanup);
}

/**
 * Declares a conformance row. `ms` is the body's hang cap. A `qualification` row (a long load run)
 * runs only under CONFORMANCE_PROFILE=qualification. The row owns its servers, sockets,
 * targets and registered cleanup: anything still running when the body returns fails the row.
 * Teardown runs before the result is published and before the next row starts. Every anomaly (the
 * cap, a cleanup that fails or outlives its cap, anything created after the row ended) ends the
 * process: see `fatal`.
 */
export function row(
  id: string,
  title: string,
  body: (context: RowContext) => Promise<void>,
  ms = 30_000,
  options: { readonly qualification?: boolean } = {},
): void {
  if (listed) {
    appendFileSync(listed, id + "\n");
    test.skip(`[${id}] ${title}`, () => {});
    return;
  }
  if (options.qualification && PROFILE !== "qualification") {
    test.skip(`[${id}] ${title} (qualification profile only)`, () => {});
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

const TIMED_OUT = Symbol("row timed out");

async function run(id: string, body: (context: RowContext) => Promise<void>, ms: number) {
  const evidence: Record<string, unknown> = {};
  const carriers = new Set<Carrier>();
  const started = performance.now();
  // Failure is a list, never inferred from the thrown value: `throw false` fails the row.
  const errors: Error[] = [];
  const owner: RowOwner = {
    id,
    closed: false,
    cleanups: [],
    late: (what) => fatal(`row ${id}: ${what}`),
  };
  active = { id, owner, published: false };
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
    if (outcome === TIMED_OUT) fatal(`row ${id} hit its ${ms} ms hang cap`);
    if (!carriers.size) throw new Error(`row ${id} recorded no carrier`);
  } catch (error) {
    errors.push(asError(error));
  } finally {
    clearTimeout(timer);
  }
  owner.closed = true;
  const leaked = await teardown(owner);
  if (leaked.sockets || leaked.servers.length)
    errors.push(new Error(`row ${id} left resources running: ${JSON.stringify(leaked)}`));
  // Serializing evidence may call back into the harness (a toJSON registering cleanup); the row
  // stays active until its line is appended, so such a call ends the process with this row failed.
  // A result that cannot be serialized or written fails the row: a requested record is evidence.
  const written = writeResult({
    row: id,
    server: selectedKind(),
    runtime:
      process.env.WAFFLE_RELAY_TS_RUNTIME ?? (selectedKind() === "typescript" ? "node" : "native"),
    carriers: Array.from(carriers),
    divergence: divergence(id)?.summary,
    ms: Math.round(performance.now() - started),
    evidence,
    outcome: errors.length ? "fail" : "pass",
  });
  if (written) errors.push(written);
  active.published = true;
  active = undefined;
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, `row ${id}: ${errors.length} failures`);
}

/**
 * The row's cleanup (newest first, one at a time, each under CLEANUP_MS), then its sockets,
 * servers and targets. A step that fails or outlives its cap ends the process. Returns what the
 * row left running, which fails the row.
 */
async function teardown(owner: RowOwner) {
  const step = async (what: string, fn: () => unknown) => {
    const settled = await attempt(fn, CLEANUP_MS);
    if (settled.stalled) fatal(`row ${owner.id}: ${what} did not settle within ${CLEANUP_MS} ms`);
    if (settled.error) fatal(`row ${owner.id}: ${what} failed: ${describe(settled.error)}`);
  };
  // One at a time: later cleanup may use what earlier entries created (client state in a page).
  for (let cleanup = owner.cleanups.pop(); cleanup; cleanup = owner.cleanups.pop())
    await step("a cleanup", cleanup);
  const sockets = terminateAll(owner);
  let servers: string[] = [];
  await step("stopping servers", async () => {
    servers = await stopAll(owner);
  });
  await step("closing targets", () => closeTargets(owner));
  return { sockets, servers };
}

let ending = false;

/**
 * The only way a run ends early. Any anomaly (a row past its hang cap, a cleanup that fails or
 * outlives its cap, anything created or registered after its row ended) comes here. It writes a
 * FATAL line and the active row's failing result, then exits 1 at once: no teardown, nothing
 * awaited, nothing after it. Servers, browsers and helpers die with the process group, and the
 * outer wrapper (conformance/run.ts) removes the run's scratch. See the README's threat model.
 */
export function fatal(reason: string): never {
  if (!ending) {
    ending = true;
    try {
      writeSync(2, `FATAL ${reason}\n`);
    } catch {}
    const row = active && !active.published ? active : undefined;
    if (row) appendLine(fatalLine(row.id, reason));
  }
  process.exit(1);
}

/** The failing result of a row ended by `fatal`, with no evidence: nothing here can call back. */
function fatalLine(id: string, reason: string): string {
  try {
    return JSON.stringify({ row: id, outcome: "fail", fatal: reason });
  } catch {
    return '{"row":"unknown","outcome":"fail","fatal":"unformattable"}';
  }
}

/** Appends one line to the results file, if there is one. Returns the failure; never throws. */
function appendLine(line: string): Error | undefined {
  const file = process.env.CONFORMANCE_RESULTS;
  if (!file) return undefined;
  try {
    appendFileSync(file, line + "\n");
    return undefined;
  } catch (error) {
    return asError(error);
  }
}

/**
 * Appends a row's result line. Evidence that cannot be serialized is replaced by a note and the
 * line records a failure. Returns why the row must fail (unserializable evidence, or a line that
 * could not be written), or undefined. `fatal` ignores write failures: the process ends anyway.
 */
function writeResult(value: Record<string, unknown>): Error | undefined {
  let line: string;
  let failure: Error | undefined;
  try {
    line = JSON.stringify(value);
  } catch (error) {
    failure = new Error(
      `row ${String(value.row)}: evidence is not serializable: ${describe(error)}`,
    );
    line = JSON.stringify({
      ...value,
      evidence: `unserializable: ${describe(error)}`,
      outcome: "fail",
    });
  }
  const unwritten = appendLine(line);
  if (unwritten)
    return new Error(`row ${String(value.row)}: result not written: ${describe(unwritten)}`);
  return failure;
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
