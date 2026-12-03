import { afterEach, beforeEach, expect, test } from "bun:test";
import { createRuntime } from "../index.js";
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

async function openElsewhere(api: WorkspacesApi, id: string): Promise<boolean> {
  const listed = (await api.list()).find((entry) => entry.id === id);
  const inspected = await api.inspect(id);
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
  const listed = await landing.list();
  expect(Object.fromEntries(listed.map((entry) => [entry.name, entry.openElsewhere]))).toEqual({
    mounted: true,
    idle: false,
  });
  await runtime.dispose();
  expect(await openElsewhere(landing, mounted.id)).toBe(false);
});
