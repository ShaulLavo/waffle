// DIAGNOSTIC ONLY (fs-read-failed6-r630). Not a product API and never merged: it records why
// a filesystem request completed as State.Failed with errno 6 (EAGAIN), and the per-handle
// residency history that led there. Records hold handles, inode numbers, sizes, revisions and
// flags; never file bytes, storage keys or credentials. Every bound below is fixed.
import { reflectApply } from "../proc/intrinsics.js";

export const TRACE_ID = "fs-read-failed6-r630";
const PREFIX = "[waffle-fs-trace] ";
const HISTORY = 8; // transition records kept per handle
const HANDLES = 8192; // handles with history, least recently touched dropped first
const FAILURES = 64; // failure records kept for dump()
const EVENTS = 16; // global eviction/counter events kept
const PRINTED = 24; // failure records printed in full; later ones are sampled
const SAMPLE = 64;

// Guest code may share a client realm; keep the host's own functions.
const warn = console.warn.bind(console);
const stringify = JSON.stringify;
const now = performance.now.bind(performance);
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;

type Value = number | string | boolean | null;
export type TraceFields = Record<string, unknown>;
interface TraceRecord {
  s: number;
  t: number;
  k: string;
  n?: number;
  last?: number;
  [field: string]: unknown;
}

let sequence = 0;
let failureCount = 0;
const histories = new Map<number, TraceRecord[]>();
const failures: TraceRecord[] = [];
const events: TraceRecord[] = [];
const counters: Record<string, number> = {};
const origins = new WeakMap<object, number>();

function record(kind: string, fields: TraceFields): TraceRecord {
  return { s: ++sequence, t: Math.round(now()), k: kind, ...fields };
}

function sameFields(previous: TraceRecord, kind: string, fields: TraceFields): boolean {
  if (previous.k !== kind) return false;
  for (const name in fields) if (previous[name] !== fields[name]) return false;
  return true;
}

function bounded(list: TraceRecord[], entry: TraceRecord, limit: number): void {
  list.push(entry);
  if (list.length > limit) list.shift();
}

/** One per-handle state transition. Identical consecutive records are counted, not repeated,
 * so a steady state (every request refreshes its slot) cannot push out an eviction. */
export function traceTransition(handle: number, kind: string, fields: Record<string, Value>): void {
  const history = histories.get(handle) ?? [];
  histories.delete(handle);
  histories.set(handle, history);
  if (histories.size > HANDLES) histories.delete(histories.keys().next().value!);
  const previous = history[history.length - 1];
  if (previous && sameFields(previous, kind, fields)) {
    previous.n = (previous.n ?? 1) + 1;
    previous.last = ++sequence;
    return;
  }
  bounded(history, record(kind, fields), HISTORY);
}

/** A global event (eviction pass, counted rejection) kept in a small ring. */
export function traceEvent(kind: string, fields: TraceFields): void {
  bounded(events, record(kind, fields), EVENTS);
}

export function traceCount(kind: string): void {
  counters[kind] = (counters[kind] ?? 0) + 1;
}

/** Full detail (paths, slot scans) only while failures are still printed. */
export function traceDetailed(): boolean {
  return failureCount < PRINTED;
}

function stackTop(error: unknown): string[] | undefined {
  const stack = (error as { stack?: unknown } | undefined)?.stack;
  if (typeof stack !== "string") return undefined;
  return stack
    .split("\n")
    .slice(1, 6)
    .map((line) =>
      line
        .trim()
        .replace(/\?[^\s:)]*/g, "")
        .slice(0, 160),
    );
}

function errorFields(error: unknown): TraceFields {
  if (error === undefined) return {};
  const value = error as {
    constructor?: { name?: unknown };
    message?: unknown;
    errno?: unknown;
    permanent?: unknown;
  };
  const name = value.constructor?.name;
  return {
    error: typeof name === "string" ? name : typeof error,
    message: typeof value.message === "string" ? value.message.slice(0, 160) : null,
    errno: typeof value.errno === "number" ? value.errno : null,
    permanent: typeof value.permanent === "boolean" ? value.permanent : null,
    origin: originOf(error) ?? null,
    stack: stackTop(error),
  };
}

function emit(entry: TraceRecord): void {
  failureCount++;
  if (failureCount <= PRINTED) {
    warn(PREFIX + stringify(entry));
    return;
  }
  if (failureCount % SAMPLE === 0)
    warn(PREFIX + stringify({ trace: TRACE_ID, k: "sampled", failures: failureCount, entry }));
}

/** A failure-shaped record: printed with the prefix and kept for dump(). Returns its sequence
 * so a thrown error can name the site that produced it. */
export function traceFailure(
  kind: string,
  fields: TraceFields,
  handle?: number,
  error?: unknown,
): number {
  const entry = record(kind, { trace: TRACE_ID, ...fields, ...errorFields(error) });
  if (handle !== undefined) {
    entry.h = handle;
    entry.history = (histories.get(handle) ?? []).map((item) => ({ ...item }));
  }
  if (events.length) entry.events = events.slice(-4);
  bounded(failures, entry, FAILURES);
  emit(entry);
  return entry.s;
}

export function tagOrigin<T extends object>(error: T, seq: number): T {
  reflectApply(weakSet, origins, [error, seq]);
  return error;
}

function originOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  return reflectApply(weakGet, origins, [error]) as number | undefined;
}

/** Revision baselines keyed by handle. Every set and delete is a recorded transition. */
export class TracedRevisions extends Map<number, number> {
  override set(handle: number, revision: number): this {
    const previous = super.get(handle);
    if (previous !== revision)
      traceTransition(handle, "retainedSet", { v: revision, prev: previous ?? null });
    return super.set(handle, revision);
  }
  override delete(handle: number): boolean {
    const previous = super.get(handle);
    if (previous !== undefined) traceTransition(handle, "retainedDelete", { prev: previous });
    return super.delete(handle);
  }
}

function dump(handle?: number) {
  return {
    trace: TRACE_ID,
    sequence,
    failureCount,
    counters: { ...counters },
    events: events.slice(),
    failures: failures.slice(),
    trackedHandles: histories.size,
    history: handle === undefined ? undefined : (histories.get(handle) ?? []).slice(),
  };
}

// Pull path for a harness that does not see worker console messages:
// worker.evaluate(() => globalThis.__waffleFsTrace?.dump()).
Reflect.set(globalThis, "__waffleFsTrace", { id: TRACE_ID, dump });
