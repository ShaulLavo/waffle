import {
  deleteUnreadableWorkspace,
  deleteWorkspace,
  exportWorkspaceRecovery,
  listWorkspaceNames,
  openIdleWorkspace,
  type WorkspaceRecoveryRecord,
} from "@waffle-os/runtime/workspaces";
import { opfsWorkspaceDirectoryName } from "../fs/opfs.js";
import { encodeRecord } from "../fs/storage.js";
import { completed } from "../fs/storage/indexeddb-open.js";
import type { StorageAllocationHooks } from "./storage-allocation.js";
import { assert, batch, rejects, type StorageContractCase } from "./storage-browser-helpers.js";
import { idle, request, seed } from "./idle-workspace-fixtures.js";

const selected = (name: string) => ({ mode: "fast", name }) as const;

async function createLegacy(name: string, snapshot: unknown, data?: Uint8Array): Promise<void> {
  const opening = indexedDB.open(name, 1);
  opening.onupgradeneeded = () => {
    const metadata = opening.result.createObjectStore("metadata");
    opening.result.createObjectStore("journal");
    const payloads = opening.result.createObjectStore("data");
    metadata.put(1, "epoch");
    metadata.put(snapshot, 0);
    if (data) payloads.put(data, "file:1");
  };
  (await request(opening)).close();
}

async function rejectForeignOwnership(name: string): Promise<void> {
  await createLegacy(name, { foreign: "keep" });
  let accessed = false;
  const onAccess = () => {
    accessed = true;
  };
  const listed = (await listWorkspaceNames("fast")).includes(name);
  const exported = await exportWorkspaceRecovery(selected(name), { write: onAccess });
  const reset = await deleteUnreadableWorkspace(selected(name));
  const deleted = await deleteWorkspace(selected(name), { beforeDelete: onAccess });
  assert(!listed, "schema and slot keys do not establish ownership");
  assert(
    exported === "missing" && reset === "missing" && deleted === "missing",
    "foreign records cannot be exported, reset, or deleted",
  );
  assert(!accessed, "no recovery sink or hook ran for the foreign database");
  const opened = await openIdleWorkspace(selected(name));
  if (typeof opened === "object" && opened.status === "open") await opened.close();
  assert(opened === "missing", "foreign schema stays unopened");
  const db = await request(indexedDB.open(name));
  try {
    const value: unknown = await request(db.transaction("metadata").objectStore("metadata").get(0));
    assert(JSON.stringify(value) === '{"foreign":"keep"}', "foreign record survives reset");
  } finally {
    db.close();
  }
}

async function preserveLegacyWorkspace(name: string): Promise<void> {
  const { upserts, generation, root, data } = batch(1, "legacy source");
  const snapshot = await encodeRecord({ version: 1, generation, root, nodes: upserts });
  await createLegacy(name, snapshot, data.get("file:1"));
  assert(
    (await listWorkspaceNames("fast")).includes(name),
    "valid unmarked snapshot establishes ownership",
  );
  const existing = await idle(name);
  try {
    assert(
      (await existing.readText("/file")) === "legacy source",
      "unmarked workspace stays readable",
    );
  } finally {
    await existing.close();
  }
  const db = await request(indexedDB.open(name));
  try {
    const tx = db.transaction("data", "readwrite");
    const done = completed(tx);
    tx.objectStore("data").delete("file:1");
    await done;
  } finally {
    db.close();
  }
  assert(
    (await exportWorkspaceRecovery(selected(name), { write() {} })) === "exported",
    "intact legacy snapshot establishes ownership with missing payload data",
  );
  assert(
    (await deleteUnreadableWorkspace(selected(name))) === "deleted",
    "proven legacy database resets",
  );
}

async function recoverBeforeCheckpoint(
  name: string,
  open: Parameters<StorageContractCase["run"]>[1],
): Promise<void> {
  const backend = await open();
  await backend.close();
  const db = await request(indexedDB.open(name));
  try {
    const tx = db.transaction("metadata", "readwrite");
    const metadata = tx.objectStore("metadata");
    const done = completed(tx);
    const keys = request(metadata.getAllKeys());
    metadata.delete("format");
    await done;
    assert(!(await keys).some((key) => key === 0 || key === 1), "no checkpoint was written");
  } finally {
    db.close();
  }
  assert(
    (await listWorkspaceNames("fast")).includes(name),
    "unreadable fresh workspace stays listed",
  );
  const opened = await openIdleWorkspace(selected(name));
  if (typeof opened === "object" && opened.status === "open") await opened.close();
  assert(
    typeof opened === "object" && opened.status === "unreadable",
    "missing fresh format is unreadable",
  );
  const records: WorkspaceRecoveryRecord[] = [];
  const exported = await exportWorkspaceRecovery(selected(name), {
    write(record) {
      records.push(record);
    },
  });
  assert(exported === "exported", "fresh workspace can be exported");
  assert(
    records.some((record) => record.kind === "record" && record.key === "epoch"),
    "raw epoch exported",
  );
  assert(
    (await deleteUnreadableWorkspace(selected(name))) === "deleted",
    "fresh workspace can be reset",
  );
}

async function withOpfsInspectionFailure(work: () => Promise<unknown>): Promise<void> {
  const native = StorageManager.prototype.getDirectory;
  StorageManager.prototype.getDirectory = async () => {
    throw new DOMException("injected OPFS inspection failure", "UnknownError");
  };
  try {
    await work();
  } finally {
    StorageManager.prototype.getDirectory = native;
  }
}

async function attemptCreate(name: string): Promise<void> {
  const opened = await openIdleWorkspace(selected(name), { writable: true, create: "new" });
  if (typeof opened === "object" && opened.status === "open") await opened.close();
}

async function refuseUncertainOpfs(
  name: string,
  allocation?: StorageAllocationHooks,
): Promise<void> {
  const directory = opfsWorkspaceDirectoryName(name);
  await allocation?.allocate({ kind: "opfs-directory", name: directory });
  const root = await navigator.storage.getDirectory();
  const workspace = await root.getDirectoryHandle(directory, { create: true });
  let hook = false;
  const beforeDelete = () => {
    hook = true;
  };
  try {
    const file = await workspace.getFileHandle("saved", { create: true });
    const writable = await file.createWritable();
    await writable.write("OPFS source");
    await writable.close();
    await rejects(
      withOpfsInspectionFailure(() => attemptCreate(name)),
      "injected OPFS inspection failure",
    );
    assert(
      !(await indexedDB.databases()).some((database) => database.name === name),
      "create left IndexedDB absent",
    );
    await seed(name);
    await rejects(
      withOpfsInspectionFailure(() => deleteWorkspace(selected(name), { beforeDelete })),
      "injected OPFS inspection failure",
    );
    assert(!hook, "delete hook did not run");
    assert((await (await file.getFile()).text()) === "OPFS source", "OPFS content survives");
    const saved = await idle(name);
    try {
      assert((await saved.readText("/file")) === "saved source", "IndexedDB file survives");
    } finally {
      await saved.close();
    }
  } finally {
    await root.removeEntry(directory, { recursive: true });
  }
}

async function allowIndexedDbScopeWithoutOpfs(name: string): Promise<void> {
  await rejects(
    openIdleWorkspace(selected(name), {
      writable: true,
      create: "new",
      scope: "invalid" as "indexeddb",
    }),
    /Workspace storage scope/,
  );
  await rejects(
    deleteWorkspace(selected(name), { scope: "invalid" as "indexeddb" }),
    /Workspace storage scope/,
  );
  let hook = false;
  await withOpfsInspectionFailure(async () => {
    const created = await openIdleWorkspace(selected(name), {
      writable: true,
      create: "new",
      scope: "indexeddb",
    });
    assert(
      typeof created === "object" && created.status === "open",
      "indexeddb create succeeds without OPFS",
    );
    try {
      await created.writeFile("/hello.txt", "indexeddb-only");
      await created.flush();
    } finally {
      await created.close();
    }
    const existing = await openIdleWorkspace(selected(name), {
      writable: true,
      create: false,
      scope: "indexeddb",
    });
    assert(
      typeof existing === "object" && existing.status === "open",
      "indexeddb reopen succeeds without OPFS",
    );
    try {
      assert((await existing.readText("/hello.txt")) === "indexeddb-only", "written file persists");
    } finally {
      await existing.close();
    }
    const deleted = await deleteWorkspace(selected(name), {
      scope: "indexeddb",
      beforeDelete: () => {
        hook = true;
      },
    });
    const settled = typeof deleted === "object" ? await deleted.settled : deleted;
    assert(settled === "deleted", "indexeddb delete succeeds without OPFS");
    assert(hook, "beforeDelete ran under indexeddb scope");

    // Mutating options.scope synchronously after invocation cannot downgrade a captured "all" claim.
    const mutableCreate: {
      writable: true;
      create: "new";
      scope: "indexeddb" | "all";
    } = { writable: true, create: "new", scope: "all" };
    const createAttempt = openIdleWorkspace(selected(name), mutableCreate);
    mutableCreate.scope = "indexeddb";
    await rejects(createAttempt, /OPFS inspect/);

    const mutableDelete: { scope: "indexeddb" | "all" } = { scope: "all" };
    const deleteAttempt = deleteWorkspace(selected(name), mutableDelete);
    mutableDelete.scope = "indexeddb";
    await rejects(deleteAttempt, /OPFS inspect/);
  });
}

export function idleOwnershipCases(allocation?: StorageAllocationHooks): StorageContractCase[] {
  return [
    { label: "similar foreign schema has no recovery authority", run: rejectForeignOwnership },
    { label: "checksummed legacy storage keeps recovery authority", run: preserveLegacyWorkspace },
    { label: "unreadable creation precedes the first checkpoint", run: recoverBeforeCheckpoint },
    {
      label: "uncertain OPFS blocks create and delete",
      run: (name) => refuseUncertainOpfs(name, allocation),
    },
    {
      label: "indexeddb scope creates, reopens, and deletes without inspecting OPFS",
      run: allowIndexedDbScopeWithoutOpfs,
    },
  ];
}
