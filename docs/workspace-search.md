# Workspace search

`createWorkspaceSearch` adds pull-driven live search to an existing public
`WorkspaceVfs`. It does not open another filesystem or close the borrowed one.
The factory, limits, and named search types are exported from `waffle/fs`
for source consumers and prepared Node consumers.

```ts
import { createWorkspaceSearch } from "waffle/fs";

const search = createWorkspaceSearch(runtime.filesystem);
const cursor = search.search({ kind: "text", prefix: "/src", text: "TODO" }, signal);
try {
  await cursor.next();
} finally {
  await cursor.close();
  await search.close();
}
```

## Queries and matches

A `files` query matches its case-sensitive text against the full file path.
Empty text lists files. A `text` query matches a nonempty UTF-8 byte pattern,
including overlapping matches and matches that cross range boundaries.
Text hits contain byte offsets and byte lengths, not character positions.
Binary files are not excluded. Search does not decode whole files, produce
snippets, rank matches, or accept regular expressions.

The prefix selects an absolute file or subtree at path-segment boundaries.
`/src` does not select `/src2`. Dot segments, NUL, duplicate separators, and
non-root trailing separators are invalid. Paths have the public workspace's
4,096 UTF-16-unit bound. File patterns have a 4,096-unit bound. Text patterns
have a 4,096-byte bound after UTF-8 encoding.

Each hit includes the actual public FileId, FileVersion, and path. Hardlinks
produce separate path results. Search checks every text lease against the
snapshot's identity, version, size, workspace, and history before reading.
An unavailable version or denied read is an explicit failure, never an empty
successful file scan.

## Pages and cuts

A `delta` contains `cut`, `retract`, and `add`. Apply all retractions, then all
additions, then adopt the cut as one operation. The only current retraction
is `{ kind: "all" }`. A delta can be empty while a file scan advances.
It describes sound partial results at its cut, not complete coverage.

A `checkpoint` contains an `IndexStamp`. It means every selected file was
processed at the tracked versions and the last sampled change feed was empty.
It is not the end of the live cursor. Another `next()` checks changes again.
It does not certify durability or the instantaneous state after the sample.
Returned hits, cuts, and stamps do not expose mutable internal feed positions.

Every other page is terminal and requires the caller to clear all results.
The sole exception is `pressure/pull`, which rejects an overlapping pull
without stopping the existing one. Repeated terminal pulls return the same
outcome after cleanup joins.

## Mutation and gap handling

Search completes a real public snapshot before publishing results, then
pulls changes from that snapshot's exact watermark before the first scan.
It uses no notification dependency or persisted watermark as a subscription.
Every later work turn pulls changes before scanning at most one byte range.

Any mutation clears all results at the last complete batch cut in that page.
The next requested turn takes a fresh snapshot. This conservative rebuild
handles ancestor moves, hardlinks, replacements, permission changes, and files
moved into the selected prefix without duplicating the namespace projector.
It does not maintain an incremental content index. Repeated mutation can
prevent progress.

Search validates history, contiguous batch sequence, increasing generations,
and the returned next position. An actual authority gap stays terminal,
including its actual `oldestAvailable`. A fresh cursor must resnapshot.
Search never adopts `gap.current` as a resumable subscription position.
A competing raw snapshot or changes consumer can invalidate the borrowed
projection and produce a gap. Do not share it concurrently with search.

A mutation after a sampled cut can occur while a read is in flight. That
read may finish at its old cut. The next observed mutation retracts its hits
before search reports a newer cut. Cancellation discards late read results.

## Ownership and bounds

The factory is memoized by workspace object. Its first construction fixes the
limits. Later calls reuse that helper and reject conflicting explicit limits.
Only declared query and limit fields are read or retained. Extra caller fields
do not enter checkpoints or the search-local accounting state.
One search cursor or validator
owns the feed at a time. Another receives `pressure/query`. Work starts only
on `next()` and does not prefetch, poll, or hold a lease while the caller is
idle. Each range borrows the exact file version and joins lease close before
delivering the page. Whole-version retention still belongs to the public
reader's existing budgets. Search's byte bound is not a whole-runtime heap bound.

`close()` and abort select a terminal immediately, abort the owned operations,
and join the in-flight pull, snapshot, and lease before releasing admission.
They never call `workspace.close()`. Cleanup rejection retains the failed
join and query slot. It cannot become a checkpoint or successful close.
Admission is reserved before query getters or signal hooks run. Signal hook
failures do not bypass the resource join. Even a falsy thrown value remains
the rejection reason for every repeated close.

`WORKSPACE_SEARCH_LIMITS` sets these maxima. The factory's optional second
argument can lower them, never raise them.

| Limit                               |                               Default |
| ----------------------------------- | ------------------------------------: |
| Retained namespace entries          |                                65,536 |
| Charged names                       |                                 8 MiB |
| Charged emitted results per rebuild |                                 4 MiB |
| Active job charge                   | 128 bytes within a 1 MiB queue budget |
| Hits per page                       |                                   128 |
| Charged output per page             |                                64 KiB |
| Requested byte range                |                                64 KiB |
| Aggregate deterministic charge      |                                16 MiB |

Names use a private forward chain. Every nonempty public snapshot page contributes
one exact ArrayBuffer and one DataView in a fixed four-field descriptor. Its `next`
reference is the directory link. Append never copies an old directory or payload.
One lazy six-field store holds head, tail, a descriptor/scalar selection cache,
length, and charge. Empty stores are `undefined`; empty pages allocate no name node.
The cache retains no decoded entry, path, or extra view.

For a page with `n` files and `u` UTF-16 path units, payload capacity is
`B = 8 * ceil((48*n + 2*u) / 8)`. Each 48-byte row stores separate lossless 128-bit
ID and version, Float64 safe-integer size, and Uint32 path offset and unit count.
Multi-byte fields and raw UTF-16 units use little endian. Lone surrogates, public
row order, and hardlink multiplicity survive unchanged.

A nonempty chunk costs `B + 256`. The 256 covers its descriptor, link, view,
buffer metadata, and fixed packing scratch. The nonempty store adds 128, including
its cache. There is no entry-limit arena or second growing directory. Fragmenting
every file into its own page therefore costs more and can explicitly exhaust names.

Before any new backing, view, descriptor, or first store allocation, append checks
both the retained name limit and the aggregate copy peak. Borrowed page charge is
`T = 256 + sum(192 + 2*path.length)`. With old retained names `N`, query charge `Q`,
and proposed added storage `A`, the peak is `N + Q + A + T`. A synchronous detached
copy finishes before linking. Failure leaves old links, cache, length, and charge
unchanged. Detached references drop before work releases credit. The public page
drops before the next pull. Search cannot retroactively limit the workspace's
allocation of a page it has already received.

Before decoding a selected row, search reserves `D = 256 + 10*path.length`.
Identity tokens and branded conversions use fixed scratch before path decoding.
The path decoder gives `Reflect.apply` a fixed-length array-like Proxy over the
existing DataView. It reads little-endian units directly. No path-sized numeric
array, typed-array copy, iterable spread builder, or second backing is constructed.
The variable reservation covers the argument list at eight bytes per unit and the
result string at two. Fixed scratch covers the Proxy target, references, scalars,
selected objects, and identity conversions. These are deterministic allowances,
not engine object-header measurements. End and decode pressure are distinct.

During scan, pin, range read, output construction, and lease close, the aggregate
includes `N + Q + R + D + L + O + J`. `R` counts emitted results conservatively,
`L` is the planned or current range, `O` starts at 256 per page, and `J` is 128 for
the one active job. Each hit adds `96 + 2*path.length` to both cumulative results
and current output. Both prospective additions are checked before allocation.
Decode credit remains held through all awaits and a held or rejected lease close.
Failed cleanup keeps admission held. No replacement seed overlaps old active work.

Output limits can stop inside a returned range. The next pull rereads only its
unprocessed suffix at the exact expected version. Emitted-result charges are
counters, not retained postings. Reference release does not promise synchronous
engine garbage collection.

Pressure invalidates the cursor rather than silently truncating results.
The public namespace and reader limits can reject work earlier. These are
accounting units, not measured JavaScript heap sizes. No 50,000-file capacity,
latency, persistent-storage, all-writer, or browser certification is claimed.

## Checkpoint freshness

`validateIndex(stamp, query, signal)` accepts an in-memory checkpoint shape
with bigint counters. It takes a new actual public snapshot when the feed
is free. It does not replay a saved watermark or inspect persisted postings.
It compares logical workspace, search format/schema, filesystem format/schema,
query, history, and position in that order.

An equal cut returns `valid`. An older cut returns `stale/behind` and requires
rebuild. Foreign workspace/history and future or crossed counters return
`gap` and require a snapshot. Format, schema, or query mismatch returns
`stale` with its reason. Malformed or oversized fields return `invalid/index`.
Operational snapshot failures remain failures. Validation during an active
query returns `pressure/query`.

The filesystem format comes from the paired root's VFS descriptor. Metadata
schema follows `PersistedIndex["version"]`, currently 1. Construction of a
low-level owner pair is trusted, not security attestation of arbitrary objects.

There is no persisted index writer, payload loader, hash validation, JSON
counter encoding, or saved-index display path in this unit. A valid stamp
only observes freshness at its sampled cut. It does not prove that arbitrary
saved matches are correct or that file data reached durable storage.
