import assert from "node:assert/strict";
import type { OperationDiagnostics, OperationImage, Runtime } from "@waffle-os/runtime";

/**
 * Reads the thread images a runtime created with `observeOperations` records. A spawned thread's
 * image carries the `tid` that `wasi.thread-spawn` returned; the process's main image has none.
 */

const RECORDING = "recording";
const WAIT_CAP_MS = 30_000;
const POLL_MS = 10;

export type ThreadImage = OperationImage & { readonly tid: number };

export interface ProcessThreads {
  readonly pid: number;
  readonly tids: readonly number[];
}

type Recording = Extract<OperationDiagnostics, { readonly status: typeof RECORDING }>;

function recording(snapshot: OperationDiagnostics): Recording {
  assert.equal(snapshot.status, RECORDING, "operation diagnostics are not recording");
  return snapshot as Recording;
}

function threadImages(images: readonly OperationImage[]): ThreadImage[] {
  return images.filter((image): image is ThreadImage => image.tid !== undefined);
}

const imageKey = (image: ThreadImage) =>
  `${image.pid}:${image.generation}:${image.captureId}:${image.tid}`;

/** The one process the given thread images belong to, with their tids in recorded order. */
function oneProcess(images: readonly ThreadImage[]): ProcessThreads {
  const pids = new Set(images.map((image) => image.pid));
  assert.equal(pids.size, 1, `expected thread images from one process, saw ${[...pids]}`);
  const [pid] = pids;
  assert.ok(pid !== undefined);
  const tids = images.map((image) => image.tid);
  assert.equal(new Set(tids).size, tids.length, "a thread id was recorded twice");
  return { pid, tids };
}

/** A snapshot to compare later snapshots against. */
export function threadBaseline(runtime: Runtime): ReadonlySet<string> {
  const snapshot = recording(runtime.operationDiagnostics());
  const images = threadImages(snapshot.owned.concat(snapshot.departed));
  return new Set(images.map(imageKey));
}

/** Threads that departed since `baseline`, all from one process, none still owned. */
export function departedThreads(runtime: Runtime, baseline: ReadonlySet<string>): ProcessThreads {
  const snapshot = recording(runtime.operationDiagnostics());
  const departed = threadImages(snapshot.departed).filter(
    (image) => !baseline.has(imageKey(image)),
  );
  const lingering = threadImages(snapshot.owned).filter((image) => !baseline.has(imageKey(image)));
  assert.deepEqual(lingering.map(imageKey), [], "a thread outlived its process");
  return oneProcess(departed);
}

/** Waits until one process owns `count` threads started since `baseline`. */
export async function ownedThreads(
  runtime: Runtime,
  baseline: ReadonlySet<string>,
  count: number,
): Promise<ProcessThreads> {
  const deadline = Date.now() + WAIT_CAP_MS;
  for (;;) {
    const snapshot = recording(runtime.operationDiagnostics());
    const owned = threadImages(snapshot.owned).filter((image) => !baseline.has(imageKey(image)));
    if (owned.length >= count) return oneProcess(owned);
    assert.ok(Date.now() < deadline, `saw ${owned.length} of ${count} threads start`);
    await new Promise((settle) => setTimeout(settle, POLL_MS));
  }
}
