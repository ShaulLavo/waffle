import { expect, test } from "bun:test";
import { createWorkspacesApi } from "../workspaces.js";
import { makeInMemoryWorkspaceEnv } from "./fixtures/in-memory-workspace-env.js";

test("workspace archive round trip preserves file contents and links", async () => {
  const env = makeInMemoryWorkspaceEnv();
  const workspaces = createWorkspacesApi(env);
  const original = await workspaces.create({ name: "original" });
  const session = await workspaces.open(original.id);
  try {
    await session.filesystem.mkdir("dir");
    const file = await session.filesystem.open("dir/file", { access: "write", create: true });
    await file.write(new TextEncoder().encode("hello"));
    await file.close();
    await session.filesystem.link("dir/file", "dir/alias");
  } finally {
    await session.close();
  }
  const copy = await workspaces.import(workspaces.export(original.id), { name: "copy" });
  const reopened = await workspaces.open(copy.id, { writable: false });
  try {
    expect(new TextDecoder().decode((await reopened.filesystem.readFile("dir/alias")).bytes)).toBe(
      "hello",
    );
    expect((await reopened.filesystem.stat("dir/file")).version.file).toBe(
      (await reopened.filesystem.stat("dir/alias")).version.file,
    );
  } finally {
    await reopened.close();
  }
  expect(env.leased.size).toBe(0);
});
