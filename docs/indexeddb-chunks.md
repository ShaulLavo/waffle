# IndexedDB immutable chunks

This adapter does not change FAST, SAFE, multi-tab support, or the public
StorageBackend API.

## Physical records and range reads

The database keeps its three object stores and uses native schema version 2. The
filesystem format is `waffle-indexeddb-chunks-v3` (and `waffle-indexeddb-staged-v2`
for committed staging). Metadata snapshots and journals store canonical raw-byte
pathnames and symlink targets using compact base64url encoding for non-UTF-8 byte
sequences, with an explicit `raw-bytes-v1` record encoding field. Active generation
and writer epoch keep their layout. A string key in `data` holds a constant-size
manifest with the logical byte length, 64 KiB chunk size, and chunk count. Compound
`[key, index]` keys hold immutable chunk records with bytes and a SHA-256 checksum.
Empty files have no chunks. Small files use one short chunk, not an inline whole-file
exception or a shared mutable pack. Packing unrelated small files is deferred.

`readRange(key, {offset, length, signal?})` validates safe nonnegative integers and
their safe sum. It reads one manifest and only intersecting chunks, validates their
lengths and checksums, and allocates the requested result clipped only at EOF.
Chunk results are consumed sequentially. Zero-length and beyond-EOF requests still
validate the manifest. Missing records, malformed metadata and corrupt chunks
reject. Abort before enqueue, while queued or during native requests preserves
the exact signal reason. Ordinary `read` assembles the same immutable chunks.

## Publication and reopen

Ordinary persist snapshots caller-owned inputs at submission. All chunk records,
manifests, namespace journal, optional snapshot, active marker and collection
remain one strict atomic transaction. Existing keys cannot be overwritten with
different bytes. Metadata-only references validate manifest sizes without reading
payload bytes. Each write transaction checks the exact allocated writer epoch.

Reopen validates the marker, metadata layout, manifest shapes and chunk key
coverage before admitting recovery candidates. Payload checksums and actual byte
lengths are checked when bytes are read. Recovery retains the existing two bases
and complete-journal-chain selection. A damaged latest reference may fall back to
a complete older base. No valid root means an error, never an empty workspace.

## Migration and interruption

Validated legacy stores (unmarked v1, `waffle-indexeddb-v1`, `waffle-indexeddb-chunks-v2`,
and `waffle-indexeddb-staged-v1`) upgrade under the exclusive maintenance lock after
draining active writers and queued contenders. Raising the native IndexedDB schema
version to 2 blocks older runtimes with `VersionError` before they acquire writer
locks or allocate epochs. If an older unleased connection blocks the native version-2
upgrade request, startup returns a bounded refusal or cancellation, aborts any late
`onupgradeneeded` transaction, and retains only the retired maintenance lease debt
until native settlement.

For unchunked v1 stores, migration reads each whole-value payload once, verifies its
type and referenced length, and writes compound `[key, index]` chunk records while
keeping the original string records intact. One final strict transaction writes any
prepared manifests, re-encodes all recovered bases and journals with canonical raw-byte
paths (projecting legacy unpaired surrogates through WTF-8 and dropping legacy
publication checkpoints so observers resnapshot), and writes the `waffle-indexeddb-chunks-v3`
or `waffle-indexeddb-staged-v2` marker.

Failure or cancellation before that final commit leaves all legacy records and the
legacy format marker untouched, so a later open retries cleanly without double-projecting
names, and read-only idle inspection reads either legacy or upgrade-pending stores
without upgrading or writing. Recovery probes use existing-only unversioned opens and
require version 2 plus `waffle-indexeddb-chunks-v3` before authorizing epoch-based
takeover. Close drains admitted work before releasing ownership. Unknown markers and
invalid legacy layouts are rejected. Downgrade is unsupported.

## Immutable revisions and reclamation

A payload key names one immutable revision. Existing runtime `retainedData` pins
retain detached revisions across new generations without materializing bytes.
Pins are not persisted or restored. Collection at existing snapshot compaction
boundaries retains both recovery bases, required journal references and current
pins. Once none refers to a key, the same atomic transaction removes its manifest
and the bounded chunk-key range for that revision. This does not add a reader lease
API. Callers must supply existing runtime pins while a revision is in use.

## Damaged recovery candidates

Reopen keeps the full physical revision inventory separate from the payloads usable
by recovery. A malformed manifest or incomplete chunk coverage makes that revision
unavailable to bases and journal successors, not absent from collection. Surviving
compound keys also identify a revision whose manifest is missing. Later eligible
compaction deletes those records once no recovery base or runtime pin needs them.
Unknown markers, metadata layouts and physical key layouts still reject. Native
request failures and exact abort reasons are not converted into unavailable data.

Before selecting a v1 migration state, recovery excludes journal successors with
missing payloads. Their journal keys stay in the physical inventory so the next
publication discards them. Migration's final size checks, strict root switch and
exact writer epoch fences are unchanged.

`IDB_REVIEW_MODE=repair bun tests/indexeddb-chunks-browser-runner.ts` runs bounded
native damaged-candidate and reclamation controls. `IDB_REVIEW_MODE=preserve` runs
migration interruption, cancellation, epoch, pin, close and existing adapter
controls without the 128 MiB range campaign.
