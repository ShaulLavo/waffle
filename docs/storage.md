# Storage ownership and lifecycle

Select product guarantees with `createRuntime({ filesystem: { mode: "fast", name, whenBusy } })`.
FAST preserves existing IndexedDB workspaces in contexts that admit the FAST backend. SAFE is
reserved and rejects with typed `UNSUPPORTED_VFS` until its durable-ACK engine lands.
Backend names are diagnostics and internal test controls, not public product choices.
See [vfs.md](vfs.md) for immutable descriptors, limitations and format identities.

The current IndexedDB implementation defaults to `"takeover"`; `"wait"` queues instead,
and `"attach"` shares one live Host across same-origin tabs over `BroadcastChannel`.
Takeover uses lock stealing and epoch fencing. The internal OPFS checkpoint implementation
defaults to `"wait"` and also supports `"attach"`: stealing a Web Lock cannot displace
another worker's exclusive sync-access handles, so OPFS uses cooperative step-down for
responsive Hosts and cancellable waiting while a hard-frozen Host holds native handles.
With `"takeover"` or `"wait"`, both are exclusive-owner implementations; with `"attach"`,
one elected Host serves all attached tabs with linearizable live state within each Host term.
Ordinary writes acknowledge in memory. A completed `flush()` or `sync()` makes the
selected checkpoint durable across abrupt failover.

A wait-policy instance queues one exclusive Web Lock request, with no stealing or repeated
attempts. `runtime.filesystem.state.status` is `"opening"`, `"waiting"`, `"ready"`, `"failed"`
or `"disposed"`. `filesystem.onStateChange` (also accepted in filesystem initialization)
observes these typed transitions. Waiting lasts until the workspace is ready, which can
include loading and recovery after ownership is granted. An uncontended open may also briefly
pass through waiting; it is not a storage error. Once the current owner closes or crashes, the
same instance acquires ownership, loads the saved workspace and becomes ready without a reload. A frozen or hidden owner can hold
its lock indefinitely. Several waiters acquire ownership in Web Locks queue order.

File operations issued while opening/waiting remain pending and execute only after ownership
and recovery. No guest filesystem request is served before ownership. Cancellation does not
replay any operation: `await runtime.dispose()` cancels pending startup through the worker's
`AbortSignal`, including an unresolved IndexedDB open under either busy policy. IndexedDB cannot
abort an open request itself; a late success closes its database without requesting ownership or
publishing a backend. Disposal revokes queued filesystem operations with `FilesystemError` errno 11
(`ECANCELED`), and waits for abort/cleanup acknowledgement before terminating. A direct
`SharedFilesystem` owner uses `await fs.dispose()` instead. Disposal is idempotent. An acquired
OPFS backend still closes its handles before releasing its lock. Real storage failures remain
fatal and appear as `state.status === "failed"` with `state.error`. An IndexedDB deletion or
upgrade closes and cancels a waiting connection, rather than leaving the database blocked.

`SharedFilesystem({ mode: "memory" })` selects a disposable memory-only filesystem; `name`
selects isolated storage for tests/workspaces. The worker is not a power-loss-safe host
filesystem beyond the browser's storage guarantees; closing a page without a completed flush
may lose its uncommitted edits.

Flush does not protect against origin eviction, user-cleared site data or loss of the
browser profile. An embedding page may request `navigator.storage.persist()` after
startup and report granted, denied or unavailable; Waffle does not request it on the
startup path. A grant is browser policy, not universal protection against data loss.
[Internal OPFS qualification](opfs-qualification.md) records backend-specific controls.

## Durable file writes

`await runtime.filesystem.writeFileDurable(path, bytes, options)` accepts the same arguments
as `writeFile`. The persistent filesystem applies the write and captures its checkpoint in
one mutation turn. The call resolves after storage commits that checkpoint. Its receipt
contains the owner incarnation (`ownerId`), the write's sequence within that owner
(`operation`, a bigint), and the committed checkpoint number (`generation`). A later write
can supersede the file in memory or in a later checkpoint.

If the owner changes before it can confirm the write, the promise rejects with
`DurableWriteError` code `OWNER_LOST`. The write may have committed before the reply was
lost. A replacement owner's flush cannot confirm it. Waffle never replays an applied
write across handoff. A storage quota failure rejects with
`DurableWriteError` code `QUOTA_EXCEEDED`. The write can remain visible in memory after
a failed commit. Keep a recovery copy until the write's own promise resolves. Filesystem
validation errors, such as `EEXIST` on an exclusive write, still reject that call with the
corresponding filesystem errno.

Memory mode rejects durable writes with `ENOTSUP`. Browser storage and eviction guarantees
apply to both receipts and flushes.

## Ordinary ready shutdown

A ready ordinary persistent `SharedFilesystem` revokes new work immediately when
`dispose()` starts. Repeated calls return the original promise. The page keeps its
root and Worker until the original service shutdown ACK and root section fence
finish. A failed ACK or Worker error rejects that promise and retains the failed
owner. A success ACK followed by an error before the fence finishes still fails.

Ownership loss after readiness also rejects the original disposal promise with the
same error object as the failed page state. It does not send a new dispose request,
claim a cleanup ACK, or terminate the failed owner. The storage-lock browser test
checks that the original native Worker remains live, then awaits page teardown.
Takeover lets the successor run and read flushed data. That does not prove that the
failed owner's backend closed successfully or independently observe Worker death.

The service joins admitted preparations, requests, maintenance and section fences
before releasing pins and closing its backend. `PersistentBackend.close()` also
returns one original promise, rejects new work, and joins admitted reads/checkpoints
before its final durable save and native storage close. A failed drain or final save
does not initiate native close. A failed native close remains the original failure.
These ordinary paths do not finalize private publication owners.

## Inspect, seed, and delete idle workspaces

Import idle workspace administration from `@waffle-os/runtime/workspaces` on landing pages and recovery UIs. It is verified in CI never to import `runtime.ts`, `process-broker`, or `shared-fs` (99.3 KB gzip standalone).

- `listWorkspaceNames("fast")` returns discovery candidates, including names whose native connection is busy or unreadable, so a UI can show live-tab badges or recovery actions.
- `storedWorkspaces("fast")` validates FAST storage and returns only currently readable, idle workspace names.
- `openIdleWorkspace(selection, options)` opens a read-only handle (`IdleWorkspace`, `status: "open"`) or, with `{ writable: true }` / `{ writable: true, create: "new" }`, a lock-held `WritableIdleWorkspace` under both IndexedDB and OPFS exclusive claims by default (`scope: "all"`). Pass `scope: "indexeddb"` for IndexedDB-only fast-mode callers (for example in browser contexts where OPFS is unavailable): that skips OPFS claim and same-name OPFS collision checks and leaves any same-name OPFS directory untouched. The result can also be `"busy"`, `"missing"`, `"exists"` (for a create collision), or `{ status: "unreadable", error }`.
- `exportWorkspaceRecovery()` streams raw IndexedDB records from a verified unreadable workspace and leaves the stored workspace intact.
- `deleteUnreadableWorkspace(selection, { scope })` takes a fresh claim and checks that the workspace is still unreadable (`INVALID_VFS_FORMAT`) before removing it. It defaults to IndexedDB only; pass `scope: "all"` to include named OPFS storage.
- `deleteWorkspace(selection, { beforeDelete, signal, openTimeoutMs, scope })` defaults to `scope: "all"`, claiming both stores before running `beforeDelete`, removing OPFS first and then IndexedDB, and returning `{ status: "queued", settled }` if an external raw connection blocks native deletion while claims stay held. Pass `scope: "indexeddb"` for IndexedDB-only fast-mode callers to claim and delete only IndexedDB (still returning `{ status: "queued", settled }` on native blocking, while leaving any same-name OPFS directory intact).

```ts
import { listWorkspaceNames, openIdleWorkspace } from "@waffle-os/runtime/workspaces";

for (const name of await listWorkspaceNames("fast")) {
  const workspace = await openIdleWorkspace({ mode: "fast", name });
  if (typeof workspace === "string") continue;
  if (workspace.status === "unreadable") {
    console.warn(name, "is unreadable:", workspace.error.code);
    continue;
  }
  const cursor = workspace.walk("/", { ignoreRoots: ["/app/node_modules"] });
  try {
    for (;;) {
      const page = await cursor.next();
      console.log(page.entries);
      if (page.done) break;
    }
  } finally {
    await cursor.close();
    await workspace.close();
  }
}
```

Read-only handles do not create, upgrade, or repair storage. Opening and reading use only readonly transactions, allocate no epoch or file identity, and perform no migration, garbage collection, or recovery commit. A legacy or recovered tree is inspected in place, including when the origin refuses new writes. Payload corruption is reported when its bytes are read.

To create a workspace under an exclusive claim, pass `{ writable: true, create: "new" }` (default `scope: "all"` claims both stores; `scope: "indexeddb"` claims only IndexedDB and skips OPFS collision checks). The returned `WritableIdleWorkspace` can populate and flush it before releasing the claim, or call `delete()` to roll back under the handle's existing claims.

```ts
import { createRuntime } from "@waffle-os/runtime";
import {
  deleteUnreadableWorkspace,
  exportWorkspaceRecovery,
  type WorkspaceRecoveryRecord,
} from "@waffle-os/runtime/workspaces";

// Application-provided: resolves only after a confirmed, lossless save (for example writing
// to a user-selected File System Access handle or confirmed remote upload, not merely
// triggering a browser download that may still fail or be cancelled).
declare function saveRecoveryBackup(
  name: string,
  records: readonly WorkspaceRecoveryRecord[],
): Promise<void>;

let runtime = createRuntime({ filesystem: { mode: "fast", name } });
const failure = await runtime.filesystem.ready().then(
  () => undefined,
  (error) => error,
);
if (failure?.code === "INVALID_VFS_FORMAT" && confirm("Export recovery data and start fresh?")) {
  // Disposing a failed runtime rethrows its startup error; rethrow only unexpected failures.
  await runtime.dispose().catch((disposeError) => {
    if (disposeError !== failure) throw disposeError;
  });
  const records: WorkspaceRecoveryRecord[] = [];
  const exported = await exportWorkspaceRecovery(
    { mode: "fast", name },
    {
      write: (record) => {
        records.push(record);
      },
    },
  );
  if (exported !== "exported") {
    console.warn("Skipped delete; recovery export returned:", exported);
  } else {
    // Wait for your confirmed, lossless save before deleting IndexedDB.
    await saveRecoveryBackup(name, records);
    // Default scope removes IndexedDB only, matching what exportWorkspaceRecovery saved.
    const result = await deleteUnreadableWorkspace({ mode: "fast", name });
    const finalResult = typeof result === "object" ? await result.settled : result;
    if (finalResult === "deleted" || finalResult === "missing") {
      runtime = createRuntime({ filesystem: { mode: "fast", name } });
    } else {
      // "busy" (another tab claimed it) or "readable" (recovered before reset)
      console.warn("Workspace was not deleted:", finalResult);
    }
  }
}
```

Every ordinary IndexedDB connection acquires shared maintenance ownership before opening the
database or requesting its writer lock. Ordinary runtimes can still take over from each other.
An accepted idle view holds exclusive maintenance ownership until it closes or its deletion settles. Ordinary opening waits behind it, including default takeover. A hidden or frozen
runtime remains busy. A frozen idle owner can delay ordinary opening until it closes or
its browser context exits.

`walk(path = "/", { signal, ignoreRoots })` includes the selected entry and every descendant
without traversing symlinks. Each page has at most 256 entries. `done: true` means exhaustive
completion; later calls return empty completed pages. Entries expose absolute `path`, `kind`,
view-local `ino`, whole-tree `nlink`, permission `mode`, byte `size`, and `mtime` in Unix
milliseconds. Symlinks also expose `target`. Legacy permission defaults are resolved to
`0700` for directories and `0600` for other entries. Empty directories and sockets remain
visible. Shared file inodes identify hard links. Directory link counts describe references in
the stored tree, with one reference for the root.

Ignored roots are exact absolute canonical paths. Empty components, repeated or trailing
slashes, `.` and `..` components, relative paths and NUL are rejected with `TypeError`.
`"/"` is a valid canonical path but cannot exclude the selected root. An ignored root equal
to or above the selected entry rejects with `RangeError`. A strict descendant root and its
whole subtree are omitted before descendant traversal. Ancestors and similarly prefixed
siblings remain visible. Disjoint, duplicate and overlapping roots are harmless. Options are
snapshotted when the cursor is created. Closing or cancelling a cursor releases its traversal
state. Every page checks cancellation and handle lifetime.

`readFile(path, { maxBytes = 8388608, signal })` returns complete copied bytes, or `undefined`
for a missing ordinary file. It matches runtime path and permission semantics. `maxBytes`
must be an integer from zero through 8 MiB. A larger stored file rejects with `RangeError`
before loading its payload. Cancellation rejects with `signal.reason`; reads never truncate.
`listFiles(path)` remains a regular-file convenience and omits empty directories and non-file
entries. A preservation tool must inspect all retained metadata and total sizes before reading
payloads, and refuse entries its restore writer cannot recreate.

`evict()` closes the inspection connection and removes the entire database while retaining
maintenance ownership. It resolves only on native deletion success. A blocking external
connection can return a queued deletion while the claim stays held until the native request settles. A
concurrent `close()` joins that same operation. `close()` without deletion releases resources
without changing storage, and repeated calls return the same promise. Always close cursors
and handles in `finally`, including after a read or preservation failure. Once an idle handle
closes, its inspection methods reject.

## Broker-confirmed lock release

Successful maintenance and publication guard releases join the native request and
one query on the releasing context's Web Locks manager. Idle workspace close also
confirms its writer after maintenance cleanup. This prevents a renderer-complete
release from reporting success while Chromium's broker still holds the lease.
The query result is unused. It does not acquire a lock, wait for active holders,
retry, or add guest authority. Chromium may evict unrelated same-origin holders
from the back-forward cache when it notifies them of query contention.

A failed required confirmation rejects close, delete or guard release. Repeating
close or release retains that first outcome without another query. If independent
cleanup also fails, the original operation error is retained first, including a
falsy thrown value. Failed native close or outstanding physical work continues to
retain ownership under the existing shutdown contract.
