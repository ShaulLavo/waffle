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
| `list()`, `inspect(id)`    | Read the catalog only. They open no storage.                                                      |
| `open(id, options)`        | Takes the exclusive lease and returns a session with a `RootedFilesystem`. Honors `onBusy`.       |
| `requestTakeover(id)`      | Asks the current holder, over the coordination channel, to flush and release.                     |
| `remove(id)`               | Takes exclusive authority, marks the volume deleting, removes its data, then updates the catalog. |
| `export(id)`               | Returns a `ReadableStream` of a `WAFDA001` archive.                                               |
| `import(stream, { name })` | Builds a new workspace from a `WAFDA001` archive and adds it to the catalog only once it is done. |

`requestTakeover` resolves `{ status: "released", lastCommit }` when the holder let go, or
`{ status: "busy", reason }` with `reason` `"unresponsive"` or `"flush-failed"`. It returns with the
lease free; call `open` to take it. `remove` needs the optional removal backend and fails with
`ENOTSUP` without one. An interrupted removal finishes on the next attempt.

## Archives

The `WAFDA001` archive streams one frame at a time, each frame carrying at most 64 KiB. The exporter
produces the next frame only when the reader pulls, so a slow consumer applies backpressure. The
last frame records entry counts, byte totals and a SHA-256 digest, which import checks. Import checks frames
as they arrive, writes into a draft workspace, syncs it, and publishes the catalog record only
after that sync. A failed or cancelled import deletes the draft.

Both directions take `limits` (`maxEntries`, `maxLogicalBytes`, `maxStoredBytes`). The defaults
are 1,000,000 entries and 1 TiB each for logical and stored bytes. Both take an `AbortSignal`.
