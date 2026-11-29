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

## Inspect and delete an idle workspace

Import idle workspace administration from `@waffle-os/runtime/workspaces`.
`listWorkspaceNames("fast")` returns discovery candidates, including names whose native
connection is busy. Use `openIdleWorkspace()` to check each name. A handle with
`status: "open"` holds an exclusive claim until it closes. The result can also be
`"busy"`, `"missing"`, `"exists"` for a create collision, or `{ status: "unreadable", error }`.

```ts
import { listWorkspaceNames, openIdleWorkspace } from "@waffle-os/runtime/workspaces";

for (const name of await listWorkspaceNames("fast")) {
  const workspace = await openIdleWorkspace({ mode: "fast", name });
  if (typeof workspace === "string" || workspace.status !== "open") continue;
  const cursor = workspace.walk("/");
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

Read-only handles do not create, upgrade, or repair storage. To create a workspace
under an exclusive claim, pass `{ writable: true, create: "new" }`. The returned handle
can populate and flush it before releasing the claim, or call `delete()` to roll back.

`exportWorkspaceRecovery()` streams raw IndexedDB records from a verified unreadable
workspace and leaves the stored workspace intact. `deleteUnreadableWorkspace()` takes
a fresh claim and checks that the workspace is still unreadable before removing it.
It defaults to IndexedDB only. Pass `scope: "all"` to include named OPFS storage.
`deleteWorkspace()` claims both stores before it runs `beforeDelete` and removes OPFS
first. A result with `status: "queued"` carries a `settled` promise for native deletion
and claim release.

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
