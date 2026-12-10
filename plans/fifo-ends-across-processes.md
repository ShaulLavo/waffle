# FIFO ends across processes

Status: Approved. Next after FIFO open lands.

FIFO open serves every FIFO end through the fs kernel, but only the process that opened an end can
use it. Exec and spawn refuse a FIFO end with `ENOTSUP`, as they refuse every relayed end, so in a
shell `cat < fifo` and `exec 3<fifo; child` open the FIFO and then fail the exec. Before FIFO open
the same commands failed earlier, at the open, also with `ENOTSUP`, so nothing regressed. This plan
moves FIFO ends across exec, spawn and fork.

## 1. The kernel-backed bit travels with the slot

A guest that adopts a slot sees `SlotKind.PIPE` with `slot.relay` for a FIFO end and for a
sibling-thread relayed plain-pipe end alike, and `relayedPipe` brands both unmappable. The kernel
knows which is which from `ofd.resource.fifo`.

- `DESCRIBE_SLOT` carries a `KERNEL_BACKED` flag in its slot description
  (`vfs/transport/slot-description.ts`), and `AdoptedSlot.kernelBacked` exposes it. Define the bit
  once, beside the descriptor adoption code in `core/descriptor-adopt.ts`, so pipe-end adoption
  shares it.
- `relayedPipe` brands only ends without the bit unmappable.
- `prepareExactExec` and the spawn path in `proc/owner/exact-bindings.ts` export a kernel-backed
  end as a kernel slot, as they export a VFS file, instead of refusing it.

Tests: a FIFO end adopted in a child is exported by `exact-bindings.ts`; a sibling-thread relayed
plain-pipe end is still refused with `ENOTSUP`.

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

Done when the spawn and exec paths export a FIFO end, every test above passes on Bun and in
Chromium, Firefox and WebKit Workers, and `docs/vfs.md` no longer limits a FIFO end to the process
that opened it.
