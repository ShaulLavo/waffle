import { expect, expectTypeOf, test } from "bun:test";
import { execFileSync } from "node:child_process";
import type {
  FilesystemClient,
  FilesystemClientOptions,
  FilesystemCompletion,
} from "@waffle-os/runtime/fs/client";
import type { FilesystemWatch } from "@waffle-os/runtime/fs/watch";
import type { FilesystemConnection } from "@waffle-os/runtime/fs";
import { FilesystemWatch as SourceBarrelWatch } from "../fs/index.js";
import type { PublicationAdmission } from "../fs/publication.js";
import type { FilesystemRequestBuffer } from "../fs/request-memory.js";
import * as sourceWatch from "../fs/watch.js";

test("source watch entry exposes only the filesystem barrel's watch class", () => {
  expect(Object.keys(sourceWatch)).toEqual(["FilesystemWatch"]);
  expect(sourceWatch.FilesystemWatch).toBe(SourceBarrelWatch);
});

test("filesystem subpaths preserve the exact public constructor parameters", () => {
  expectTypeOf<ConstructorParameters<typeof FilesystemClient>>().toEqualTypeOf<
    [connection: FilesystemConnection, options?: FilesystemClientOptions]
  >();
  expectTypeOf<ConstructorParameters<typeof FilesystemCompletion>>().toEqualTypeOf<
    [
      id: number,
      buffer: FilesystemRequestBuffer,
      client: FilesystemClient,
      publication?: PublicationAdmission,
    ]
  >();
  expectTypeOf<ConstructorParameters<typeof FilesystemWatch>>().toEqualTypeOf<
    [
      client: FilesystemClient,
      id: number,
      signal?: AbortSignal,
      onClose?: (watcher: FilesystemWatch) => void,
    ]
  >();
});

for (const [command, condition] of [
  [process.execPath, "bun"],
  ["node", "node"],
] as const) {
  test(`${condition} filesystem subpaths share the barrel's classes and support direct construction`, () => {
    const script = `
      import assert from "node:assert/strict";
      import * as fs from "@waffle-os/runtime/fs";
      import { FilesystemClient, FilesystemCompletion } from "@waffle-os/runtime/fs/client";
      import * as watchExports from "@waffle-os/runtime/fs/watch";
      const { FilesystemWatch } = watchExports;
      assert.deepEqual(Object.keys(watchExports), ["FilesystemWatch"]);
      assert.equal("detachFilesystemWatch" in fs, false);
      await assert.rejects(import("@waffle-os/runtime/fs/client/watch"));
      assert.equal(FilesystemClient, fs.FilesystemClient);
      assert.equal(FilesystemCompletion, fs.FilesystemCompletion);
      assert.equal(FilesystemWatch, fs.FilesystemWatch);
      const pair = fs.createFilesystemConnection();
      const backend = new fs.MemoryBackend();
      const service = new fs.FilesystemService(backend);
      service.connect(pair.server);
      const client = new FilesystemClient(pair.client);
      try {
        const request = client.submit("preopen", ["/"]);
        let root;
        try {
          assert.ok(request instanceof FilesystemCompletion);
          assert.equal(client.completions.get(request.id), request);
          assert.equal(client.signal.buffer, pair.client.signal);
          root = await request.value();
          const direct = new FilesystemCompletion(request.id, request.buffer, client);
          assert.equal(direct.wait(), root);
        } finally { request.release(); }
        const watch = await client.watch(root);
        assert.ok(watch instanceof FilesystemWatch);
        await watch.close();
        const id = await client.asyncCall("watchOpen", [root, false]);
        const closed = [];
        const direct = new FilesystemWatch(client, id, undefined, (watcher) => closed.push(watcher));
        await direct.close();
        await direct.close();
        assert.deepEqual(closed, [direct]);
        assert.equal(backend.shared.watch.active, false);
      } finally {
        client.dispose();
        await service.shutdown();
      }
    `;
    execFileSync(command, ["--input-type=module", "--eval", script], {
      cwd: new URL("..", import.meta.url),
      stdio: "pipe",
      timeout: 15000,
    });
  });
}
