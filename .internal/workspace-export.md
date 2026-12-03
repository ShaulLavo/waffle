# Workspace archive export

This note replaces the one for `fs/workspace-export.ts`, which went away with the legacy
filesystem. Export now lives in `vfs/public/workspaces.ts` (`workspaces.export`) and
`vfs/archive/export.ts` (`exportWorkspaceArchive`), and writes the `WAFDA001` format
(`waffle-diskfs-archive-v1`). There is no `runtime.filesystem` export method.

```ts
import { createWorkspacesApi } from "@waffle-os/runtime/workspaces";

const workspaces = createWorkspacesApi({ catalog, leaseProvider });
const archive = workspaces.export(id, { signal, limits: { maxEntries: 10_000 } });
await archive.pipeTo(destination);
```

## How export gets a coherent cut

The old exporter ran optimistic same-cut namespace scans against a live writer and failed
the attempt on any mutation. The new one does not race writers at all. `export` takes the
workspace's exclusive lease with `tryOnly: true, readOnly: true` before it reads anything,
and holds it until the stream ends, errors or is cancelled.

- A workspace with a live writer refuses export with `EBUSY` and produces no frames. The
  writer's session stays usable.
- While the stream is open, `open(id)` from anyone else fails with `EBUSY`, so no write can
  tear the archive. A write after the stream finishes belongs to a later cut, and the
  finished archive still restores the earlier contents.
- An unchanged workspace exports byte-identical archives.

The archive does not record a cut in its own right; the manifest carries the source
workspace UUID and the commit sequence from `syncBeforeRelease`.

## Streaming, limits and cancellation

The stream is pull-driven: each `pull()` advances by at most one frame of at most 65,536
payload bytes. A large file streams one data frame per pull without reading ahead, and the
exporter pins each file's revision only while it emits that file.

- Limits (`maxEntries`, `maxLogicalBytes`, `maxStoredBytes`) are validated before the lease
  is taken. Exceeding one during export fails with `ArchiveError` code `LIMIT_EXCEEDED`
  before the END frame, and releases the lease.
- A pre-aborted signal rejects with `ABORTED` without contending for the lease.
- Abort or `cancel()` mid-payload releases the pinned revision and the lease without another
  pull, including when a pull is in flight.
- An entry kind the format cannot carry, such as a socket, fails with `UNSUPPORTED_ENTRY`
  before END, after releasing the revisions already pinned.

## What the format carries

Directories, regular files (data frames and holes), symlinks with their raw target bytes and
own metadata, FIFOs, and hard links to an earlier inode. Names are raw bytes, so names with
backslashes, invalid UTF-8 and `NAME_MAX` lengths round-trip exactly. Mode `000` files and
directories still export their bytes, and import restores the mode when the embedder supplies
`restoreMetadata`. The END frame records entry, inode and byte counts and a SHA-256 digest.

## Import is the untrusted side

`workspaces.import` writes into a draft workspace and publishes the catalog record only after a
durable sync. Malformed archives fail with an `ArchiveError` code (`INVALID_PATH`,
`INVALID_ORDER`, `DIGEST_MISMATCH` and the rest) and leave no catalog entry, no draft and no
held lease.

## Verification boundary

`tests/workspace-export.test.ts` runs `createWorkspacesApi` over `tests/fixtures/workspace-memory.ts`,
which backs each workspace with a `DiskfsDriver` on a `FaultingMemoryDisk` and counts lease
acquisitions, page reads and revision pins. It covers the cases above plus the malformed-import
table. `tests/workspace-export-public.test.ts` covers early cancellation through the public entry
and an empty workspace that exports and imports.

These tests do not cover OPFS or IndexedDB volumes in a browser, archives of large trees, or
export throughput.
