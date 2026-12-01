import { describe, expect, test } from "bun:test";
import { FilesystemError } from "../core/filesystem.js";
import {
  DurableWriteError,
  WRITE_FILE_DURABLE,
  type DurableWriteOutcome,
} from "../fs/durable-write.js";
import { FilesystemClient, FilesystemService, createFilesystemConnection } from "../fs/index.js";
import { PersistentBackend } from "../fs/persistent.js";
import { encodeIntent, mutationIntent } from "../fs/publication/codec.js";
import { rootedBinding } from "../fs/rooted.js";
import {
  rootedFilesystem,
  RootedFilesystemError,
  type RootedFilesystemErrorCode,
} from "../fs/rooted-api.js";
import {
  InMemoryPersistentStore,
  openVfsBackend,
  VFS_BACKEND_KINDS,
  type VfsBackendKind,
} from "./fixtures/vfs-backends.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function createSymlink(
  request: (op: string, args: unknown[], bytes?: Uint8Array) => Promise<any>,
  rootFd: number,
  relFromSlash: string,
  target: string,
): Promise<void> {
  const resolved = await request("resolve", [rootFd, relFromSlash, false]);
  if (typeof resolved === "number")
    throw new Error(`resolve failed for ${relFromSlash}: ${resolved}`);
  const errno = await request("symlink", [resolved, target]);
  if (errno !== 0) throw new Error(`symlink failed for ${relFromSlash} -> ${target}: ${errno}`);
}

async function expectRootedError(
  action: Promise<unknown>,
  code: RootedFilesystemErrorCode,
): Promise<void> {
  const error = await action.catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(RootedFilesystemError);
  expect((error as RootedFilesystemError).code).toBe(code);
}

describe.each(VFS_BACKEND_KINDS)(
  "RootedFilesystem guards & confined absolute symlinks (%s)",
  (kind: VfsBackendKind) => {
    test("confines absolute symlinks strictly inside bound root across stat, read, write, mkdirp, remove, and move", async () => {
      const env = await openVfsBackend(kind);
      try {
        const request = (op: string, args: unknown[], bytes?: Uint8Array) =>
          env.client.asyncCall(op, args, bytes);
        const slash = await request("preopen", ["/"]);
        await request("mkdirp", ["/root/container"]);
        await request("mkdirp", ["/root/sibling/deep"]);
        await request("writeFile", ["/root/sibling/deep/existing.txt"], encoder.encode("hello"));
        await request("writeFile", ["/outside/secret.txt"], encoder.encode("secret"));
        await request("writeFile", ["/root-other/trap.txt"], encoder.encode("trap"));

        await createSymlink(request, slash, "root/container/alias", "/root/sibling");
        await createSymlink(request, slash, "root/chain", "/root/container/alias");
        await createSymlink(request, slash, "root/self", "/root");
        await createSymlink(request, slash, "root/escape", "/outside");
        await createSymlink(request, slash, "root/escape-missing", "/outside/nonexistent");
        await createSymlink(request, slash, "root/prefix-trap", "/root-other");
        await createSymlink(request, slash, "root/bounce", "/root/../outside");

        const root = rootedFilesystem(
          rootedBinding(await request("bindRoot", ["/root"])),
          request,
          request,
          (args, bytes) => request(WRITE_FILE_DURABLE, args, bytes),
        );

        // Inside-root absolute symlinks work across stat, readFile, writeFile, mkdirp, move (from & to), remove.
        const stat = await root.stat("container/alias/deep/existing.txt");
        expect(stat?.kind).toBe("file");
        expect(stat?.nodeId).toMatch(/^[0-9a-f-]{36}:[1-9][0-9]*$/);
        const snap = await root.readFile("container/alias/deep/existing.txt");
        expect(decoder.decode(snap?.bytes)).toBe("hello");
        expect(decoder.decode((await root.readFile("chain/deep/existing.txt"))?.bytes)).toBe(
          "hello",
        );
        expect(decoder.decode((await root.readFile("self/sibling/deep/existing.txt"))?.bytes)).toBe(
          "hello",
        );

        await root.mkdirp("container/alias/deep/sub");
        await root.writeFile("container/alias/deep/created.txt", "created");
        await root.move("container/alias/deep/created.txt", "container/alias/deep/sub/moved.txt");
        expect(await root.readFile("container/alias/deep/created.txt")).toBeUndefined();
        expect(decoder.decode((await root.readFile("sibling/deep/sub/moved.txt"))?.bytes)).toBe(
          "created",
        );
        expect(await root.remove("container/alias/deep/sub/moved.txt")).toBe(true);

        // Outside-root, prefix-trap, and bounce absolute symlinks fail closed with outside-root.
        for (const bad of [
          "escape/secret.txt",
          "escape-missing/file.txt",
          "prefix-trap/trap.txt",
          "bounce/secret.txt",
        ]) {
          await expectRootedError(root.stat(bad), "outside-root");
          await expectRootedError(root.readFile(bad), "outside-root");
          await expectRootedError(root.writeFile(bad, "pwned"), "outside-root");
          await expectRootedError(root.mkdirp(bad), "outside-root");
          await expectRootedError(root.move(bad, "local.txt"), "outside-root");
          await expectRootedError(root.move("sibling/deep/existing.txt", bad), "outside-root");
        }
        await expectRootedError(root.stat("escape-missing"), "outside-root");
        expect(decoder.decode(await request("readFile", ["/outside/secret.txt"]))).toBe("secret");
        expect(decoder.decode(await request("readFile", ["/root-other/trap.txt"]))).toBe("trap");
        expect(await request("statPath", ["/outside/nonexistent"])).toBeUndefined();
      } finally {
        await env.close();
      }
    });

    test("requireDir enforces stable nodeId across delete-recreate, removal, file replacement, and symlink retargeting", async () => {
      const env = await openVfsBackend(kind);
      try {
        const request = (op: string, args: unknown[], bytes?: Uint8Array) =>
          env.client.asyncCall(op, args, bytes);
        const slash = await request("preopen", ["/"]);
        await request("mkdirp", ["/root/dirA"]);
        await request("mkdirp", ["/root/dirB"]);
        await request("writeFile", ["/root/src.txt"], encoder.encode("move-me"));
        await createSymlink(request, slash, "root/linkDir", "/root/dirA");

        const root = rootedFilesystem(
          rootedBinding(await request("bindRoot", ["/root"])),
          request,
          request,
          (args, bytes) => request(WRITE_FILE_DURABLE, args, bytes),
        );

        const rootStat = await root.stat(".");
        const dirStat = await root.stat("dirA");
        expect(rootStat?.nodeId).toBeDefined();
        expect(dirStat?.nodeId).toBeDefined();

        // Writing inside dirA keeps dirA.nodeId stable while version changes.
        await root.writeFile("dirA/a.txt", "v1", {
          requireDir: { path: "dirA", nodeId: dirStat!.nodeId },
        });
        const dirStatAfterChild = await root.stat("dirA");
        expect(dirStatAfterChild?.nodeId).toBe(dirStat!.nodeId);
        await root.mkdirp("dirA/sub", { requireDir: { path: ".", nodeId: rootStat!.nodeId } });

        // Delete and recreate dirA at the same path -> nodeId changes; old requireDir fails with stale-dir.
        expect(await root.remove("dirA")).toBe(true);
        await root.mkdirp("dirA");
        const recreatedStat = await root.stat("dirA");
        expect(recreatedStat?.nodeId).not.toBe(dirStat!.nodeId);

        const staleGuard = { requireDir: { path: "dirA", nodeId: dirStat!.nodeId } };
        await expectRootedError(root.writeFile("dirA/new.txt", "no", staleGuard), "stale-dir");
        await expectRootedError(root.mkdirp("dirA/nested", staleGuard), "stale-dir");
        await expectRootedError(root.move("src.txt", "dirA/moved.txt", staleGuard), "stale-dir");
        expect(await root.stat("dirA/new.txt")).toBeUndefined();
        expect(await root.stat("dirA/nested")).toBeUndefined();
        expect(await root.stat("src.txt")).toBeDefined();

        // Retargeting a traversed symlink invalidates requireDir on that symlink path.
        const linkBefore = await root.stat("linkDir");
        expect(linkBefore?.nodeId).toBe(recreatedStat!.nodeId);
        expect(await root.remove("linkDir")).toBe(true);
        await createSymlink(request, slash, "root/linkDir", "/root/dirB");
        await expectRootedError(
          root.writeFile("linkDir/x.txt", "no", {
            requireDir: { path: "linkDir", nodeId: linkBefore!.nodeId },
          }),
          "stale-dir",
        );
        expect(await root.stat("dirB/x.txt")).toBeUndefined();

        // Retargeting a traversed symlink to a self-link loop fails requireDir with stale-dir,
        // while an unguarded lookup still surfaces symbolic-link.
        expect(await root.remove("linkDir")).toBe(true);
        await createSymlink(request, slash, "root/linkDir", "/root/linkDir");
        await expectRootedError(
          root.mkdirp("linkDir/sub", {
            requireDir: { path: "linkDir", nodeId: linkBefore!.nodeId },
          }),
          "stale-dir",
        );
        await expectRootedError(root.stat("linkDir"), "symbolic-link");

        // Replacing dirA with a file or removing it fails with stale-dir without resurrecting it.
        expect(await root.remove("dirA")).toBe(true);
        await expectRootedError(
          root.writeFile("dirA/ghost.txt", "no", {
            requireDir: { path: "dirA", nodeId: recreatedStat!.nodeId },
          }),
          "stale-dir",
        );
        expect(await root.stat("dirA")).toBeUndefined();
        await root.writeFile("dirA", "now-a-file");
        await expectRootedError(
          root.mkdirp("dirA/sub", { requireDir: { path: "dirA", nodeId: recreatedStat!.nodeId } }),
          "stale-dir",
        );
      } finally {
        await env.close();
      }
    });

    test("noCreateInSymlink blocks direct and nested creation under symlinks while allowing existing files and real subdirectories", async () => {
      const env = await openVfsBackend(kind);
      try {
        const request = (op: string, args: unknown[], bytes?: Uint8Array) =>
          env.client.asyncCall(op, args, bytes);
        const slash = await request("preopen", ["/"]);
        await request("mkdirp", ["/root/real/deep"]);
        await request("mkdirp", ["/root/other"]);
        await request("writeFile", ["/root/real/existing.ts"], encoder.encode("v1"));
        await request("writeFile", ["/root/move-src.ts"], encoder.encode("move"));
        await createSymlink(request, slash, "root/alias", "/root/real");
        await createSymlink(request, slash, "root/chain", "/root/alias");
        await createSymlink(request, slash, "root/self", "/root");
        await createSymlink(request, slash, "root/real/deep/sublink", "/root/other");

        const root = rootedFilesystem(
          rootedBinding(await request("bindRoot", ["/root"])),
          request,
          request,
          (args, bytes) => request(WRITE_FILE_DURABLE, args, bytes),
        );

        // Direct and nested creations directly under a symlink fail with symbolic-link.
        await expectRootedError(
          root.writeFile("alias/new.ts", "x", { noCreateInSymlink: true }),
          "symbolic-link",
        );
        await expectRootedError(
          root.writeFile("alias/newdir/file.ts", "x", { noCreateInSymlink: true }),
          "symbolic-link",
        );
        await expectRootedError(
          root.mkdirp("alias/deeper", { noCreateInSymlink: true }),
          "symbolic-link",
        );
        await expectRootedError(
          root.mkdirp("alias/a/b", { noCreateInSymlink: true }),
          "symbolic-link",
        );
        await expectRootedError(
          root.move("move-src.ts", "alias/moved.ts", { noCreateInSymlink: true }),
          "symbolic-link",
        );
        await expectRootedError(
          root.writeFile("chain/new.ts", "x", { noCreateInSymlink: true }),
          "symbolic-link",
        );
        await expectRootedError(
          root.writeFile("self/new.ts", "x", { noCreateInSymlink: true }),
          "symbolic-link",
        );
        await expectRootedError(
          root.writeFile("alias/deep/sublink/new.ts", "x", { noCreateInSymlink: true }),
          "symbolic-link",
        );
        expect(await root.stat("real/new.ts")).toBeUndefined();
        expect(await root.stat("real/newdir")).toBeUndefined();
        expect(await root.stat("real/deeper")).toBeUndefined();
        expect(await root.stat("other/new.ts")).toBeUndefined();

        // Writing an existing file directly through a symlink succeeds.
        await root.writeFile("alias/existing.ts", "v2", { noCreateInSymlink: true });
        expect(decoder.decode((await root.readFile("real/existing.ts"))?.bytes)).toBe("v2");

        // Creating inside an existing real subdirectory reached through a symlink succeeds.
        await root.mkdirp("alias/deep", { noCreateInSymlink: true });
        await root.writeFile("alias/deep/notes.txt", "ok", { noCreateInSymlink: true });
        await root.mkdirp("alias/deep/sub/nested", { noCreateInSymlink: true });
        await root.move("move-src.ts", "alias/deep/moved.ts", { noCreateInSymlink: true });
        expect(decoder.decode((await root.readFile("real/deep/notes.txt"))?.bytes)).toBe("ok");
        expect(await root.stat("real/deep/sub/nested")).toMatchObject({ kind: "dir" });
        expect(decoder.decode((await root.readFile("real/deep/moved.ts"))?.bytes)).toBe("move");
      } finally {
        await env.close();
      }
    });
  },
);

function unwrapDurableOutcome(outcome: DurableWriteOutcome) {
  if ("code" in outcome)
    throw new DurableWriteError(outcome.code, outcome.appliedVersion, outcome.errno);
  if ("errno" in outcome) {
    if (outcome.appliedVersion !== undefined) {
      throw new DurableWriteError("CHECKPOINT_FAILED", outcome.appliedVersion, outcome.errno);
    }
    throw new FilesystemError(outcome.errno);
  }
  return outcome;
}

test("writeFileDurable surfaces appliedVersion on quota/checkpoint failure and keeps OWNER_LOST undefined", async () => {
  const store = new InMemoryPersistentStore();
  const baseStorage = await store.openStorage();
  let nextPersistError: (() => Error) | undefined;
  let ownershipLost = false;
  const storage = {
    ...baseStorage,
    get ownershipLost() {
      return ownershipLost;
    },
    async persist(batch: Parameters<typeof baseStorage.persist>[0]) {
      if (nextPersistError) {
        const factory = nextPersistError;
        nextPersistError = undefined;
        throw factory();
      }
      return baseStorage.persist(batch);
    },
  };
  const backend = await PersistentBackend.open(storage, { intervalMs: 0 });
  const service = new FilesystemService(backend);
  const pair = createFilesystemConnection();
  service.connect(pair.server);
  const client = new FilesystemClient(pair.client);
  try {
    const request = (op: string, args: unknown[], bytes?: Uint8Array) =>
      client.asyncCall(op, args, bytes);
    await request("mkdirp", ["/root"]);
    const root = rootedFilesystem(
      rootedBinding(await request("bindRoot", ["/root"])),
      request,
      request,
      async (args, bytes) => unwrapDurableOutcome(await request(WRITE_FILE_DURABLE, args, bytes)),
    );

    const first = await root.writeFileDurable("note.txt", "v1", { exclusive: true });
    expect(first.version).toBeDefined();

    // Quota failure after live VFS apply surfaces appliedVersion matching live stat so CAS retry works.
    nextPersistError = () => {
      const err = new Error("quota exceeded");
      err.name = "QuotaExceededError";
      return err;
    };
    const quotaErr = await root
      .writeFileDurable("note.txt", "v2", { ifVersion: first.version })
      .catch((cause: unknown) => cause);
    expect(quotaErr).toBeInstanceOf(DurableWriteError);
    expect((quotaErr as DurableWriteError).code).toBe("QUOTA_EXCEEDED");
    const liveAfterQuota = await root.stat("note.txt");
    expect((quotaErr as DurableWriteError).appliedVersion).toBe(liveAfterQuota?.version);
    expect((quotaErr as DurableWriteError).appliedVersion).not.toBe(first.version);

    // Retry Save with appliedVersion succeeds cleanly once storage recovers.
    const retried = await root.writeFileDurable("note.txt", "v2", {
      ifVersion: (quotaErr as DurableWriteError).appliedVersion,
    });
    expect(retried.version).toBeDefined();

    // Non-quota checkpoint failure surfaces CHECKPOINT_FAILED + appliedVersion.
    nextPersistError = () => new Error("disk io failed");
    const ioErr = await root
      .writeFileDurable("note.txt", "v3", { ifVersion: retried.version })
      .catch((cause: unknown) => cause);
    expect(ioErr).toBeInstanceOf(DurableWriteError);
    expect((ioErr as DurableWriteError).code).toBe("CHECKPOINT_FAILED");
    const liveAfterIo = await root.stat("note.txt");
    expect((ioErr as DurableWriteError).appliedVersion).toBe(liveAfterIo?.version);

    // OWNER_LOST keeps appliedVersion strictly undefined (outcome unknown).
    nextPersistError = () => {
      ownershipLost = true;
      return new Error("owner lost");
    };
    const ownerErr = await root
      .writeFileDurable("note.txt", "v4", { ifVersion: liveAfterIo?.version })
      .catch((cause: unknown) => cause);
    expect(ownerErr).toBeInstanceOf(DurableWriteError);
    expect((ownerErr as DurableWriteError).code).toBe("OWNER_LOST");
    expect((ownerErr as DurableWriteError).appliedVersion).toBeUndefined();
  } finally {
    client.dispose();
    service.dispose();
    backend.dispose();
  }
});

test("publication codec encodes requireDir and noCreateInSymlink distinctly and rejects malformed guards", () => {
  const binding = { path: "/workspace", workspace: "11111111-1111-4111-8111-111111111111", id: 7n };
  const nodeId = "11111111-1111-4111-8111-111111111111:7";
  const plainWrite = mutationIntent("writeFile", [
    "a.ts",
    false,
    false,
    binding,
    false,
    undefined,
    undefined,
    false,
  ]);
  const guardedWrite = mutationIntent("writeFile", [
    "a.ts",
    false,
    false,
    binding,
    false,
    undefined,
    undefined,
    false,
    { path: "src", nodeId },
    true,
  ]);
  expect(encodeIntent(plainWrite!, 4096)).not.toEqual(encodeIntent(guardedWrite!, 4096));

  const guardedMkdirp = mutationIntent("mkdirp", ["src/new", binding, { path: ".", nodeId }, true]);
  expect(encodeIntent(guardedMkdirp!, 4096).byteLength).toBeGreaterThan(0);

  const guardedMove = mutationIntent("move", [
    "a.ts",
    "b.ts",
    binding,
    { path: "src", nodeId },
    true,
  ]);
  expect(encodeIntent(guardedMove!, 4096).byteLength).toBeGreaterThan(0);

  expect(() =>
    mutationIntent("mkdirp", ["src/new", binding, { path: "../bad", nodeId }, true]),
  ).toThrow(FilesystemError);
  expect(() =>
    mutationIntent("move", ["a.ts", "b.ts", binding, { path: "src", nodeId: "bad" }, true]),
  ).toThrow(FilesystemError);
});
