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

## A host connection's close with unread bytes resets the peer

A kernel socket that closes with received bytes unread resets its loopback peer, as Linux's
`tcp_close` does. A connection owned through the `NetHelper` ring (the worker host API, used by
Preview 1 guests) does not. The bytes it received sit in the host's `chunks`, where
`LoopbackSocket.close` cannot see them, and the helper's `close(id)` calls `socket.close()` with no
reset, so the peer reads EOF where Linux gives `ECONNRESET`.

Fix: `LoopbackSocket` counts the bytes it delivered to its sink minus the bytes the reader credited
back. A non-zero count at close means the owner left bytes unread, and the close resets the peer.
That covers the helper path without a new field in its close request, and the kernel endpoint's
`recvQueue` check then reduces to the same count. Add a test that closes a host connection with
unread bytes and expects the peer to read `ECONNRESET` and poll `IN | OUT | ERR | HUP`.

## An empty `writev` on a shut socket returns 0

Status: In progress, in `waffle-computer/wasi-libc`.

An empty send or write on a socket whose sends are shut fails with `EPIPE` and raises `SIGPIPE`, as
Linux's `write` does, since it reaches `sendmsg`. Linux's `writev` returns 0 when its vectors hold
no bytes, but libc passes such a `writev` to `fd_write` like any write, and the kernel cannot tell
the two apart. So an empty `writev` on a shut socket fails with `EPIPE` and raises `SIGPIPE`.

Fix: libc's `writev` returns 0 when the vectors' total length is 0, before it calls `fd_write`.
Add a fixture row that runs an empty `writev` on a socket after `SHUT_WR` and expects 0 with no
`SIGPIPE`, checked against native Linux.
