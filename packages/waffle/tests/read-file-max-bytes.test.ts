import { afterEach, describe, expect, test } from "bun:test";
import { createRuntime, FileSizeLimitError, type Runtime } from "../index.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import {
  FilesystemClient,
  FilesystemService,
  PersistentBackend,
  createFilesystemConnection,
} from "../fs/index.js";
import type {
  PersistedIndex,
  PersistedNode,
  PersistenceBatch,
  StorageBackend,
} from "../fs/storage.js";

let activeRuntime: Runtime | undefined;

afterEach(async () => {
  await activeRuntime?.dispose();
  activeRuntime = undefined;
});

function createMemoryRuntime(): Runtime {
  activeRuntime = createRuntime({
    workers: { fs: new URL("../browser/fs-worker.ts", import.meta.url) },
    filesystem: { mode: "memory" },
  });
  return activeRuntime;
}

class CountingStorage implements StorageBackend {
  private readonly nodes = new Map<number, PersistedNode>();
  private root = 1;
  private generation = 0;
  readonly payloads = new Map<string, Uint8Array>();
  readonly readKeys: string[] = [];
  private readonly workspace = crypto.randomUUID();
  private nextEra = 1n;

  async load(): Promise<PersistedIndex | undefined> {
    if (!this.nodes.size) return undefined;
    return {
      version: 1,
      generation: this.generation,
      root: this.root,
      nodes: Array.from(this.nodes.values(), (node) => structuredClone(node)),
    };
  }

  async read(key: string): Promise<Uint8Array> {
    this.readKeys.push(key);
    const bytes = this.payloads.get(key);
    if (!bytes) throw new Error(`missing payload ${key}`);
    return bytes.slice();
  }

  async readRange(
    key: string,
    range: { offset: number; length: number; signal?: AbortSignal },
  ): Promise<Uint8Array> {
    const bytes = await this.read(key);
    return bytes.slice(range.offset, range.offset + range.length);
  }

  retainPayload(key: string, expectedSize: number) {
    this.checkPayload(key, expectedSize);
    return {
      readRange: (range: { offset: number; length: number; signal?: AbortSignal }) =>
        this.readRange(key, range),
      release() {},
    };
  }

  checkPayload(key: string, expectedSize: number): void {
    const bytes = this.payloads.get(key);
    if (!bytes || bytes.byteLength !== expectedSize) throw new Error(`payload mismatch for ${key}`);
  }

  async persist(batch: PersistenceBatch): Promise<void> {
    this.generation = batch.generation;
    this.root = batch.root;
    for (const ino of batch.removes) this.nodes.delete(ino);
    for (const node of batch.upserts) this.nodes.set(node.ino, structuredClone(node));
    for (const [key, bytes] of batch.data) this.payloads.set(key, bytes.slice());
  }

  async flush(): Promise<void> {}

  async reserveIdentity() {
    return { workspace: this.workspace, era: this.nextEra++ };
  }

  async close(): Promise<void> {}
}

describe("S17: bounded readFile({ maxBytes })", () => {
  test("memory runtime enforces exact maxBytes boundary, missing/dir/empty cases, and option validation", async () => {
    const runtime = createMemoryRuntime();
    await runtime.filesystem.mkdirp("/dir");
    await runtime.filesystem.writeFile("/empty", new Uint8Array(0));
    await runtime.filesystem.writeFile("/exact", new Uint8Array([1, 2, 3, 4]));

    expect(await runtime.filesystem.readFile("/missing", { maxBytes: 4 })).toBeUndefined();
    expect(await runtime.filesystem.readFile("/dir", { maxBytes: 4 })).toBeUndefined();
    expect(await runtime.filesystem.readFile("/empty", { maxBytes: 0 })).toEqual(new Uint8Array(0));
    expect(await runtime.filesystem.readFile("/exact", { maxBytes: 4 })).toEqual(
      new Uint8Array([1, 2, 3, 4]),
    );

    const err = await runtime.filesystem
      .readFile("/exact", { maxBytes: 3 })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FileSizeLimitError);
    expect(err).toMatchObject({ code: "EFBIG", errno: 22, path: "/exact", maxBytes: 3 });

    const zeroErr = await runtime.filesystem
      .readFile("/exact", { maxBytes: 0 })
      .catch((error: unknown) => error);
    expect(zeroErr).toBeInstanceOf(FileSizeLimitError);

    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(runtime.filesystem.readFile("/exact", { maxBytes: bad })).rejects.toBeInstanceOf(
        RangeError,
      );
    }
  });

  test("persistent backend rejects oversized cold files before storage hydration and catches post-hydration growth", async () => {
    const storage = new CountingStorage();
    const seed = await PersistentBackend.open(storage, { intervalMs: 0 });
    const seedService = new FilesystemService(seed);
    const seedConn = createFilesystemConnection();
    seedService.connect(seedConn.server);
    const seedClient = new FilesystemClient(seedConn.client);
    try {
      await seedClient.asyncCall("writeFile", ["/small", false, false], new Uint8Array([1, 2, 3]));
      await seedClient.asyncCall(
        "writeFile",
        ["/big", false, false],
        new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      );
      await seedClient.asyncCall("flush", []);
    } finally {
      seedClient.dispose();
      seedService.dispose();
      await seed.close();
    }

    storage.readKeys.length = 0;
    const reopened = await PersistentBackend.open(storage, { intervalMs: 0 });
    const service = new FilesystemService(reopened);
    const pair = createFilesystemConnection();
    service.connect(pair.server);
    const client = new FilesystemClient(pair.client);
    const facadeRead = (path: string, maxBytes?: number) =>
      SharedFilesystem.prototype.readFile.call(
        {
          drain: () => Promise.resolve(),
          request: (operation: string, args: unknown[]) => client.asyncCall(operation, args),
        } as unknown as SharedFilesystem,
        path,
        maxBytes === undefined ? undefined : { maxBytes },
      );
    try {
      // Cold oversized file fails with FileSizeLimitError without hydrating from storage.
      const coldError = await facadeRead("/big", 4).catch((e: unknown) => e);
      expect(coldError).toBeInstanceOf(FileSizeLimitError);
      expect(coldError).toMatchObject({ code: "EFBIG", errno: 22, path: "/big", maxBytes: 4 });
      expect(storage.readKeys).toHaveLength(0);

      // In-budget cold file hydrates once and returns exact bytes.
      expect(await facadeRead("/small", 3)).toEqual(new Uint8Array([1, 2, 3]));
      expect(storage.readKeys).toHaveLength(1);

      // Concurrent growth after hydration is caught at final copy under shared.mutate.
      await client.asyncCall("writeFile", ["/grow", false, false], new Uint8Array([1, 2, 3]));
      const originalExecute = reopened.execute.bind(reopened);
      let grewBeforeCopy = false;
      reopened.execute = (operation, args, data, cancelled) => {
        if (!grewBeforeCopy && operation === "readFile" && args[0] === "/grow") {
          grewBeforeCopy = true;
          originalExecute("writeFile", ["/grow", false, false], new Uint8Array([9, 9, 9, 9, 9]));
        }
        return originalExecute(operation, args, data, cancelled);
      };
      const growthError = await facadeRead("/grow", 4).catch((e: unknown) => e);
      expect(growthError).toBeInstanceOf(FileSizeLimitError);
      expect(growthError).toMatchObject({ code: "EFBIG", errno: 22, path: "/grow", maxBytes: 4 });
      expect(grewBeforeCopy).toBe(true);
    } finally {
      client.dispose();
      service.dispose();
      await reopened.close();
    }
  });
});
