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
