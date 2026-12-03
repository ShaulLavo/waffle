import { afterEach, beforeEach, expect, test } from "bun:test";
import { createRuntime, type Runtime } from "../index.js";
import type { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { Errno } from "../vfs/errno.js";
import type { WorkspaceReleaseHandler, WorkspaceReleaseRequest } from "../vfs/public/types.js";
import { createBrowserWorkspacesApi, type WorkspacesApi } from "../workspaces.js";
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js";
import { kernelWorkerClass, type KernelWorkerFake } from "./fixtures/runtime-kernel-worker.js";

let storage: FakeBrowserStorage;
const cleanup: (() => unknown)[] = [];

beforeEach(() => {
  storage = installFakeBrowserStorage();
});

afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse())
    await Promise.resolve()
      .then(stop)
      .catch(() => {});
  storage.restore();
});

const decoder = new TextDecoder();

interface Owner {
  readonly api: WorkspacesApi;
  readonly id: string;
  readonly runtime: Runtime;
  readonly kernel: KernelWorkerFake;
}

/** A runtime owning a fresh catalog workspace, answering release requests with `handler`. */
async function owningRuntime(
  handler: WorkspaceReleaseHandler,
  releaseTimeoutMs?: number,
): Promise<Owner> {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "owned" });
  const Kernel = kernelWorkerClass();
  const kernel = new Kernel();
  const runtime = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace: id }],
    workspaceOwnership: {
      onReleaseRequest: handler,
      ...(releaseTimeoutMs !== undefined ? { releaseTimeoutMs } : {}),
    },
    workers: { fs: () => kernel as unknown as Worker },
  });
  cleanup.push(() => runtime.dispose());
  await runtime.filesystem.ready();
  await runtime.filesystem.writeFileDurable("/saved.txt", new TextEncoder().encode("saved"));
  return { api, id, runtime, kernel };
}

async function readFrom(api: WorkspacesApi, id: string, path: string): Promise<string> {
  const session = await api.open(id, { writable: false });
  try {
    return decoder.decode((await session.filesystem.readFile(path)).bytes);
  } finally {
    await session.close();
  }
}

/** The owner kept everything: still writable, still holding the workspace lock. */
async function expectStillOwned(owner: Owner): Promise<void> {
  expect(owner.runtime.filesystem.ownershipLost).toBe(false);
  expect(storage.locks.held(`waffle-diskfs-lock-${owner.id}`)).toBe(true);
  await owner.runtime.filesystem.writeFile("/after.txt", "still mine");
  expect(await owner.runtime.filesystem.readText("/after.txt")).toBe("still mine");
}

test("an owner that checkpoints and releases hands over its checkpoint", async () => {
  const requests: string[] = [];
  let owner: Owner | undefined;
  owner = await owningRuntime(async ({ workspace }) => {
    requests.push(workspace);
    await owner!.runtime.filesystem.writeFileDurable(
      "/recovery.json",
      new TextEncoder().encode('{"draft":"unsaved"}'),
    );
    return "release" as const;
  });
  const result = await owner.api.requestTakeover(owner.id);
  expect(result).toMatchObject({ status: "released", lastCommit: { kind: "durable" } });
  expect(requests).toEqual([owner.id]);
  expect(owner.runtime.filesystem.ownershipLost).toBe(true);
  expect(await readFrom(owner.api, owner.id, "recovery.json")).toBe('{"draft":"unsaved"}');
  expect(await readFrom(owner.api, owner.id, "saved.txt")).toBe("saved");
});

test("an owner that declines keeps its workspace and the requester hears busy", async () => {
  const owner = await owningRuntime(() => "decline");
  expect(await owner.api.requestTakeover(owner.id)).toEqual({
    status: "busy",
    reason: "declined",
  });
  await expectStillOwned(owner);
});

test("a checkpoint that fails declines the takeover", async () => {
  const owner = await owningRuntime(async () => {
    throw new Error("storage full");
  });
  expect(await owner.api.requestTakeover(owner.id)).toEqual({
    status: "busy",
    reason: "declined",
  });
  await expectStillOwned(owner);
});

test("a checkpoint that outlives releaseTimeoutMs declines and sees its signal abort", async () => {
  let seen: WorkspaceReleaseRequest | undefined;
  const owner = await owningRuntime((request) => {
    seen = request;
    return new Promise<never>(() => {});
  }, 50);
  expect(await owner.api.requestTakeover(owner.id, { timeoutMs: 2_000 })).toEqual({
    status: "busy",
    reason: "declined",
  });
  expect(seen?.signal.aborted).toBe(true);
  await expectStillOwned(owner);
});

test("no disk closes before the checkpoint resolves", async () => {
  const order: string[] = [];
  const checkpoint = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const owner = await owningRuntime(async () => {
    order.push("asked");
    asked.resolve();
    await checkpoint.promise;
    order.push("checkpointed");
    return "release" as const;
  }, 5_000);
  const [mounted] = Reflect.get(owner.kernel.kernel, "mountedDisks") as {
    readonly driver: DiskfsDriver;
  }[];
  const release = mounted!.driver.release.bind(mounted!.driver);
  mounted!.driver.release = () => {
    order.push("disk closed");
    return release();
  };
  const takeover = owner.api.requestTakeover(owner.id, { timeoutMs: 10_000 });
  await asked.promise;
  // While the owner checkpoints, its workspace stays fully open.
  await Bun.sleep(20);
  expect(mounted!.driver.isReleased).toBe(false);
  await expectStillOwned(owner);
  checkpoint.resolve();
  expect(await takeover).toMatchObject({ status: "released" });
  expect(order).toEqual(["asked", "checkpointed", "disk closed"]);
  expect(await readFrom(owner.api, owner.id, "after.txt")).toBe("still mine");
});

test("a declined takeover asks again on the next request", async () => {
  const answers: ("release" | "decline")[] = ["decline", "release"];
  const owner = await owningRuntime(() => answers.shift()!);
  expect(await owner.api.requestTakeover(owner.id)).toMatchObject({ reason: "declined" });
  expect(await owner.api.requestTakeover(owner.id)).toMatchObject({ status: "released" });
  expect(answers).toEqual([]);
  expect(owner.runtime.filesystem.ownershipLost).toBe(true);
});

test("a workspaces.open session asks its release handler too", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "session" });
  const answers: ("release" | "decline")[] = ["decline", "release"];
  const session = await api.open(id, { onReleaseRequest: () => answers.shift()! });
  const requester = createBrowserWorkspacesApi();
  expect(await requester.requestTakeover(id)).toEqual({ status: "busy", reason: "declined" });
  await session.filesystem.mkdir("kept");
  expect(await requester.requestTakeover(id)).toMatchObject({ status: "released" });
  const reopened = await requester.open(id, { writable: false });
  expect((await reopened.filesystem.stat("kept")).kind).toBe("directory");
  await reopened.close();
});

test("a negative or non-finite releaseTimeoutMs fails EINVAL", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "invalid" });
  const refused = await api.open(id, { releaseTimeoutMs: -1 }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refused).toMatchObject({ errno: Errno.EINVAL });
});
