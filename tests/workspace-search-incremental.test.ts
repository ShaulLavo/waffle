import { expect, test } from "bun:test";
import {
  createFilesystemConnection,
  createWorkspaceSearch,
  createWorkspaceVfs,
  FilesystemClient,
  FilesystemService,
  MemoryBackend,
  type IndexStamp,
  type NamespaceCut,
  type ReadOutcome,
  type SearchCursor,
  type SearchHit,
  type SearchPage,
  type SnapshotCursor,
  type VersionLease,
  type WorkspaceVfs,
} from "../fs";
import { getVfsDescriptor } from "../fs/vfs";
import { workspacePublication } from "../fs/workspace-protocol";

const query = { kind: "text", prefix: "/live", text: "TODO" } as const;
const hitBytes = 96 + 2 * query.prefix.length;
const limits = {
  totalBytes: 2048,
  resultBytes: hitBytes,
  outputBytes: 256 + hitBytes,
  chunkBytes: 4,
  pageHits: 1,
};
const encode = (text: string) => new TextEncoder().encode(text);

function gate() {
  let release = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

class Boundary implements WorkspaceVfs {
  snapshots = 0;
  snapshotCloses = 0;
  changesCalls = 0;
  batches = 0;
  pins = 0;
  reads = 0;
  leaseCloses = 0;
  workspaceCloses = 0;
  afterRead?: () => Promise<void>;
  beforeLeaseClose?: () => Promise<void>;
  constructor(readonly source: WorkspaceVfs) {}
  read(...args: Parameters<WorkspaceVfs["read"]>): ReturnType<WorkspaceVfs["read"]> {
    throw new Error(`search must use a bounded lease, not workspace.read(${args.length})`);
  }
  stat(...args: Parameters<WorkspaceVfs["stat"]>) {
    return this.source.stat(...args);
  }
  close() {
    this.workspaceCloses++;
    return this.source.close();
  }
  snapshot(...args: Parameters<WorkspaceVfs["snapshot"]>): SnapshotCursor {
    this.snapshots++;
    const cursor = this.source.snapshot(...args);
    const pins = this.pins;
    let closing: Promise<void> | undefined;
    return {
      next: async () => {
        const page = await cursor.next();
        expect(this.pins).toBe(pins);
        return page;
      },
      close: () => (closing ??= this.closeSnapshot(cursor, pins)),
    };
  }
  private async closeSnapshot(cursor: SnapshotCursor, pins: number) {
    await cursor.close();
    expect(this.pins).toBe(pins);
    this.snapshotCloses++;
  }
  async changes(...args: Parameters<WorkspaceVfs["changes"]>) {
    expect(this.snapshotCloses).toBe(this.snapshots);
    this.changesCalls++;
    const page = await this.source.changes(...args);
    if (page.kind === "changes") this.batches += page.batches.length;
    return page;
  }
  async pin(...args: Parameters<WorkspaceVfs["pin"]>): Promise<ReadOutcome<VersionLease>> {
    expect(this.snapshotCloses).toBe(this.snapshots);
    this.pins++;
    const selected = await this.source.pin(...args);
    if (selected.kind !== "ok") return selected;
    const lease = selected.value;
    let closing: Promise<void> | undefined;
    return {
      kind: "ok",
      value: {
        stat: lease.stat,
        read: (range, signal) => this.readLease(lease, range, signal),
        close: () => (closing ??= this.closeLease(lease)),
      },
    };
  }
  private async readLease(lease: VersionLease, ...args: Parameters<VersionLease["read"]>) {
    const [range] = args;
    if (!range) throw new Error("search requested an unbounded range");
    expect(range.length).toBeLessThanOrEqual(limits.chunkBytes);
    this.reads++;
    const result = await lease.read(...args);
    await this.afterRead?.();
    return result;
  }
  private async closeLease(lease: VersionLease) {
    await this.beforeLeaseClose?.();
    await lease.close();
    this.leaseCloses++;
  }
}

async function fixture() {
  const pair = createFilesystemConnection(undefined, {
    observe: true,
    limits: { ...workspacePublication.limits, logRecords: 2, logBytes: 16384, effectBytes: 8192 },
  });
  const service = new FilesystemService(new MemoryBackend());
  service.connect(pair.server);
  const client = new FilesystemClient(pair.client);
  const workspace = createWorkspaceVfs(client);
  const boundary = new Boundary(workspace);
  const search = createWorkspaceSearch(
    { workspace: boundary, vfs: getVfsDescriptor("memory") },
    limits,
  );
  return {
    service,
    client,
    workspace,
    boundary,
    search,
    async write(path: string, text: string) {
      await client.asyncCall("writeFile", [path], encode(text));
    },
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
      expect(service.resources().workspaceCursors).toBe(0);
      expect(service.resources().readerLeases ?? 0).toBe(0);
      expect(service.resources().readerOperations ?? 0).toBe(0);
      expect(service.resources().readerResultBytes ?? 0).toBe(0);
      expect(client.completions.size).toBe(0);
      expect(boundary.pins).toBe(boundary.leaseCloses);
      expect(boundary.snapshots).toBe(boundary.snapshotCloses);
      expect(boundary.workspaceCloses).toBe(0);
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

class Consumer {
  hits: SearchHit[] = [];
  cut?: NamespaceCut;
  accept(page: SearchPage) {
    if (page.kind === "checkpoint") {
      if (this.cut) expect(cutOf(page.stamp)).toEqual(cutOf(this.cut));
      this.cut = page.stamp;
      return;
    }
    if (page.kind !== "delta") {
      this.hits = [];
      this.cut = undefined;
      return;
    }
    if (page.retract.length) this.hits = [];
    this.hits = this.hits.concat(page.add);
    this.cut = page.cut;
  }
}

function cutOf(cut: NamespaceCut): NamespaceCut {
  return { workspace: cut.workspace, generation: cut.generation, watermark: cut.watermark };
}

async function checkpoint(cursor: SearchCursor, consumer: Consumer): Promise<IndexStamp> {
  for (let turn = 0; turn < 16; turn++) {
    const page = await cursor.next();
    consumer.accept(page);
    if (page.kind === "checkpoint") return page.stamp;
    if (page.kind !== "delta") throw new Error(`incomplete incremental search: ${page.kind}`);
  }
  throw new Error("small incremental search exceeded 16 pulls");
}

async function liveStat(value: Fixture) {
  const result = await value.workspace.stat("/live");
  if (result.kind !== "ok") throw new Error(`live stat: ${result.kind}`);
  return result.value;
}

async function assertEdit(value: Fixture, cursor: SearchCursor, consumer: Consumer, edit: number) {
  const before = await liveStat(value);
  const matched = edit % 2 === 0;
  await value.write("/live", matched ? "TODO" : "gone");
  const current = await liveStat(value);
  expect(current.id).toBe(before.id);
  expect(current.version).not.toBe(before.version);
  expect(current.cut.watermark.seq - before.cut.watermark.seq).toBe(1n);
  const pins = value.boundary.pins;
  const invalidation = await cursor.next();
  expect(invalidation).toEqual({
    kind: "delta",
    cut: current.cut,
    retract: [{ kind: "all" }],
    add: [],
  });
  consumer.accept(invalidation);
  expect(consumer.hits).toEqual([]);
  expect(value.boundary.pins).toBe(pins);
  const stamp = await checkpoint(cursor, consumer);
  expect(cutOf(stamp)).toEqual(current.cut);
  expect(consumer.hits).toEqual(
    matched
      ? [
          {
            kind: "text",
            id: current.id,
            version: current.version,
            path: "/live",
            offset: 0,
            length: 4,
          },
        ]
      : [],
  );
  expect(value.boundary.pins).toBe(pins + 1);
  expect(value.boundary.leaseCloses).toBe(value.boundary.pins);
}

function quiescent(value: Fixture) {
  expect(value.service.resources().workspaceCursors).toBe(0);
  expect(value.service.resources().readerLeases ?? 0).toBe(0);
  expect(value.service.resources().readerOperations ?? 0).toBe(0);
  expect(value.service.resources().readerResultBytes ?? 0).toBe(0);
  expect(value.client.completions.size).toBe(0);
}

test("W6 incremental 1000 real edits retire old cuts and reset one-hit credits per rebuild", async () => {
  await using value = await fixture();
  await value.write("/live", "TODO");
  const cursor = value.search.search(query);
  const consumer = new Consumer();
  await checkpoint(cursor, consumer);
  expect(consumer.hits).toHaveLength(1);
  for (let edit = 1; edit <= 1000; edit++) await assertEdit(value, cursor, consumer, edit);
  expect(value.boundary.batches).toBe(1000);
  expect(value.boundary.snapshots).toBe(1001);
  expect(value.boundary.reads).toBe(1001);
  await cursor.close();
  quiescent(value);
});

test("W6 incremental held old read ends at its own cut before real watermark gap and fresh resync", async () => {
  await using value = await fixture();
  await value.write("/live", "TODO");
  const cursor = value.search.search(query);
  const consumer = new Consumer();
  const old = await liveStat(value);
  const entered = gate();
  const release = gate();
  value.boundary.afterRead = async () => {
    entered.release();
    await release.wait;
  };
  const pending = cursor.next();
  try {
    await entered.wait;
    for (let edit = 0; edit < 3; edit++) await value.write("/live", "gone");
    const current = await liveStat(value);
    expect(current.cut.watermark.seq - old.cut.watermark.seq).toBe(3n);
    expect(await cursor.next()).toEqual({ kind: "pressure", resource: "pull" });
    value.boundary.afterRead = undefined;
    release.release();
    const late = await pending;
    expect(late.kind).toBe("delta");
    if (late.kind !== "delta") throw new Error("missing old sampled delta");
    expect(late.cut).toEqual(old.cut);
    expect(late.add).toEqual([
      {
        kind: "text",
        id: old.id,
        version: old.version,
        path: "/live",
        offset: 0,
        length: 4,
      },
    ]);
    consumer.accept(late);
    const gap = await cursor.next();
    expect(gap.kind).toBe("gap");
    if (gap.kind !== "gap") throw new Error("missing real change-ring gap");
    expect(gap.current).toEqual(current.cut);
    expect(gap.oldestAvailable.history).toBe(current.cut.watermark.history);
    expect(gap.oldestAvailable.seq).toBeGreaterThan(old.cut.watermark.seq);
    expect<bigint>(gap.oldestAvailable.seq).toBe(current.cut.watermark.seq - 1n);
    expect(gap.resync).toBe("snapshot");
    consumer.accept(gap);
    expect(consumer.hits).toEqual([]);
    const snapshots = value.boundary.snapshots;
    expect(await cursor.next()).toEqual(gap);
    await cursor.close();
    expect(value.boundary.snapshots).toBe(snapshots);
    quiescent(value);
    const fresh = value.search.search(query);
    const stamp = await checkpoint(fresh, consumer);
    expect(cutOf(stamp)).toEqual(current.cut);
    expect(consumer.hits).toEqual([]);
    expect(value.boundary.snapshots).toBe(snapshots + 1);
    await fresh.close();
    quiescent(value);
  } finally {
    release.release();
    await pending;
  }
});

test("W6 incremental cancellation retains real rebuild lease and admission until close joins", async () => {
  await using value = await fixture();
  await value.write("/live", "TODO");
  const controller = new AbortController();
  const cursor = value.search.search(query, controller.signal);
  const consumer = new Consumer();
  await checkpoint(cursor, consumer);
  await assertEdit(value, cursor, consumer, 1);
  await value.write("/live", "TODO");
  const invalidation = await cursor.next();
  expect(invalidation).toMatchObject({ kind: "delta", retract: [{ kind: "all" }], add: [] });
  consumer.accept(invalidation);
  const entered = gate();
  const release = gate();
  value.boundary.beforeLeaseClose = async () => {
    entered.release();
    await release.wait;
  };
  let delivered = false;
  const pending = cursor.next().then((page) => {
    delivered = true;
    return page;
  });
  try {
    await entered.wait;
    expect(value.service.resources().readerLeases).toBe(1);
    for (let turn = 0; turn < 8; turn++) await Promise.resolve();
    expect(delivered).toBe(false);
    controller.abort();
    let closed = false;
    const closing = cursor.close();
    void closing.then(() => {
      closed = true;
    });
    expect(cursor.close()).toBe(closing);
    for (let turn = 0; turn < 8; turn++) await Promise.resolve();
    expect(closed).toBe(false);
    expect(delivered).toBe(false);
    expect(await value.search.search(query).next()).toEqual({
      kind: "pressure",
      resource: "query",
    });
    expect(value.service.resources().readerLeases).toBe(1);
    value.boundary.beforeLeaseClose = undefined;
    release.release();
    const terminal = await pending;
    expect(terminal).toEqual({ kind: "cancelled" });
    consumer.accept(terminal);
    expect(consumer.hits).toEqual([]);
    await closing;
    expect(await cursor.next()).toEqual(terminal);
    quiescent(value);
    const fresh = value.search.search(query);
    await checkpoint(fresh, consumer);
    expect(consumer.hits).toHaveLength(1);
    await fresh.close();
    quiescent(value);
  } finally {
    release.release();
    await pending;
  }
});

test("W6 incremental rebuild pressure is terminal before payload work and a fresh budget is reusable", async () => {
  await using value = await fixture();
  await value.write("/live", "TODO");
  const cursor = value.search.search(query);
  const consumer = new Consumer();
  await checkpoint(cursor, consumer);
  const pins = value.boundary.pins;
  const extraPath = `/${"x".repeat(400)}`;
  await value.write(extraPath, "TODO");
  const invalidation = await cursor.next();
  expect(invalidation).toMatchObject({ kind: "delta", retract: [{ kind: "all" }], add: [] });
  consumer.accept(invalidation);
  expect(consumer.hits).toEqual([]);
  const pressure = await cursor.next();
  expect(pressure).toEqual({ kind: "pressure", resource: "index" });
  consumer.accept(pressure);
  expect(consumer.hits).toEqual([]);
  expect(await cursor.next()).toEqual(pressure);
  expect(value.boundary.pins).toBe(pins);
  await cursor.close();
  quiescent(value);
  await value.client.asyncCall("remove", [extraPath]);
  const fresh = value.search.search(query);
  const stamp = await checkpoint(fresh, consumer);
  expect(cutOf(stamp)).toEqual((await liveStat(value)).cut);
  expect(consumer.hits).toHaveLength(1);
  await fresh.close();
  quiescent(value);
});
