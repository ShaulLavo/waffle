import { expect, test } from "bun:test";
import {
  createFilesystemConnection,
  createWorkspaceSearch,
  createWorkspaceVfs,
  FilesystemClient,
  FilesystemService,
  PersistentBackend,
  type PersistedIndex,
  type SearchHit,
  type SearchPage,
  type SearchQuery,
  type StorageBackend,
  type WorkspaceVfs,
} from "../fs";
import { workspacePublication } from "../fs/workspace-protocol";
import { SIZES } from "../tooling/vfs-workloads";

const encoder = new TextEncoder();
const workspaceId = "a110ca7e-0000-4000-8000-000000000001";
const needle = encoder.encode("W6_NEEDLE");
const needlePath = "/d04999/f49999";
const needleKey = "fixture-55033";
const query = (kind: SearchQuery["kind"], prefix: string, text: string): SearchQuery => ({
  kind,
  prefix,
  text,
});

type ReadGate = {
  readonly entered: Promise<void>;
  readonly release: () => void;
};

type Counters = {
  reads: number;
  readRangeCalls: number;
  readRangeBytes: number;
  persists: number;
  closes: number;
  activeRetentions: number;
  peakRetentions: number;
  maxRangeLength: number;
};

type Fixture = {
  readonly backend: PersistentBackend;
  readonly client: FilesystemClient;
  readonly counters: Counters;
  readonly service: FilesystemService;
  readonly storage: W6Storage;
  readonly workspace: WorkspaceVfs;
  close(): Promise<void>;
};

class W6Storage implements StorageBackend {
  readonly counters: Counters = {
    reads: 0,
    readRangeCalls: 0,
    readRangeBytes: 0,
    persists: 0,
    closes: 0,
    activeRetentions: 0,
    peakRetentions: 0,
    maxRangeLength: 0,
  };
  holdReads = false;
  private readGate?: ReadGate;
  private enteredResolve?: () => void;
  private releasePromise?: Promise<void>;

  constructor(readonly index: PersistedIndex) {}

  async load(): Promise<PersistedIndex> {
    return this.index;
  }

  async reserveIdentity() {
    return { workspace: workspaceId, era: 0xffffffffffffffffn };
  }

  async read(): Promise<Uint8Array<ArrayBuffer>> {
    this.counters.reads++;
    throw new Error("W6 search unexpectedly requested a full payload");
  }

  async readRange(
    key: string,
    range: { offset: number; length: number; signal?: AbortSignal },
  ): Promise<Uint8Array<ArrayBuffer>> {
    this.counters.readRangeCalls++;
    this.counters.readRangeBytes += range.length;
    this.counters.maxRangeLength = Math.max(this.counters.maxRangeLength, range.length);
    if (this.holdReads) {
      const gate = this.readGate;
      if (!gate || !this.releasePromise) throw new Error("W6 read gate missing");
      this.enteredResolve?.();
      await this.releasePromise;
    }
    const bytes = new Uint8Array(range.length);
    if (key === needleKey) {
      const start = 64 - range.offset;
      if (start >= 0 && start + needle.length <= bytes.length) bytes.set(needle, start);
    }
    return bytes;
  }

  retainPayload(): { release(): void } {
    this.counters.activeRetentions++;
    this.counters.peakRetentions = Math.max(
      this.counters.peakRetentions,
      this.counters.activeRetentions,
    );
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.counters.activeRetentions--;
      },
    };
  }

  async persist(): Promise<void> {
    this.counters.persists++;
  }

  async flush(): Promise<void> {}

  async close(): Promise<void> {
    this.counters.closes++;
  }

  armReadHold(): ReadGate {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const enteredResolve = entered.resolve;
    const gate: ReadGate = {
      entered: entered.promise,
      release: release.resolve,
    };
    this.readGate = gate;
    this.enteredResolve = enteredResolve;
    this.releasePromise = release.promise;
    this.holdReads = true;
    return gate;
  }

  releaseHeldRead(): void {
    this.readGate?.release();
    this.readGate = undefined;
    this.enteredResolve = undefined;
    this.releasePromise = undefined;
    this.holdReads = false;
  }
}

function identity(serial: number) {
  const token = ((1n << 64n) | BigInt(serial)).toString(16);
  return {
    format: "waffle-file-identity-v1" as const,
    workspace: workspaceId,
    id: token,
    version: token,
  };
}

function smallCorpus(): PersistedIndex {
  const root = {
    ino: 1,
    kind: "dir" as const,
    size: 0,
    mode: 0o700,
    mtime: 0,
    identity: identity(1),
    children: [["d04999", 2]] as [string, number][],
  };
  const directory = {
    ino: 2,
    kind: "dir" as const,
    size: 0,
    mode: 0o700,
    mtime: 0,
    identity: identity(55022),
    children: [["f49999", 3]] as [string, number][],
  };
  const target = {
    ino: 3,
    kind: "file" as const,
    size: SIZES.W1.bytes,
    mode: 0o600,
    mtime: 0,
    identity: identity(55033),
    data: needleKey,
  };
  return { version: 1, generation: 1, root: 1, nodes: [root, directory, target] };
}

function coldCorpus(): PersistedIndex {
  const nodes = [] as PersistedIndex["nodes"];
  const add = (kind: "file" | "dir", size = 0) => {
    const ino = nodes.length + 1;
    const node = {
      ino,
      kind,
      size,
      mode: kind === "dir" ? 0o700 : 0o600,
      mtime: 0,
      identity: identity(ino),
      ...(kind === "dir" ? { children: [] as [string, number][] } : { data: `fixture-${ino}` }),
    };
    nodes.push(node);
    return node;
  };
  const root = add("dir");
  if (!root.children) throw new Error("W6 root is not a directory");
  for (let directory = 0; directory < SIZES.W1.directories; directory++) {
    const parent = add("dir");
    root.children.push([`d${directory.toString().padStart(5, "0")}`, parent.ino]);
    for (let file = directory * 10; file < directory * 10 + 10; file++) {
      const child = add("file", SIZES.W1.bytes);
      parent.children?.push([`f${file.toString().padStart(5, "0")}`, child.ino]);
    }
    if (directory < SIZES.W1.largeFiles) {
      const child = add("file", SIZES.W1.largeBytes);
      parent.children?.push(["large", child.ino]);
    }
  }
  return { version: 1, generation: 1, root: root.ino, nodes };
}

async function fixture(index = coldCorpus()): Promise<Fixture> {
  const storage = new W6Storage(index);
  const backend = await PersistentBackend.open(storage, { intervalMs: 0 });
  const pair = createFilesystemConnection(undefined, {
    observe: true,
    limits: {
      ...workspacePublication.limits,
      logRecords: 2,
      logBytes: 16384,
      effectBytes: 8192,
    },
  });
  const service = new FilesystemService(backend);
  service.connect(pair.server);
  const client = new FilesystemClient(pair.client);
  const workspace = createWorkspaceVfs(client);
  return {
    backend,
    client,
    counters: storage.counters,
    service,
    storage,
    workspace,
    async close() {
      try {
        await workspace.close();
      } finally {
        client.dispose();
        service.dispose();
        pair.client.port.close();
        pair.server.port.close();
        await backend.close();
      }
      expect(storage.counters.activeRetentions).toBe(0);
      expect(service.resources()).toMatchObject({
        clients: 0,
        responses: 0,
        workspaceCursors: 0,
      });
      expect(client.completions.size).toBe(0);
      expect(storage.counters.closes).toBe(1);
    },
  };
}

async function collect(cursor: { next(): Promise<SearchPage> }): Promise<SearchHit[]> {
  const hits: SearchHit[] = [];
  for (let turn = 0; turn < 10000; turn++) {
    const page = await cursor.next();
    if (page.kind === "checkpoint") return hits;
    if (page.kind !== "delta") throw new Error(`search stopped at ${page.kind}`);
    hits.push(...page.add);
  }
  throw new Error("search exceeded bounded proof turns");
}

function assertQuiescent(value: Fixture): void {
  expect(value.counters.activeRetentions).toBe(0);
  expect(value.service.resources()).toMatchObject({
    responses: 0,
    workspaceCursors: 0,
  });
}

async function write(value: Fixture, path: string, data: Uint8Array): Promise<void> {
  await value.client.asyncCall("writeFile", [path], data);
}

function w6Bytes(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(SIZES.W1.bytes);
  bytes.set(needle, 64);
  return bytes;
}

test("W6 W1 full, narrow and missing searches expose the fixed bounded index limit", async () => {
  const value = await fixture();
  const search = createWorkspaceSearch({ workspace: value.workspace, vfs: { id: "w6" } });
  try {
    for (const current of [
      query("files", "/", "f49999"),
      query("files", "/d04999", "f49999"),
      query("files", "/missing", "f"),
    ]) {
      const cursor = search.search(current);
      expect(await cursor.next()).toEqual({ kind: "pressure", resource: "index" });
      await cursor.close();
    }
    expect(value.counters.reads).toBe(0);
    expect(value.counters.readRangeCalls).toBe(0);
    expect(value.counters.persists).toBe(0);
    assertQuiescent(value);
  } finally {
    await value.close();
  }
});

test("W6 small public search proves narrow and missing correctness before live retraction", async () => {
  const value = await fixture(smallCorpus());
  try {
    const search = createWorkspaceSearch({ workspace: value.workspace, vfs: { id: "w6" } });
    const narrowCursor = search.search(query("files", "/d04999", "f49999"));
    expect(
      (await collect(narrowCursor)).map((hit) => (hit.kind === "file" ? hit.path : "")),
    ).toEqual([needlePath]);
    await narrowCursor.close();
    const missingCursor = search.search(query("files", "/missing", "f"));
    expect(await collect(missingCursor)).toEqual([]);
    await missingCursor.close();
    expect(value.counters.reads).toBe(0);
    expect(value.counters.readRangeCalls).toBe(0);
    assertQuiescent(value);

    const textCursor = search.search(query("text", "/d04999", "W6_NEEDLE"));
    const textHits = await collect(textCursor);
    await textCursor.close();
    expect(textHits).toHaveLength(1);
    expect(textHits[0]).toMatchObject({
      kind: "text",
      path: needlePath,
      offset: 64,
      length: needle.length,
    });
    expect(value.counters.readRangeCalls).toBeGreaterThan(0);
    expect(value.counters.readRangeBytes).toBeGreaterThan(0);
    expect(value.counters.maxRangeLength).toBeLessThanOrEqual(65536);
    expect(value.counters.peakRetentions).toBe(1);
    assertQuiescent(value);
  } finally {
    await value.close();
  }
});

test("W6 public search retracts stale hits and resnapshots after a real change-ring gap", async () => {
  const value = await fixture(smallCorpus());
  const text = query("text", "/d04999", "W6_NEEDLE");
  try {
    const search = createWorkspaceSearch({ workspace: value.workspace, vfs: { id: "w6" } });
    const cursor = search.search(text);
    expect(await collect(cursor)).toHaveLength(1);
    await write(value, needlePath, encoder.encode("gone"));
    const retracted = await cursor.next();
    expect(retracted).toMatchObject({ kind: "delta", retract: [{ kind: "all" }], add: [] });
    expect(await collect(cursor)).toEqual([]);
    await cursor.close();
    assertQuiescent(value);

    await write(value, needlePath, w6Bytes());
    const gapCursor = search.search(query("files", "/", "gap"));
    expect(await collect(gapCursor)).toEqual([]);
    await write(value, "/gap0", encoder.encode("gap"));
    await write(value, "/gap1", encoder.encode("gap"));
    await write(value, "/gap2", encoder.encode("gap"));
    expect(await gapCursor.next()).toMatchObject({ kind: "gap", resync: "snapshot" });
    await gapCursor.close();
    const fresh = search.search(query("files", "/", "gap"));
    expect((await collect(fresh)).map((hit) => (hit.kind === "file" ? hit.path : ""))).toEqual([
      "/gap0",
      "/gap1",
      "/gap2",
    ]);
    await fresh.close();
    assertQuiescent(value);
  } finally {
    await value.close();
  }
});

test("W6 cancellation while the real public reader holds native range work is quiescent", async () => {
  const value = await fixture(smallCorpus());
  try {
    const search = createWorkspaceSearch({ workspace: value.workspace, vfs: { id: "w6" } });
    const controller = new AbortController();
    const held = value.storage.armReadHold();
    const cursor = search.search(query("text", "/d04999", "W6_NEEDLE"), controller.signal);
    const pending = cursor.next();
    await held.entered;
    expect(value.storage.counters.activeRetentions).toBeGreaterThan(0);
    expect(value.counters.readRangeCalls).toBeGreaterThan(0);
    controller.abort();
    let closed = false;
    const closing = cursor.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    value.storage.releaseHeldRead();
    expect(await pending).toEqual({ kind: "cancelled" });
    await closing;
    expect(await cursor.next()).toEqual({ kind: "cancelled" });
    assertQuiescent(value);
  } finally {
    value.storage.releaseHeldRead();
    await value.close();
  }
});
