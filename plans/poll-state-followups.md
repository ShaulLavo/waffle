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

Completed (2026-12-12). Host Unix streams now use the same read count as loopback TCP, including
bytes delivered before accept. If the closing end left data unread, the peer reads its queued
bytes, gets `ECONNRESET` once, then reaches EOF. A write fails with `EPIPE` and leaves the reset
pending. A drained close skips the reset.

Verified against Linux for pathname and abstract sockets, with either end closing after reading
zero, one or both bytes. `packages/waffle/tests/network-unix.test.ts` covers those cases on the
Worker ring.
