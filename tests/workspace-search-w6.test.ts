import { expect, test } from "bun:test";
import {
  runSearchW6,
  runSearchW6TinyWitnessControl,
  type SearchW6OwnerWitnesses,
} from "../tooling/workspace-search-w6";

test("W6 preparation tiny combined assertion sensitivity uses real factory and exact edit accounting", async () => {
  const events: string[] = [];
  const result = await runSearchW6("tiny", (record) => events.push(String(record.event)));
  expect(result.edits).toBe(6);
  expect(result.nodes).toBe(25);
  expect(result.counts.snapshots).toBe(8);
  expect(result.counts.snapshotCloses).toBe(8);
  expect(result.counts.snapshotEntries).toBe(176);
  expect(result.counts.pins).toBe(5);
  expect(result.counts.leaseCloses).toBe(5);
  expect(result.counts.batches).toBe(3);
  expect(events).toEqual([
    "seeded",
    "full",
    "narrow",
    "missing",
    "text-initial",
    "edit",
    "edit",
    "burst-edit",
    "burst-edit",
    "burst-edit",
    "gap",
    "resync",
    "edit",
    "complete",
    "closed",
  ]);
});

type Owner = keyof SearchW6OwnerWitnesses;
type Adapter = NonNullable<Parameters<typeof runSearchW6TinyWitnessControl>[1]>;
type WitnessRecord = Parameters<Parameters<typeof runSearchW6TinyWitnessControl>[0]>[0];

function syntheticCompletion() {
  return {
    event: "complete",
    edits: 6,
    get hits() {
      throw new Error("must not inspect or retain hit histories");
    },
  };
}

function scriptedAdapter(remaining: readonly Owner[] = [], vanishRetained = false) {
  let collections = 0;
  let returned = false;
  const trace: string[] = [];
  const records: WitnessRecord[] = [];
  const witness = (owner: Owner) => {
    const target = { owner };
    return {
      deref() {
        if (vanishRetained && owner === "search" && collections >= 2) return undefined;
        return collections < 4 || remaining.includes(owner) ? target : undefined;
      },
    };
  };
  const owners: SearchW6OwnerWitnesses = {
    backend: witness("backend"),
    service: witness("service"),
    client: witness("client"),
    workspace: witness("workspace"),
    observed: witness("observed"),
    search: witness("search"),
  };
  const adapter: Adapter = {
    async produce(emit, capture) {
      trace.push("produce");
      try {
        capture(owners);
        emit(syntheticCompletion());
      } finally {
        await Promise.resolve();
        trace.push("joined-close");
        emit({ event: "closed" });
      }
      returned = true;
      trace.push("returned");
    },
    async turn() {
      expect(returned).toBe(true);
      trace.push("turn");
    },
    collect() {
      expect(returned).toBe(true);
      collections++;
      trace.push("full-collection");
    },
  };
  return { adapter, trace, records };
}

const fixedCollectionSequence = ["turn", "full-collection", "turn", "full-collection", "turn"];
const allLive = {
  backend: true,
  service: true,
  client: true,
  workspace: true,
  observed: true,
  search: true,
};
const allGone = {
  backend: false,
  service: false,
  client: false,
  workspace: false,
  observed: false,
  search: false,
};

test("W6 witness adapter observes scalars only after return with the fixed collection sequence", async () => {
  const control = scriptedAdapter();
  const outcome = await runSearchW6TinyWitnessControl((record) => {
    control.trace.push(record.event);
    control.records.push(record);
  }, control.adapter);
  expect(outcome).toBe("collected");
  expect(control.trace).toEqual(
    ["produce", "joined-close", "returned"].concat(
      fixedCollectionSequence,
      ["post-return-retained"],
      fixedCollectionSequence,
      ["post-return-released"],
    ),
  );
  expect(control.records).toEqual([
    {
      event: "post-return-retained",
      alive: allLive,
      fixtureRecords: 2,
      closedRecords: 1,
      outcome: "retained",
    },
    {
      event: "post-return-released",
      alive: allGone,
      fixtureRecords: 2,
      closedRecords: 1,
      outcome: "collected",
    },
  ]);
  expect(JSON.parse(JSON.stringify(control.records))).toEqual(control.records);
});

test("W6 witness adapter rejects a vanished deliberately retained search owner", async () => {
  const control = scriptedAdapter([], true);
  await expect(
    runSearchW6TinyWitnessControl((record) => control.records.push(record), control.adapter),
  ).rejects.toThrow("retained owner stays reachable");
  expect(control.records).toEqual([]);
  expect(control.trace).toEqual(
    ["produce", "joined-close", "returned"].concat(fixedCollectionSequence),
  );
});

for (const owner of ["backend", "service", "client", "workspace", "observed", "search"] as const) {
  test(`W6 witness adapter reports remaining ${owner} as inconclusive without retry`, async () => {
    const control = scriptedAdapter([owner]);
    const outcome = await runSearchW6TinyWitnessControl(
      (record) => control.records.push(record),
      control.adapter,
    );
    expect(outcome).toBe("inconclusive");
    expect(control.records.at(-1)?.alive).toEqual({ ...allGone, [owner]: true });
    expect(control.trace.filter((step) => step === "full-collection")).toHaveLength(4);
    expect(control.records).toHaveLength(2);
  });
}

test("W6 witness adapter stops after observer failure without a released retry", async () => {
  const control = scriptedAdapter();
  await expect(
    runSearchW6TinyWitnessControl(() => {
      throw new Error("scalar observer failed");
    }, control.adapter),
  ).rejects.toThrow("scalar observer failed");
  expect(control.trace).toEqual(
    ["produce", "joined-close", "returned"].concat(fixedCollectionSequence),
  );
});

test("W6 witness adapter rejects missing capture before any collection", async () => {
  const control = scriptedAdapter();
  control.adapter.produce = async (emit) => {
    emit({ event: "complete", edits: 6 });
    emit({ event: "closed" });
  };
  await expect(
    runSearchW6TinyWitnessControl((record) => control.records.push(record), control.adapter),
  ).rejects.toThrow("producer supplies named weak witnesses");
  expect(control.trace).toEqual([]);
  expect(control.records).toEqual([]);
});

test("W6 witness adapter rejects an unjoined producer before any collection", async () => {
  const control = scriptedAdapter();
  const produce = control.adapter.produce;
  control.adapter.produce = (emit, capture) =>
    produce((record) => {
      if (record.event !== "closed") emit(record);
    }, capture);
  await expect(
    runSearchW6TinyWitnessControl((record) => control.records.push(record), control.adapter),
  ).rejects.toThrow("joined fixture close before post-return collection");
  expect(control.trace).toEqual(["produce", "joined-close", "returned"]);
  expect(control.records).toEqual([]);
});

test("W6 witness adapter propagates producer failure after joined cleanup without collection", async () => {
  const control = scriptedAdapter();
  const produce = control.adapter.produce;
  control.adapter.produce = (emit, capture) =>
    produce(emit, (owners) => {
      capture(owners);
      throw new Error("synthetic producer failed");
    });
  await expect(
    runSearchW6TinyWitnessControl((record) => control.records.push(record), control.adapter),
  ).rejects.toThrow("synthetic producer failed");
  expect(control.trace).toEqual(["produce", "joined-close"]);
  expect(control.records).toEqual([]);
});
