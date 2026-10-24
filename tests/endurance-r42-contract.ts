import type { PersistentBackend } from "../fs/persistent.js";

export const enduranceR42 = {
  cycles: 24,
  periodMs: 2500,
  holdMs: 100,
  initialBytes: 4096,
  replacementBytes: 8192,
  range: { offset: 17, length: 257 },
  checkpointLimits: { maxBytes: 32768, maxMetadataBytes: 262144, maxOperations: 2 },
  dirtyLimits: { maxBytes: 106496, maxMetadataBytes: 1048576, maxWaiters: 1 },
};

type Pressure = ReturnType<PersistentBackend["checkpointPressure"]>;
type Dirty = ReturnType<PersistentBackend["dirtyPressure"]>;
export interface EnduranceSample {
  checkpoint: Pressure;
  dirty: Dirty;
  service: Record<string, number>;
  storage: Record<string, number>;
}
export type EnduranceEvent =
  | { kind: "sample"; cycle: number; phase: string; value: EnduranceSample }
  | { kind: "completed"; cycle: number; elapsedMs: number }
  | { kind: "failed"; cycle: number; error: string }
  | { kind: "cleanup"; workspace: string; value: Record<string, unknown> };

export function requireEndurance(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

export function counter(values: Record<string, number>, name: string): number {
  const value = values[name];
  requireEndurance(
    typeof value === "number" && Number.isFinite(value) && value >= 0,
    `Missing or invalid counter ${name}`,
  );
  return value;
}

export function checkEnduranceSample(sample: EnduranceSample, idle = false): void {
  const { checkpoint: c, dirty: d, storage: s } = sample;
  for (const [name, value] of Object.entries(c)) {
    if (name === "limits") continue;
    requireEndurance(
      typeof value === "number" && Number.isFinite(value) && value >= 0,
      `Invalid checkpoint counter ${name}`,
    );
  }
  requireEndurance(c.pendingBytes <= enduranceR42.checkpointLimits.maxBytes, "copy bound");
  requireEndurance(
    c.pendingMetadataBytes <= enduranceR42.checkpointLimits.maxMetadataBytes,
    "metadata bound",
  );
  requireEndurance(c.pendingOperations <= 2, "operation bound");
  requireEndurance(
    c.pendingOperations === c.queuedOperations + c.inFlightOperations,
    "queue accounting",
  );
  requireEndurance(d.accountedBytes <= enduranceR42.dirtyLimits.maxBytes, "dirty byte bound");
  requireEndurance(
    d.accountedMetadataUnits <= enduranceR42.dirtyLimits.maxMetadataBytes,
    "dirty metadata bound",
  );
  requireEndurance(d.waiters <= 1, "waiter bound");
  requireEndurance(
    counter(s, "opfsHandles") <= counter(s, "opfsHandleLimit"),
    "native handle bound",
  );
  requireEndurance(counter(s, "readerStorageBytes") <= 4096, "retained payload bound");
  if (!idle) return;
  const debt = [
    c.pendingBytes,
    c.pendingMetadataBytes,
    c.pendingOperations,
    c.oldestAgeMs,
    d.dirtyCaptureBytes,
    d.dirtyMetadataUnits,
    d.immutableCopyBytes,
    d.immutableMetadataUnits,
    d.pendingOperations,
    d.waiters,
  ];
  requireEndurance(
    debt.every((value) => value === 0),
    "quiescent reservation leak",
  );
  requireEndurance(counter(s, "opfsReaderWork") === 0, "native range work leak");
  for (const name of [
    "responses",
    "transient",
    "readerOperations",
    "readerTickets",
    "readerLeases",
    "readerPinBytes",
    "readerResultBytes",
  ])
    requireEndurance(counter(sample.service, name) === 0, `service leak ${name}`);
}

async function pace(clock: { now(): number; sleep(ms: number): Promise<void> }, end: number) {
  while (clock.now() < end) await clock.sleep(Math.max(1, Math.ceil(end - clock.now())));
}

export async function runEnduranceWindow(
  cycle: (index: number) => Promise<void>,
  emit: (event: EnduranceEvent) => void,
  clock = {
    now: () => performance.now(),
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  },
): Promise<void> {
  const start = clock.now();
  for (let index = 0; index < enduranceR42.cycles; index++) {
    try {
      await cycle(index);
      const end = start + (index + 1) * enduranceR42.periodMs;
      await pace(clock, end);
      emit({ kind: "completed", cycle: index, elapsedMs: clock.now() - start });
    } catch (error) {
      emit({
        kind: "failed",
        cycle: index,
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      });
      throw error;
    }
  }
  requireEndurance(
    clock.now() - start >= enduranceR42.cycles * enduranceR42.periodMs,
    "short measurement window",
  );
}
