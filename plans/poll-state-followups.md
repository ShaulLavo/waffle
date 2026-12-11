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
`tcp_close` does. A `NetHost` connection does not: the bytes it received sit in the host's
`chunks`, where `LoopbackSocket.close` cannot see them, so the helper's close sends a FIN and the
peer reads EOF.

Fix: the host's close request carries whether unread bytes remained, and the helper closes with
`LoopbackSocket.close(true)` for it, so the relay or Node host aborts the connection instead of
ending it. Add a test that closes a host connection with unread bytes and expects the peer to read
`ECONNRESET`, polling `IN | OUT | ERR | HUP`.
