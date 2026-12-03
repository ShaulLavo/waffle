# Persist the filesystem

The default root lives in memory and is gone when the page closes. To keep files across reloads,
pick a persistent backend and name the workspace:

```ts
import { createRuntime } from "@waffle-os/runtime";

const runtime = createRuntime({
  filesystem: { storage: "indexeddb", name: "notes", onBusy: "wait" },
});

try {
  await runtime.filesystem.ready();
  const existing = await runtime.filesystem.readText("/visits.txt");
  const visits = Number(existing ?? "0") + 1;
  // Writes the file, then syncs the workspace before resolving.
  await runtime.filesystem.writeFileDurable("/visits.txt", String(visits));
} finally {
  await runtime.dispose();
}
```

Use `storage: "opfs"` for the Origin Private File System, or `"auto"` to take OPFS when the browser
has it and fall back to IndexedDB.

## When writes reach storage

`writeFile` resolves once the kernel worker has applied the write. Call
`await runtime.filesystem.flush()` to sync everything written so far, or use `writeFileDurable()`
for one file. `writeFileDurable()` throws `DurableWriteError` when the write or the sync fails.

## One owner per workspace

A workspace has one owner at a time. A second tab that opens the same IndexedDB workspace with
`onBusy: "error"` (the default) fails with `VfsError` code `WORKSPACE_BUSY`. With `onBusy: "wait"`
it waits until the first tab disposes its runtime or closes. Tabs never share a live workspace.

## Older workspaces

Workspaces saved by the filesystem that Waffle used before diskfs are not read or migrated.
Opening one fails with `VfsError` code `UNSUPPORTED_FORMAT` and leaves its data alone.

To list, export, import or delete workspaces without starting a runtime, see
[Storage ownership](../storage.md). Format and lease details are in
[Filesystem storage](../vfs.md).
