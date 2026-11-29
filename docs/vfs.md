# Filesystem modes

Choose guarantees, not a browser storage API.

```ts
import { createRuntime, getVfsDescriptor, VfsError } from "@waffle-os/runtime";

const runtime = createRuntime({
  filesystem: { name: "workspace", mode: "fast", whenBusy: "attach" },
});
const selected = runtime.filesystem.vfs;
const fastContract = getVfsDescriptor("fast"); // Inspect guarantees without opening storage
```

`mode` is `"memory" | "fast" | "safe"`. In `createRuntime()`, omitting `mode` selects `"memory"` so demos and tests never touch IndexedDB accidentally; pass `mode: "fast"` explicitly for persistence. `getVfsDescriptor()` with no argument inspects `"fast"`. Memory is nonpersistent and accepts no `whenBusy`. Backend names are not accepted modes.

## POSIX capabilities across implemented modes

Implemented Waffle VFS modes (`"memory"` and `"fast"`; `"safe"` is reserved and throws `UNSUPPORTED_VFS`) share the same in-memory kernel tree and support:

- **Rooted atomic operations:** Editor and guest edits bind to a root directory inside the filesystem owner, validating paths, versions, and rename destinations atomically.
- **Recursive watches:** `runtime.filesystem.watch(path, options)` tracks committed edits from both page code and guest workers, with sequential async delivery and automatic reconnect/overflow resync barriers. See [Committed filesystem watches](filesystem-watch.md).
- **POSIX modes, umask, and access:** Regular files support `0777`, directories support `01777`, and symlinks/sockets support `0600`. See [Permissions](permissions.md).
- **Lossless raw-byte pathnames:** Filenames preserve raw bytes (including WTF-8 projection for legacy IndexedDB upgrades) across storage, archives, and WASI calls.
- **Advisory and OFD file locks (exclusive-owner backends):** `"memory"` and `"fast"` under `"takeover"` or `"wait"` support both `flock` (`LOCK_SH`, `LOCK_EX`, `LOCK_NB`, `LOCK_UN`) and `fcntl` byte-range / open-file-description (OFD) locks with deadlock detection (`EDEADLK`) and process-close release. Multi-tab `"attach"` mode returns `ENOTSUP` for advisory and OFD locks (see [Host ABI](host-abi.md#advisory-file-locks)).
- **Hard links and symlinks:** `path_link`, `path_symlink`, `path_readlink`, and `path_realpath` work across implemented backends.

## Guarantees and current availability

| Mode   | Contract                                                                                                                                                                                                         | Available now                                                                                        |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| FAST   | Memory acknowledgement; mutations after the last completed durable checkpoint may be lost. Recovery must be a consistent committed filesystem.                                                                   | Existing IndexedDB checkpoint engine; internal OPFS checkpoint implementation for conformance tests. |
| SAFE   | Every successful mutation is durably recoverable before success, including namespace effects. A complete strict IndexedDB transaction or durable redo record is sufficient; final-page checkpointing may follow. | No. `mode: "safe"` throws typed `UNSUPPORTED_VFS`, with no fallback.                                 |
| Memory | Isolated volatile tree; flush is ordering only.                                                                                                                                                                  | Yes, for tests and explicitly nonpersistent uses.                                                    |

The checkpoint engine does not yet provide bounded pending data with backpressure,
above-RAM workloads, or a combined memory budget. Opt-in
[WorkspaceVfs](workspace-vfs.md) supports bounded current and leased-version ranges
without whole-file hydration. With `whenBusy: "takeover"` or `"wait"`, the checkpoint
engine descriptors truthfully report `pendingDataBound: "not-yet-enforced"` and
`multiTab: "exclusive-owner"`. Opt-in `whenBusy: "attach"` selects a shared-host
multi-tab mode (`multiTab: "shared-host"`, `directSharedMemory: { reads: false, mutations: false }`,
requiring `BroadcastChannel`) where one elected Host tab owns storage and Peer tabs
proxy live reads, writes, and watches over term-keyed channels with automatic failover.
The API/identity step does not certify a new engine.

IndexedDB is the default FAST backend. The browser must provide the APIs listed
in the mode descriptor and allow access to IndexedDB in the current context.
Browser-specific adapters may win later experiments; changing adapters must include
an explicit reopen/migration/export story, never silently start an empty workspace.
Implementation overrides are internal Symbol-keyed test controls, not exported
product options. An override cannot make SAFE run on a FAST engine.

## Inspecting the mounted implementation

`getVfsDescriptor(mode?)` returns a deeply frozen descriptor of the current default
implementation for that mode. `runtime.filesystem.vfs` reports the actual mounted
implementation. It contains `mode`, `implementation`, persistence, mutation ACK,
`durabilityPoint`, `lossBound`, pending-data limits, flush/fsync semantics, multi-tab
behavior, supported/default contention, browser requirements, format identity and
location, direct shared-memory capabilities and lifecycle states. Mutable startup
state remains in `runtime.filesystem.state` and `onStateChange`.

Ordinary memory ACK is not durable ACK, even when later IndexedDB transactions use
strict durability. Await `writeFile`, then `flush(path)`, then notify HMR. Targeted
flush and guest `fsync` checkpoint selected payloads plus their recovery namespace;
they do not promise durability for unrelated dirty payloads. A global flush is the
whole-tree barrier. Checkpoint interval is a scheduling target, not a maximum loss
window. Browser close/reload cannot guarantee saving memory-only changes. A future
Waffle-controlled reload must order/pause mutations, await flush, then reload.

The SAFE target covers tab/worker death, browser crashes and OS/power loss within
the browser's durable-storage contract. Neither mode protects against hardware
failure, browser bugs, eviction or user deletion. A browser-accepted storage barrier
is not a physical power-cut measurement.

Current implementations require a dedicated worker, SharedArrayBuffer and cross-origin
isolation. Persistent implementations additionally require Web Locks and their storage
API; `whenBusy: "attach"` additionally requires `BroadcastChannel` and cannot be
combined with `workspace: true` or `mode: "memory"`. IndexedDB defaults to takeover
(epoch fencing), with `wait` and `attach` supported. Internal OPFS supports `wait`
and `attach`. Under exclusive-owner policies (`takeover`/`wait`), a frozen owner can
retain its lock indefinitely; under `attach`, IndexedDB supports broker-arbitrated
failover and OPFS supports cooperative step-down plus crash failover. See
[storage.md](storage.md) for waiting, ownership loss, cancellation and asynchronous disposal.

## Persisted identity and startup errors

Default workspace: `waffle-workspace`. IndexedDB uses the exact workspace name,
database version 2, and `metadata`, `journal`, and `data` stores. Its persisted metadata key
`format` is `waffle-indexeddb-chunks-v3` (or `waffle-indexeddb-staged-v2` for committed staging).
Validated legacy IndexedDB stores (unmarked v1, `waffle-indexeddb-v1`, `waffle-indexeddb-chunks-v2`,
and `waffle-indexeddb-staged-v1`) upgrade under the exclusive maintenance lock after draining active
writers and queued contenders. Legacy unpaired surrogates are projected losslessly via WTF-8 into
canonical raw-byte paths, and canonical metadata, journals, and format markers commit in one strict
transaction while starting a fresh publication history. Recovery probes use existing-only unversioned
opens and require database version 2 with the completed `waffle-indexeddb-chunks-v3` marker before
authorizing epoch-based takeover. Read-only idle inspection projects legacy or upgrade-pending
records without upgrading, allocating epochs, or writing metadata. Downgrade is unsupported.

New Fast databases record their workspace owner in the same transaction that creates the stores.
That record lets workspace administration identify a database even if its format record is damaged
before the first checkpoint. Older databases need a recognized Fast format or a valid checksummed
filesystem snapshot for recovery export or reset. Older databases that have lost both are left
untouched. Discovery can temporarily return an unverified name while a native open is blocked.
Opening, exporting, and deleting still check the database under the storage claim.

OPFS keeps `bun-wasm-<base64url(UTF-8(JSON.stringify(name)))>/{data,metadata}` and uses
`metadata/format-waffle-opfs-snapshots-v2`. Identity is in the OPFS directory-entry name, so an
interrupted empty marker payload cannot change it. While holding the OPFS writer lock, cutover from
unmarked or `format-waffle-opfs-snapshots-v1` writes `format-waffle-opfs-snapshots-v2` before
publishing any migrated snapshot, preventing older runtimes from opening the directory even if an
older recovery snapshot remains. Checksummed snapshot records declare their path encoding so recovery
after an interrupted cutover selects the matching projection without double-projecting.

Physical writer, election, and maintenance lock names remain stable:
`bun-wasm:filesystem:indexeddb:<name>`, `bun-wasm:filesystem:<name>`, and the maintenance and host
election locks. Shared-host multi-tab control, peer, claim, alive, and recovery channels are
versioned to `v2`, so mixed-version hosts and peers never attach or recover over each other.
A mismatched identity, incompatible database version or schema, or unrecoverable established
metadata fails without resetting or replacing the saved filesystem.

`VfsError` preserves class, `name`, `code`, `vfs` and diagnostic stack across startup:

- `UNSUPPORTED_VFS`: unavailable/unknown mode (including SAFE today).
- `INVALID_VFS_SETTINGS`: invalid settings for the selected mode/implementation.
- `UNSUPPORTED_VFS_CAPABILITY`: required browser APIs absent.
- `INVALID_VFS_FORMAT`: persisted identity/schema/version mismatch or unrecoverable metadata.

`vfs` is a diagnostic identity: `safe` for unavailable SAFE, or the physical
implementation for storage errors. Selection/settings errors occur before worker
allocation. Worker startup failure enters the existing failed state and rejects
queued operations with the typed error. Other storage errors retain their original
diagnostics; no blanket fallback conceals failure.
