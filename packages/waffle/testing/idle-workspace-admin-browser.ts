import {
  deleteUnreadableWorkspace,
  deleteWorkspace,
  exportWorkspaceRecovery,
  listWorkspaceNames,
  openIdleWorkspace,
  storedWorkspaces,
  type WorkspaceRecoveryRecord,
  type WritableIdleWorkspace,
} from "@waffle-os/runtime/workspaces";
import { OpfsStorage, opfsWorkspaceDirectoryName } from "../fs/opfs.js";
import { assert, batch, rejects, type StorageContractCase } from "./storage-browser-helpers.js";
import type { StorageAllocationHooks } from "./storage-allocation.js";
import { idle, request, seed } from "./idle-workspace-fixtures.js";
import { gatedIndexedDB } from "./gated-indexeddb.js";

const selected = (name: string) => ({ mode: "fast", name }) as const;

async function writer(name: string, create: false | "new" = false, signal?: AbortSignal) {
  const opened = await openIdleWorkspace(selected(name), { writable: true, create, signal });
  assert(
    typeof opened !== "string" && opened.status === "open",
    `expected writer at ${name}, got ${opened}`,
  );
  return opened;
}

async function writableLifecycle(name: string): Promise<void> {
  const workspace = await writer(name, "new");
  try {
    assert((await listWorkspaceNames("fast")).includes(name), "discovery includes busy workspace");
    assert(
      !(await storedWorkspaces("fast")).includes(name),
      "idle listing excludes busy workspace",
    );
    assert(
      (await openIdleWorkspace(selected(name))) === "busy",
      "new workspace is exclusively owned",
    );
    await workspace.mkdirp("/project/empty");
    await workspace.writeFiles({ "/project/src/main": "source", "/project/stale": "old" });
    assert(await workspace.remove("/project/stale"), "stale file removed");
    assert(
      (await workspace.list("/project/src"))[0]?.size === 6,
      "idle listing reports current file size",
    );
    assert(
      (await workspace.resolvePath("/project/src/main"))?.path === "/project/src/main",
      "canonical path",
    );
    assert(
      (await workspace.readText("/project/src/main")) === "source",
      "writer reads its changes",
    );
    await rejects(workspace.readFile("/project/src/main", { maxBytes: 5 }), "maxBytes");
    await workspace.flush();
  } finally {
    await workspace.close();
  }
  assert(
    (await openIdleWorkspace(selected(name), { writable: true, create: "new" })) === "exists",
    "creation preserves existing IndexedDB",
  );
  const existing = await writer(name);
  try {
    assert((await existing.readText("/project/src/main")) === "source", "reopened durable bytes");
    await rejects(existing.delete(), "create-new");
    await existing.writeFile("/project/src/main", "updated");
    await existing.flush();
  } finally {
    await existing.close();
  }
  const reader = await idle(name);
  try {
    assert((await reader.readText("/project/src/main")) === "updated", "updated text persisted");
    const walk = reader.walk("/", { ignoreRoots: ["/project/src"] });
    const { entries, done } = await walk.next();
    assert(
      done && entries.every(({ path }) => !path.startsWith("/project/src")),
      "walk ignores selected subtree",
    );
  } finally {
    await reader.close();
  }
}

async function bulkImport(name: string): Promise<void> {
  const workspace = await writer(name, "new");
  const entries = Array.from({ length: 1500 }, (_, index) => [`/files/${index}`, `file ${index}`]);
  try {
    await workspace.writeFiles(Object.fromEntries(entries));
    await workspace.flush();
  } finally {
    await workspace.close();
  }
  const reader = await idle(name);
  try {
    assert((await reader.list("/files")).length === entries.length, "full import is durable");
    assert(
      (await reader.readText("/files/1499")) === "file 1499",
      "last imported file is readable",
    );
  } finally {
    await reader.close();
  }
}

async function abortAfterHandoff(name: string): Promise<void> {
  const controller = new AbortController();
  const workspace = await writer(name, "new", controller.signal);
  try {
    await workspace.writeFile("/incomplete", "staged");
    await workspace.flush();
    controller.abort(new Error("import cancelled"));
    await rejects(workspace.writeFile("/late", "bad"), "import cancelled");
    await rejects(workspace.flush(), "import cancelled");
    assert(
      (await openIdleWorkspace(selected(name))) === "busy",
      "aborted writer still owns claims",
    );
    let ran = false;
    const deleted = await workspace.delete({
      async beforeDelete() {
        ran = true;
        assert((await deleteWorkspace(selected(name))) === "busy", "rollback hook holds claims");
      },
    });
    assert(ran && deleted === "deleted", "aborted writer can roll back");
  } finally {
    await workspace.close();
  }
  assert((await openIdleWorkspace(selected(name))) === "missing", "rolled back storage is absent");
}

async function abortBeforeHandoff(name: string, cancel: "abort" | "timeout"): Promise<void> {
  const nativeOpen = IDBFactory.prototype.open;
  const gate = gatedIndexedDB(indexedDB);
  const controller = new AbortController();
  IDBFactory.prototype.open = function (dbName, version) {
    if (dbName === name && version !== undefined) return gate.factory.open(dbName, version);
    return version === undefined
      ? nativeOpen.call(this, dbName)
      : nativeOpen.call(this, dbName, version);
  };
  const opened = openIdleWorkspace(selected(name), {
    writable: true,
    create: "new",
    signal: controller.signal,
    openTimeoutMs: cancel === "timeout" ? 750 : 30000,
  });
  void opened.catch(() => {});
  try {
    await gate.ready;
    if (cancel === "abort") {
      controller.abort(new Error("open cancelled"));
      await rejects(opened, "open cancelled");
    } else {
      assert((await opened) === "busy", "timed out before handoff");
    }
    assert(
      (await openIdleWorkspace(selected(name))) === "busy",
      "late creation keeps the writer claim",
    );
  } finally {
    IDBFactory.prototype.open = nativeOpen;
    gate.release();
    const unexpected = await opened.catch(() => undefined);
    if (unexpected && typeof unexpected !== "string" && unexpected.status === "open")
      await unexpected.close();
  }
  // Wait behind rollback with a shared maintenance request without opening native IndexedDB.
  await waitForMaintenance(name);
  const retry = await writer(name, "new");
  try {
    assert(gate.closed === 1, "late native connection closed exactly once");
    assert((await retry.delete()) === "deleted", "retry can create and roll back");
  } finally {
    await retry.close();
  }
}

async function blockedDelete(
  name: string,
  action: "standalone" | "handle" | "indexeddb",
): Promise<void> {
  const workspace = await writer(name, "new");
  await workspace.writeFile("/file", "payload");
  await workspace.flush();
  if (action !== "handle") await workspace.close();
  if (action === "indexeddb") await corrupt(name);
  const blocker = await request(indexedDB.open(name));
  try {
    let hooks = 0;
    const options = {
      async beforeDelete() {
        hooks++;
        assert(
          (await openIdleWorkspace(selected(name))) === "busy",
          "the delete hook owns the claims",
        );
      },
    };
    const result = await beginDelete(name, action, workspace, options);
    if (action === "indexeddb") {
      assert(result === "busy", "IndexedDB-only reset reports native blocking as busy");
      assert(
        (await openIdleWorkspace(selected(name))) === "busy",
        "blocked reset retains its claim",
      );
      blocker.close();
      await waitForMaintenance(name);
      assert((await openIdleWorkspace(selected(name))) === "missing", "blocked reset completes");
      return;
    }
    assert(
      typeof result === "object" && result.status === "queued",
      "native blocking returns queued",
    );
    assert(hooks === 1, "hook ran once before native deletion");
    assert(
      (await openIdleWorkspace(selected(name), { writable: true, create: "new" })) === "busy",
      "recreation blocked until native settlement",
    );
    blocker.close();
    assert((await result.settled) === "deleted", "queued delete settled after release");
    const retry = await writer(name, "new");
    await retry.close();
  } finally {
    blocker.close();
    await workspace.close().catch(() => {});
  }
}

function beginDelete(
  name: string,
  action: "standalone" | "handle" | "indexeddb",
  workspace: WritableIdleWorkspace,
  options: { beforeDelete(): Promise<void> },
) {
  if (action === "handle") return workspace.delete(options);
  if (action === "indexeddb") return deleteUnreadableWorkspace(selected(name));
  return deleteWorkspace(selected(name), options);
}

async function stalledInspection(name: string): Promise<void> {
  await seed(name);
  const blocker = await request(indexedDB.open(name));
  const deletion = indexedDB.deleteDatabase(name);
  const blocked = Promise.withResolvers<void>();
  deletion.onblocked = () => blocked.resolve();
  const settled = request(deletion);
  try {
    await blocked.promise;
    let hook = false;
    assert(
      (await deleteWorkspace(selected(name), {
        openTimeoutMs: 250,
        beforeDelete() {
          hook = true;
        },
      })) === "busy",
      "native inspection behind an existing delete is bounded",
    );
    assert(!hook, "busy deletion did not run the hook");
    assert(
      (await openIdleWorkspace(selected(name))) === "busy",
      "late inspection still owns its claim",
    );
  } finally {
    blocker.close();
    await settled;
  }
  await waitForMaintenance(name);
  assert(
    (await openIdleWorkspace(selected(name))) === "missing",
    "late existing-only inspection creates nothing",
  );
}

function waitForMaintenance(name: string): Promise<void> {
  return navigator.locks.request(
    `bun-wasm:filesystem:indexeddb-maintenance:${name}`,
    { mode: "shared" },
    async () => {},
  );
}

async function failedDeleteHook(name: string, allocation?: StorageAllocationHooks): Promise<void> {
  await seed(name);
  const beforeDelete = () => {
    throw new Error("hook refused");
  };
  await rejects(deleteWorkspace(selected(name), { beforeDelete }), "hook refused");
  const existing = await idle(name);
  try {
    assert(
      (await existing.readText("/file")) === "saved source",
      "failed hook preserves saved data",
    );
  } finally {
    await existing.close();
  }
  const freshName = `${name}-fresh`;
  await allocation?.allocate({ kind: "indexeddb", name: freshName });
  const workspace = await writer(freshName, "new");
  try {
    await workspace.writeFile("/incomplete", "partial");
    await workspace.flush();
    await rejects(workspace.delete({ beforeDelete }), "hook refused");
    await rejects(workspace.readText("/incomplete"), "closed");
    const reopened = await idle(freshName);
    try {
      assert(
        (await reopened.readText("/incomplete")) === "partial",
        "hook rejection closes and releases the writer",
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await workspace.close().catch(() => {});
    await request(indexedDB.deleteDatabase(freshName));
  }
}

async function corrupt(name: string): Promise<void> {
  const database = await request(indexedDB.open(name));
  try {
    const tx = database.transaction(["metadata", "data"], "readwrite");
    tx.objectStore("metadata").put("waffle-indexeddb-future-format", "format");
    tx.objectStore("data").put(new Map([["raw", new Uint8Array([255, 0, 127])]]), "invalid-record");
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    database.close();
  }
}

async function recovery(name: string): Promise<void> {
  await seed(name);
  assert(
    (await deleteUnreadableWorkspace(selected(name), { scope: "all" })) === "readable",
    "reset preserves a readable workspace",
  );
  const valid = await idle(name);
  await valid.close();
  await corrupt(name);
  const opened = await openIdleWorkspace(selected(name));
  assert(
    typeof opened === "object" &&
      opened.status === "unreadable" &&
      opened.error.code === "INVALID_VFS_FORMAT",
    "typed unreadable workspace",
  );
  assert((await listWorkspaceNames("fast")).includes(name), "corrupt workspace stays discoverable");
  const records: WorkspaceRecoveryRecord[] = [];
  const exported = await exportWorkspaceRecovery(selected(name), {
    async write(record) {
      records.push(record);
      if (record.kind === "database")
        assert(
          (await deleteUnreadableWorkspace(selected(name), { scope: "all" })) === "busy",
          "reset cannot race recovery export",
        );
    },
  });
  const raw = records.find((record) => record.kind === "record" && record.key === "invalid-record");
  assert(
    exported === "exported" && raw?.kind === "record" && raw.value instanceof Map,
    "recovery exports the unreadable structured clone",
  );
  assert(String(raw.value.get("raw")) === "255,0,127", "recovery preserves opaque payload bytes");
  await rejects(
    exportWorkspaceRecovery(selected(name), {
      write: () => {
        throw new Error("sink rejected");
      },
    }),
    "sink rejected",
  );
  const still = await openIdleWorkspace(selected(name));
  assert(
    typeof still === "object" && still.status === "unreadable",
    "export does not repair or remove records",
  );
  assert(
    (await deleteUnreadableWorkspace(selected(name), { scope: "all" })) === "deleted",
    "explicit reset removes still-unreadable workspace",
  );
  assert((await openIdleWorkspace(selected(name))) === "missing", "storage missing after reset");
}

async function opfsCollision(name: string, allocation?: StorageAllocationHooks): Promise<void> {
  const root = await navigator.storage.getDirectory().catch(() => undefined);
  if (!root) return;
  const directory = opfsWorkspaceDirectoryName(name);
  await allocation?.allocate({ kind: "opfs-directory", name: directory });
  const opfs = await OpfsStorage.open(name, { root });
  try {
    await opfs.persist(batch(1, "opfs data"));
  } finally {
    await opfs.close();
  }
  try {
    assert(
      (await openIdleWorkspace(selected(name), { writable: true, create: "new" })) === "exists",
      "populated same-name OPFS prevents creation",
    );
    assert(
      (await openIdleWorkspace(selected(name))) === "missing",
      "OPFS collision did not create IndexedDB",
    );
    await seed(name);
    const blocker = await request(indexedDB.open(name));
    try {
      const result = await deleteWorkspace(selected(name));
      assert(
        typeof result === "object" && result.status === "queued",
        "raw connection blocks IndexedDB",
      );
      // Inspect the OPFS directory directly while Waffle still holds the OPFS claim.
      const dirs = await Array.fromAsync(root.keys());
      assert(!dirs.includes(directory), "OPFS removed before native IndexedDB blocked");
      blocker.close();
      await result.settled;
    } finally {
      blocker.close();
    }
  } finally {
    await OpfsStorage.delete(name, { root });
  }
}

export function idleWorkspaceAdminCases(
  allocation?: StorageAllocationHooks,
): StorageContractCase[] {
  return Array.of<StorageContractCase>(
    { label: "writable lifecycle persists and reopens", run: writableLifecycle },
    { label: "bulk import checkpoints all files", run: bulkImport },
    { label: "abort after handoff allows claim-bound rollback", run: abortAfterHandoff },
    {
      label: "abort before handoff rolls back late creation",
      run: (name) => abortBeforeHandoff(name, "abort"),
    },
    {
      label: "timeout before handoff rolls back late creation",
      run: (name) => abortBeforeHandoff(name, "timeout"),
    },
    {
      label: "full deletion settles after native blocking",
      run: (name) => blockedDelete(name, "standalone"),
    },
    {
      label: "rollback deletion settles after native blocking",
      run: (name) => blockedDelete(name, "handle"),
    },
    {
      label: "IndexedDB-only reset supports blocked UI",
      run: (name) => blockedDelete(name, "indexeddb"),
    },
    { label: "recovery export preserves corrupt records until reset", run: recovery },
    { label: "stalled native inspection returns busy before hook", run: stalledInspection },
    {
      label: "failed deletion hook preserves data and releases claims",
      run: (name) => failedDeleteHook(name, allocation),
    },
    {
      label: "OPFS collision and OPFS-first deletion",
      run: (name) => opfsCollision(name, allocation),
    },
  ).map(({ label, run }) => ({ label: `workspace admin ${label}`, run }));
}
