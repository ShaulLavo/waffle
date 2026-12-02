import { expect, test } from "bun:test";
import { createWorkspacesApi } from "../workspaces.js";
import { collect, makeInMemoryWorkspaceEnv } from "./fixtures/in-memory-workspace-env.js";

test("public workspace export survives early cancellation and releases its lease", async () => {
  const env = makeInMemoryWorkspaceEnv();
  const workspaces = createWorkspacesApi(env);
  const info = await workspaces.create({ name: "export" });
  const reader = workspaces.export(info.id).getReader();
  expect((await reader.read()).done).toBe(false);
  await reader.cancel();
  expect(env.leased.size).toBe(0);
  const session = await workspaces.open(info.id);
  await session.close();
});

test("empty workspace exports a complete importable archive", async () => {
  const env = makeInMemoryWorkspaceEnv();
  const workspaces = createWorkspacesApi(env);
  const info = await workspaces.create({ name: "empty" });
  const bytes = await collect(workspaces.export(info.id));
  expect(bytes.byteLength).toBeGreaterThan(0);
  const copy = await workspaces.import(new Blob([Uint8Array.from(bytes)]).stream(), {
    name: "copy",
  });
  expect(copy.id).not.toBe(info.id);
  expect(env.leased.size).toBe(0);
});
