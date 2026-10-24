import { withEnduranceCleanup, formatEnduranceFailure } from "./endurance-r42-cleanup";
import { runEnduranceBrowser } from "./endurance-r42-browser-runner";
import { RangeAccess, RangeFixture } from "./fixtures/opfs-range-storage";
import { HeldNativeStorage, MixedCell, removeWorkspace } from "./endurance-r42-browser";
import { PersistentBackend } from "../fs/persistent";
import { expect, spyOn, test } from "bun:test";
import {
  checkEnduranceSample,
  counter,
  enduranceR42,
  runEnduranceWindow,
  type EnduranceEvent,
  type EnduranceSample,
} from "./endurance-r42-contract";

function idleSample(): EnduranceSample {
  return {
    checkpoint: {
      limits: enduranceR42.checkpointLimits,
      pendingBytes: 0,
      pendingMetadataBytes: 0,
      pendingOperations: 0,
      queuedOperations: 0,
      inFlightOperations: 0,
      oldestAgeMs: 0,
      lastLatencyMs: 0,
      maxLatencyMs: 0,
      rejected: 0,
    },
    dirty: {
      enabled: true,
      residentBytes: 65536,
      dirtyCaptureBytes: 0,
      dirtyMetadataUnits: 0,
      namespaceUnits: 0,
      pinUnits: 0,
      immutableCopyBytes: 0,
      immutableMetadataUnits: 0,
      pendingOperations: 0,
      waiters: 0,
      rejected: 0,
      accountedBytes: 65536,
      accountedMetadataUnits: 0,
      limits: enduranceR42.dirtyLimits,
    },
    service: {
      responses: 0,
      transient: 0,
      readerOperations: 0,
      readerTickets: 0,
      readerLeases: 0,
      readerPinBytes: 0,
      readerResultBytes: 0,
    },
    storage: { opfsHandles: 0, opfsHandleLimit: 4, readerStorageBytes: 0, opfsReaderWork: 0 },
  };
}

test("r42 runner self-check rejects missing counters and retained reservations", () => {
  expect(() => checkEnduranceSample(idleSample(), true)).not.toThrow();
  expect(() => counter({}, "readerOperations")).toThrow("Missing");
  const leaked = idleSample();
  leaked.checkpoint.pendingMetadataBytes = 1;
  expect(() => checkEnduranceSample(leaked, true)).toThrow("reservation leak");
  const missing = idleSample();
  delete missing.service.readerTickets;
  expect(() => checkEnduranceSample(missing, true)).toThrow("Missing");
  const overflow = idleSample();
  overflow.dirty.accountedBytes = enduranceR42.dirtyLimits.maxBytes + 1;
  expect(() => checkEnduranceSample(overflow)).toThrow("dirty byte bound");
});

test("r42 window retains the first loss and never retries it", async () => {
  const events: EnduranceEvent[] = [];
  const attempts: number[] = [];
  const failure = new Error("controlled runner loss");
  let now = 0;
  const clock = {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
  const run = runEnduranceWindow(
    async (index) => {
      attempts.push(index);
      if (index === 1) throw failure;
    },
    (event) => events.push(event),
    clock,
  );
  await expect(run).rejects.toBe(failure);
  expect(attempts).toEqual([0, 1]);
  expect(events.map((event) => event.kind)).toEqual(["completed", "failed"]);
  expect(events[1]).toMatchObject({
    cycle: 1,
    error: expect.stringContaining("controlled runner loss"),
  });
});

test("r42 window schedules the fixed 60 seconds without a native campaign", async () => {
  let now = 0;
  const events: EnduranceEvent[] = [];
  await runEnduranceWindow(
    async () => {},
    (event) => events.push(event),
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  );
  expect(now).toBe(60000);
  expect(events).toHaveLength(24);
  expect(events.every((event) => event.kind === "completed")).toBe(true);
});

test("r42 mixed-cell mechanical smoke joins held work against controlled native handles", async () => {
  const physical = new RangeFixture();
  let cell: MixedCell | undefined;
  try {
    await physical.seed([4096]);
    const storage = new HeldNativeStorage(await physical.open());
    const backend = await PersistentBackend.open(storage, {
      intervalMs: 0,
      checkpointLimits: enduranceR42.checkpointLimits,
      dirtyLimits: enduranceR42.dirtyLimits,
    });
    const events: EnduranceEvent[] = [];
    cell = new MixedCell(backend, storage, (event) => events.push(event));
    await cell.initialize();
    await cell.cycle(0);
    await cell.cycle(1);
    expect(events.filter((event) => event.kind === "sample").map((event) => event.phase)).toEqual([
      "baseline",
      "waiting",
      "held",
      "idle",
      "waiting",
      "held",
      "idle",
    ]);
  } finally {
    await cell?.close();
    await physical.cleanup();
  }
});

test("r42 browser runner requires an explicit evidence file before setup", async () => {
  await expect(runEnduranceBrowser(undefined)).rejects.toThrow("ENDURANCE_R42_REPORT");
});

async function r46Cell(run: (cell: MixedCell, physical: RangeFixture) => Promise<void>) {
  const physical = new RangeFixture();
  let cell: MixedCell | undefined;
  try {
    await physical.seed([4096]);
    const storage = new HeldNativeStorage(await physical.open());
    const backend = await PersistentBackend.open(storage, {
      intervalMs: 0,
      checkpointLimits: enduranceR42.checkpointLimits,
      dirtyLimits: enduranceR42.dirtyLimits,
    });
    cell = new MixedCell(backend, storage, () => {});
    await cell.initialize();
    await run(cell, physical);
  } finally {
    if (cell) await r46SafetyClose(cell);
    await physical.cleanup();
  }
}
async function r46SafetyClose(cell: MixedCell) {
  cell.storage.release();
  await cell.workspace.close().catch(() => {});
  cell.client.dispose();
  await cell.service.drainForOwner().catch(() => {});
  await Promise.allSettled(cell.work);
  await cell.backend.close().catch(() => {});
  await cell.storage.close().catch(() => {});
  cell.service.dispose();
  cell.backend.dispose();
  cell.pair.client.port.close();
  cell.pair.server.port.close();
}
function r46Releases(cell: MixedCell) {
  const attempts: string[] = [];
  const watch =
    <T>(name: string, operation: () => T) =>
    () => {
      attempts.push(name);
      return operation();
    };
  cell.client.dispose = watch("client", cell.client.dispose.bind(cell.client));
  cell.service.drainForOwner = watch("drain", cell.service.drainForOwner.bind(cell.service));
  cell.backend.close = watch("backend", cell.backend.close.bind(cell.backend));
  cell.storage.close = watch("storage", cell.storage.close.bind(cell.storage));
  cell.service.dispose = watch("service", cell.service.dispose.bind(cell.service));
  cell.backend.dispose = watch("backend dispose", cell.backend.dispose.bind(cell.backend));
  cell.pair.client.port.close = watch(
    "client port",
    cell.pair.client.port.close.bind(cell.pair.client.port),
  );
  cell.pair.server.port.close = watch(
    "server port",
    cell.pair.server.port.close.bind(cell.pair.server.port),
  );
  return () => {
    expect(attempts).toEqual(
      expect.arrayContaining([
        "client",
        "drain",
        "backend",
        "storage",
        "service",
        "backend dispose",
        "client port",
        "server port",
      ]),
    );
  };
}
function r46WorkspaceFailure(cell: MixedCell, failure: Error) {
  const submit = cell.client.submit.bind(cell.client);
  cell.client.submit = (...args) => {
    const completion = submit(...args);
    if (args[0] !== "publicationReadClose") return completion;
    const value = completion.value.bind(completion);
    completion.value = async () => {
      await value();
      throw failure;
    };
    return completion;
  };
  return () => {
    cell.client.submit = submit;
  };
}

test("r46 rejected workspace close still attempts every independent release", async () => {
  await r46Cell(async (cell, physical) => {
    const failure = new Error("controlled workspace response loss");
    const submit = r46WorkspaceFailure(cell, failure);
    const releases = r46Releases(cell);
    try {
      expect(await r46Failure(cell.close())).toBe(failure);
      expect(await r46Failure(cell.workspace.close())).toBe(failure);
      releases();
      expect(cell.storage.closed).toBe(true);
      expect(cell.storage.native.resources().opfsHandles).toBe(0);
      expect(physical.held).toBe(false);
    } finally {
      submit();
    }
  });
}, 5000);

for (const method of ["write", "flush"] as const) {
  test(`r46 native ${method} failure still closes owned storage`, async () => {
    await r46Cell(async (cell, physical) => {
      const failure = Object.assign(new Error(`controlled native ${method} failure`), {
        code: "EIO",
      });
      const fault = spyOn(RangeAccess.prototype, method).mockImplementation(() => {
        throw failure;
      });
      const releases = r46Releases(cell);
      try {
        cell.backend.execute("write", [cell.handle, 0], new Uint8Array([42]));
        expect(await r46Failure(cell.backend.checkpoint(true))).toBe(failure);
        fault.mockRestore();
        expect(await r46Failure(cell.close())).toBe(failure);
        releases();
        expect(cell.storage.closed).toBe(true);
        expect(cell.storage.native.resources().opfsHandles).toBe(0);
        expect(physical.held).toBe(false);
      } finally {
        fault.mockRestore();
      }
    });
  }, 5000);
}

async function r46Failure(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => {
      throw new Error("Expected controlled failure");
    },
    (reason: unknown) => reason,
  );
}

test("r46 cancelled observer cannot close storage before admitted persistence settles", async () => {
  await r46Cell(async (cell, physical) => {
    const entered = physical.gate();
    const release = physical.gate();
    const backendClosing = physical.gate();
    const persist = cell.storage.native.persist.bind(cell.storage.native);
    const close = cell.backend.close.bind(cell.backend);
    const nativeClose = cell.storage.native.close.bind(cell.storage.native);
    const order: string[] = [];
    cell.storage.native.persist = async (batch) => {
      entered.resolve();
      await release.promise;
      await persist(batch);
      order.push("persist settled");
    };
    cell.backend.close = () => {
      backendClosing.resolve();
      return close();
    };
    cell.storage.native.close = () => {
      order.push("native close");
      return nativeClose();
    };
    const cancelled = new AbortController();
    const reason = new Error("cancel observation, not admitted work");
    let closing: Promise<void> | undefined;
    try {
      cell.backend.execute("write", [cell.handle, 0], new Uint8Array([71]));
      const observed = r46Failure(cell.backend.checkpoint(true, cell.handle, cancelled.signal));
      await entered.promise;
      cancelled.abort(reason);
      expect(await observed).toBe(reason);
      expect(cell.backend.checkpointPressure().pendingOperations).toBe(1);
      closing = cell.close();
      await backendClosing.promise;
      expect(order).toEqual([]);
      expect(cell.storage.closed).toBe(false);
      expect(physical.held).toBe(true);
      release.resolve();
      await closing;
      expect(order).toEqual(["persist settled", "native close"]);
      expect(cell.storage.closed).toBe(true);
      expect(physical.held).toBe(false);
    } finally {
      release.resolve();
      await closing?.catch(() => {});
    }
  });
}, 5000);

test("r46 workspace primary and cleanup failures survive cached close and transport", async () => {
  await r46Cell(async (cell) => {
    const primary = new Error("original workspace close failure");
    const secondary = new Error("secondary service dispose failure");
    const restore = r46WorkspaceFailure(cell, primary);
    const dispose = cell.service.dispose.bind(cell.service);
    cell.service.dispose = () => {
      dispose();
      throw secondary;
    };
    const releases = r46Releases(cell);
    try {
      const closing = cell.close();
      const result = await r46Failure(closing);
      expect(result).toBeInstanceOf(AggregateError);
      if (!(result instanceof AggregateError)) throw result;
      expect(result.cause).toBe(primary);
      expect(result.errors).toEqual([primary, secondary]);
      expect(cell.close()).toBe(closing);
      expect(await r46Failure(cell.close())).toBe(result);
      releases();
      expect(cell.storage.closed).toBe(true);
      expect(formatEnduranceFailure(result)).toContain(primary.message);
      expect(formatEnduranceFailure(result)).toContain(secondary.message);
    } finally {
      restore();
      cell.service.dispose = dispose;
    }
  });
}, 5000);

test("r46 unconfirmed service settlement retains storage but releases independent owners", async () => {
  await r46Cell(async (cell, physical) => {
    const failure = new Error("controlled unconfirmed drain");
    const drain = cell.service.drainForOwner.bind(cell.service);
    const backendClose = cell.backend.close.bind(cell.backend);
    const storageClose = cell.storage.close.bind(cell.storage);
    const attempted: string[] = [];
    cell.service.drainForOwner = () => Promise.reject(failure);
    cell.backend.close = () => {
      attempted.push("backend");
      return backendClose();
    };
    cell.storage.close = () => {
      attempted.push("storage");
      return storageClose();
    };
    try {
      expect(await r46Failure(cell.close())).toBe(failure);
      expect(attempted).toEqual([]);
      expect(cell.storage.closed).toBe(false);
      expect(physical.held).toBe(true);
      expect(cell.service.resources().clients).toBe(0);
    } finally {
      cell.service.drainForOwner = drain;
    }
  });
}, 5000);

async function r46RemovalControl(cell: MixedCell, physical: RangeFixture) {
  const primary = new Error("original workload failure");
  const events: EnduranceEvent[] = [];
  let deletions = 0;
  const remove = physical.root.removeEntry.bind(physical.root);
  physical.root.removeEntry = async (name) => {
    deletions++;
    await remove(name);
  };
  const result = await r46Failure(
    withEnduranceCleanup(
      async () => {
        throw primary;
      },
      async (failures) => {
        await failures.attempt(() =>
          removeWorkspace(physical.root, "ranges", [cell.storage], events.push.bind(events)),
        );
      },
    ),
  );
  expect(result).toBeInstanceOf(AggregateError);
  if (!(result instanceof AggregateError)) throw result;
  expect(result.cause).toBe(primary);
  expect(result.errors[0]).toBe(primary);
  expect(formatEnduranceFailure(result)).toContain("close unconfirmed");
  expect(deletions).toBe(0);
  expect(events).toEqual([]);
  await cell.close();
  const reopened = new HeldNativeStorage(await physical.open());
  try {
    const blocked = await r46Failure(
      removeWorkspace(physical.root, "ranges", [cell.storage, reopened], events.push.bind(events)),
    );
    expect(String(blocked)).toContain("close unconfirmed");
    expect(deletions).toBe(0);
  } finally {
    await reopened.close();
  }
  const deletion = new Error("controlled removal failure");
  physical.root.removeEntry = async () => {
    throw deletion;
  };
  const failed = await r46Failure(
    withEnduranceCleanup(
      async () => {
        throw primary;
      },
      async (failures) => {
        await failures.attempt(() =>
          removeWorkspace(
            physical.root,
            "ranges",
            [cell.storage, reopened],
            events.push.bind(events),
          ),
        );
      },
    ),
  );
  expect(failed).toBeInstanceOf(AggregateError);
  if (!(failed instanceof AggregateError)) throw failed;
  expect(failed.errors).toEqual([primary, deletion]);
}

test("r46 removal refuses any unclosed owner and never masks the primary failure", async () => {
  await r46Cell(r46RemovalControl);
}, 5000);

test("r46 cleanup preserves falsy failure identities and fulfilled values", async () => {
  for (const primary of [undefined, null, false, 0, ""]) {
    const work = withEnduranceCleanup(
      async () => {
        throw primary;
      },
      async () => {},
    );
    expect(await r46Failure(work)).toBe(primary);
  }
  const value = {};
  expect(
    await withEnduranceCleanup(
      async () => value,
      async () => {},
    ),
  ).toBe(value);
});

async function r51Failures(primary: unknown, secondary: unknown): Promise<unknown> {
  return r46Failure(
    withEnduranceCleanup(
      async () => {
        throw primary;
      },
      async (failures) => {
        await failures.attempt(() => Promise.reject(secondary));
      },
    ),
  );
}

for (const primary of [0, -0]) {
  const secondary = -primary;
  const order = Object.is(primary, -0) ? "-0 then 0" : "0 then -0";
  test(`r51 cleanup retains distinct signed-zero failures, ${order}`, async () => {
    const result = await r51Failures(primary, secondary);
    expect(result).toBeInstanceOf(AggregateError);
    if (!(result instanceof AggregateError)) throw result;
    expect(result.errors).toHaveLength(2);
    expect(Object.is(result.errors[0], primary)).toBe(true);
    expect(Object.is(result.errors[1], secondary)).toBe(true);
    expect(Object.is(result.cause, primary)).toBe(true);
  }, 5000);
}

test("r51 repeated exact-value rejection keeps single original identity", async () => {
  for (const reason of [0, -0, NaN, undefined, new Error("same cached rejection")]) {
    expect(Object.is(await r51Failures(reason, reason), reason)).toBe(true);
  }
}, 5000);
