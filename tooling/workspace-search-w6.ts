import assert from "node:assert/strict";
import {
  createFilesystemConnection,
  createWorkspaceSearch,
  createWorkspaceVfs,
  FilesystemClient,
  FilesystemService,
  MemoryBackend,
  WORKSPACE_SEARCH_LIMITS,
  type NamespaceCut,
  type SearchCursor,
  type SearchHit,
  type SearchQuery,
  type SnapshotCursor,
  type VersionLease,
  type WorkspaceVfs,
} from "../fs/index.js";
import { MemFS } from "../fs/memory.js";
import { getVfsDescriptor } from "../fs/vfs.js";
import { workspacePublication } from "../fs/workspace-protocol.js";
import { content, SIZES } from "./vfs-workloads.js";

const profiles = {
  tiny: { directories: 2, files: 20, bytes: 16, largeFiles: 2, largeBytes: 32, edits: 6 },
  W1: { ...SIZES.W1, edits: 1000 },
};
type Profile = keyof typeof profiles;
type Observation = (record: Record<string, unknown>) => void;
type Owner = "backend" | "service" | "client" | "workspace" | "observed" | "search";
export type SearchW6OwnerWitnesses = Readonly<Record<Owner, Pick<WeakRef<object>, "deref">>>;
type OwnerObservation = (witnesses: SearchW6OwnerWitnesses) => void;
type OwnerLiveness = Record<Owner, boolean>;
type TinyWitnessRecord = {
  alive: OwnerLiveness;
  fixtureRecords: number;
  closedRecords: number;
} & (
  | { event: "post-return-retained"; outcome: "retained" }
  | { event: "post-return-released"; outcome: "collected" | "inconclusive" }
);
type TinyWitnessAdapter = {
  produce: (emit: Observation, capture: OwnerObservation) => Promise<void>;
  turn: () => Promise<void>;
  collect: () => void;
};
const padded = (value: number) => String(value).padStart(5, "0");
const filePath = (file: number) => `/d${padded(Math.floor(file / 10))}/f${padded(file)}`;
const cutOf = (cut: NamespaceCut): NamespaceCut => ({
  workspace: cut.workspace,
  generation: cut.generation,
  watermark: cut.watermark,
});

function editBytes(size: number, matched: boolean) {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode(matched ? "TODO" : "gone"));
  return bytes;
}

function seed(profile: (typeof profiles)[Profile]) {
  const fs = new MemFS();
  for (let directory = 0; directory < profile.directories; directory++) {
    fs.mkdirp(`/d${padded(directory)}`);
    if (directory < profile.largeFiles)
      fs.writeFile(
        `/d${padded(directory)}/large`,
        content(profile.files + directory, profile.largeBytes),
      );
  }
  for (let file = 0; file < profile.files; file++) {
    const bytes =
      file === profile.files - 1 ? editBytes(profile.bytes, true) : content(file, profile.bytes);
    fs.writeFile(filePath(file), bytes);
  }
  return fs;
}

class ObservedWorkspace implements WorkspaceVfs {
  readonly counts = {
    snapshots: 0,
    snapshotCloses: 0,
    snapshotEntries: 0,
    changesCalls: 0,
    batches: 0,
    pins: 0,
    reads: 0,
    requestedBytes: 0,
    deliveredBytes: 0,
    leaseCloses: 0,
  };
  constructor(
    readonly source: WorkspaceVfs,
    readonly files: number,
  ) {}
  stat(...args: Parameters<WorkspaceVfs["stat"]>) {
    return this.source.stat(...args);
  }
  close(): Promise<void> {
    throw new Error("search must not close its borrowed workspace");
  }
  read(): ReturnType<WorkspaceVfs["read"]> {
    throw new Error("search must use range leases");
  }
  snapshot(...args: Parameters<WorkspaceVfs["snapshot"]>): SnapshotCursor {
    this.counts.snapshots++;
    const cursor = this.source.snapshot(...args);
    const pins = this.counts.pins;
    let entries = 0;
    return {
      next: async () => {
        const page = await cursor.next();
        assert.equal(this.counts.pins, pins, "no payload during namespace seeding");
        if (page.kind === "entries") entries += page.entries.length;
        if (page.kind === "complete")
          assert.equal(entries, this.files, "full file namespace per rebuild");
        return page;
      },
      close: async () => {
        await cursor.close();
        this.counts.snapshotEntries += entries;
        this.counts.snapshotCloses++;
      },
    };
  }
  async changes(...args: Parameters<WorkspaceVfs["changes"]>) {
    assert.equal(
      this.counts.snapshotCloses,
      this.counts.snapshots,
      "snapshot close before change cut",
    );
    this.counts.changesCalls++;
    const page = await this.source.changes(...args);
    if (page.kind === "changes") this.counts.batches += page.batches.length;
    return page;
  }
  async pin(...args: Parameters<WorkspaceVfs["pin"]>) {
    assert.equal(this.counts.snapshotCloses, this.counts.snapshots, "snapshot close before pin");
    this.counts.pins++;
    const selected = await this.source.pin(...args);
    if (selected.kind !== "ok") return selected;
    const lease = selected.value;
    return {
      kind: "ok",
      value: {
        stat: lease.stat,
        read: (...readArgs: Parameters<VersionLease["read"]>) => this.readLease(lease, ...readArgs),
        close: async () => {
          await lease.close();
          this.counts.leaseCloses++;
        },
      },
    } as const;
  }
  private async readLease(lease: VersionLease, ...args: Parameters<VersionLease["read"]>) {
    const [range] = args;
    assert.ok(range, "bounded range required");
    assert.ok(range.length <= WORKSPACE_SEARCH_LIMITS.chunkBytes);
    this.counts.reads++;
    this.counts.requestedBytes += range.length;
    const result = await lease.read(...args);
    if (result.kind === "ok") this.counts.deliveredBytes += result.value.bytes.byteLength;
    return result;
  }
}

async function fixture(
  profile: (typeof profiles)[Profile],
  emit: Observation,
  capture?: OwnerObservation,
) {
  const backend = new MemoryBackend(seed(profile));
  const pair = createFilesystemConnection(undefined, {
    observe: true,
    limits: { ...workspacePublication.limits, logRecords: 2, logBytes: 16384, effectBytes: 8192 },
  });
  const service = new FilesystemService(backend);
  service.connect(pair.server);
  const client = new FilesystemClient(pair.client);
  const workspace = createWorkspaceVfs(client);
  const observed = new ObservedWorkspace(workspace, profile.files + profile.largeFiles);
  const search = createWorkspaceSearch({ workspace: observed, vfs: getVfsDescriptor("memory") });
  const value = {
    service,
    client,
    workspace,
    observed,
    search,
    mutations: { count: 0, bytes: 0 },
    async [Symbol.asyncDispose]() {
      try {
        await search.close();
      } finally {
        await workspace.close();
        client.dispose();
        await service.drainForOwner();
        service.dispose();
        pair.client.port.close();
        pair.server.port.close();
      }
      quiescent(service, client);
      assert.equal(observed.counts.snapshots, observed.counts.snapshotCloses);
      assert.equal(observed.counts.pins, observed.counts.leaseCloses);
      emit({
        event: "closed",
        counts: { ...observed.counts },
        resources: service.resources(),
        memoryUsage: process.memoryUsage(),
      });
    },
  };
  try {
    capture?.({
      backend: new WeakRef(backend),
      service: new WeakRef(service),
      client: new WeakRef(client),
      workspace: new WeakRef(workspace),
      observed: new WeakRef(observed),
      search: new WeakRef(search),
    });
  } catch (error) {
    await value[Symbol.asyncDispose]();
    throw error;
  }
  return value;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function quiescent(service: FilesystemService, client: FilesystemClient) {
  const resources = service.resources();
  for (const key of [
    "workspaceCursors",
    "readerLeases",
    "readerOperations",
    "readerResultBytes",
    "responses",
  ])
    assert.equal(resources[key] ?? 0, 0, `quiescent ${key}`);
  assert.equal(client.completions.size, 0);
}

async function topology(workspace: WorkspaceVfs, profile: (typeof profiles)[Profile]) {
  const cursor = workspace.snapshot();
  const totals = { files: 0, directories: 0, bytes: 0 };
  try {
    for (let turn = 0; turn < 1000; turn++) {
      const page = await cursor.next();
      if (page.kind === "complete") {
        assert.equal(totals.files, profile.files + profile.largeFiles);
        assert.equal(totals.directories, profile.directories + 1);
        assert.equal(
          totals.bytes,
          profile.files * profile.bytes + profile.largeFiles * profile.largeBytes,
        );
        return page.cut;
      }
      assert.equal(page.kind, "entries");
      if (page.kind === "entries") countEntries(page.entries, totals);
    }
    throw new Error("topology exceeded 1000 pulls");
  } finally {
    await cursor.close();
  }
}

function countEntries(
  entries: readonly import("../fs/index.js").NamespaceEntry[],
  totals: { files: number; directories: number; bytes: number },
) {
  for (const entry of entries) {
    if (entry.kind === "file") {
      totals.files++;
      totals.bytes += entry.size;
    } else totals.directories++;
  }
}

async function stat(value: Fixture, path: string) {
  const result = await value.workspace.stat(path);
  assert.equal(result.kind, "ok");
  return result.value;
}

async function collect(
  cursor: SearchCursor,
  expected: NamespaceCut,
  expectedHits: readonly SearchHit[],
  start = performance.now(),
) {
  let hits: SearchHit[] = [];
  let firstPageMs: number | null = null,
    firstHitMs: number | null = null;
  for (let turn = 0; turn < 1000; turn++) {
    const page = await cursor.next();
    const elapsed = performance.now() - start;
    firstPageMs ??= elapsed;
    if (page.kind === "checkpoint") {
      assert.deepEqual(cutOf(page.stamp), expected, "completed checkpoint authority");
      assert.deepEqual(hits, expectedHits, "no stale/missing/wrong-version hits at checkpoint");
      return { firstPageMs, firstHitMs, checkpointMs: elapsed, pulls: turn + 1 };
    }
    assert.equal(page.kind, "delta", "query must complete without pressure or terminal failure");
    assert.deepEqual(page.cut, expected, "every delivered delta has actual authority cut");
    if (page.retract.length) hits = [];
    hits = hits.concat(page.add);
    if (page.add.length) firstHitMs ??= elapsed;
  }
  throw new Error("search exceeded 1000 pulls");
}

function observe(
  value: Fixture,
  emit: Observation,
  event: string,
  details: Record<string, unknown>,
) {
  emit({
    event,
    ...details,
    counts: { ...value.observed.counts },
    resources: value.service.resources(),
    memoryUsage: process.memoryUsage(),
  });
}

async function initialQuery(
  value: Fixture,
  query: SearchQuery,
  expected: NamespaceCut,
  hits: readonly SearchHit[],
  emit: Observation,
  name: string,
) {
  const pins = value.observed.counts.pins;
  const start = performance.now();
  const cursor = value.search.search(query);
  try {
    const timing = await collect(cursor, expected, hits, start);
    assert.equal(value.observed.counts.pins, pins, "filename queries must not pin payload");
    observe(value, emit, name, {
      timing,
      openThroughCheckpointMs: performance.now() - start,
      cut: expected,
    });
  } finally {
    await cursor.close();
  }
}

async function write(value: Fixture, path: string, edit: number, bytes: number) {
  assert.equal(edit, value.mutations.count + 1, "no omitted or duplicate edit");
  const before = await stat(value, path);
  const start = performance.now();
  await value.client.asyncCall("writeFile", [path], editBytes(bytes, edit % 2 === 0));
  const acknowledged = performance.now();
  value.mutations.count++;
  value.mutations.bytes += bytes;
  const current = await stat(value, path);
  assert.equal(current.id, before.id, "existing file ID stable");
  assert.notEqual(current.version, before.version, "real edit advances version");
  assert.equal(current.size, bytes);
  assert.equal(current.cut.watermark.history, before.cut.watermark.history);
  assert.equal(current.cut.watermark.seq - before.cut.watermark.seq, 1n);
  assert.equal(current.cut.generation - before.cut.generation, 1n);
  return { current, acknowledged, ackMs: acknowledged - start };
}

function textHits(
  current: Awaited<ReturnType<typeof stat>>,
  path: string,
  matched: boolean,
): SearchHit[] {
  return matched
    ? [{ kind: "text", id: current.id, version: current.version, path, offset: 0, length: 4 }]
    : [];
}

async function observedEdit(
  value: Fixture,
  cursor: SearchCursor,
  path: string,
  edit: number,
  bytes: number,
  emit: Observation,
) {
  const { current, acknowledged, ackMs } = await write(value, path, edit, bytes);
  const pins = value.observed.counts.pins;
  assert.deepEqual(
    await cursor.next(),
    {
      kind: "delta",
      cut: current.cut,
      retract: [{ kind: "all" }],
      add: [],
    },
    "edit retracts all old hits before scan",
  );
  const retractMs = performance.now() - acknowledged;
  assert.equal(value.observed.counts.pins, pins, "no scan before retraction");
  const timing = await collect(cursor, current.cut, textHits(current, path, edit % 2 === 0));
  assert.equal(value.observed.counts.pins, pins + 1);
  assert.equal(value.observed.counts.pins, value.observed.counts.leaseCloses);
  observe(value, emit, "edit", {
    edit,
    cut: current.cut,
    id: current.id,
    version: current.version,
    ackMs,
    retractMs,
    ackThroughCheckpointMs: performance.now() - acknowledged,
    timing,
  });
}

async function gap(
  value: Fixture,
  cursor: SearchCursor,
  path: string,
  first: number,
  bytes: number,
  emit: Observation,
) {
  const old = await stat(value, path);
  for (let edit = first; edit < first + 3; edit++) {
    const result = await write(value, path, edit, bytes);
    observe(value, emit, "burst-edit", {
      edit,
      cut: result.current.cut,
      id: result.current.id,
      version: result.current.version,
      ackMs: result.ackMs,
    });
  }
  const current = await stat(value, path);
  const pins = value.observed.counts.pins;
  const page = await cursor.next();
  assert.equal(page.kind, "gap", "three real edits overflow two-record ring");
  assert.deepEqual(page.current, current.cut);
  assert.equal(page.oldestAvailable.history, current.cut.watermark.history);
  assert.equal(page.oldestAvailable.seq, current.cut.watermark.seq - 1n);
  assert.equal(current.cut.watermark.seq - old.cut.watermark.seq, 3n);
  assert.equal(page.resync, "snapshot");
  assert.deepEqual(await cursor.next(), page, "gap stays terminal");
  assert.equal(value.observed.counts.pins, pins, "no stale payload after gap");
  await cursor.close();
  quiescent(value.service, value.client);
  observe(value, emit, "gap", { firstEdit: first, lastEdit: first + 2, page });
  return current;
}

export async function runSearchW6(
  profileName: Profile,
  emit: Observation,
  capture?: OwnerObservation,
) {
  const profile = profiles[profileName];
  const path = filePath(profile.files - 1);
  const query = { kind: "text", prefix: path, text: "TODO" } satisfies SearchQuery;
  await using value = await fixture(profile, emit, capture);
  const initial = await topology(value.workspace, profile);
  assert.equal(initial.generation, 0n);
  assert.equal(initial.watermark.seq, 0n);
  const original = await stat(value, path);
  const nameHit: SearchHit = { kind: "file", id: original.id, version: original.version, path };
  observe(value, emit, "seeded", {
    profile: profileName,
    nodes: profile.files + profile.largeFiles + profile.directories + 1,
    files: profile.files + profile.largeFiles,
    cut: initial,
    limits: WORKSPACE_SEARCH_LIMITS,
  });
  await initialQuery(
    value,
    { kind: "files", prefix: "/", text: `f${padded(profile.files - 1)}` },
    initial,
    [nameHit],
    emit,
    "full",
  );
  await initialQuery(
    value,
    { kind: "files", prefix: path, text: `f${padded(profile.files - 1)}` },
    initial,
    [nameHit],
    emit,
    "narrow",
  );
  await initialQuery(
    value,
    { kind: "files", prefix: "/missing", text: "" },
    initial,
    [],
    emit,
    "missing",
  );
  const opened = performance.now();
  const cursor = value.search.search(query);
  try {
    observe(value, emit, "text-initial", {
      timing: await collect(cursor, initial, textHits(original, path, true), opened),
    });
    for (let edit = 1; edit <= profile.edits - 4; edit++)
      await observedEdit(value, cursor, path, edit, profile.bytes, emit);
    const current = await gap(value, cursor, path, profile.edits - 3, profile.bytes, emit);
    const reopened = performance.now();
    const fresh = value.search.search(query);
    try {
      observe(value, emit, "resync", {
        cut: current.cut,
        timing: await collect(fresh, current.cut, textHits(current, path, false), reopened),
      });
      await observedEdit(value, fresh, path, profile.edits, profile.bytes, emit);
    } finally {
      await fresh.close();
    }
  } finally {
    await cursor.close();
  }
  const final = await topology(value.workspace, profile);
  assert.equal(value.mutations.count, profile.edits);
  assert.equal(value.mutations.bytes, profile.edits * profile.bytes);
  assert.equal(final.watermark.seq, BigInt(profile.edits));
  assert.equal(final.generation, BigInt(profile.edits));
  assert.equal(value.observed.counts.snapshots, profile.edits + 2);
  assert.equal(
    value.observed.counts.snapshotEntries,
    (profile.edits + 2) * (profile.files + profile.largeFiles),
  );
  assert.equal(value.observed.counts.batches, profile.edits - 3);
  assert.equal(value.observed.counts.reads, profile.edits - 1);
  quiescent(value.service, value.client);
  observe(value, emit, "complete", {
    edits: profile.edits,
    logicalWriteBytes: value.mutations.bytes,
    cut: final,
    implementation: "full-snapshot rebuild, not incremental content index",
  });
  return {
    edits: profile.edits,
    nodes: profile.files + profile.largeFiles + profile.directories + 1,
    counts: { ...value.observed.counts },
  };
}

const tinyWitnessAdapter: TinyWitnessAdapter = {
  async produce(emit, capture) {
    assert.equal(process.versions.bun, "1.4.4", "the registered engine is Bun 1.4.4");
    await runSearchW6("tiny", emit, capture);
  },
  turn: () => new Promise((resolve) => setImmediate(resolve)),
  collect: () => Bun.gc(true),
};

async function collectOwners(adapter: TinyWitnessAdapter) {
  await adapter.turn();
  adapter.collect();
  await adapter.turn();
  adapter.collect();
  await adapter.turn();
}

function ownerLiveness(witnesses: SearchW6OwnerWitnesses): OwnerLiveness {
  return {
    backend: witnesses.backend.deref() !== undefined,
    service: witnesses.service.deref() !== undefined,
    client: witnesses.client.deref() !== undefined,
    workspace: witnesses.workspace.deref() !== undefined,
    observed: witnesses.observed.deref() !== undefined,
    search: witnesses.search.deref() !== undefined,
  };
}

export async function runSearchW6TinyWitnessControl(
  emit: (record: TinyWitnessRecord) => void,
  adapter: TinyWitnessAdapter = tinyWitnessAdapter,
) {
  let witnesses: SearchW6OwnerWitnesses | undefined;
  const retained: { search: object | undefined } = { search: undefined };
  let fixtureRecords = 0;
  let closedRecords = 0;
  let completedEdits: number | undefined;
  try {
    await adapter.produce(
      (record) => {
        fixtureRecords++;
        if (record.event === "closed") closedRecords++;
        if (record.event !== "complete") return;
        assert.equal(completedEdits, undefined, "one tiny completion");
        assert.equal(record.edits, 6, "unchanged six-edit tiny producer");
        completedEdits = 6;
      },
      (owners) => {
        assert.equal(witnesses, undefined, "one owner capture");
        witnesses = owners;
        retained.search = owners.search.deref();
        assert.ok(retained.search, "search owner captured while live");
      },
    );
    assert.ok(witnesses, "producer supplies named weak witnesses");
    assert.equal(closedRecords, 1, "joined fixture close before post-return collection");
    assert.equal(completedEdits, 6);
    await collectOwners(adapter);
    const heldAlive = ownerLiveness(witnesses);
    assert.equal(witnesses.search.deref(), retained.search, "retained owner stays reachable");
    assert.equal(heldAlive.search, true, "retained owner cannot satisfy released assertion");
    emit({
      event: "post-return-retained",
      alive: heldAlive,
      fixtureRecords,
      closedRecords,
      outcome: "retained",
    });
    retained.search = undefined;
    await collectOwners(adapter);
    const alive = ownerLiveness(witnesses);
    const outcome = Object.values(alive).some(Boolean) ? "inconclusive" : "collected";
    emit({ event: "post-return-released", alive, fixtureRecords, closedRecords, outcome });
    return outcome;
  } finally {
    retained.search = undefined;
  }
}

if (import.meta.main) {
  if (process.argv.length === 3 && process.argv[2] === "--run-tiny-witnesses") {
    const outcome = await runSearchW6TinyWitnessControl((record) =>
      process.stdout.write(`${JSON.stringify(record)}\n`),
    );
    if (outcome === "inconclusive") process.exitCode = 2;
  } else {
    assert.deepEqual(
      process.argv.slice(2),
      ["--run-w1-1000"],
      "explicit workload command required",
    );
    await runSearchW6("W1", (record) =>
      process.stdout.write(
        `${JSON.stringify(record, (_key, value: unknown) =>
          typeof value === "bigint" ? value.toString() : value,
        )}\n`,
      ),
    );
  }
}
