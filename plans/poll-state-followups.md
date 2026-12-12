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

A loopback TCP connection owned through the `NetHelper` ring resets its peer when it closes with
bytes the guest never read, as Linux's `tcp_close` does. The guest publishes its read count in a
shared control cell. A `tcp-read` message only releases flow-control credit. A Unix stream
connection on the ring still closes with an end, where Linux's `unix_release_sock` resets the peer
for unread bytes. The shared write path already reports `EPIPE` when a kernel Unix peer resets
the connection. A Unix write leaves `ECONNRESET` pending for a read.

Count unread bytes on Unix ring connections too. Extend the full-close case in
`tests/network-unix.test.ts` to check that the peer reads the queued data, then `ECONNRESET`,
even after its write failed with `EPIPE`.
