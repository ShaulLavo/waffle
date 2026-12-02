import { expect, test } from "bun:test";
import { createWorkspacesApi } from "../workspaces.js";
import { makeInMemoryWorkspaceEnv, source } from "./fixtures/in-memory-workspace-env.js";

test("invalid archive is not published and releases its draft and lease", async () => {
  const env = makeInMemoryWorkspaceEnv();
  const workspaces = createWorkspacesApi(env);
  await expect(
    workspaces.import(source(new TextEncoder().encode("invalid archive")), { name: "invalid" }),
  ).rejects.toThrow();
  expect(await workspaces.list()).toEqual([]);
  expect(env.drafts.size).toBe(0);
  expect(env.leased.size).toBe(0);
});

test("pre-aborted import removes its draft without acquiring a lease", async () => {
  const env = makeInMemoryWorkspaceEnv();
  const workspaces = createWorkspacesApi(env);
  const controller = new AbortController();
  controller.abort();
  await expect(
    workspaces.import(source(new Uint8Array()), { name: "aborted", signal: controller.signal }),
  ).rejects.toThrow();
  expect(env.drafts.size).toBe(0);
  expect(env.leased.size).toBe(0);
});
