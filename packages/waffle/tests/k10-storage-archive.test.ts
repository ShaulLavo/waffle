import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createFilesystemConnection, FilesystemError, pack, PAGE, unpack } from "../fs/protocol.js";
import { workspaceRequest } from "../fs/publication/publication-workspace.js";
import { PublicationDomain, createPublicationBuffers } from "../fs/publication.js";
import {
  decodeBase64Url,
  decodePathBytes,
  encodePathBase64Url,
  encodePathBytes,
  isCanonicalPath,
  pathByteLength,
  pathLogicalUnits,
  projectLegacyPath,
  wtf8ByteLength,
} from "../core/path-bytes.js";
import {
  FilesystemClient,
  FilesystemService,
  MemoryBackend,
  PersistentBackend,
  createWorkspaceVfs,
  type WorkspaceVfs,
} from "../fs/index.js";
import { MultiTabBackend } from "../fs/multitab-backend.js";
import {
  INDEXEDDB_FORMAT,
  LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT,
  LEGACY_INDEXEDDB_V1_FORMAT,
  LEGACY_OPFS_FORMAT,
  LEGACY_STAGED_FORMAT,
  OPFS_FORMAT,
  STAGED_FORMAT,
} from "../fs/vfs-format.js";
import {
  IndexedDBStorage,
  IndexedDBStorageBusyError,
  readIndexedDBEpochMetadata,
} from "../fs/indexeddb.js";
import { OpfsStorage } from "../fs/opfs.js";
import {
  encodeRecord,
  encodeSnapshot,
  measurePersistedBatchWireBytes,
  measurePersistedIndexWireBytes,
  type PersistedIndex,
  type PersistenceBatch,
  type StorageBackend,
} from "../fs/storage.js";
import {
  LEGACY_NAMESPACE_METADATA_POLICY,
  RAW_BYTES_NAMESPACE_METADATA_POLICY,
  LEGACY_STAGING_METADATA_BYTES,
} from "../fs/storage/namespace-budget.js";
import {
  StagedCommitDriver,
  STAGING_LIMITS,
  StagingCapacity,
  encodeCommit,
  initialEnvelope,
  operationKey,
  prepareDurableGroup,
  type CommittedStorage,
  type NativeCommit,
  type PreparedDurableGroup,
  validateGroup,
} from "../fs/storage/safe-staging.js";
import { preparePayload } from "../fs/storage/indexeddb-chunks.js";
import {
  encodeWorkspaceArchive,
  importWorkspaceArchive,
  parseWorkspaceArchive,
  WORKSPACE_ARCHIVE_LIMITS,
  type ArchiveEntry,
  type ArchiveEvent,
  type ArchiveManifest,
  type ArchiveSourceEntry,
  type ArchiveStagingSink,
} from "../fs/workspace/workspace-archive.js";
import { exportWorkspaceArchive } from "../fs/workspace/workspace-export.js";
import { workspacePublication } from "../fs/workspace/workspace-protocol.js";
import {
  aliveLockName,
  attachClaimLockName,
  controlChannelName,
  electionLockName,
  maintenanceLockNameFor,
  multitabScope,
  peerAliveLockName,
  peerChannelName,
  recoverLockName,
  storageLockNameFor,
  type BroadcastChannelLike,
  type LockManagerLike,
} from "../fs/multitab/protocol.js";
import { maintenanceLock, type StorageLockManager } from "../fs/storage-maintenance.js";
import { storedTimes } from "../testing/fixtures/file-times.js";

interface FakeKeyRange {
  readonly lower: IDBValidKey;
  readonly upper: IDBValidKey;
  readonly lowerOpen: boolean;
  readonly upperOpen: boolean;
}

const originalIDBKeyRange = globalThis.IDBKeyRange;

beforeAll(() => {
  if (globalThis.IDBKeyRange === undefined) {
    (globalThis as unknown as { IDBKeyRange: unknown }).IDBKeyRange = {
      bound(
        lower: IDBValidKey,
        upper: IDBValidKey,
        lowerOpen = false,
        upperOpen = false,
      ): FakeKeyRange {
        return { lower, upper, lowerOpen, upperOpen };
      },
    };
  }
});

afterAll(() => {
  (globalThis as unknown as { IDBKeyRange: unknown }).IDBKeyRange = originalIDBKeyRange;
});

describe("K10 path-bytes codec and logical units", () => {
  test("projectLegacyPath is injective across all lone surrogates and preserves U+FFFD", () => {
    const seen = new Set<string>();
    for (let code = 0xd800; code <= 0xdfff; code++) {
      const legacy = String.fromCharCode(code);
      const projected = projectLegacyPath(legacy);
      expect(isCanonicalPath(projected)).toBe(true);
      expect(seen.has(projected)).toBe(false);
      seen.add(projected);
      expect(pathLogicalUnits(projected)).toBe(1);
      expect(pathByteLength(projected)).toBe(3);
      expect(wtf8ByteLength(legacy)).toBe(3);
    }
    expect(projectLegacyPath("\ufffd")).toBe("\ufffd");
    expect(projectLegacyPath("\udc80")).toBe("\udced\udcb2\udc80");
    expect(projectLegacyPath("\udc80")).not.toBe("\udc80");
    expect(projectLegacyPath("\udc80")).not.toBe("\ufffd");
    expect(encodePathBytes("\ufffd")).toEqual(new Uint8Array([0xef, 0xbf, 0xbd]));
    expect(encodePathBytes("\udc80")).toEqual(new Uint8Array([0x80]));
    expect(encodePathBytes("\udc81")).toEqual(new Uint8Array([0x81]));
  });

  test("pathLogicalUnits does not confuse a valid astral surrogate pair ending in 0xDCED", () => {
    // U+100ED encodes as surrogate pair \uD800\uDCED.
    const astral = "\ud800\udced\udca0\udc80";
    expect(isCanonicalPath(astral)).toBe(true);
    // 2 units for the astral pair + 1 unit for \uDCA0 + 1 unit for \uDC80 = 4.
    expect(pathLogicalUnits(astral)).toBe(4);
    expect(pathLogicalUnits(projectLegacyPath("a\ud800b😀c\udfff"))).toBe(
      "a\ud800b😀c\udfff".length,
    );
  });

  test("canonical base64url rejects padding, whitespace, and non-zero trailing bits", () => {
    const raw = new Uint8Array([0x2f, 0x80, 0x81, 0xef, 0xbf, 0xbd, 0x5c]);
    const encoded = encodePathBase64Url(decodePathBytes(raw));
    expect(decodeBase64Url(encoded)).toEqual(raw);
    expect(decodeBase64Url(`${encoded}=`)).toBeUndefined();
    expect(decodeBase64Url(` ${encoded}`)).toBeUndefined();
    expect(decodeBase64Url(`${encoded}\n`)).toBeUndefined();
    // 1 byte 0x00 encodes as "AA"; "AB" has non-zero trailing bits and must be rejected.
    expect(decodeBase64Url("AA")).toEqual(new Uint8Array([0]));
    expect(decodeBase64Url("AB")).toBeUndefined();
    // 2 bytes [0x00, 0x00] encode as "AAA"; "AAB" has non-zero trailing bits.
    expect(decodeBase64Url("AAA")).toEqual(new Uint8Array([0, 0]));
    expect(decodeBase64Url("AAB")).toBeUndefined();
  });

  test("compact protocol pack/unpack avoids 6x JSON escape bloat and preserves $raw literals", () => {
    const rawName = `/${"\udc80".repeat(3000)}`;
    const packed = pack([rawName, { $raw: 42 }, { nested: { $raw: "ok" } }]);
    expect(packed.byteLength).toBeLessThan(3400);
    const unpacked = unpack(packed) as unknown[];
    expect(unpacked).toEqual([rawName, { $raw: 42 }, { nested: { $raw: "ok" } }]);
  });
});

async function drainSnapshot(workspace: WorkspaceVfs) {
  const cursor = workspace.snapshot({ prefix: "/", includeDirs: true });
  const entries = [];
  try {
    for (;;) {
      const page = await cursor.next();
      if (page.kind === "entries") {
        entries.push(...page.entries);
        continue;
      }
      if (page.kind !== "complete") throw new Error(`unexpected snapshot page ${page.kind}`);
      return { entries, cut: page.cut };
    }
  } finally {
    await cursor.close();
  }
}

describe("K10 live publication intents, rename/changes, and name-heap boundary", () => {
  test("admits a long migrated rename within the unchanged 8 KiB intent envelope and pulls changes", async () => {
    expect(workspacePublication.limits.argumentBytes).toBe(8192);
    const backend = new MemoryBackend();
    const service = new FilesystemService(backend);
    const pair = createFilesystemConnection(undefined, workspacePublication);
    service.connect(pair.server);
    const client = new FilesystemClient(pair.client);
    const workspace = createWorkspaceVfs(client);
    try {
      const fromName = projectLegacyPath("\ud800".repeat(1200));
      const toName = projectLegacyPath("\udfff".repeat(1200));
      // Expanded UTF-16 JSON for both names alone would exceed 43 KiB (> 8 KiB SAB slot).
      expect(fromName.length).toBe(3600);
      expect(toName.length).toBe(3600);
      await client.asyncCall("writeFile", [`/${fromName}`], new Uint8Array([7, 8, 9]));
      const snap = await drainSnapshot(workspace);
      expect(snap.entries.some((entry) => entry.path === `/${fromName}`)).toBe(true);

      await client.asyncCall("move", [`/${fromName}`, `/${toName}`]);
      const renamed = await workspace.changes(snap.cut.watermark);
      expect(renamed.kind).toBe("changes");
      if (renamed.kind !== "changes") throw new Error("expected changes");
      const allChanges = renamed.batches.flatMap((batch) => batch.changes);
      expect(allChanges).toContainEqual(
        expect.objectContaining({ kind: "entry", beforePath: `/${fromName}`, afterPath: null }),
      );
      expect(allChanges).toContainEqual(
        expect.objectContaining({ kind: "entry", beforePath: null, afterPath: `/${toName}` }),
      );

      // Subsequent mutation on the migrated renamed path also projects cleanly.
      const root: number = await client.asyncCall("preopen", ["/"]);
      const resolved = await client.asyncCall("resolve", [root, toName, false]);
      expect(typeof resolved).toBe("object");
      await client.asyncCall("setTimes", [resolved.node, null, 99_000_000n]);
      const updated = await workspace.changes(renamed.next);
      expect(updated.kind).toBe("changes");
      if (updated.kind !== "changes") throw new Error("expected changes");
      expect(updated.batches.flatMap((batch) => batch.changes)).toContainEqual(
        expect.objectContaining({ kind: "metadata", paths: [`/${toName}`] }),
      );
    } finally {
      await workspace.close();
      client.dispose();
      service.dispose();
    }
  });

  test("resnapshot and v3 export succeed at the aggregate raw name-heap boundary", async () => {
    const backend = new MemoryBackend();
    const service = new FilesystemService(backend);
    const pair = createFilesystemConnection(undefined, workspacePublication);
    service.connect(pair.server);
    const client = new FilesystemClient(pair.client);
    const workspace = createWorkspaceVfs(client);
    try {
      // 110 distinct migrated names of 1,000 surrogates each = 330,000 raw bytes (< 393,216 heap),
      // whereas JSON/UTF-16 expanded spelling would be ~660 KiB - 1.98 MiB (over the old cap).
      const count = 110;
      const base = projectLegacyPath("\ud800".repeat(996));
      const names: string[] = [];
      for (let index = 0; index < count; index++) {
        const name = `${String(index).padStart(4, "0")}${base}`;
        names.push(name);
        await client.asyncCall("writeFile", [`/${name}`], new Uint8Array([index & 0xff]));
      }
      const snap = await drainSnapshot(workspace);
      expect(snap.entries.length).toBe(count + 1);
      const events: ArchiveEvent[] = [];
      for await (const event of parseWorkspaceArchive(exportWorkspaceArchive(workspace))) {
        events.push(event);
      }
      const exportedPaths = events
        .filter((event) => event.kind === "entry")
        .map((event) => event.entry.path);
      expect(exportedPaths).toEqual(["/"].concat(names.map((name) => `/${name}`)));
      expect(events.at(-1)?.kind).toBe("complete");
    } finally {
      await workspace.close();
      client.dispose();
      service.dispose();
    }
  });
});

describe("K10 format-aware migration metadata budgets", () => {
  test("migrated clean directory crossing former 8 MiB default cap edits, flushes, and reopens", async () => {
    let savedIndex: PersistedIndex | undefined;
    let reservationEra = 0n;
    const savedPayloads = new Map<string, Uint8Array>();
    const storage: StorageBackend = {
      metadataPolicy: RAW_BYTES_NAMESPACE_METADATA_POLICY,
      async reserveIdentity(workspace?: string) {
        return {
          workspace: workspace ?? "00000000-0000-4000-8000-000000000001",
          era: ++reservationEra,
        };
      },
      async load() {
        return savedIndex ? structuredClone(savedIndex) : undefined;
      },
      async read(key) {
        const value = savedPayloads.get(key);
        if (!value) throw new Error(`missing payload ${key}`);
        return value.slice();
      },
      async readRange(key, range) {
        const value = savedPayloads.get(key);
        if (!value) throw new Error(`missing payload ${key}`);
        return value.slice(range.offset, range.offset + range.length);
      },
      retainPayload() {
        return { release() {} };
      },
      async checkPayload() {},
      async persist(batch: PersistenceBatch) {
        for (const [key, value] of batch.data) savedPayloads.set(key, value.slice());
        const nodes = new Map((savedIndex?.nodes ?? []).map((node) => [node.ino, node]));
        for (const ino of batch.removes) nodes.delete(ino);
        for (const node of batch.upserts) nodes.set(node.ino, structuredClone(node));
        savedIndex = {
          version: 1,
          generation: batch.generation,
          root: batch.root,
          nodes: Array.from(nodes.values()),
        };
      },
      async flush() {},
      async close() {},
    };

    // Build a clean migrated directory whose legacy checkpoint cost (~5.0 MiB) was below the 8 MiB
    // default cap, whose post-migration checkpoint cost (~15.5 MiB) crosses the former 8 MiB cap,
    // and which stays within the 24 MiB raw-bytes migration budget.
    const count = 350;
    const stem = projectLegacyPath("\ud800".repeat(1800));
    const children: [string, number][] = [];
    const nodes: PersistedIndex["nodes"] = [];
    for (let index = 0; index < count; index++) {
      const ino = index + 2;
      const name = `${String(index).padStart(4, "0")}${stem}`;
      children.push([name, ino]);
      nodes.push({ ino, kind: "file", ...storedTimes(1), mode: 0o600, size: 0 });
    }
    nodes.unshift({ ino: 1, kind: "dir", ...storedTimes(1), mode: 0o700, size: 0, children });
    savedIndex = { version: 1, generation: 1, root: 1, nodes };
    const migratedCheckpointCost = count * (128 + (4 + stem.length) * 2) * 4;
    expect(migratedCheckpointCost).toBeGreaterThan(8 * 1024 * 1024);
    expect(migratedCheckpointCost).toBeLessThan(24 * 1024 * 1024);

    const backend = await PersistentBackend.open(storage, { intervalMs: 0 });
    const service = new FilesystemService(backend);
    const pair = createFilesystemConnection();
    service.connect(pair.server);
    const client = new FilesystemClient(pair.client);
    try {
      await client.asyncCall("writeFile", ["/after-migration.txt"], new Uint8Array([1, 2, 3]));
      await backend.flush();
    } finally {
      client.dispose();
      service.dispose();
      await backend.close();
    }

    const reopened = await PersistentBackend.open(storage, { intervalMs: 0 });
    const reopenedService = new FilesystemService(reopened);
    const reopenedPair = createFilesystemConnection();
    reopenedService.connect(reopenedPair.server);
    const reopenedClient = new FilesystemClient(reopenedPair.client);
    try {
      const data = await reopenedClient.asyncCall("readFile", ["/after-migration.txt"]);
      expect(data).toEqual(new Uint8Array([1, 2, 3]));
      expect(await reopenedClient.asyncCall("lookup", [`/${children[0]![0]}`])).toBeDefined();
    } finally {
      reopenedClient.dispose();
      reopenedService.dispose();
      await reopened.close();
    }
  });

  test("migrated committed staged index crossing former 1 MiB cap commits and reopens while payload cap stays unchanged", async () => {
    const count = 110;
    const stem = projectLegacyPath("\ud800".repeat(1200));
    const children: [string, number][] = [];
    const nodes: PersistedIndex["nodes"] = [];
    for (let index = 0; index < count; index++) {
      const ino = index + 2;
      const name = `${String(index).padStart(3, "0")}${stem}`;
      children.push([name, ino]);
      nodes.push({ ino, kind: "file", ...storedTimes(1), mode: 0o600, size: 0 });
    }
    nodes.unshift({ ino: 1, kind: "dir", ...storedTimes(1), mode: 0o700, size: 0, children });
    let storedIndex: PersistedIndex = { version: 1, generation: 1, root: 1, nodes };
    const wireIndexBytes = measurePersistedIndexWireBytes(storedIndex);
    expect(wireIndexBytes).toBeGreaterThan(LEGACY_STAGING_METADATA_BYTES);
    expect(wireIndexBytes).toBeLessThan(2 * LEGACY_STAGING_METADATA_BYTES);

    const reqDigest = "a".repeat(64);
    const seedKey = operationKey(1n, 1n);
    const baseEnvelope = initialEnvelope(1);
    const seedGroup = await prepareDurableGroup(
      { index: undefined, envelope: baseEnvelope, epoch: 1 },
      seedKey,
      { digest: reqDigest, length: 0 },
      {
        batch: { generation: 1, root: 1, upserts: nodes, removes: [], data: new Map() },
        cut: { history: "h1", generation: 1 },
        result: { kind: "value", value: true },
        retained: [],
        orphans: [],
        publish() {},
        release() {},
      },
      STAGING_LIMITS.receipts,
      RAW_BYTES_NAMESPACE_METADATA_POLICY,
    );
    let storedEnvelope = await validateGroup(
      seedGroup,
      { index: undefined, envelope: baseEnvelope, epoch: 1 },
      RAW_BYTES_NAMESPACE_METADATA_POLICY,
    );

    const committedStorage: CommittedStorage = {
      metadataPolicy: RAW_BYTES_NAMESPACE_METADATA_POLICY,
      async read() {
        return new Uint8Array();
      },
      async readRange() {
        return new Uint8Array();
      },
      retainPayload() {
        return { release() {} };
      },
      async close() {},
      async recoverCommitted() {
        return structuredClone({ index: storedIndex, envelope: storedEnvelope, epoch: 1 });
      },
      beginCommit(group: PreparedDurableGroup): NativeCommit {
        const applyCommit = async () => {
          const nextEnvelope = await validateGroup(
            group,
            { index: storedIndex, envelope: storedEnvelope, epoch: 1 },
            RAW_BYTES_NAMESPACE_METADATA_POLICY,
          );
          const map = new Map<number, PersistedIndex["nodes"][number]>();
          for (const node of storedIndex.nodes) map.set(node.ino, node);
          for (const ino of group.batch.removes) map.delete(ino);
          for (const node of group.batch.upserts) map.set(node.ino, structuredClone(node));
          storedIndex = {
            version: 1,
            generation: group.batch.generation,
            root: group.batch.root,
            nodes: Array.from(map.values()),
          };
          storedEnvelope = nextEnvelope;
          return { kind: "committed" as const, receipt: group.receipt };
        };
        return {
          terminal: applyCommit(),
          requestAbort() {},
        };
      },
    };

    const driver = await StagedCommitDriver.open(committedStorage);
    const updatedRoot = {
      ...nodes[0]!,
      children: children.concat([["added.txt", 9999]]),
    };
    const addedNode = { ino: 9999, kind: "file" as const, ...storedTimes(2), mode: 0o600, size: 0 };
    const nextBatch: PersistenceBatch = {
      generation: 2,
      root: 1,
      upserts: [updatedRoot, addedNode],
      removes: [],
      data: new Map(),
    };
    const outcome = await driver.submit({
      key: operationKey(1n, 2n),
      request: { digest: "b".repeat(64), length: 0 },
      charge: {
        inputBytes: 0,
        payloadBytes: 0,
        metadataBytes: measurePersistedBatchWireBytes(nextBatch) + 4096,
        publicationBytes: 0,
      },
      async prepare() {
        return {
          batch: nextBatch,
          cut: { history: "h1", generation: 2 },
          result: { kind: "value", value: true },
          retained: [],
          orphans: [],
          publish() {},
          release() {},
        };
      },
    });
    expect(outcome.kind).toBe("committed");
    if (outcome.kind !== "committed") throw new Error("expected committed");
    expect(BigInt(outcome.receipt.commit)).toBe(2n);

    const reopened = await StagedCommitDriver.open(committedStorage);
    const recovered = await committedStorage.recoverCommitted();
    expect(BigInt(recovered.envelope.head.sequence)).toBe(2n);
    expect(recovered.index?.nodes.some((node) => node.ino === 9999)).toBe(true);

    // Payload cap remains strictly at the legacy 64 MiB envelope.
    const rejected = await reopened.submit({
      key: operationKey(1n, 3n),
      request: { digest: "c".repeat(64), length: STAGING_LIMITS.inputBytes + 1 },
      charge: {
        inputBytes: STAGING_LIMITS.inputBytes + 1,
        payloadBytes: 0,
        metadataBytes: 128,
        publicationBytes: 0,
      },
      async prepare() {
        throw new Error("should not prepare when over input cap");
      },
    });
    expect(rejected.kind).toBe("not-admitted");
    if (rejected.kind === "not-admitted") {
      expect(rejected.cause).toBeInstanceOf(StagingCapacity);
    }
  });
});

function u64s(entries: bigint, bytes: bigint, targets = 0n): Uint8Array {
  const out = new Uint8Array(24);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, entries);
  view.setBigUint64(8, bytes);
  view.setBigUint64(16, targets);
  return out;
}

function buildRawArchiveChunks(
  magic: string,
  frames: readonly (readonly [number, Uint8Array])[],
): Uint8Array[] {
  const chunks: Uint8Array[] = [new TextEncoder().encode(magic)];
  let chain: Uint8Array = new Uint8Array(32);
  for (const [kind, body] of frames) {
    const prefix = new Uint8Array(5);
    prefix[0] = kind;
    new DataView(prefix.buffer).setUint32(1, body.byteLength);
    chain = new Uint8Array(createHash("sha256").update(chain).update(prefix).update(body).digest());
    chunks.push(prefix, body, chain);
  }
  return chunks;
}

async function* rawArchive(
  magic: string,
  frames: readonly (readonly [number, Uint8Array])[],
): AsyncGenerator<Uint8Array> {
  yield* buildRawArchiveChunks(magic, frames);
}

async function drainArchiveStream(stream: AsyncIterable<unknown>): Promise<number> {
  let count = 0;
  for await (const item of stream) {
    if (item !== undefined) count++;
  }
  return count;
}

describe("K10 v3 archive export/parse and legacy v2 compatibility", () => {
  test("parses fixed pre-cutover v2 archive, projecting lone-surrogate targets via WTF-8 and verifying summary/EOF", async () => {
    const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    const v2Manifest = {
      format: "waffle-workspace-archive-v2",
      sourceFormat: "waffle-indexeddb-chunks-v2",
      sourceWorkspace: null,
    };
    const root = {
      path: "/",
      kind: "directory",
      size: 0,
      mtime: 1,
      mode: 0o700,
      sourceIdentity: null,
    };
    const link = {
      path: "/legacy-link",
      kind: "symlink",
      size: 3,
      mtime: 2,
      mode: 0o600,
      sourceIdentity: null,
      target: "\udc80",
    };
    const frames: (readonly [number, Uint8Array])[] = [
      [1, enc(v2Manifest)],
      [2, enc(root)],
      [4, new Uint8Array()],
      [2, enc(link)],
      [4, new Uint8Array()],
      [5, u64s(2n, 0n, 3n)],
    ];
    const events: ArchiveEvent[] = [];
    for await (const event of parseWorkspaceArchive(rawArchive("WAFLAR02", frames))) {
      events.push(event);
    }
    expect(events[0]).toMatchObject({
      kind: "manifest",
      manifest: { format: "waffle-workspace-archive-v2" },
    });
    const parsedLink = events.find(
      (event) => event.kind === "entry" && event.entry.kind === "symlink",
    );
    expect(parsedLink).toBeDefined();
    if (!parsedLink || parsedLink.kind !== "entry" || parsedLink.entry.kind !== "symlink")
      throw new Error("missing symlink");
    // Must project via WTF-8 (3-byte escape), NEVER raw 1-byte "\udc80".
    expect(parsedLink.entry.target).toBe("\udced\udcb2\udc80");
    expect(parsedLink.entry.size).toBe(3);
    expect(events.at(-1)).toEqual({
      kind: "complete",
      summary: { entries: 2, fileBytes: 0, linkTargetBytes: 3 },
    });

    // Provisional streaming: entries yield before terminal summary check, and forged summary fails before complete.
    const badSummaryFrames = frames.slice(0, -1).concat([[5, u64s(2n, 0n, 1n)]]);
    const provisional: ArchiveEvent[] = [];
    await expect(
      (async () => {
        for await (const event of parseWorkspaceArchive(rawArchive("WAFLAR02", badSummaryFrames))) {
          provisional.push(event);
        }
      })(),
    ).rejects.toMatchObject({ code: "INTEGRITY" });
    expect(provisional.some((event) => event.kind === "entry")).toBe(true);
    expect(provisional.some((event) => event.kind === "complete")).toBe(false);

    // Legacy v2 retains 16 KiB frame cap and rejects backslash/lone-surrogate paths before projecting.
    const oversizedV2: (readonly [number, Uint8Array])[] = [
      [1, enc(v2Manifest)],
      [2, new Uint8Array(16 * 1024 + 1)],
    ];
    await expect(
      drainArchiveStream(parseWorkspaceArchive(rawArchive("WAFLAR02", oversizedV2))),
    ).rejects.toMatchObject({ code: "LIMIT" });

    const backslashV2: (readonly [number, Uint8Array])[] = [
      [1, enc(v2Manifest)],
      [2, enc(root)],
      [4, new Uint8Array()],
      [2, enc({ ...root, path: "/a\\b", kind: "file", size: 0, mode: 0o600 })],
      [4, new Uint8Array()],
      [5, u64s(2n, 0n, 0n)],
    ];
    await expect(
      drainArchiveStream(parseWorkspaceArchive(rawArchive("WAFLAR02", backslashV2))),
    ).rejects.toMatchObject({ code: "INVALID" });
  });

  test("public v3 export/parse round-trips 3000 invalid bytes, 1500-surrogate leaf + 16 KiB target, and literal backslash", async () => {
    const backend = new MemoryBackend();
    const raw3000 = `/${"\udc80".repeat(3000)}`;
    const migratedLeaf = `/${projectLegacyPath("\ud800".repeat(1500))}`;
    const target16k = "\udc81".repeat(WORKSPACE_ARCHIVE_LIMITS.targetBytes);
    const backslashPath = "/dir\\sub/file\\name";

    const root = backend.fs.preopen("/");
    const resolvedLink = backend.fs.resolve(root, migratedLeaf.slice(1), false);
    if (typeof resolvedLink === "number") throw new Error(`resolve ${resolvedLink}`);
    expect(backend.fs.symlink(resolvedLink, target16k)).toBe(0);

    const service = new FilesystemService(backend);
    const pair = createFilesystemConnection(undefined, workspacePublication);
    service.connect(pair.server);
    const client = new FilesystemClient(pair.client);
    const workspace = createWorkspaceVfs(client);
    try {
      await client.asyncCall("writeFile", [raw3000], new Uint8Array([1, 2]));
      await client.asyncCall("mkdirp", ["/dir\\sub"]);
      await client.asyncCall("writeFile", [backslashPath], new Uint8Array([3, 4]));

      const chunks: Uint8Array[] = [];
      for await (const chunk of exportWorkspaceArchive(workspace)) chunks.push(chunk);

      const events: ArchiveEvent[] = [];
      async function* replay() {
        yield* chunks;
      }
      for await (const event of parseWorkspaceArchive(replay())) events.push(event);

      expect(events[0]).toMatchObject({
        kind: "manifest",
        manifest: { format: "waffle-workspace-archive-v3" },
      });
      const byPath = new Map(
        events
          .filter(
            (event): event is Extract<ArchiveEvent, { kind: "entry" }> => event.kind === "entry",
          )
          .map((event) => [event.entry.path, event.entry]),
      );
      expect(byPath.get(raw3000)).toMatchObject({ kind: "file", size: 2 });
      expect(byPath.get(backslashPath)).toMatchObject({ kind: "file", size: 2 });
      expect(byPath.get(migratedLeaf)).toMatchObject({
        kind: "symlink",
        target: target16k,
        size: WORKSPACE_ARCHIVE_LIMITS.targetBytes,
      });
      expect(events.at(-1)?.kind).toBe("complete");

      // Symlink staging remains refused (no new public archive importer).
      const noopSink: ArchiveStagingSink = {
        async begin() {},
        async entry() {},
        async write() {},
        async endEntry() {},
        async complete() {},
        async abort() {},
      };
      await expect(importWorkspaceArchive(replay(), noopSink)).rejects.toMatchObject({
        code: "INVALID",
      });
    } finally {
      await workspace.close();
      client.dispose();
      service.dispose();
    }
  });

  test("v3 archive rejects >12 KiB path, >16 KiB target, >48 KiB frame, and non-canonical base64url", async () => {
    const manifest: ArchiveManifest = {
      format: "waffle-workspace-archive-v3",
      sourceFormat: null,
      sourceWorkspace: null,
    };
    const root: ArchiveEntry = {
      path: "/",
      kind: "directory",
      size: 0,
      mtime: 0,
      mode: 0o700,
      sourceIdentity: null,
    };
    const overPath: ArchiveEntry = {
      path: `/${"é".repeat(6144)}`, // 12,289 raw bytes > 12 KiB
      kind: "file",
      size: 0,
      mtime: 0,
      mode: 0o600,
      sourceIdentity: null,
    };
    async function* emptyBytes(): AsyncGenerator<Uint8Array> {
      /* empty */
    }
    async function* source(items: readonly ArchiveSourceEntry[]) {
      yield* items;
    }
    await expect(
      drainArchiveStream(
        encodeWorkspaceArchive(
          manifest,
          source([{ metadata: root }, { metadata: overPath, bytes: emptyBytes() }]),
        ),
      ),
    ).rejects.toMatchObject({ code: "LIMIT" });

    // Non-canonical padded base64url path in wire frame.
    const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    const paddedRoot: (readonly [number, Uint8Array])[] = [
      [1, enc(manifest)],
      [2, enc({ ...root, path: `${encodePathBase64Url("/")}=` })],
    ];
    await expect(
      drainArchiveStream(parseWorkspaceArchive(rawArchive("WAFLAR03", paddedRoot))),
    ).rejects.toMatchObject({ code: "INVALID" });

    // Oversized > 48 KiB v3 metadata frame.
    const overFrame: (readonly [number, Uint8Array])[] = [
      [1, enc(manifest)],
      [2, new Uint8Array(WORKSPACE_ARCHIVE_LIMITS.headerBytes + 1)],
    ];
    await expect(
      drainArchiveStream(parseWorkspaceArchive(rawArchive("WAFLAR03", overFrame))),
    ).rejects.toMatchObject({ code: "LIMIT" });
  });
});

/* ---- Fake OPFS helpers for marker-first cutover & interrupted recovery tests ---- */

class MemoryOpfsFile {
  readonly kind = "file" as const;
  bytes: Uint8Array<ArrayBuffer>;
  constructor(
    readonly name: string,
    initial: Uint8Array | string = new Uint8Array(),
  ) {
    const raw = typeof initial === "string" ? new TextEncoder().encode(initial) : initial;
    this.bytes = new Uint8Array(raw.length);
    this.bytes.set(raw);
  }
  async getFile() {
    const copy = this.bytes.slice();
    return {
      size: copy.length,
      async arrayBuffer() {
        return copy.buffer;
      },
      async text() {
        return new TextDecoder().decode(copy);
      },
    };
  }
  async createSyncAccessHandle() {
    let closed = false;
    let data = this.bytes;
    return {
      getSize: () => data.length,
      read: (target: ArrayBufferView, options?: { at?: number }) => {
        if (closed) throw new Error("closed");
        const at = options?.at ?? 0;
        const out = new Uint8Array(target.buffer, target.byteOffset, target.byteLength);
        const count = Math.max(0, Math.min(out.length, data.length - at));
        out.set(data.subarray(at, at + count));
        return count;
      },
      write: (source: ArrayBufferView, options?: { at?: number }) => {
        if (closed) throw new Error("closed");
        const at = options?.at ?? 0;
        const view = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        const end = at + view.length;
        if (end > data.length) {
          const grown = new Uint8Array(end);
          grown.set(data);
          data = grown;
        }
        data.set(view, at);
        this.bytes = data;
        return view.length;
      },
      truncate: (size: number) => {
        if (closed) throw new Error("closed");
        const resized = new Uint8Array(size);
        resized.set(data.subarray(0, Math.min(size, data.length)));
        data = resized;
        this.bytes = data;
      },
      flush: () => {
        if (closed) throw new Error("closed");
        this.bytes = data.slice();
      },
      close: () => {
        closed = true;
      },
    };
  }
}

class MemoryOpfsDir {
  readonly kind = "directory" as const;
  readonly entriesMap = new Map<string, MemoryOpfsDir | MemoryOpfsFile>();
  constructor(readonly name: string) {}
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<MemoryOpfsDir> {
    const existing = this.entriesMap.get(name);
    if (existing instanceof MemoryOpfsDir) return existing;
    if (existing) throw new DOMException("not a directory", "TypeMismatchError");
    if (!options?.create) throw new DOMException("not found", "NotFoundError");
    const created = new MemoryOpfsDir(name);
    this.entriesMap.set(name, created);
    return created;
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<MemoryOpfsFile> {
    const existing = this.entriesMap.get(name);
    if (existing instanceof MemoryOpfsFile) return existing;
    if (existing) throw new DOMException("not a file", "TypeMismatchError");
    if (!options?.create) throw new DOMException("not found", "NotFoundError");
    const created = new MemoryOpfsFile(name);
    this.entriesMap.set(name, created);
    return created;
  }
  async removeEntry(name: string) {
    if (!this.entriesMap.delete(name)) throw new DOMException("not found", "NotFoundError");
  }
  async *entries(): AsyncGenerator<[string, MemoryOpfsDir | MemoryOpfsFile]> {
    for (const entry of this.entriesMap.entries()) yield entry;
  }
}

function uncontendedLocks(): StorageLockManager {
  return {
    async request(_name, _options, callback) {
      return callback({});
    },
    async query() {
      return { held: [], pending: [] };
    },
  };
}

function opfsEncoded(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function seedLegacyOpfsWorkspace(root: MemoryOpfsDir, workspaceName: string) {
  const dir = await root.getDirectoryHandle(
    `bun-wasm-${opfsEncoded(JSON.stringify(workspaceName))}`,
    {
      create: true,
    },
  );
  const data = await dir.getDirectoryHandle("data", { create: true });
  const metadata = await dir.getDirectoryHandle("metadata", { create: true });
  metadata.entriesMap.set(
    `format-${LEGACY_OPFS_FORMAT}`,
    new MemoryOpfsFile(`format-${LEGACY_OPFS_FORMAT}`),
  );
  data.entriesMap.set(
    `p-${opfsEncoded(JSON.stringify("k:1"))}`,
    new MemoryOpfsFile(`p-${opfsEncoded(JSON.stringify("k:1"))}`, "payload-1"),
  );
  data.entriesMap.set(
    `p-${opfsEncoded(JSON.stringify("k:2"))}`,
    new MemoryOpfsFile(`p-${opfsEncoded(JSON.stringify("k:2"))}`, "payload-fffd"),
  );
  const legacyRecord = await encodeRecord({
    version: 1,
    generation: 3,
    root: 1,
    publication: {
      kind: "settled-publication-v1",
      cut: { history: "old-history", generation: 3 },
      sessionSerial: 1,
      limits: workspacePublication.limits,
      receipts: [],
      changes: [],
      contentVersions: [],
    },
    nodes: [
      {
        ino: 1,
        kind: "dir",
        ...storedTimes(10),
        mode: 0o700,
        size: 0,
        children: [
          ["bad\ud800", 2],
          ["\ufffd", 3],
          ["lnk", 4],
        ],
      },
      { ino: 2, kind: "file", ...storedTimes(11), mode: 0o600, size: 9, data: "k:1" },
      { ino: 3, kind: "file", ...storedTimes(12), mode: 0o600, size: 12, data: "k:2" },
      { ino: 4, kind: "symlink", ...storedTimes(13), mode: 0o600, size: 3, target: "\udc80" },
    ],
  });
  metadata.entriesMap.set(
    "snapshot-3-old.json",
    new MemoryOpfsFile("snapshot-3-old.json", JSON.stringify(legacyRecord)),
  );
  return { dir, data, metadata };
}

describe("K10 OPFS marker-first cutover and interrupted recovery", () => {
  test("writes format-v2 marker before migrating snapshot, projects legacy names, strips publication, and preserves payloads", async () => {
    const root = new MemoryOpfsDir("");
    const { metadata } = await seedLegacyOpfsWorkspace(root, "ws-cutover");
    const storage = await OpfsStorage.open("ws-cutover", {
      root: root as unknown as FileSystemDirectoryHandle,
      locks: uncontendedLocks(),
    });
    try {
      const loaded = await storage.load();
      expect(loaded).toBeDefined();
      expect(loaded!.generation).toBe(4);
      expect(loaded!.publication).toBeUndefined();
      const dir = loaded!.nodes.find((node) => node.ino === 1);
      expect(dir?.children).toEqual([
        [projectLegacyPath("bad\ud800"), 2],
        ["\ufffd", 3],
        ["lnk", 4],
      ]);
      const link = loaded!.nodes.find((node) => node.ino === 4);
      expect(link?.target).toBe("\udced\udcb2\udc80");
      expect(link?.size).toBe(3);
      expect(new TextDecoder().decode(await storage.read("k:1"))).toBe("payload-1");
      expect(new TextDecoder().decode(await storage.read("k:2"))).toBe("payload-fffd");
      expect(metadata.entriesMap.has(`format-${OPFS_FORMAT}`)).toBe(true);
      expect(metadata.entriesMap.has(`format-${LEGACY_OPFS_FORMAT}`)).toBe(false);
    } finally {
      await storage.close();
    }
  });

  test("recovers cleanly from interrupted OPFS cutover on both sides without double-projecting", async () => {
    // Side 1: format-v2 marker written + torn v2 snapshot + intact v1 recovery snapshot.
    const root1 = new MemoryOpfsDir("");
    const { metadata: meta1 } = await seedLegacyOpfsWorkspace(root1, "ws-interrupted-1");
    meta1.entriesMap.set(`format-${OPFS_FORMAT}`, new MemoryOpfsFile(`format-${OPFS_FORMAT}`));
    meta1.entriesMap.set(
      "snapshot-4-torn.json",
      new MemoryOpfsFile("snapshot-4-torn.json", '{"json":"{corrupt'),
    );
    const s1 = await OpfsStorage.open("ws-interrupted-1", {
      root: root1 as unknown as FileSystemDirectoryHandle,
      locks: uncontendedLocks(),
    });
    try {
      const loaded = await s1.load();
      expect(loaded?.generation).toBe(4);
      expect(loaded?.nodes.find((node) => node.ino === 4)?.target).toBe("\udced\udcb2\udc80");
      expect(meta1.entriesMap.has(`format-${LEGACY_OPFS_FORMAT}`)).toBe(false);
    } finally {
      await s1.close();
    }

    // Side 2: format-v2 + intact migrated v2 snapshot + stale format-v1 still present -> NO double projection.
    const root2 = new MemoryOpfsDir("");
    const { metadata: meta2 } = await seedLegacyOpfsWorkspace(root2, "ws-interrupted-2");
    meta2.entriesMap.set(`format-${OPFS_FORMAT}`, new MemoryOpfsFile(`format-${OPFS_FORMAT}`));
    const migratedIndex: PersistedIndex = {
      version: 1,
      generation: 4,
      root: 1,
      nodes: [
        {
          ino: 1,
          kind: "dir",
          ...storedTimes(10),
          mode: 0o700,
          size: 0,
          children: [
            [projectLegacyPath("bad\ud800"), 2],
            ["lnk", 4],
          ],
        },
        { ino: 2, kind: "file", ...storedTimes(11), mode: 0o600, size: 9, data: "k:1" },
        {
          ino: 4,
          kind: "symlink",
          ...storedTimes(13),
          mode: 0o600,
          size: 3,
          target: "\udced\udcb2\udc80",
        },
      ],
    };
    const v2Snap = await encodeSnapshot(migratedIndex);
    meta2.entriesMap.set(
      "snapshot-4-migrated.json",
      new MemoryOpfsFile("snapshot-4-migrated.json", JSON.stringify(v2Snap)),
    );
    const s2 = await OpfsStorage.open("ws-interrupted-2", {
      root: root2 as unknown as FileSystemDirectoryHandle,
      locks: uncontendedLocks(),
    });
    try {
      const loaded = await s2.load();
      expect(loaded?.generation).toBe(4);
      expect(loaded?.nodes.find((node) => node.ino === 4)?.target).toBe("\udced\udcb2\udc80");
      expect(meta2.entriesMap.has(`format-${LEGACY_OPFS_FORMAT}`)).toBe(false);
    } finally {
      await s2.close();
    }
  });
});

/* ---- Behavioral in-memory IndexedDB fake for upgrade barrier, probes & cutover tests ---- */

interface MemDbRecord {
  version: number;
  stores: Map<string, Map<string, { key: IDBValidKey; value: unknown }>>;
  connections: Set<{ close: () => void; onversionchange: ((event: Event) => void) | null }>;
  pendingUpgrades: (() => void)[];
}

function keyToken(key: IDBValidKey): string {
  if (typeof key === "number") return `n:${key}`;
  if (typeof key === "string") return `s:${key}`;
  if (Array.isArray(key)) return `a:${JSON.stringify(key)}`;
  return `o:${String(key)}`;
}

function createBehavioralIDB() {
  const dbs = new Map<string, MemDbRecord>();
  const events: string[] = [];

  function openHandle(record: MemDbRecord) {
    let closed = false;
    const conn = {
      onversionchange: null as ((event: Event) => void) | null,
      close() {
        if (closed) return;
        closed = true;
        record.connections.delete(conn);
        if (record.connections.size === 0 && record.pendingUpgrades.length > 0) {
          const next = record.pendingUpgrades.shift()!;
          queueMicrotask(next);
        }
      },
    };
    record.connections.add(conn);
    const db = {
      get version() {
        return record.version;
      },
      get objectStoreNames() {
        const names = Array.from(record.stores.keys());
        return {
          length: names.length,
          contains: (name: string) => record.stores.has(name),
        };
      },
      get onversionchange() {
        return conn.onversionchange;
      },
      set onversionchange(fn: ((event: Event) => void) | null) {
        conn.onversionchange = fn;
      },
      createObjectStore(name: string) {
        if (!record.stores.has(name)) record.stores.set(name, new Map());
        return {};
      },
      close: () => conn.close(),
      transaction(storeNames: string | string[], mode: IDBTransactionMode = "readonly") {
        if (closed) throw new DOMException("database is closed", "InvalidStateError");
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        const staged = new Map<string, Map<string, { key: IDBValidKey; value: unknown }>>();
        for (const name of names) {
          const store = record.stores.get(name);
          if (!store) throw new DOMException(`missing store ${name}`, "NotFoundError");
          staged.set(name, new Map(store));
        }
        let pending = 0;
        let finished = false;
        let aborted = false;
        const listeners: Record<string, (() => void)[]> = { complete: [], abort: [] };
        const tx: Record<string, unknown> = {
          oncomplete: null,
          onabort: null,
          onerror: null,
          error: null,
          addEventListener(type: string, fn: () => void) {
            listeners[type]?.push(fn);
          },
          abort() {
            aborted = true;
          },
        };
        const finish = () => {
          queueMicrotask(() => {
            if (finished || pending > 0) return;
            finished = true;
            if (aborted) {
              tx.error = new DOMException("aborted", "AbortError");
              (tx.onabort as (() => void) | null)?.();
              for (const fn of listeners.abort!) fn();
              return;
            }
            if (mode === "readwrite") {
              for (const [name, map] of staged) record.stores.set(name, map);
            }
            (tx.oncomplete as (() => void) | null)?.();
            for (const fn of listeners.complete!) fn();
          });
        };
        const makeReq = <T>(compute: () => T) => {
          pending++;
          const reqListeners: Record<string, (() => void)[]> = { success: [], error: [] };
          const req: Record<string, unknown> = {
            onsuccess: null,
            onerror: null,
            result: undefined,
            addEventListener(type: string, fn: () => void) {
              reqListeners[type]?.push(fn);
            },
          };
          queueMicrotask(() => {
            if (!aborted) req.result = compute();
            pending--;
            if (!aborted) {
              (req.onsuccess as (() => void) | null)?.();
              for (const fn of reqListeners.success!) fn();
            }
            finish();
          });
          return req;
        };
        tx.objectStore = (name: string) => {
          const map = staged.get(name);
          if (!map) throw new DOMException(`store ${name} not in tx`, "NotFoundError");
          const matchesRange = (key: IDBValidKey, range: FakeKeyRange): boolean => {
            if (typeof range.lower === "string" && range.upper instanceof ArrayBuffer) {
              return typeof key === "string";
            }
            if (Array.isArray(range.lower) && Array.isArray(range.upper)) {
              return (
                Array.isArray(key) &&
                key[0] === range.lower[0] &&
                typeof key[1] === "number" &&
                key[1] >= Number(range.lower[1]) &&
                key[1] <= Number(range.upper[1])
              );
            }
            return true;
          };
          const entries = (range?: unknown) => {
            const all = Array.from(map.values());
            if (!range || typeof range !== "object" || !("lower" in range)) return all;
            return all.filter((entry) => matchesRange(entry.key, range as FakeKeyRange));
          };
          return {
            transaction: tx,
            get: (key: IDBValidKey) => makeReq(() => map.get(keyToken(key))?.value),
            getKey: (key: IDBValidKey) => makeReq(() => map.get(keyToken(key))?.key),
            getAll: (range?: unknown) => makeReq(() => entries(range).map((entry) => entry.value)),
            getAllKeys: (range?: unknown) =>
              makeReq(() => entries(range).map((entry) => entry.key)),
            put(value: unknown, key: IDBValidKey) {
              return makeReq(() => {
                map.set(keyToken(key), { key, value });
                return key;
              });
            },
            delete(keyOrRange: IDBValidKey | FakeKeyRange) {
              return makeReq(() => {
                if (
                  keyOrRange &&
                  typeof keyOrRange === "object" &&
                  !Array.isArray(keyOrRange) &&
                  "lower" in keyOrRange
                ) {
                  for (const [token, entry] of Array.from(map.entries())) {
                    if (matchesRange(entry.key, keyOrRange)) map.delete(token);
                  }
                  return undefined;
                }
                map.delete(keyToken(keyOrRange as IDBValidKey));
                return undefined;
              });
            },
          };
        };
        finish();
        return tx as unknown as IDBTransaction;
      },
    } as unknown as IDBDatabase;
    return db;
  }

  const factory = {
    open(name: string, version?: number) {
      const req: Record<string, unknown> = {
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
        result: undefined,
        error: null,
        transaction: null,
      };
      const runOpen = () => {
        const existing = dbs.get(name);
        if (existing && version !== undefined && existing.version > version) {
          events.push(`version-error:${name}:v${version}<v${existing.version}`);
          req.error = new DOMException("version error", "VersionError");
          (req.onerror as (() => void) | null)?.();
          return;
        }
        const needsUpgrade = !existing || (version !== undefined && version > existing.version);
        if (!needsUpgrade) {
          req.result = openHandle(existing);
          (req.onsuccess as (() => void) | null)?.();
          return;
        }
        const targetVersion = version ?? 1;
        const record: MemDbRecord = existing ?? {
          version: 0,
          stores: new Map(),
          connections: new Set(),
          pendingUpgrades: [],
        };
        const attemptUpgrade = () => {
          const oldVersion = record.version;
          const backupStores = new Map(
            Array.from(record.stores.entries()).map(([k, v]) => [k, new Map(v)]),
          );
          record.version = targetVersion;
          const db = openHandle(record);
          let aborted = false;
          req.result = db;
          req.transaction = {
            abort() {
              aborted = true;
              events.push(`upgrade-aborted:${name}:v${targetVersion}`);
            },
            objectStore(storeName: string) {
              const map = record.stores.get(storeName)!;
              return {
                put(value: unknown, key: IDBValidKey) {
                  map.set(keyToken(key), { key, value });
                },
              };
            },
          };
          events.push(`upgradeneeded:${name}:${oldVersion}->${targetVersion}`);
          (
            req.onupgradeneeded as ((e: { oldVersion: number; newVersion: number }) => void) | null
          )?.({
            oldVersion,
            newVersion: targetVersion,
          });
          if (aborted) {
            record.version = oldVersion;
            record.stores = backupStores;
            db.close();
            req.error = new DOMException("aborted", "AbortError");
            (req.onerror as (() => void) | null)?.();
            return;
          }
          if (!existing) dbs.set(name, record);
          events.push(`upgrade-committed:${name}:v${targetVersion}`);
          (req.onsuccess as (() => void) | null)?.();
        };
        if (record.connections.size > 0) {
          for (const conn of Array.from(record.connections)) {
            conn.onversionchange?.(new Event("versionchange"));
          }
          if (record.connections.size > 0) {
            events.push(`blocked:${name}:v${targetVersion}`);
            record.pendingUpgrades.push(attemptUpgrade);
            (req.onblocked as (() => void) | null)?.();
            return;
          }
        }
        attemptUpgrade();
      };
      queueMicrotask(runOpen);
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return { factory, dbs, events, openHandle };
}

class ContendedLockManager implements StorageLockManager {
  private readonly held = new Map<string, { mode: "exclusive" | "shared"; count: number }>();
  private readonly waiters = new Map<string, (() => void)[]>();

  isHeld(name: string): boolean {
    return (this.held.get(name)?.count ?? 0) > 0;
  }

  private canAcquire(name: string, mode: "exclusive" | "shared"): boolean {
    const current = this.held.get(name);
    if (!current || current.count === 0) return true;
    return mode === "shared" && current.mode === "shared";
  }

  private wake(name: string): void {
    const list = this.waiters.get(name);
    if (!list) return;
    this.waiters.set(name, []);
    for (const resume of list) resume();
  }

  async query() {
    const held = Array.from(this.held.entries())
      .filter(([, entry]) => entry.count > 0)
      .map(([name, entry]) => ({ name, mode: entry.mode }));
    return { held, pending: [] };
  }

  async request<T>(
    name: string,
    options: LockOptions,
    callback: (lock: unknown | null) => Promise<T>,
  ): Promise<T> {
    const mode = options.mode ?? "exclusive";
    if (options.ifAvailable && !this.canAcquire(name, mode)) return callback(null);
    while (!this.canAcquire(name, mode)) {
      options.signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(options.signal!.reason);
        options.signal?.addEventListener("abort", onAbort, { once: true });
        const queue = this.waiters.get(name) ?? [];
        queue.push(() => {
          options.signal?.removeEventListener("abort", onAbort);
          resolve();
        });
        this.waiters.set(name, queue);
      });
    }
    const existing = this.held.get(name);
    this.held.set(name, { mode, count: (existing?.count ?? 0) + 1 });
    try {
      return await callback({ name, mode });
    } finally {
      const current = this.held.get(name)!;
      current.count--;
      if (current.count === 0) this.held.delete(name);
      this.wake(name);
    }
  }
}

async function seedLegacyIdb(
  idb: ReturnType<typeof createBehavioralIDB>,
  name: string,
  kind: "v1-unmarked" | "v1-marked" | "chunks-v2" | "staged-v1" | "upgrade-pending",
) {
  const metadata = new Map<string, { key: IDBValidKey; value: unknown }>();
  const journal = new Map<string, { key: IDBValidKey; value: unknown }>();
  const data = new Map<string, { key: IDBValidKey; value: unknown }>();
  const payloadBytes = new TextEncoder().encode("legacy-bytes");
  const seedNodes: PersistedIndex["nodes"] = [
    {
      ino: 1,
      kind: "dir",
      ...storedTimes(5),
      mode: 0o700,
      size: 0,
      children: [
        ["lone\ud800", 2],
        ["\ufffd", 3],
        ["sym", 4],
      ],
    },
    {
      ino: 2,
      kind: "file",
      ...storedTimes(6),
      mode: 0o600,
      size: payloadBytes.length,
      data: "p:1",
    },
    { ino: 3, kind: "file", ...storedTimes(7), mode: 0o600, size: 0 },
    { ino: 4, kind: "symlink", ...storedTimes(8), mode: 0o600, size: 3, target: "\udc80" },
  ];
  const legacySnapshot = await encodeRecord({
    version: 1,
    generation: 2,
    root: 1,
    publication: {
      kind: "settled-publication-v1",
      cut: { history: "old-idb-history", generation: 2 },
      sessionSerial: 1,
      limits: workspacePublication.limits,
      receipts: [],
      changes: [],
      contentVersions: [],
    },
    nodes: seedNodes,
  });
  metadata.set(keyToken(0), { key: 0, value: legacySnapshot });
  metadata.set(keyToken("active"), { key: "active", value: 2 });
  metadata.set(keyToken("epoch"), { key: "epoch", value: 5 });
  metadata.set(keyToken("lastExclusiveEpoch"), { key: "lastExclusiveEpoch", value: 5 });

  if (kind === "v1-marked") {
    metadata.set(keyToken("format"), { key: "format", value: LEGACY_INDEXEDDB_V1_FORMAT });
    data.set(keyToken("p:1"), { key: "p:1", value: payloadBytes });
  } else if (kind === "v1-unmarked") {
    data.set(keyToken("p:1"), { key: "p:1", value: payloadBytes });
  } else {
    const prepared = await preparePayload(payloadBytes);
    data.set(keyToken("p:1"), { key: "p:1", value: prepared.manifest });
    for (const [index, chunk] of prepared.chunks.entries()) {
      data.set(keyToken(["p:1", index]), { key: ["p:1", index], value: chunk });
    }
    if (kind === "staged-v1") {
      metadata.set(keyToken("format"), { key: "format", value: LEGACY_STAGED_FORMAT });
      const baseEnv = initialEnvelope(5);
      const group = await prepareDurableGroup(
        { index: undefined, envelope: baseEnv, epoch: 5 },
        operationKey(1n, 1n),
        { digest: "d".repeat(64), length: payloadBytes.length },
        {
          batch: {
            generation: 2,
            root: 1,
            upserts: seedNodes,
            removes: [],
            data: new Map([["p:1", payloadBytes]]),
          },
          cut: { history: "old-staged-history", generation: 2 },
          result: { kind: "value", value: true },
          retained: [],
          orphans: [],
          publish() {},
          release() {},
        },
        STAGING_LIMITS.receipts,
        RAW_BYTES_NAMESPACE_METADATA_POLICY,
      );
      metadata.set(keyToken("commit"), { key: "commit", value: group.envelope });
    } else {
      metadata.set(keyToken("format"), { key: "format", value: LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT });
    }
  }

  idb.dbs.set(name, {
    version: kind === "upgrade-pending" ? 2 : 1,
    stores: new Map([
      ["metadata", metadata],
      ["journal", journal],
      ["data", data],
    ]),
    connections: new Set(),
    pendingUpgrades: [],
  });
}

describe("K10 IndexedDB cutover, fencing, blocked probes, and read-only inspection", () => {
  test.each(["v1-unmarked", "v1-marked", "chunks-v2", "upgrade-pending"] as const)(
    "migrates %s to v2/chunks-v3, resets publication, fences v1 openers, and authorizes unversioned epoch probes only after completion",
    async (kind) => {
      const idb = createBehavioralIDB();
      const locks = new ContendedLockManager();
      const name = `k10-${kind}`;
      await seedLegacyIdb(idb, name, kind);

      // Unversioned epoch probe returns undefined before cutover completes (v1 or upgrade-pending v2).
      const beforeProbe = await readIndexedDBEpochMetadata(name, {
        indexedDB: idb.factory,
        signal: new AbortController().signal,
      });
      expect(beforeProbe).toBeUndefined();

      // Read-only inspection projects legacy/upgrade-pending records without upgrading or writing.
      const roDb = idb.openHandle(idb.dbs.get(name)!);
      const ro = IndexedDBStorage.readOnlyConnection(roDb, async () => {});
      try {
        const inspected = await ro.storage.load();
        expect(inspected?.publication).toBeUndefined();
        expect(inspected?.nodes.find((node) => node.ino === 1)?.children).toEqual([
          [projectLegacyPath("lone\ud800"), 2],
          ["\ufffd", 3],
          ["sym", 4],
        ]);
        expect(inspected?.nodes.find((node) => node.ino === 4)?.target).toBe("\udced\udcb2\udc80");
        expect(new TextDecoder().decode(await ro.storage.read("p:1"))).toBe("legacy-bytes");
      } finally {
        await ro.storage.close();
      }
      // Verify read-only inspection did not upgrade version or bump epoch.
      expect(idb.dbs.get(name)?.version).toBe(kind === "upgrade-pending" ? 2 : 1);
      expect(idb.dbs.get(name)?.stores.get("metadata")?.get(keyToken("epoch"))?.value).toBe(5);

      // Writable open migrates under exclusive maintenance lease.
      const storage = await IndexedDBStorage.open(name, { indexedDB: idb.factory, locks });
      try {
        const loaded = await storage.load();
        expect(loaded?.generation).toBe(2);
        expect(loaded?.publication).toBeUndefined();
        expect(loaded?.nodes.find((node) => node.ino === 4)?.target).toBe("\udced\udcb2\udc80");
        expect(new TextDecoder().decode(await storage.read("p:1"))).toBe("legacy-bytes");
        expect(idb.dbs.get(name)?.version).toBe(2);
        expect(idb.dbs.get(name)?.stores.get("metadata")?.get(keyToken("format"))?.value).toBe(
          INDEXEDDB_FORMAT,
        );

        // Old-runtime open(name, 1) now fails with VersionError.
        const v1Error = await new Promise<DOMException | null>((resolve) => {
          const req = idb.factory.open(name, 1);
          req.onerror = () => resolve(req.error);
          req.onsuccess = () => resolve(null);
        });
        expect(v1Error?.name).toBe("VersionError");

        // Unversioned epoch probe now returns the completed current epoch.
        const afterProbe = await readIndexedDBEpochMetadata(name, {
          indexedDB: idb.factory,
          signal: new AbortController().signal,
        });
        expect(afterProbe).toEqual({ epoch: 6, lastExclusiveEpoch: 6 });
      } finally {
        await storage.close();
      }
    },
  );

  test("migrates staged-v1 to v2/staged-v2 atomically", async () => {
    const idb = createBehavioralIDB();
    const locks = new ContendedLockManager();
    const name = "k10-staged-v1";
    await seedLegacyIdb(idb, name, "staged-v1");
    const committed = await IndexedDBStorage.openCommitted(name, { indexedDB: idb.factory, locks });
    try {
      const recovered = await committed.recoverCommitted();
      expect(recovered.index?.generation).toBe(2);
      expect(recovered.index?.nodes.find((node) => node.ino === 4)?.target).toBe(
        "\udced\udcb2\udc80",
      );
      expect(idb.dbs.get(name)?.version).toBe(2);
      expect(idb.dbs.get(name)?.stores.get("metadata")?.get(keyToken("format"))?.value).toBe(
        STAGED_FORMAT,
      );
    } finally {
      await committed.close();
    }
  });

  test("parked unleased old epoch probe blocks v2 upgrade with bounded refusal, aborts late upgrade, retires lease debt, and retry succeeds", async () => {
    const idb = createBehavioralIDB();
    const locks = new ContendedLockManager();
    const name = "k10-blocked-probe";
    await seedLegacyIdb(idb, name, "chunks-v2");

    // Simulate an unleased older v1 reader that ignores onversionchange and stays open.
    const parkedOldProbe = idb.openHandle(idb.dbs.get(name)!);
    parkedOldProbe.onversionchange = () => {
      /* Older unleased probe ignores versionchange until it finishes. */
    };

    const debts: Promise<void>[] = [];
    await expect(
      IndexedDBStorage.open(name, {
        indexedDB: idb.factory,
        locks,
        retainOpeningDebt: (debt) => debts.push(debt),
      }),
    ).rejects.toThrow("blocked");

    // Exclusive maintenance lease stays held as retired teardown debt while native request is parked.
    expect(locks.isHeld(`bun-wasm:filesystem:indexeddb-maintenance:${name}`)).toBe(true);
    expect(idb.dbs.get(name)?.version).toBe(1);

    // Close the parked old probe -> late upgradeneeded must abort and release lease debt.
    parkedOldProbe.close();
    await Promise.all(debts);
    expect(idb.events).toContain(`upgrade-aborted:${name}:v2`);
    expect(idb.dbs.get(name)?.version).toBe(1);
    expect(locks.isHeld(`bun-wasm:filesystem:indexeddb-maintenance:${name}`)).toBe(false);

    // Retry now upgrades and migrates cleanly!
    const migrated = await IndexedDBStorage.open(name, { indexedDB: idb.factory, locks });
    try {
      expect(idb.dbs.get(name)?.version).toBe(2);
      expect((await migrated.load())?.generation).toBe(2);
    } finally {
      await migrated.close();
    }
  });

  test("ifAvailable refuses migration while an old writer holds shared maintenance lock without taking it down", async () => {
    const idb = createBehavioralIDB();
    const locks = new ContendedLockManager();
    const name = "k10-old-writer-fenced";
    await seedLegacyIdb(idb, name, "chunks-v2");

    const releaseOldWriter = Promise.withResolvers<void>();
    const oldWriterActive = Promise.withResolvers<void>();
    const oldWriterDone = locks.request(
      `bun-wasm:filesystem:indexeddb-maintenance:${name}`,
      { mode: "shared" },
      async () => {
        oldWriterActive.resolve();
        await releaseOldWriter.promise;
      },
    );
    await oldWriterActive.promise;

    await expect(
      IndexedDBStorage.open(name, {
        indexedDB: idb.factory,
        locks,
        whenBusy: "ifAvailable",
      }),
    ).rejects.toBeInstanceOf(IndexedDBStorageBusyError);
    expect(idb.dbs.get(name)?.version).toBe(1);

    releaseOldWriter.resolve();
    await oldWriterDone;
  });

  test("multitab protocol versions communication and attachment claims to v2 while keeping physical locks stable", () => {
    const scope = multitabScope("indexeddb", "workspace");
    expect(electionLockName(scope)).toStartWith("waffle:multitab:v1:host:");
    expect(storageLockNameFor("indexeddb", "workspace")).toBe(
      "bun-wasm:filesystem:indexeddb:workspace",
    );
    expect(maintenanceLockNameFor("workspace")).toBe(
      "bun-wasm:filesystem:indexeddb-maintenance:workspace",
    );
    expect(controlChannelName(scope)).toStartWith("waffle:multitab:v2:ctrl:");
    expect(peerChannelName(scope, 1n, "p1")).toStartWith("waffle:multitab:v2:peer:");
    expect(attachClaimLockName(scope, "attempt-1", "attach")).toStartWith(
      "waffle:multitab:v2:attach-claim:",
    );
    expect(aliveLockName(scope, "attempt-1")).toStartWith("waffle:multitab:v2:alive:");
    expect(peerAliveLockName(scope, "p1")).toStartWith("waffle:multitab:v2:peer-alive:");
    expect(recoverLockName(scope)).toStartWith("waffle:multitab:v2:recover:");
  });
});

/* ---- Deterministic LockBroker & BroadcastHub for mixed-version + same-version MultiTab tests ---- */

interface TestLockRec {
  readonly name: string;
  readonly mode: LockMode;
  readonly clientId: string;
  release: () => void;
}

class TestLockBroker {
  private readonly held = new Map<string, TestLockRec[]>();
  private readonly pending = new Map<
    string,
    { mode: LockMode; clientId: string; signal?: AbortSignal; grant: () => void }[]
  >();

  private canGrant(name: string, mode: LockMode): boolean {
    const cur = this.held.get(name) ?? [];
    if (cur.length === 0) return true;
    return mode === "shared" && cur.every((entry) => entry.mode === "shared");
  }

  private pump(name: string): void {
    const queue = this.pending.get(name);
    if (!queue || queue.length === 0) return;
    while (queue.length > 0) {
      const next = queue[0]!;
      if (!this.canGrant(name, next.mode)) break;
      queue.shift();
      next.grant();
      if (next.mode === "exclusive") break;
    }
    if (queue.length === 0) this.pending.delete(name);
  }

  crashClient(clientId: string, keepLocks?: ReadonlySet<string>): void {
    for (const [name, list] of Array.from(this.held.entries())) {
      if (keepLocks?.has(name)) continue;
      const remaining = list.filter((entry) => entry.clientId !== clientId);
      if (remaining.length > 0) this.held.set(name, remaining);
      else this.held.delete(name);
      this.pump(name);
    }
  }

  private grantLock<T>(
    name: string,
    mode: LockMode,
    clientId: string,
    callback: (lock: Lock | null) => T | Promise<T>,
  ): Promise<T> {
    const list = this.held.get(name) ?? [];
    const rec: TestLockRec = {
      name,
      mode,
      clientId,
      release: () => {
        const cur = this.held.get(name);
        if (!cur) return;
        const idx = cur.indexOf(rec);
        if (idx >= 0) cur.splice(idx, 1);
        if (cur.length === 0) this.held.delete(name);
        this.pump(name);
      },
    };
    list.push(rec);
    this.held.set(name, list);
    return Promise.resolve()
      .then(() => callback({ name, mode }))
      .finally(() => rec.release());
  }

  private enqueueLock<T>(
    name: string,
    mode: LockMode,
    clientId: string,
    signal: AbortSignal | undefined,
    callback: (lock: Lock | null) => T | Promise<T>,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const queue = this.pending.get(name) ?? [];
      const onAbort = () => {
        const idx = queue.indexOf(req);
        if (idx >= 0) queue.splice(idx, 1);
        if (queue.length === 0) this.pending.delete(name);
        reject(new DOMException("aborted", "AbortError"));
      };
      const req = {
        mode,
        clientId,
        signal,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          this.grantLock(name, mode, clientId, callback).then(resolve, reject);
        },
      };
      queue.push(req);
      this.pending.set(name, queue);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private dispatchRequest<T>(
    clientId: string,
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => T | Promise<T>,
  ): Promise<T> {
    const mode: LockMode = options.mode ?? "exclusive";
    if (options.signal?.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
    if (options.steal) {
      this.held.delete(name);
      return this.grantLock(name, mode, clientId, callback);
    }
    if (options.ifAvailable) {
      return this.canGrant(name, mode)
        ? this.grantLock(name, mode, clientId, callback)
        : Promise.resolve(callback(null));
    }
    if (this.canGrant(name, mode) && !(this.pending.get(name)?.length ?? 0)) {
      return this.grantLock(name, mode, clientId, callback);
    }
    return this.enqueueLock(name, mode, clientId, options.signal, callback);
  }

  forClient(clientId: string): LockManagerLike {
    const query = async (): Promise<LockManagerSnapshot> => {
      const held: LockInfo[] = [];
      for (const list of this.held.values()) {
        for (const rec of list)
          held.push({ name: rec.name, mode: rec.mode, clientId: rec.clientId });
      }
      const pending: LockInfo[] = [];
      for (const [name, list] of this.pending.entries()) {
        for (const req of list) pending.push({ name, mode: req.mode, clientId: req.clientId });
      }
      return { held, pending };
    };
    const request: LockManagerLike["request"] = <T>(
      name: string,
      second: LockOptions | ((lock: Lock | null) => T | Promise<T>),
      third?: (lock: Lock | null) => T | Promise<T>,
    ): Promise<T> =>
      typeof second === "function"
        ? this.dispatchRequest(clientId, name, {}, second)
        : this.dispatchRequest(clientId, name, second, third!);
    return { query, request };
  }
}

class TestBroadcastHub {
  private readonly channels = new Map<
    string,
    Set<{ owner: string; closed: boolean; onmessage: ((e: MessageEvent) => void) | null }>
  >();

  create(name: string, owner: string): BroadcastChannelLike {
    const ch = {
      owner,
      closed: false,
      onmessage: null as ((event: MessageEvent) => void) | null,
      onmessageerror: null as ((event: MessageEvent) => void) | null,
      postMessage: (message: unknown) => {
        if (ch.closed) throw new DOMException("closed", "InvalidStateError");
        const cloned = structuredClone(message);
        const peers = this.channels.get(name);
        if (!peers) return;
        for (const peer of Array.from(peers)) {
          if (peer === ch || peer.closed) continue;
          queueMicrotask(() => {
            if (!peer.closed) peer.onmessage?.({ data: structuredClone(cloned) } as MessageEvent);
          });
        }
      },
      close: () => {
        if (ch.closed) return;
        ch.closed = true;
        this.channels.get(name)?.delete(ch);
      },
    };
    const set = this.channels.get(name) ?? new Set();
    set.add(ch);
    this.channels.set(name, set);
    return ch;
  }

  killOwner(owner: string): void {
    for (const set of this.channels.values()) {
      for (const ch of Array.from(set)) {
        if (ch.owner === owner) ch.closed = true;
      }
    }
  }
}

const FAST_TIMINGS = {
  leaseDurationMs: 250,
  leaseRenewMs: 80,
  leaseClockSafetyMs: 40,
  heartbeatIntervalMs: 60,
  heartbeatTimeoutMs: 180,
  confirmGraceMs: 60,
  attachRetryMs: 40,
  waitPollMs: 40,
  recoverTimeoutMs: 600,
  drainGraceMs: 40,
};

function multiTabClient(backend: MultiTabBackend) {
  const service = new FilesystemService(backend);
  const pair = createFilesystemConnection();
  service.connect(pair.server);
  const client = new FilesystemClient(pair.client);
  return {
    client,
    async dispose() {
      client.dispose();
      service.dispose();
      await backend.close();
    },
  };
}

async function holdOldV1Writer(
  oldLocks: LockManagerLike,
  scope: string,
  name: string,
  onHeld: () => void,
  waitRelease: Promise<void>,
): Promise<void> {
  const holdMaint = () =>
    oldLocks.request(maintenanceLockNameFor(name), { mode: "shared" }, async () => {
      onHeld();
      await waitRelease;
    });
  const holdStorage = () => oldLocks.request(storageLockNameFor("indexeddb", name), holdMaint);
  await oldLocks.request(electionLockName(scope), holdStorage);
}

describe("K10 MultiTab mixed-version fencing and actual same-version recovery", () => {
  test("new v2 peer refuses to steal an active old v1 writer and migrates cleanly after old writer exits", async () => {
    const idb = createBehavioralIDB();
    const broker = new TestLockBroker();
    const hub = new TestBroadcastHub();
    const name = "k10-mt-mixed-v1-host";
    await seedLegacyIdb(idb, name, "chunks-v2");

    // Simulate an active old v1 writer holding election lock + storage lock + shared maintenance lock.
    const scope = multitabScope("indexeddb", name);
    const oldLocks = broker.forClient("old-v1-host");
    const releaseOld = Promise.withResolvers<void>();
    const oldHeld = Promise.withResolvers<void>();
    const oldSession = holdOldV1Writer(
      oldLocks,
      scope,
      name,
      () => oldHeld.resolve(),
      releaseOld.promise,
    );
    await oldHeld.promise;

    const newLocks = broker.forClient("new-v2-tab");
    const openNew = MultiTabBackend.open({
      implementation: "indexeddb",
      name,
      locks: newLocks,
      timings: FAST_TIMINGS,
      createChannel: (channelName) => hub.create(channelName, "new-v2-tab"),
      readEpochMetadata: (dbName, signal) =>
        readIndexedDBEpochMetadata(dbName, { indexedDB: idb.factory, signal }),
      openStorage: (_impl, dbName, opts) =>
        IndexedDBStorage.open(dbName, { ...opts, indexedDB: idb.factory, locks: newLocks }),
    });

    // Wait past heartbeat/attach intervals: new runtime must NOT steal old writer or upgrade DB!
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(idb.dbs.get(name)?.version).toBe(1);
    expect(
      (await oldLocks.query()).held?.some(
        (lock) =>
          lock.name === storageLockNameFor("indexeddb", name) && lock.clientId === "old-v1-host",
      ),
    ).toBe(true);

    // Old v1 writer finishes cleanly -> new v2 runtime takes over, upgrades & migrates!
    releaseOld.resolve();
    await oldSession;
    const migratedBackend = await openNew;
    const wrapped = multiTabClient(migratedBackend);
    try {
      expect(idb.dbs.get(name)?.version).toBe(2);
      const rawBytes = await wrapped.client.asyncCall("readFile", [
        `/${projectLegacyPath("lone\ud800")}`,
      ]);
      expect(new TextDecoder().decode(rawBytes)).toBe("legacy-bytes");
    } finally {
      await wrapped.dispose();
    }
  });

  test("actual same-version recovery: v2 peer attaches, survives host crash with stale storage lock, and takes over on completed v2/chunks-v3", async () => {
    const idb = createBehavioralIDB();
    const broker = new TestLockBroker();
    const hub = new TestBroadcastHub();
    const name = "k10-mt-same-version-recovery";
    await seedLegacyIdb(idb, name, "chunks-v2");

    const locksA = broker.forClient("tab-a");
    const hostA = await MultiTabBackend.open({
      implementation: "indexeddb",
      name,
      locks: locksA,
      timings: FAST_TIMINGS,
      createChannel: (channelName) => hub.create(channelName, "tab-a"),
      readEpochMetadata: (dbName, signal) =>
        readIndexedDBEpochMetadata(dbName, { indexedDB: idb.factory, signal }),
      openStorage: (_impl, dbName, opts) =>
        IndexedDBStorage.open(dbName, { ...opts, indexedDB: idb.factory, locks: locksA }),
    });
    const clientA = multiTabClient(hostA);
    const rawA = "/\udc80";
    const rawB = "/\udc81";
    const rawC = "/\udc82";
    await clientA.client.asyncCall("writeFile", [rawA], new Uint8Array([10, 20]));
    await hostA.flush();

    // Old v1 peer channel message & old v1 DB open are fenced while v2 host is running.
    const oldV1Ctrl = hub.create(
      `waffle:multitab:v1:ctrl:${multitabScope("indexeddb", name)}`,
      "old-peer",
    );
    oldV1Ctrl.postMessage({ kind: "discover" });
    const v1Err = await new Promise<DOMException | null>((resolve) => {
      const req = idb.factory.open(name, 1);
      req.onerror = () => resolve(req.error);
      req.onsuccess = () => resolve(null);
    });
    expect(v1Err?.name).toBe("VersionError");
    oldV1Ctrl.close();

    // Same-version Tab B attaches as Peer over v2 channels and reads/writes raw byte paths.
    const locksB = broker.forClient("tab-b");
    const peerB = await MultiTabBackend.open({
      implementation: "indexeddb",
      name,
      locks: locksB,
      timings: FAST_TIMINGS,
      createChannel: (channelName) => hub.create(channelName, "tab-b"),
      readEpochMetadata: (dbName, signal) =>
        readIndexedDBEpochMetadata(dbName, { indexedDB: idb.factory, signal }),
      openStorage: (_impl, dbName, opts) =>
        IndexedDBStorage.open(dbName, { ...opts, indexedDB: idb.factory, locks: locksB }),
    });
    const clientB = multiTabClient(peerB);
    try {
      expect(await clientB.client.asyncCall("readFile", [rawA])).toEqual(new Uint8Array([10, 20]));
      await clientB.client.asyncCall("writeFile", [rawB], new Uint8Array([30, 40]));
      await peerB.flush();

      // Simulate host A crashing while leaving storage lock stale so peer B must perform verified steal takeover!
      const storageLock = storageLockNameFor("indexeddb", name);
      hub.killOwner("tab-a");
      broker.crashClient("tab-a", new Set([storageLock]));

      // Peer B recovers on completed v2/chunks-v3, steals the stale storage lock with verified epoch, and serves writes.
      await clientB.client.asyncCall("writeFile", [rawC], new Uint8Array([50, 60]));
      expect(await clientB.client.asyncCall("readFile", [rawA])).toEqual(new Uint8Array([10, 20]));
      expect(await clientB.client.asyncCall("readFile", [rawB])).toEqual(new Uint8Array([30, 40]));
      expect(await clientB.client.asyncCall("readFile", [rawC])).toEqual(new Uint8Array([50, 60]));
      expect(idb.dbs.get(name)?.version).toBe(2);
    } finally {
      await clientB.dispose();
      broker.crashClient("tab-a");
      clientA.client.dispose();
      await hostA.close().catch(() => {});
    }
  });
});

async function countOversizedJsonParses(
  minLength: number,
  run: () => Promise<void>,
): Promise<number> {
  const nativeParse = JSON.parse;
  let count = 0;
  JSON.parse = function (text: string, reviver?: Parameters<typeof JSON.parse>[1]) {
    if (typeof text === "string" && text.length >= minLength) count++;
    return nativeParse.call(this, text, reviver);
  };
  try {
    await run();
    return count;
  } finally {
    JSON.parse = nativeParse;
  }
}

describe("K10 review follow-up: missing-probe v1 writer race, 8 KiB slot, and pre-decode bounds", () => {
  test("missing-probe -> legacy v1 writer race acquires exclusive maintenance and rechecks without firing versionchange", async () => {
    const idb = createBehavioralIDB();
    const broker = new TestLockBroker();
    const name = "race-missing-probe-v1";
    const locksV1 = broker.forClient("legacy-v1");
    const locksV2 = broker.forClient("v2-opener");
    const maintenanceName = maintenanceLockNameFor(name);
    let injected = false;
    let versionChanges = 0;
    let v1Lease: Awaited<ReturnType<typeof maintenanceLock>> | undefined;
    let v1Conn: IDBDatabase | undefined;
    const v1Active = Promise.withResolvers<void>();

    const racingLocks: LockManagerLike = {
      query: () => locksV2.query(),
      async request(lockName, optionsOrCallback, maybeCallback) {
        const opts = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
        if (lockName === maintenanceName && opts.mode === "exclusive" && !injected) {
          injected = true;
          v1Lease = await maintenanceLock(locksV1, name, "shared");
          await seedLegacyIdb(idb, name, "chunks-v2");
          v1Conn = await new Promise<IDBDatabase>((resolve, reject) => {
            const req = idb.factory.open(name, 1);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          v1Conn.onversionchange = () => {
            versionChanges++;
          };
          v1Active.resolve();
        }
        if (typeof optionsOrCallback === "function") {
          return locksV2.request(lockName, optionsOrCallback);
        }
        return locksV2.request(lockName, optionsOrCallback, maybeCallback!);
      },
    };

    const waiting = IndexedDBStorage.open(name, {
      indexedDB: idb.factory,
      locks: racingLocks,
      whenBusy: "wait",
    });
    await v1Active.promise;

    // Concurrent ifAvailable refuses cleanly without sending versionchange to live v1 writer.
    await expect(
      IndexedDBStorage.open(name, {
        indexedDB: idb.factory,
        locks: broker.forClient("if-avail"),
        whenBusy: "ifAvailable",
      }),
    ).rejects.toThrow(IndexedDBStorageBusyError);
    expect(versionChanges).toBe(0);

    // Once the legacy v1 writer exits, v2 opener rechecks, migrates cleanly, and preserves data.
    v1Conn?.close();
    if (v1Lease && v1Lease !== "busy") await v1Lease.release();
    const migrated = await waiting;
    try {
      const loaded = await migrated.load();
      const root = loaded?.nodes.find((node) => node.ino === 1);
      expect(root?.children?.some(([entry]) => entry === projectLegacyPath("lone\ud800"))).toBe(
        true,
      );
      expect(idb.dbs.get(name)?.version).toBe(2);
      expect(versionChanges).toBe(0);
    } finally {
      await migrated.close();
    }
  });

  test("preserves 4078+4078 ASCII, 1363+1363 3-byte Unicode, and 4078+4078 migrated moves inside the 8 KiB slot", async () => {
    expect(workspacePublication.limits.argumentBytes).toBe(8192);
    const backend = new MemoryBackend();
    const service = new FilesystemService(backend);
    const pair = createFilesystemConnection(undefined, workspacePublication);
    service.connect(pair.server);
    const client = new FilesystemClient(pair.client);
    try {
      const cases = [
        {
          label: "4078+4078 ASCII",
          from: `/${"a".repeat(4077)}`,
          to: `/${"b".repeat(4077)}`,
        },
        {
          label: "1363+1363 3-byte Unicode (4089+4089 UTF-8 bytes)",
          from: `/${"中".repeat(1362)}`,
          to: `/${"日".repeat(1362)}`,
        },
        {
          label: "4078+4078 migrated raw bytes",
          from: `/${decodePathBytes(new Uint8Array(4077).fill(0x80))}`,
          to: `/${decodePathBytes(new Uint8Array(4077).fill(0x81))}`,
        },
      ];
      for (const item of cases) {
        const parsed = workspaceRequest(
          { operation: "move", args: [item.from, item.to], input: new Uint8Array() },
          PAGE,
          workspacePublication.limits.argumentBytes,
        );
        expect(parsed.operation).toBe("move");
        await client.asyncCall("writeFile", [item.from], new TextEncoder().encode(item.label));
        await client.asyncCall("move", [item.from, item.to]);
        expect(new TextDecoder().decode(await client.asyncCall("readFile", [item.to]))).toBe(
          item.label,
        );
        await client.asyncCall("remove", [item.to]);
      }

      // Just-over-8-KiB move must still fail with E2BIG (errno 6) without growing the SAB.
      const tooLongFrom = `/${"x".repeat(4093)}`;
      const tooLongTo = `/${"y".repeat(4093)}`;
      let requestErr: unknown;
      try {
        workspaceRequest(
          { operation: "move", args: [tooLongFrom, tooLongTo], input: new Uint8Array() },
          PAGE,
          workspacePublication.limits.argumentBytes,
        );
      } catch (error) {
        requestErr = error;
      }
      expect(requestErr).toBeInstanceOf(FilesystemError);
      expect((requestErr as FilesystemError).errno).toBe(6);

      // Compact binary encodeIntent preserves exact idempotent duplicate and conflict checks.
      const domain = new PublicationDomain(createPublicationBuffers(workspacePublication.limits));
      const session = domain.openSession();
      const id = domain.next(session);
      const intent = {
        kind: "rename" as const,
        from: {
          parent: 1,
          node: 2,
          name: decodePathBytes(new Uint8Array([0x80, 0x81])),
          trailingSlash: false,
          terminalDot: false,
        },
        to: {
          parent: 1,
          node: undefined,
          name: decodePathBytes(new Uint8Array([0x82, 0x83])),
          trailingSlash: false,
          terminalDot: false,
        },
      };
      const admitted = domain.admit(session, id, intent, new Uint8Array());
      expect(admitted.kind).toBe("admitted");
      if (admitted.kind !== "admitted") throw new Error("expected admitted");
      const prepared = domain.prepare(admitted.admission, { kind: "number", value: 0 }, []);
      domain.commit(prepared);
      expect(domain.admit(session, id, intent, new Uint8Array()).kind).toBe("duplicate");
      const different = { ...intent, to: { ...intent.to, trailingSlash: true } };
      expect(() => domain.admit(session, id, different, new Uint8Array())).toThrow(FilesystemError);
    } finally {
      client.dispose();
      service.dispose();
    }
  });

  test("enforces format-aware pre-decode recovery metadata bounds for OPFS, IndexedDB, and staged namespaces", async () => {
    const idbStore = (entries: [IDBValidKey, unknown][]) =>
      new Map(entries.map(([key, value]) => [keyToken(key), { key, value }]));

    // 1. OPFS: oversized legacy file rejected BEFORE file.text() / JSON.parse(); valid >8 MiB v2 recovers.
    const root = new MemoryOpfsDir("root");
    const ws = await root.getDirectoryHandle(
      `bun-wasm-${opfsEncoded(JSON.stringify("opfs-bounds"))}`,
      {
        create: true,
      },
    );
    const meta = await ws.getDirectoryHandle("metadata", { create: true });
    await ws.getDirectoryHandle("data", { create: true });
    meta.entriesMap.set(
      `format-${LEGACY_OPFS_FORMAT}`,
      new MemoryOpfsFile(`format-${LEGACY_OPFS_FORMAT}`),
    );
    const oversizedOpfs = new Uint8Array(LEGACY_NAMESPACE_METADATA_POLICY.recoveryFileBytes + 32);
    oversizedOpfs.fill(0x20);
    meta.entriesMap.set(
      "snapshot-1-big.json",
      new MemoryOpfsFile("snapshot-1-big.json", oversizedOpfs),
    );

    const opfsParses = await countOversizedJsonParses(1_000_000, async () => {
      const storage = await OpfsStorage.open("opfs-bounds", {
        root: root as unknown as FileSystemDirectoryHandle,
        locks: new TestLockBroker().forClient("opfs"),
      });
      try {
        await expect(storage.load()).rejects.toThrow(/INVALID_VFS_FORMAT|corrupt|incompatible/i);
      } finally {
        await storage.close();
      }
    });
    expect(opfsParses).toBe(0);

    // Replace with format-v2 and a valid >8 MiB (<= 24 MiB) migrated snapshot -> recovers cleanly!
    meta.entriesMap.delete("snapshot-1-big.json");
    meta.entriesMap.delete(`format-${LEGACY_OPFS_FORMAT}`);
    meta.entriesMap.set(`format-${OPFS_FORMAT}`, new MemoryOpfsFile(`format-${OPFS_FORMAT}`));
    const longTarget = projectLegacyPath("\ud800".repeat(250));
    const opfsChildren: [string, number][] = [];
    const opfsNodes: PersistedIndex["nodes"] = [];
    for (let i = 0; i < 4500; i++) {
      const ino = i + 2;
      opfsChildren.push([`k-${i}`, ino]);
      opfsNodes.push({
        ino,
        kind: "symlink",
        size: longTarget.length,
        ...storedTimes(20),
        target: longTarget,
      });
    }
    opfsNodes.unshift({ ino: 1, kind: "dir", size: 0, ...storedTimes(10), children: opfsChildren });
    const validBigEncoded = await encodeSnapshot({
      version: 1,
      generation: 2,
      root: 1,
      nodes: opfsNodes,
    });
    expect(validBigEncoded.json.length * 2).toBeGreaterThan(
      LEGACY_NAMESPACE_METADATA_POLICY.recoveryRecordBytes,
    );
    expect(validBigEncoded.json.length * 2).toBeLessThan(
      RAW_BYTES_NAMESPACE_METADATA_POLICY.recoveryRecordBytes,
    );
    meta.entriesMap.set(
      "snapshot-2-v2.json",
      new MemoryOpfsFile("snapshot-2-v2.json", JSON.stringify(validBigEncoded)),
    );
    const opfsRecovered = await OpfsStorage.open("opfs-bounds", {
      root: root as unknown as FileSystemDirectoryHandle,
      locks: new TestLockBroker().forClient("opfs-ok"),
    });
    try {
      const loaded = await opfsRecovered.load();
      expect(loaded?.generation).toBe(2);
      expect(loaded?.nodes.length).toBe(4501);
    } finally {
      await opfsRecovered.close();
    }

    // 2. IndexedDB ordinary: oversized legacy base (> 8 MiB) & cumulative journals (> 32 MiB) reject pre-decode.
    const idb = createBehavioralIDB();
    const broker = new TestLockBroker();
    const legacyBaseChars = LEGACY_NAMESPACE_METADATA_POLICY.recoveryRecordBytes / 2 + 16;
    idb.dbs.set("idb-legacy-big", {
      version: 1,
      stores: new Map([
        [
          "metadata",
          idbStore([
            ["format", LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT],
            ["epoch", 1],
            ["active", 1],
            [0, { json: "z".repeat(legacyBaseChars), checksum: "0".repeat(64) }],
          ]),
        ],
        ["journal", idbStore([])],
        ["data", idbStore([])],
      ]),
      connections: new Set(),
      pendingUpgrades: [],
    });
    const idbLegacyParses = await countOversizedJsonParses(legacyBaseChars, async () => {
      await expect(
        IndexedDBStorage.open("idb-legacy-big", {
          indexedDB: idb.factory,
          locks: broker.forClient("idb-leg"),
        }),
      ).rejects.toThrow(/corrupt|INVALID_VFS_FORMAT/i);
    });
    expect(idbLegacyParses).toBe(0);

    // Cumulative legacy journals (> 32 MiB) reject BEFORE decoding ANY journal record!
    const perJournalChars = 3 * 1024 * 1024; // 6 MiB UTF-16 each (< 8 MiB single limit)
    const journalChunk = "j".repeat(perJournalChars);
    idb.dbs.set("idb-legacy-journal-flood", {
      version: 1,
      stores: new Map([
        [
          "metadata",
          idbStore([
            ["format", LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT],
            ["epoch", 1],
            ["active", 6],
          ]),
        ],
        [
          "journal",
          idbStore([
            [1, { json: journalChunk, checksum: "0".repeat(64) }],
            [2, { json: journalChunk, checksum: "0".repeat(64) }],
            [3, { json: journalChunk, checksum: "0".repeat(64) }],
            [4, { json: journalChunk, checksum: "0".repeat(64) }],
            [5, { json: journalChunk, checksum: "0".repeat(64) }],
            [6, { json: journalChunk, checksum: "0".repeat(64) }],
          ]),
        ],
        ["data", idbStore([])],
      ]),
      connections: new Set(),
      pendingUpgrades: [],
    });
    const journalFloodParses = await countOversizedJsonParses(perJournalChars, async () => {
      await expect(
        IndexedDBStorage.open("idb-legacy-journal-flood", {
          indexedDB: idb.factory,
          locks: broker.forClient("idb-jflood"),
        }),
      ).rejects.toThrow(/journal metadata exceeds recovery bound|INVALID_VFS_FORMAT/i);
    });
    expect(journalFloodParses).toBe(0);

    // Current-format IndexedDB base (> 8 MiB, <= 24 MiB) recovers cleanly!
    idb.dbs.set("idb-v2-big-ok", {
      version: 2,
      stores: new Map([
        [
          "metadata",
          idbStore([
            ["format", INDEXEDDB_FORMAT],
            ["epoch", 1],
            ["active", 2],
            [0, validBigEncoded],
          ]),
        ],
        ["journal", idbStore([])],
        ["data", idbStore([])],
      ]),
      connections: new Set(),
      pendingUpgrades: [],
    });
    const idbOk = await IndexedDBStorage.open("idb-v2-big-ok", {
      indexedDB: idb.factory,
      locks: broker.forClient("idb-v2-ok"),
    });
    try {
      expect((await idbOk.load())?.nodes.length).toBe(4501);
    } finally {
      await idbOk.close();
    }

    // 3. Staged namespace: legacy (> 1 MiB) and current (> 3 MiB) reject BEFORE JSON.parse,
    // while valid migrated current staged namespace (> 1 MiB, <= 3 MiB) recovers cleanly!
    const stagedLegacyChars = LEGACY_STAGING_METADATA_BYTES / 2 + 16;
    const legacyCommit = await encodeCommit(initialEnvelope(1), LEGACY_NAMESPACE_METADATA_POLICY);
    idb.dbs.set("staged-legacy-big", {
      version: 1,
      stores: new Map([
        [
          "metadata",
          idbStore([
            ["format", LEGACY_STAGED_FORMAT],
            ["epoch", 1],
            ["active", 1],
            ["commit", legacyCommit],
            [0, { json: "s".repeat(stagedLegacyChars), checksum: "0".repeat(64) }],
          ]),
        ],
        ["journal", idbStore([])],
        ["data", idbStore([])],
      ]),
      connections: new Set(),
      pendingUpgrades: [],
    });
    const stagedLegacyParses = await countOversizedJsonParses(stagedLegacyChars, async () => {
      await expect(
        IndexedDBStorage.openCommitted("staged-legacy-big", {
          indexedDB: idb.factory,
          locks: broker.forClient("staged-leg"),
        }),
      ).rejects.toThrow(/commit|INVALID_VFS_FORMAT/i);
    });
    expect(stagedLegacyParses).toBe(0);

    // Valid migrated current staged DB crossing 1 MiB (e.g. ~1.5 MiB <= 3 MiB) recovers cleanly!
    const stagedChildren: [string, number][] = [];
    const stagedNodes: PersistedIndex["nodes"] = [];
    for (let i = 0; i < 750; i++) {
      const ino = i + 2;
      stagedChildren.push([`m-${i}`, ino]);
      stagedNodes.push({
        ino,
        kind: "symlink",
        size: longTarget.length,
        ...storedTimes(20),
        target: longTarget,
      });
    }
    stagedNodes.unshift({
      ino: 1,
      kind: "dir",
      size: 0,
      ...storedTimes(10),
      children: stagedChildren,
    });
    const stagedBigSnap = await encodeSnapshot({
      version: 1,
      generation: 1,
      root: 1,
      nodes: stagedNodes,
    });
    expect(stagedBigSnap.json.length * 2).toBeGreaterThan(LEGACY_STAGING_METADATA_BYTES);
    expect(stagedBigSnap.json.length * 2).toBeLessThan(
      RAW_BYTES_NAMESPACE_METADATA_POLICY.stagingMetadataBytes,
    );
    const baseEnv = initialEnvelope(1);
    const stagedEnv = {
      ...baseEnv,
      head: {
        ...baseEnv.head,
        sequence: 1n as typeof baseEnv.head.sequence,
        generation: 1,
        root: 1,
      },
      previous: baseEnv.previous,
    };
    const stagedCommit = await encodeCommit(stagedEnv, RAW_BYTES_NAMESPACE_METADATA_POLICY);
    idb.dbs.set("staged-v2-big-ok", {
      version: 2,
      stores: new Map([
        [
          "metadata",
          idbStore([
            ["format", STAGED_FORMAT],
            ["epoch", 1],
            ["active", 1],
            ["commit", stagedCommit],
            [0, stagedBigSnap],
          ]),
        ],
        ["journal", idbStore([])],
        ["data", idbStore([])],
      ]),
      connections: new Set(),
      pendingUpgrades: [],
    });
    const stagedOk = await IndexedDBStorage.openCommitted("staged-v2-big-ok", {
      indexedDB: idb.factory,
      locks: broker.forClient("staged-ok"),
    });
    try {
      const recovery = await stagedOk.recoverCommitted();
      expect(recovery.index?.nodes.length).toBe(751);
    } finally {
      await stagedOk.close();
    }

    // Current staged DB exceeding 3 MiB rejects BEFORE JSON.parse!
    const stagedV2TooBigChars = RAW_BYTES_NAMESPACE_METADATA_POLICY.stagingMetadataBytes / 2 + 16;
    idb.dbs.set("staged-v2-too-big", {
      version: 2,
      stores: new Map([
        [
          "metadata",
          idbStore([
            ["format", STAGED_FORMAT],
            ["epoch", 1],
            ["active", 1],
            ["commit", stagedCommit],
            [0, { json: "t".repeat(stagedV2TooBigChars), checksum: "0".repeat(64) }],
          ]),
        ],
        ["journal", idbStore([])],
        ["data", idbStore([])],
      ]),
      connections: new Set(),
      pendingUpgrades: [],
    });
    const stagedV2Parses = await countOversizedJsonParses(stagedV2TooBigChars, async () => {
      await expect(
        IndexedDBStorage.openCommitted("staged-v2-too-big", {
          indexedDB: idb.factory,
          locks: broker.forClient("staged-big"),
        }),
      ).rejects.toThrow(/commit|INVALID_VFS_FORMAT/i);
    });
    expect(stagedV2Parses).toBe(0);
  });

  test("sustained ordinary and staged IndexedDB checkpoints rotate by bytes and reopen at latest generation", async () => {
    const idb = createBehavioralIDB();
    const broker = new TestLockBroker();

    const longTarget = projectLegacyPath("\ud800".repeat(300));
    const makeBatch = (generation: number, count: number): PersistenceBatch => {
      const children: [string, number][] = [];
      const upserts: PersistedIndex["nodes"] = [];
      for (let i = 0; i < count; i++) {
        const ino = i + 2;
        children.push([`f-${ino}`, ino]);
        upserts.push({
          ino,
          kind: "symlink",
          size: longTarget.length,
          ...storedTimes(generation + 10),
          target: longTarget,
        });
      }
      upserts.unshift({
        ino: 1,
        kind: "dir",
        size: 0,
        ...storedTimes(generation + 10),
        children,
      });
      return { generation, root: 1, upserts, removes: [], data: new Map() };
    };

    // 1. Sustained ordinary IndexedDB checkpoints with compactEvery=128 rotate by bytes (> 24 MiB
    // window) and reopen at the exact latest generation.
    const sustained = await IndexedDBStorage.open("idb-sustained-ordinary", {
      indexedDB: idb.factory,
      locks: broker.forClient("sust-ord"),
      compactEvery: 128,
    });
    try {
      for (let gen = 1; gen <= 14; gen++) {
        await sustained.persist(makeBatch(gen, 750));
      }
      await sustained.flush();
    } finally {
      await sustained.close();
    }
    const reopenedOrd = await IndexedDBStorage.open("idb-sustained-ordinary", {
      indexedDB: idb.factory,
      locks: broker.forClient("sust-ord-reopen"),
      compactEvery: 128,
    });
    try {
      const loaded = await reopenedOrd.load();
      expect(loaded?.generation).toBe(14);
      expect(loaded?.nodes.length).toBe(751);
    } finally {
      await reopenedOrd.close();
    }

    // 2. Sustained staged IndexedDB checkpoints with compactEvery=128 rotate by bytes (> 9 MiB
    // staged window, > 15 MiB cumulative) and reopen at the exact latest committed head.
    const stagedName = "idb-sustained-staged";
    const stagedStorage = await IndexedDBStorage.openCommitted(stagedName, {
      indexedDB: idb.factory,
      locks: broker.forClient("sust-staged"),
      compactEvery: 128,
    });
    try {
      const driver = await StagedCommitDriver.open(stagedStorage);
      for (let seq = 1; seq <= 14; seq++) {
        const batch = makeBatch(seq, 400);
        const outcome = await driver.submit({
          key: operationKey(1n, BigInt(seq)),
          request: { digest: seq.toString(16).padStart(64, "0"), length: 0 },
          charge: {
            inputBytes: 0,
            payloadBytes: 0,
            metadataBytes: measurePersistedBatchWireBytes(batch) + 4096,
            publicationBytes: 0,
          },
          async prepare() {
            return {
              batch,
              cut: { history: "h-sustained", generation: seq },
              result: { kind: "value", value: seq },
              retained: [],
              orphans: [],
              publish() {},
              release() {},
            };
          },
        });
        expect(outcome.kind).toBe("committed");
      }
    } finally {
      await stagedStorage.close();
    }
    const reopenedStaged = await IndexedDBStorage.openCommitted(stagedName, {
      indexedDB: idb.factory,
      locks: broker.forClient("sust-staged-reopen"),
      compactEvery: 128,
    });
    try {
      const recovery = await reopenedStaged.recoverCommitted();
      expect(recovery.index?.generation).toBe(14);
      expect(recovery.envelope.head.generation).toBe(14);
    } finally {
      await reopenedStaged.close();
    }
  }, 30_000);

  test("writers refuse over-bound snapshots before touching disk and fallback recovers past oversized newest records", async () => {
    const idb = createBehavioralIDB();
    const broker = new TestLockBroker();

    // 3. Writer refuses over-bound complete snapshot BEFORE touching durable state (IndexedDB + OPFS),
    // leaving prior acknowledged generation intact and recoverable.
    const hugeTarget = projectLegacyPath("\ud800".repeat(1200)); // ~3600 raw bytes -> ~4800 base64url chars (~9.6 KiB UTF-16)
    const makeHugeBatch = (generation: number, count: number): PersistenceBatch => {
      const children: [string, number][] = [];
      const upserts: PersistedIndex["nodes"] = [];
      for (let i = 0; i < count; i++) {
        const ino = i + 2;
        children.push([`h-${ino}`, ino]);
        upserts.push({
          ino,
          kind: "symlink",
          size: hugeTarget.length,
          ...storedTimes(generation + 20),
          target: hugeTarget,
        });
      }
      upserts.unshift({
        ino: 1,
        kind: "dir",
        size: 0,
        ...storedTimes(generation + 20),
        children,
      });
      return { generation, root: 1, upserts, removes: [], data: new Map() };
    };

    const idbCap = await IndexedDBStorage.open("idb-writer-cap", {
      indexedDB: idb.factory,
      locks: broker.forClient("idb-cap"),
      compactEvery: 128,
    });
    try {
      await idbCap.persist(makeHugeBatch(1, 200)); // ~2 MiB -> admitted
      await idbCap.flush();
      let err: unknown;
      try {
        // ~27 MiB > 24 MiB recoveryRecordBytes -> MUST reject BEFORE transaction!
        await idbCap.persist(makeHugeBatch(2, 2700));
      } catch (error) {
        err = error;
      }
      expect((err as { code?: unknown })?.code).toBe("ENOSPC");
    } finally {
      await idbCap.close();
    }
    const idbCapReopen = await IndexedDBStorage.open("idb-writer-cap", {
      indexedDB: idb.factory,
      locks: broker.forClient("idb-cap-reopen"),
    });
    try {
      expect((await idbCapReopen.load())?.generation).toBe(1);
    } finally {
      await idbCapReopen.close();
    }

    const opfsRoot = new MemoryOpfsDir("root");
    const opfsCap = await OpfsStorage.open("opfs-writer-cap", {
      root: opfsRoot as unknown as FileSystemDirectoryHandle,
      locks: broker.forClient("opfs-cap"),
    });
    try {
      await opfsCap.persist(makeHugeBatch(1, 200));
      await opfsCap.flush();
      let err: unknown;
      try {
        await opfsCap.persist(makeHugeBatch(2, 2700));
      } catch (error) {
        err = error;
      }
      expect((err as { code?: unknown })?.code).toBe("ENOSPC");
    } finally {
      await opfsCap.close();
    }
    const opfsCapReopen = await OpfsStorage.open("opfs-writer-cap", {
      root: opfsRoot as unknown as FileSystemDirectoryHandle,
      locks: broker.forClient("opfs-cap-reopen"),
    });
    try {
      expect((await opfsCapReopen.load())?.generation).toBe(1);
    } finally {
      await opfsCapReopen.close();
    }

    // 4. Previous recoverable fallback generation survives an oversized corrupt newest journal/snapshot!
    const idbDb = idb.dbs.get("idb-writer-cap")!;
    const oversizedChars = RAW_BYTES_NAMESPACE_METADATA_POLICY.recoveryRecordBytes / 2 + 128;
    idbDb.stores.get("journal")!.set(keyToken(2), {
      key: 2,
      value: { json: "x".repeat(oversizedChars), checksum: "0".repeat(64) },
    });
    const idbFallbackParses = await countOversizedJsonParses(oversizedChars, async () => {
      const recovered = await IndexedDBStorage.open("idb-writer-cap", {
        indexedDB: idb.factory,
        locks: broker.forClient("idb-fallback"),
      });
      try {
        expect((await recovered.load())?.generation).toBe(1);
      } finally {
        await recovered.close();
      }
    });
    expect(idbFallbackParses).toBe(0);

    const opfsWs = await opfsRoot.getDirectoryHandle(
      `bun-wasm-${opfsEncoded(JSON.stringify("opfs-writer-cap"))}`,
    );
    const opfsMeta = await opfsWs.getDirectoryHandle("metadata");
    const oversizedOpfsBytes = new Uint8Array(
      RAW_BYTES_NAMESPACE_METADATA_POLICY.recoveryFileBytes + 64,
    );
    oversizedOpfsBytes.fill(0x20);
    opfsMeta.entriesMap.set(
      "snapshot-99-oversized.json",
      new MemoryOpfsFile("snapshot-99-oversized.json", oversizedOpfsBytes),
    );
    const opfsFallbackParses = await countOversizedJsonParses(1_000_000, async () => {
      const recovered = await OpfsStorage.open("opfs-writer-cap", {
        root: opfsRoot as unknown as FileSystemDirectoryHandle,
        locks: broker.forClient("opfs-fallback"),
      });
      try {
        expect((await recovered.load())?.generation).toBe(1);
      } finally {
        await recovered.close();
      }
    });
    expect(opfsFallbackParses).toBe(0);
  });

  test("already-valid count-rotated legacy IndexedDB store migrates cleanly within exact v2 bounds", async () => {
    const idb = createBehavioralIDB();
    const broker = new TestLockBroker();

    // 5. Already-valid count-rotated legacy IndexedDB store (2 windows totaling > 32 MiB, with valid
    // newest legacy base + bounded active tail) migrates cleanly to v2 within exact v2 bounds!
    const idbStore = (entries: [IDBValidKey, unknown][]) =>
      new Map(entries.map(([key, value]) => [keyToken(key), { key, value }]));
    const legacyBase1 = await encodeRecord({
      version: 1,
      generation: 1,
      root: 1,
      nodes: [{ ino: 1, kind: "dir", size: 0, ...storedTimes(1), children: [] }],
    });
    const legacyBase10 = await encodeRecord({
      version: 1,
      generation: 10,
      root: 1,
      nodes: [
        { ino: 1, kind: "dir", size: 0, ...storedTimes(10), children: [["leg\ud800", 2]] },
        { ino: 2, kind: "file", size: 0, ...storedTimes(10) },
      ],
    });
    const legacyTail11 = await encodeRecord({
      version: 1,
      previous: 10,
      generation: 11,
      root: 1,
      upserts: [
        {
          ino: 1,
          kind: "dir",
          size: 0,
          ...storedTimes(11),
          children: [
            ["leg\ud800", 2],
            ["tail", 3],
          ],
        },
        { ino: 3, kind: "file", size: 0, ...storedTimes(11) },
      ],
      removes: [],
    });
    // Window 1 old journals (gen 2..9) totaling > 32 MiB (8 x 4.5 MiB = 36 MiB) + active tail gen 11.
    const oldWinPadding = "a".repeat(2_250_000);
    const legacyJournalEntries: [IDBValidKey, unknown][] = [];
    for (let g = 2; g <= 9; g++) {
      legacyJournalEntries.push([g, { json: oldWinPadding, checksum: "0".repeat(64) }]);
    }
    legacyJournalEntries.push([11, legacyTail11]);
    idb.dbs.set("idb-legacy-count-rotated", {
      version: 1,
      stores: new Map([
        [
          "metadata",
          idbStore([
            ["format", LEGACY_INDEXEDDB_CHUNKS_V2_FORMAT],
            ["epoch", 2],
            ["active", 11],
            [0, legacyBase1],
            [1, legacyBase10],
          ]),
        ],
        ["journal", idbStore(legacyJournalEntries)],
        ["data", idbStore([])],
      ]),
      connections: new Set(),
      pendingUpgrades: [],
    });
    const migratedLegacy = await IndexedDBStorage.open("idb-legacy-count-rotated", {
      indexedDB: idb.factory,
      locks: broker.forClient("legacy-cr"),
    });
    try {
      const loaded = await migratedLegacy.load();
      expect(loaded?.generation).toBe(11);
      const root = loaded?.nodes.find((n) => n.ino === 1);
      expect(root?.children?.some(([n]) => n === projectLegacyPath("leg\ud800"))).toBe(true);
      expect(root?.children?.some(([n]) => n === "tail")).toBe(true);
    } finally {
      await migratedLegacy.close();
    }
  });
});
