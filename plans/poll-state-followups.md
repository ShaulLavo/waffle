# Poll state follow-ups

Status: Approved, scheduled later (2026-12-11).

Follow-ups to the marked poll state `poll_oneoff` writes for each fd event (see
`docs/host-abi.md#poll-state`).

## A pipe stream's ends from the stream, not its rights

`pipePollState` (`packages/waffle/core/wasi/poll-state.ts`) takes a pipe's open ends from the
descriptor's rights. That is exact for kernel pipes and FIFOs, whose rights follow the access mode.
A `kind: "pipe"` stream installed as stdio through `WasiOptions.stdio` or `WorkerExecutor.stdio`
gets `RIGHTS_TTY`, which holds both directions, so a write end of that kind with no reader would
report `OUT | HUP` where Linux's `pipe_poll` gives `OUT | ERR`. No stream reaches this today: the
root's host pipe destination never hangs up on 1 and 2.

Fix: install a stdio stream with the rights of its direction (read for 0, write for 1 and 2), or
let a pipe stream say which ends it holds. Add a test that hangs up a stdio pipe stream's reader and
polls fd 1.

## A host Unix connection's close with unread bytes resets the peer

A loopback TCP connection owned through the `NetHelper` ring resets its peer when it closes with
bytes the guest never acknowledged with `tcp-read`, as Linux's `tcp_close` does. A Unix stream
connection on the ring still closes with an end, where Linux's `unix_release_sock` resets the peer
for unread bytes. Resetting it needs the host API to report the peer's reset as Linux's Unix
sockets do: a write fails `EPIPE` and the read reports `ECONNRESET` after the queued bytes. The
host connection reports a reset once, to whichever read or write comes first, as TCP does, so a
first write would report `ECONNRESET`.

Fix: let a host Unix connection fail a write after its peer's reset with `EPIPE` and keep the
reset for the read, then count unread bytes for Unix ring connections in `NetHelper` as for TCP.
Extend `tests/network-unix.test.ts`'s full-close test to read `ECONNRESET` after the delivered
bytes.

## An empty `writev` on a shut socket returns 0

Status: In progress, in `waffle-computer/wasi-libc`.

An empty send or write on a socket whose sends are shut fails with `EPIPE` and raises `SIGPIPE`, as
Linux's `write` does, since it reaches `sendmsg`. Linux's `writev` returns 0 when its vectors hold
no bytes, but libc passes such a `writev` to `fd_write` like any write, and the kernel cannot tell
the two apart. So an empty `writev` on a shut socket fails with `EPIPE` and raises `SIGPIPE`.

Fix: libc's `writev` returns 0 when the vectors' total length is 0, before it calls `fd_write`.
Add a fixture row that runs an empty `writev` on a socket after `SHUT_WR` and expects 0 with no
`SIGPIPE`, checked against native Linux.
