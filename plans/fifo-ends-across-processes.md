# FIFO ends across processes

Status: Approved. Next after FIFO open lands. Depends on export by slot (below).

FIFO open serves every FIFO end through the fs kernel, but only the process that opened an end can
use it. Exec and spawn refuse a FIFO end with `ENOTSUP`, as they refuse every relayed end, so in a
shell `cat < fifo` and `exec 3<fifo; child` open the FIFO and then fail the exec. Before FIFO open
the same commands failed earlier, at the open, also with `ENOTSUP`, so nothing regressed. This plan
moves FIFO ends across exec, spawn and fork.

## Dependency: export by slot

The export-by-slot slice that follows this PR gives every kernel-backed endpoint one way across
exec and spawn. Exec and spawn export such an end by its `(fd, incarnation)`, and kernel staging
gives the child or the exec successor its own ring reference through the page map. That slice also:

- makes the kernel's descriptor-table clone refuse a pipe slot, so a child never inherits one by
  copying the parent's table;
- gives a cloned table no endpoint holds of its own: the child takes its references through
  staging;
- keys the endpoint relay by a description id the parent and the child share, not by the process
  that installed the end;
- makes an exec that rolls back forget the holds staging took for the successor.

Its first user is the relayed plain-pipe end. FIFO ends use the same mechanism and add no export
path of their own. This plan starts once that slice is on `main`.

## 1. A FIFO end crosses on the adopted slot path

A FIFO end is an adopted relay-only end: it has no `PipeRingBinding` and is never REQUEST-mapped.
Passed to a child or an exec successor, it stays that way.

- Exec and spawn export a FIFO end through export by slot, with the same kernel-backed marker the
  relayed plain-pipe end uses. If that change names the marker, FIFO ends reuse it; nothing defines
  a second one.
- The child adopts the end as a relayed slot, as its opener did, and never maps it as a ring
  binding.
- The child's reference is a reference to the same open file description, so the FIFO node's
  reader and writer counts do not change when an end crosses. End of file, `ENXIO` and `SIGPIPE`
  follow the description's last close in any process, and the kernel holder row is collected only
  after the last process unmaps the pipe.

Tests: a FIFO end inherited across spawn and exec is exported by slot and adopted as a relayed end
in the child; a writer that crosses to a child keeps the held reader from seeing end of file until
the child's copy closes too.

## 2. `addopen` closes first

`applyExactOpen` (`proc/owner/exact-stage.ts`) emits the release of the target's old binding before
its `OPEN` action: a `CLOSE` of the old kernel fd through `releaseKernelFdRef`, a `GUEST_CLOSE` for a
page-pipe or deferred-pipe binding, and, when a single-reference VFS slot is reused in place, a
`CLOSE` of that fd before the `OPEN` at the same number. The kernel's `installAt` then never replaces
a live slot on an open, which a FIFO open that parks would otherwise need.

Test: `addopen` close-first through `planExactStage`, with a pipe-bound target and a dup-shared
target, against the native oracle.

## 3. Tests that need an end to cross a process

- A FIFO end inherited across spawn, across exec, and across a fork.
- `cat < fifo` in bash reads a writer's bytes, and `exec 3<fifo; child` reads through fd 3.
- A spawn file action that opens a FIFO (`posix_spawn_file_actions_addopen`) parks until a writer
  arrives, as Linux's does in the child.

## 4. Tests deferred from FIFO open

These follow FIFO open itself but did not land with it. Each belongs to this plan.

- `close(dirfd)` while an open is parked still delivers the opened descriptor.
- A FIFO renamed while open, then a new FIFO made at the old path.
- After a `CREATE` the opener abandoned, the next open makes a fresh pipe and maps it once.
- With the held reader closed between two writers, a fresh `CREATE` gives a new reader only the
  second writer's bytes.
- The holder pid: `kill` gives `ESRCH`, `waitpid` gives `ECHILD`, and no process-group or session
  call can name it.
- Cross-root: a cross-root poll wakes; foreign writes read back after the creator root retires, then
  a fresh pipe under the foreign root's own row; the owner-fault variant; an abandoned `CREATE` with
  the charge and the holder row back to baseline.
- The toybox `mkfifo` program row.

## 5. Poll at end of file

The kernel reports a drained FIFO end with no writer as a hangup with nothing readable, as Linux's
`pipe_poll` does. A guest still sees `POLLIN | POLLHUP`: WASI's `poll_oneoff` reports a hangup as a
read event, and wasi-libc's `ppoll` sets `POLLRDNORM` for every read event. The fix belongs in our
wasi-libc's `ppoll` (no `POLLRDNORM` for a hangup with no bytes), with a pin update, and it covers
plain pipes too. `posix-modes`' `fifo-peers` then checks `POLLIN` at `poll-drained` again.

Done when the spawn and exec paths export a FIFO end, every test above passes on Bun and in
Chromium, Firefox and WebKit Workers, and `docs/vfs.md` no longer limits a FIFO end to the process
that opened it.
