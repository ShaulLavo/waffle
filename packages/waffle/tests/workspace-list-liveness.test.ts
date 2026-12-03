import { afterEach, beforeEach, expect, test } from "bun:test";
import { createRuntime } from "../index.js";
import { Errno } from "../vfs/errno.js";
import { createBrowserWorkspacesApi, type WorkspacesApi } from "../workspaces.js";
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js";
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js";

let storage: FakeBrowserStorage;

beforeEach(() => {
  storage = installFakeBrowserStorage();
});

afterEach(() => {
  storage.restore();
});

const liveness = { liveness: true } as const;

async function openElsewhere(api: WorkspacesApi, id: string): Promise<boolean | undefined> {
  const listed = (await api.list(liveness)).find((entry) => entry.id === id);
  const inspected = await api.inspect(id, liveness);
  expect(listed?.openElsewhere).toBe(inspected.openElsewhere);
  return inspected.openElsewhere;
}

test("list reports a workspace another page's session holds, and takes nothing to tell", async () => {
  const landing = createBrowserWorkspacesApi();
  const otherTab = createBrowserWorkspacesApi();
  const { id } = await landing.create({ name: "shared" });
  expect(await openElsewhere(landing, id)).toBe(false);
  const session = await otherTab.open(id);
  const lockRequests = storage.locks.requested.length;
  const diskOpens = storage.idb.opened.filter((name) => name.startsWith("waffle-diskfs-")).length;
  expect(await openElsewhere(landing, id)).toBe(true);
  expect(storage.locks.requested.length).toBe(lockRequests);
  expect(storage.idb.opened.filter((name) => name.startsWith("waffle-diskfs-")).length).toBe(
    diskOpens,
  );
  await session.close();
  expect(await openElsewhere(landing, id)).toBe(false);
});

test("a session this API object holds is not open elsewhere", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "mine" });
  const session = await api.open(id);
  expect(await openElsewhere(api, id)).toBe(false);
  expect(await openElsewhere(createBrowserWorkspacesApi(), id)).toBe(true);
  await session.close();
});

test("list reports a workspace a runtime has mounted until it is disposed", async () => {
  const landing = createBrowserWorkspacesApi();
  const [mounted] = await Promise.all([
    landing.create({ name: "mounted" }),
    landing.create({ name: "idle" }),
  ]);
  const Kernel = kernelWorkerClass();
  const runtime = createRuntime({
    mounts: [{ at: "/", type: "diskfs", workspace: mounted.id }],
    workers: { fs: () => new Kernel() as unknown as Worker },
  });
  await runtime.filesystem.ready();
  const listed = await landing.list(liveness);
  expect(Object.fromEntries(listed.map((entry) => [entry.name, entry.openElsewhere]))).toEqual({
    mounted: true,
    idle: false,
  });
  await runtime.dispose();
  expect(await openElsewhere(landing, mounted.id)).toBe(false);
});

test("a shared probe of an idle workspace never counts as an owner", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "probed" });
  const probing = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const probe = navigator.locks.request(
    `waffle-diskfs-lock-${id}`,
    { mode: "shared", ifAvailable: true },
    async () => {
      held.resolve();
      await probing.promise;
    },
  );
  await held.promise;
  expect(await openElsewhere(api, id)).toBe(false);
  probing.resolve();
  await probe;
  const session = await createBrowserWorkspacesApi().open(id);
  expect(await openElsewhere(api, id)).toBe(true);
  await session.close();
});

test("a plain read never touches Web Locks; only a liveness read of a present row queries", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "present" });
  const requests = storage.locks.requested.length;
  const listed = await api.list();
  const inspected = await api.inspect(id);
  // A catalog read of an idle workspace leaves every other page's locks alone.
  expect(storage.locks.queries).toBe(0);
  expect(storage.locks.requested.length).toBe(requests);
  expect(listed.map((entry) => "openElsewhere" in entry)).toEqual([false]);
  expect("openElsewhere" in inspected).toBe(false);
  const missing = await api.inspect(crypto.randomUUID(), liveness).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(missing).toMatchObject({ errno: Errno.ENOENT });
  expect(storage.locks.queries).toBe(0);
  await api.list(liveness);
  await api.inspect(id, liveness);
  expect(storage.locks.queries).toBe(2);
});

test("a lock query the browser denies fails EACCES, and any other failure EIO", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "present" });
  let failure = new DOMException("denied", "SecurityError");
  storage.locks.query = () => Promise.reject(failure);
  expect(await rejection(api.list(liveness))).toMatchObject({ errno: Errno.EACCES });
  expect(await rejection(api.inspect(id, liveness))).toMatchObject({ errno: Errno.EACCES });
  failure = new DOMException("broken", "UnknownError");
  expect(await rejection(api.list(liveness))).toMatchObject({ errno: Errno.EIO });
  expect(await rejection(api.inspect(id, liveness))).toMatchObject({ errno: Errno.EIO });
});

function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => new Error("expected a rejection"),
    (error: unknown) => error,
  );
}
