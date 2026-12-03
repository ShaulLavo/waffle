import { expect, test } from "bun:test";
import { createWorkspacesApi } from "../workspaces.js";
import { collect, makeInMemoryWorkspaceEnv, source } from "./fixtures/in-memory-workspace-env.js";

test("entry limits refuse export without retaining the workspace lease", async () => {
  const env = makeInMemoryWorkspaceEnv();
  const workspaces = createWorkspacesApi(env);
  const info = await workspaces.create({ name: "limited" });
  await expect(
    collect(workspaces.export(info.id, { limits: { maxEntries: 0 } })),
  ).rejects.toThrow();
  expect(env.leased.size).toBe(0);
  const session = await workspaces.open(info.id);
  await session.close();
});

test("entry limits refuse import without publishing a partial workspace", async () => {
  const env = makeInMemoryWorkspaceEnv();
  const workspaces = createWorkspacesApi(env);
  const info = await workspaces.create({ name: "original" });
  const bytes = await collect(workspaces.export(info.id));
  await expect(
    workspaces.import(source(bytes), { name: "limited", limits: { maxEntries: 0 } }),
  ).rejects.toThrow();
  expect((await workspaces.list()).map((item) => item.id)).toEqual([info.id]);
  expect(env.drafts.size).toBe(0);
  expect(env.leased.size).toBe(0);
});
