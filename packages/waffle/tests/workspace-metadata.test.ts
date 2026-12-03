import { afterEach, beforeEach, expect, test } from "bun:test";
import { Errno } from "../vfs/errno.js";
import {
  MAX_WORKSPACE_METADATA_BYTES,
  createBrowserWorkspacesApi,
  type WorkspaceMetadata,
} from "../workspaces.js";
import {
  installFakeBrowserStorage,
  type FakeBrowserStorage,
} from "./fixtures/fake-browser-storage.js";

const CATALOG = "waffle-workspace-catalog-v1";
let storage: FakeBrowserStorage;

beforeEach(() => {
  storage = installFakeBrowserStorage();
});

afterEach(() => {
  storage.restore();
});

function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => new Error("expected a rejection"),
    (error: unknown) => error,
  );
}

/** Disk and lock activity so far: metadata reads and writes must add none. */
function storageTouches(): { readonly disks: number; readonly locks: number } {
  const disks = storage.idb.opened.filter((name) => name.startsWith("waffle-diskfs-")).length;
  return { disks, locks: storage.locks.requested.length };
}

/** A metadata object whose JSON text is exactly `bytes` long. */
function metadataOfBytes(bytes: number): WorkspaceMetadata {
  const overhead = JSON.stringify({ text: "" }).length;
  return { text: "x".repeat(bytes - overhead) };
}

test("metadata is set and read from the catalog without opening the workspace", async () => {
  const api = createBrowserWorkspacesApi();
  const created = await api.create({ name: "app", metadata: { title: "Notes", pinned: true } });
  expect(created).toMatchObject({ metadata: { title: "Notes", pinned: true }, metadataVersion: 1 });
  const before = storageTouches();
  expect(await api.list()).toEqual([{ ...created, openElsewhere: false }]);
  const updated = await api.setMetadata(created.id, { title: "Notes", tags: ["a", "b"] });
  expect(updated).toEqual({
    ...created,
    metadata: { title: "Notes", tags: ["a", "b"] },
    metadataVersion: 2,
  });
  expect(await api.inspect(created.id)).toEqual({ ...updated, openElsewhere: false });
  expect(await api.list()).toEqual([{ ...updated, openElsewhere: false }]);
  expect(storageTouches()).toEqual(before);
});

test("a write keeps a detached copy, and an open session carries the metadata", async () => {
  const api = createBrowserWorkspacesApi();
  const metadata = { nested: { count: 1 } };
  const { id } = await api.create({ name: "copy" });
  await api.setMetadata(id, metadata);
  metadata.nested.count = 2;
  expect((await api.inspect(id)).metadata).toEqual({ nested: { count: 1 } });
  const session = await api.open(id, { writable: false });
  expect(session.info.metadata).toEqual({ nested: { count: 1 } });
  await session.close();
});

test("metadata is bounded at MAX_WORKSPACE_METADATA_BYTES of UTF-8 JSON", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "bounded" });
  const fits = metadataOfBytes(MAX_WORKSPACE_METADATA_BYTES);
  expect((await api.setMetadata(id, fits)).metadataVersion).toBe(2);
  expect(
    await rejection(api.setMetadata(id, metadataOfBytes(MAX_WORKSPACE_METADATA_BYTES + 1))),
  ).toMatchObject({
    errno: Errno.EFBIG,
  });
  // Bytes, not UTF-16 units: each "é" takes two.
  const accented = { text: "é".repeat(MAX_WORKSPACE_METADATA_BYTES / 2) };
  expect(await rejection(api.setMetadata(id, accented))).toMatchObject({ errno: Errno.EFBIG });
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  expect(await rejection(api.setMetadata(id, cyclic as WorkspaceMetadata))).toMatchObject({
    errno: Errno.EFBIG,
  });
  expect(
    await rejection(api.create({ name: "big", metadata: metadataOfBytes(5000) })),
  ).toMatchObject({
    errno: Errno.EFBIG,
  });
  expect(await api.inspect(id)).toMatchObject({ metadata: fits, metadataVersion: 2 });
});

/** `[1, <hole>, 3]`: JSON has no holes. */
function sparseArray(): unknown[] {
  const holes: unknown[] = [];
  holes[0] = 1;
  holes[2] = 3;
  return holes;
}

test("metadata accepts only what JSON carries exactly", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "json" });
  const refused: unknown[] = [
    [],
    "text",
    null,
    { missing: undefined },
    { call: () => 1 },
    { count: Number.NaN },
    { count: Number.POSITIVE_INFINITY },
    { when: new Date(0) },
    { map: new Map() },
    { big: 1n },
    { holes: sparseArray() },
  ];
  for (const metadata of refused) {
    const error = await rejection(api.setMetadata(id, metadata as WorkspaceMetadata));
    expect(error).toMatchObject({ errno: Errno.EINVAL });
  }
  expect(await api.inspect(id)).toMatchObject({ metadata: {}, metadataVersion: 1 });
});

test("ifVersion writes only over the version the caller read", async () => {
  const api = createBrowserWorkspacesApi();
  const { id } = await api.create({ name: "cas" });
  const first = await api.setMetadata(id, { step: 1 }, { ifVersion: 1 });
  expect(first.metadataVersion).toBe(2);
  const stale = await rejection(api.setMetadata(id, { step: "lost" }, { ifVersion: 1 }));
  expect(stale).toMatchObject({ errno: Errno.ESTALE });
  expect(await api.inspect(id)).toMatchObject({ metadata: { step: 1 }, metadataVersion: 2 });
  // Without ifVersion the last write wins.
  expect(await api.setMetadata(id, { step: 3 })).toMatchObject({ metadataVersion: 3 });
});

test("metadata survives a reload and leaves with the workspace", async () => {
  const { id } = await createBrowserWorkspacesApi().create({
    name: "kept",
    metadata: { owner: "app" },
  });
  const reloaded = createBrowserWorkspacesApi();
  expect(await reloaded.inspect(id)).toMatchObject({ metadata: { owner: "app" } });
  expect(await reloaded.remove(id)).toEqual({ status: "deleted" });
  expect(await rejection(reloaded.inspect(id))).toMatchObject({ errno: Errno.ENOENT });
  expect(await rejection(reloaded.setMetadata(id, { owner: "late" }))).toMatchObject({
    errno: Errno.ENOENT,
  });
  // The tombstone row that keeps the id holds none of the app's data.
  const row = storage.idb.databases.get(CATALOG)?.row("workspaces", id) as {
    readonly info: { readonly metadata: WorkspaceMetadata };
  };
  expect(row.info.metadata).toEqual({});
});
