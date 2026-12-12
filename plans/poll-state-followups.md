# Poll state follow-ups

Status: Approved, scheduled later (2026-12-11).

Follow-ups to the marked poll state `poll_oneoff` writes for each fd event (see
`docs/host-abi.md#poll-state`).

## Stdio pipe direction

Done. A real `PipeEndpoint` supplied through `WasiOptions.stdio` or `WorkerExecutor.stdio`
can lose its reader. A guest-only table grants both directions, so the writer now supplies
`Readiness.poll` on reader loss. It reports `ERR` and adds `OUT` while it has room.
`tests/stdio-pipe-poll.test.ts` covers both table modes and reversed stdio bindings.

## A host Unix connection's close with unread bytes resets the peer

Completed (2026-12-12). Host Unix streams now use the same read count as loopback TCP, including
bytes delivered before accept. If the closing end left data unread, the peer reads its queued
bytes, gets `ECONNRESET` once, then reaches EOF. A write fails with `EPIPE` and leaves the reset
pending. A drained close skips the reset.

Verified against Linux for pathname and abstract sockets, with either end closing after reading
zero, one or both bytes. `packages/waffle/tests/network-unix.test.ts` covers those cases on the
Worker ring.
