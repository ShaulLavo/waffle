# Recover a pipe slot whose reclaimer was stopped

Status: Approved, scheduled later. Found in the review of
[PR #806](https://github.com/ShaulLavo/waffle/pull/806), which does not change this path.

## Problem

`PipeState.reclaim` (`packages/waffle/proc/pipes.ts`) marks a closed slot's owner word
`RECLAIMING` while it reopens the slot for a new process. If the Worker running it is
stopped in that window, the word stays `RECLAIMING`. `readerPending` treats `RECLAIMING`
as a reader that may still appear, and revoking the stopped pids does not change that,
because the word no longer names an owner. A surviving writer then gets `AGAIN` with
`hangup: false` for as long as the pipe lives, instead of `EPIPE`.

The broker's stop fence for a started guest joins filesystem and terminal sections only,
then terminates the Worker. It does not wait for pipe work or recover it afterward.

## Reproduction

Two pipe realms stand in for the page and a guest Worker
(`tests/fixtures/pipe-interleave.ts`). The guest duplicates its reader for a child, which
reclaims a closed reader slot, and is stopped at the `reclaim.advanced` pause point:

```ts
const page = new PipeRealm(), guest = new PipeRealm();
const cells = new page.pipes.PipePublicationRegistry({ processCapacity: 8, cellsPerProcess: 4 });
for (let pid = 1; pid <= 6; pid++) cells.registerProcess(pid);
const pipe = new page.pipes.PipeController({
  registry: cells, capacity: 8, maxWriters: 1, maxReaders: 2, relay: "manual",
});
const old = pipe.retain(2, "read");
const reader = guest.adopt(pipe.retain(3, "read"));
const writer = pipe.retain(1, "write");
old.close();
guest.pause("reclaim.advanced", () => {
  pipe.revoke(3); // the broker stops the guest and revokes its pids
  pipe.revoke(4);
  writer.tryWrite([new Uint8Array([1])]); // -AGAIN
  writer.readiness().hangup; // false
});
try { reader.forProcess(4); } catch {} // resuming models a guest that was not stopped
```

It gives `AGAIN` and `hangup: false` both at origin/main (`2ca374d1`) and at PR #806's head.

## Direction

Make the stopped reclaimer's slot recoverable the way a stopped owner's slot already is:

- Keep the reclaiming pid in the slot while `RECLAIMING`, so `readerPending` and
  `reclaim` can see that it was revoked and treat the slot as closed.
- Roll a revoked reclaimer's slot back, or forward to an empty incarnation, under the
  same compare-and-swap rules `reclaim` uses now, so a later process can take it.

Verification: the reproduction above ends in `EPIPE` and `hangup: true`, a new reader can
take the slot after the revoke, and the pipe interleave matrix passes with the reclaim
pause points.
