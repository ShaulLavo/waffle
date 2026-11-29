# Persist the filesystem

Keep files across page reloads with `mode: "fast"`, confirm durable commits with `flush()` or `writeFileDurable()`, share a workspace across tabs with `whenBusy: "attach"`, and manage saved workspaces without booting the runtime.

## Choose a mode

`mode` selects a durability guarantee, not a browser storage API.

| Mode | Behavior | Use it for |
| --- | --- | --- |
| `"memory"` (default) | Volatile shared-memory tree. Nothing survives the page. | Tests, demos, and ephemeral runtimes. |
| `"fast"` | Writes return from memory; checkpoints commit to IndexedDB on schedule, `flush()`, or `writeFileDurable()`. | Workspaces that survive reloads. |
| `"safe"` | Reserved synchronous durable-ACK mode. Throws `VfsError` (`UNSUPPORTED_VFS`). | Planned. |

`createRuntime()` defaults to `mode: "memory"` so demos and tests never touch IndexedDB accidentally. Pass `mode: "fast"` explicitly for persistence. `name` defaults to `"waffle-workspace"`. See [Filesystem modes](../vfs.md) for format details.

## Save writes and confirm durability

Ordinary `writeFile()` calls return as soon as shared memory holds the new bytes. Call `flush()` to wait for the checkpoint, or `writeFileDurable()` to apply and commit a write in one generation-bound receipt:

```ts
import { createRuntime } from "@waffle-os/runtime";

const runtime = createRuntime({
  filesystem: { mode: "fast", name: "notes" },
});

try {
  const existing = await runtime.filesystem.readText("/visits.txt");
  const visits = Number(existing ?? "0") + 1;

  // Applies the write and resolves only after IndexedDB commits that checkpoint.
  const receipt = await runtime.filesystem.writeFileDurable("/visits.txt", String(visits));
  document.body.textContent = `visit ${visits} (generation ${receipt.generation})`;
} finally {
  await runtime.dispose();
}
```

If ownership changes before the commit confirms, `writeFileDurable()` rejects with `DurableWriteError` (`code: "OWNER_LOST"`). If browser storage quota blocks the commit, it rejects with `DurableWriteError` (`code: "QUOTA_EXCEEDED"`).

## Coordinate multiple tabs

`whenBusy` controls what happens when two tabs open the same `"fast"` workspace:

- `"takeover"` (IndexedDB default): the newer tab steals the Web Lock and fences the older tab (`state.status === "failed"`, `ownershipLost === true`).
- `"wait"`: the newer tab queues in FIFO order until the current owner closes.
- `"attach"`: one elected Host tab owns storage while Peer tabs proxy live reads, writes, and watches over `BroadcastChannel`, with automatic failover if the Host tab closes.

```ts
import { createRuntime } from "@waffle-os/runtime";

const runtime = createRuntime({
  filesystem: {
    mode: "fast",
    name: "shared-workspace",
    whenBusy: "attach",
    onStateChange: (state) => {
      console.log("filesystem state:", state.status, "lost:", runtime.filesystem.ownershipLost);
    },
  },
});

await runtime.filesystem.ready();
```

## Watch for filesystem changes

Subscribe recursively to committed edits from both page code and guest workers with `runtime.filesystem.watch()`:

```ts
const watcher = runtime.filesystem.watch("/workspace", {
  recursive: true,
  resyncOnFirstOpen: true,
  onEvents: (events) => {
    for (const event of events) console.log(event.type, event.name);
  },
  onResync: (reason) => {
    console.log("reconcile tree after:", reason);
  },
});

await watcher.ready;
// Later:
watcher.dispose();
```

`onEvents` and `onResync` execute sequentially so async UI refreshes never race. After overflow or multi-tab failover, Waffle establishes the replacement watch first and then calls `onResync("overflow" | "reconnected")`.

## Manage idle workspaces without booting `runtime.ts`

Import `@waffle-os/runtime/workspaces` on landing pages or storage managers. It is CI-verified never to import `runtime.ts`, `process-broker`, or `shared-fs`:

```ts
import {
  deleteUnreadableWorkspace,
  exportWorkspaceRecovery,
  listWorkspaceNames,
  openIdleWorkspace,
  type WorkspaceRecoveryRecord,
} from "@waffle-os/runtime/workspaces";

// Application-provided: resolves only after a confirmed, lossless save (for example writing
// to a user-selected File System Access handle or confirmed remote upload, not merely
// triggering a browser download that may still fail or be cancelled).
declare function saveRecoveryBackup(
  name: string,
  records: readonly WorkspaceRecoveryRecord[],
): Promise<void>;

// Non-blocking discovery: keeps busy and unreadable rows visible
const names = await listWorkspaceNames("fast");

// Seed a brand-new workspace under exclusive IndexedDB + OPFS claims
const idle = await openIdleWorkspace(
  { mode: "fast", name: "ws-1" },
  { writable: true, create: "new" },
);
if (idle !== "busy" && idle !== "missing" && idle !== "exists" && idle.status === "open") {
  let flushed = false;
  try {
    await idle.writeFile("/README.md", "# New workspace\n");
    await idle.flush();
    flushed = true;
  } catch (error) {
    try {
      const rollback = await idle.delete();
      if (typeof rollback === "object") await rollback.settled;
    } catch {
      // Preserve the original write/flush failure below.
    }
    throw error;
  }
  if (flushed) await idle.close();
}

// Export and durably save raw IndexedDB records before resetting an unreadable workspace
if (confirm("Export recovery data and reset old-ws?")) {
  const backup: WorkspaceRecoveryRecord[] = [];
  const exported = await exportWorkspaceRecovery(
    { mode: "fast", name: "old-ws" },
    {
      write: (record) => {
        backup.push(record);
      },
    },
  );
  if (exported !== "exported") {
    console.warn("Skipped delete; recovery export returned:", exported);
  } else {
    // Wait for your confirmed, lossless save before deleting IndexedDB.
    await saveRecoveryBackup("old-ws", backup);
    // Default scope deletes IndexedDB only (matching exportWorkspaceRecovery); pass
    // { scope: "all" } only if you also intend to remove same-name OPFS storage.
    const outcome = await deleteUnreadableWorkspace({ mode: "fast", name: "old-ws" });
    const finalOutcome = typeof outcome === "object" ? await outcome.settled : outcome;
    console.log("reset result:", finalOutcome, "exported records:", backup.length);
  }
}
```

See [Storage ownership and lifecycle](../storage.md) for lock ordering, queued deletions, and disposal guarantees.
