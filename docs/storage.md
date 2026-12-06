# Storage ownership and lifecycle

## A runtime's own workspace

The runtime owns its filesystem worker and, for a persistent root, the workspace lease. Pick the
root with `filesystem.storage`, `filesystem.name` and `filesystem.onBusy` (see
[Filesystem storage](vfs.md)).

```ts
const runtime = createRuntime({
  filesystem: { storage: "indexeddb", name: "project", onBusy: "wait" },
});
await runtime.filesystem.ready();
```

`ready()` resolves once the kernel worker has mounted the root, and rejects with the startup error,
such as `VfsError` code `WORKSPACE_BUSY` or `UNSUPPORTED_FORMAT`. `runtime.filesystem.state.status`
moves through `"opening"`, `"ready"`, `"failed"` and `"disposed"`.

If the kernel worker stops by an uncaught error or a silent `self.close()`, pending and later calls
reject, the status becomes `"failed"`, and `dispose()` still completes. The page learns of a silent
exit from a Web Lock the worker holds for its whole life. The watch starts when the worker's answer
that it holds the lock reaches the page: an answer the worker sent before it stopped still counts,
so only a worker whose answer never arrives goes undetected, and a script that fails to load still
reports an error. Other code on the origin can steal that lock, which fails the filesystem the same
way; it cannot let a second kernel write to the workspace while the first one runs. Code that
steals the lock can also hide a later silent exit, since the worker reports the theft only while it
runs; the workspace lease, which the worker holds until it really ends, keeps the data safe.

`flush()` syncs the root. `writeFileDurable()` writes and syncs one file. `runtime.dispose()` stops
the processes, retires the guest lanes, closes the volumes and releases the lease, so the next
owner can open the workspace.

## Workspaces without a runtime

`@waffle-os/runtime/workspaces` exports `createWorkspacesApi(deps)`. It manages workspaces without
loading `runtime.ts`, for example on a landing page that lists saved projects. The caller supplies
the catalog store and the volume lease provider, plus an optional cross-tab coordination channel
and removal backend.

| Method                     | What it does                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `create({ name })`         | Records a new workspace in the catalog.                                                           |
| `list()`, `inspect(id)`    | Read the catalog only. With `{ liveness: true }` they also report `openElsewhere`.                |
| `setMetadata(id, data)`    | Replaces the app's metadata on the catalog row, without opening the workspace.                    |
| `open(id, options)`        | Takes the exclusive lease and returns a session with a `RootedFilesystem`. Honors `onBusy`.       |
| `requestTakeover(id)`      | Asks the current holder, over the coordination channel, to flush and release.                     |
| `remove(id)`               | Takes exclusive authority, marks the volume deleting, removes its data, then updates the catalog. |
| `export(id)`               | Returns a `ReadableStream` of a `WAFDA001` archive.                                               |
| `import(stream, { name })` | Builds a new workspace from a `WAFDA001` archive and adds it to the catalog only once it is done. |

`requestTakeover` resolves `{ status: "released", lastCommit }` when the holder let go, or
`{ status: "busy", reason }` with `reason` `"unresponsive"`, `"flush-failed"` or `"declined"`. It returns with the
lease free; call `open` to take it. `remove` needs the optional removal backend and fails with
`ENOTSUP` without one. An interrupted removal finishes on the next attempt.

A removal can also stop before it finishes, for example when the page closes while `remove` is
still `queued`. The catalog keeps the removed id hidden from `list()` and `open`, and its
`listRecords()` read reports it as `pendingRemovals` beside the records. The next `list()` or
`create()` finishes those removals in the background, without delaying the call, under the same
exclusive lock `remove` takes. A workspace another owner holds is left alone until a later sweep.
Once the sweep holds `id`'s lock, the first `remove(id)` returns that removal's result or failure,
honoring its own `timeoutMs`, and any other caller fails `EBUSY` until it settles. A sweep refused
the lock leaves `remove(id)` to try the removal itself, unless its `signal` aborted meanwhile.

`remove` and the sweep never delete a volume that a newer Waffle wrote. Under the lock, a browser
workspace whose IndexedDB control record names a newer schema fails with `UNSUPPORTED_FORMAT`
before anything changes, and its tombstone stays pending for a build that can read it. The control
record alone decides: lost superblock slots or a missing root under a newer schema still refuse,
even though opening that volume reports `CORRUPT_DISK`. A malformed control record counts as damage
to a version 1 volume, as it does when opening one, so the removal goes ahead.

## Consenting to a takeover

An owner can ask to be consulted before it loses its workspace. Pass `onReleaseRequest` in
`workspaceOwnership` (for a runtime) or in the `open` options (for a session). When another owner
calls `requestTakeover`, Waffle calls it while every disk is still open, so the owner can save
what it needs, for example unsaved drafts, before anything closes. It answers `"release"` to let
the workspace go or `"decline"` to keep it. A throw, a rejection, or no answer within
`releaseTimeoutMs` (default 1,000 ms) declines too, and aborts the request's `signal`. A declined
takeover leaves the owner running and returns `{ status: "busy", reason: "declined" }`; the next
request asks again. Without a handler, a takeover releases at once. Give `requestTakeover` a
`timeoutMs` longer than the owner's `releaseTimeoutMs` plus its final flush.

When a runtime's disposal begins, it first asks its filesystem kernel to end every wait that only
another owner, a change or the page could end. Waits for another owner's workspace lock, a
startup's included, fail `ECANCELED`. The kernel interrupts every blocking file lock wait, and any
later one that would block: a lock on a page file handle fails `EINTR`. A guest's `flock` or
`fcntl` wait is interrupted the same way, but the guest sees `EINTR` only while its lane can still
answer; disposal retires a runtime's guest lanes, so those guests see `OWNER_LOST`. Watch reads end,
a later read of an ended watch included, and a watch opened later ends at once. A takeover request
the page's release handler has not decided is declined: the handler's `signal` aborts and no
further workspace is asked. Once the page's own work is done, the kernel also interrupts any guest
still waiting on a pipe, terminal or socket, so a filesystem used without a runtime ends those waits
too. From then on the kernel may go
`filesystem.shutdownTimeoutMs` (default 10,000 ms) without answering while any request waits on it,
final flush included; each answer restarts that time. Waits on guest code, such as an open
filesystem section, never count. A kernel still silent then, or one that cannot be sent that first
request, is stopped, which releases its workspace locks, and `dispose()` rejects saying writes it
had not synced may be lost. Raise it for a workspace whose final flush takes longer. Both timeouts take a number of milliseconds from 0 to 2,147,483,647, the
longest delay a timer honors; anything else, `null` included, fails `EINVAL`.

Requests that arrive while the owner is deciding join that decision, so the handler runs once per
round. A runtime gives up all its workspaces together, so its handler is called once for each
mounted workspace, in mount order, and one decline keeps them all. From the moment a request
arrives until the round ends, new mounts fail `EBUSY` without waiting for any workspace; a mount
already attaching finishes first and is asked about too. `releaseTimeoutMs` covers the whole
round, and a `"release"` that arrives after it declines. A page
that only gets the request after that deadline, for example a background tab waking up, declines
without calling the handler. A runtime whose `ready()` has not resolved is not asked: the takeover
cancels its startup, commits and releases what it had mounted, and only then fails `ready()`.

```ts
const runtime = createRuntime({
  mounts: [{ at: "/", type: "diskfs", workspace: id }],
  workspaceOwnership: {
    releaseTimeoutMs: 2_000,
    onReleaseRequest: async () => ((await saveDraftsToRecovery()) ? "release" : "decline"),
  },
});
```

## Open elsewhere

`list({ liveness: true })` and `inspect(id, { liveness: true })` add `openElsewhere` to each entry:
whether another owner holds the workspace's lock right now, such as a runtime in another tab or
this page's own runtime. Sessions and exports the same workspaces API object holds do not count.
Only an exclusive hold counts: a takeover's shared probe is not an owner. Waffle reads this with
`navigator.locks.query()`, and in Chromium a query evicts every page of the origin that holds a
Web Lock from the back/forward cache. That is why a plain `list()` or `inspect()` never touches
Web Locks, and an empty catalog or a missing id never queries even when asked. A denied query
fails with `EACCES`, any other failure with `EIO`. The answer is a snapshot for display: the owner
may let go a moment later, and `open()` with its `EBUSY` decides who owns the workspace.

## App metadata

Each catalog row carries `metadata`, a JSON object the app defines, and `metadataVersion`, which
starts at 1 and grows with every write. A landing page reads both from `list()` without mounting
any disk. `create({ name, metadata })` sets the first value and `setMetadata(id, data)` replaces it.
The last write wins; pass `{ ifVersion }` to write only over the version you read, which otherwise
fails `ESTALE`. Waffle stores a copy of values JSON carries exactly, read once from plain objects'
and arrays' own data properties, including JSON parsed in an iframe or worker. `undefined`,
functions, non-finite numbers, `-0`, sparse arrays, getters, symbol keys, class instances and
revoked proxies fail `EINVAL`. More than `MAX_WORKSPACE_METADATA_BYTES`
(4 KiB) of UTF-8 JSON, or nesting deeper than 64 levels, fails `EFBIG`. A write fails `ENOSPC`
when storage is full and `EIO` on other storage failures. Removing the workspace removes its
metadata too. A workspace created before metadata existed reads as `{}` at version 1. Archives
carry the disk, not the catalog row: `import` starts the new workspace at `{}`, so keep any app
data you need separately.

```ts
const info = await workspaces.create({ name: "notes", metadata: { title: "Notes" } });
await workspaces.setMetadata(info.id, { title: "Notes", starred: true }, { ifVersion: 1 });
```

## Mounting catalog workspaces

A diskfs entry in `mounts`, or one passed to `runtime.mounts.mount()`, names a workspace id the
catalog issued. The kernel worker takes the workspace's lock, the same lock `open` and `remove`
take, and reads the catalog row while holding it. It mounts the existing volume on the backend the
row records and never formats one: only `create` and `import` format storage. A removed id, an id
the catalog never issued, and an id still being created fail with `ENOENT`, so a stale route
cannot bring a deleted workspace back empty. A named root (`filesystem.name`) outside the catalog
is formatted on first use, unless its name is a removed catalog id. A catalog that cannot be read
fails the mount with `EIO`, or `EACCES` where the browser denies storage, never `ENOENT`. A named
root whose name is a catalog id opens on the row's backend, and `runtime.filesystem.vfs.storage`
reports that backend once `ready()` resolves. The page starts its OPFS I/O Worker before the
catalog is read, so the two load in parallel. It reports that Worker's failure to the kernel, which
fails startup with `EIO` or ends a running runtime, but only if its disk opened over it. When the
backend is IndexedDB, the page stops the Worker once the runtime is ready.

`runtime.mounts.list()` returns the kernel's mount table. Once the page detects owner loss or a
filesystem worker failure, `list()` throws the same error that mount operations reject with.

```ts
const { id } = await workspaces.create({ name: "project" });
const runtime = createRuntime({ mounts: [{ at: "/", type: "diskfs", workspace: id }] });
await runtime.filesystem.ready();
```

## Archives

The `WAFDA001` archive streams one frame at a time, each frame carrying at most 64 KiB. The exporter
produces the next frame only when the reader pulls, so a slow consumer applies backpressure. The
last frame records entry counts, byte totals and a SHA-256 digest, which import checks. Import checks frames
as they arrive, writes into a draft workspace, syncs it, and publishes the catalog record only
after that sync. A failed or cancelled import deletes the draft.

Both directions take `limits` (`maxEntries`, `maxLogicalBytes`, `maxStoredBytes`). The defaults
are 1,000,000 entries and 1 TiB each for logical and stored bytes. Both take an `AbortSignal`.
