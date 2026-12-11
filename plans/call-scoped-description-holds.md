# Call-scoped description holds

Status: Approved, scheduled after the threads launcher (#1390).

A WASI call names a descriptor by number. When another thread of the process replaces or closes
that number during the call, the call should act on the description the number held when it
began, as Linux's `fdget` gives it. Today each kernel request re-resolves the number and checks
the slot's incarnation, so a replacement mid-call refuses the request with `EBADF`. The guest's
`CallScope` (`vfs/transport/call-scope.ts`) reruns the call when nothing it did changed state yet.
That retry cannot cover the calls below. This plan lets a call hold its descriptions in the
kernel for as long as it runs, so the kernel resolves every request of the call through them.

## Why the retry is not enough

A call runs again only while none of its requests has changed state (`requestChangedState` in
`vfs/transport/lane-layout.ts`). These calls make a request that changes state, then a later
request that still names the replaced descriptor's incarnation:

| Call | State-changing request | Later request refused |
| --- | --- | --- |
| `path_open` (and `runtime_fs` `path_open_mode`, `path_open_cooperative`) | `OPENAT` opens or creates the file | `FSTAT`, `STAT_AT`, `OPENAT` (reopen), `DUP`, `READLINK_AT`, `REALPATH`, `ACCESS_AT` or `INSTALL_ENDPOINT` on the new slot, under the directory's requirement |
| `path_truncate` | `OPENAT` | `STAT_AT`, `FSTAT`, `TRUNCATE_AT` |
| `path_filestat_get`, `fd_filestat_get`, `chdir` when the lookup opens a directory on the way | `OPENAT` of the runtime handle, or `NARROW_GRANT` | `STAT_AT`, `FSTAT`, `CHDIR` |
| `fd_read` on an endpoint relayed from another Worker | an `ENDPOINT_IO` that succeeded | a later `ENDPOINT_IO` of the same call |
| `watch_open` | `WATCH_OPEN` | `OPENAT`, `PWRITE`, `WATCH_CLOSE` |

The list comes from logging, across the whole test suite, each call whose requests named a slot
incarnation after one of them changed state. With a renumber of the directory descriptor every
0.1 ms, 9 to 16 percent of exclusive creates beneath it answer `EBADF`
(`tests/thread-descriptor-races.test.ts`). The file stays created; the call no longer leaks its
descriptor.

The retry is also bounded (`REPLACED_CALL_ATTEMPTS`). A thread that renumbers onto the descriptor
back to back can make every attempt of a multi-request call lose again. The kernel serves lanes
in turn, so the same interleaving repeats: a `path_open` or `mkdir` beneath a directory renumbered
in a tight loop answers `EBADF` after its last attempt. A fixed pause between renumbers does not
prevent it on a loaded host, where one request outlasts many pauses: with a 0.1 ms pause, about
1 in 100 runs of these race tests on one busy core failed this way. The race tests therefore
renumber only after the thread finished another call.

Waffle libc and Rust std never move a directory descriptor while another thread opens beneath
it: `open` and Rust's `File::open` resolve against the preopen or the working directory, and
`dup2` comes from programs, mostly onto 0, 1 and 2 before an exec. Reaching the table takes a
program that `dup2`s onto, or closes and reuses, a descriptor another thread is using, which
POSIX leaves racy.

## Prior art

- Linux `fdget` (`fs/file.c`, `__fget_light`) borrows the file when the table is not shared and
  takes a reference when it is. `do_dup2` installs the new file and `filp_close`s the old one,
  dropping only the table's reference, so a call in flight keeps using the old file until its
  `fdput`.
- XNU `fp_lookup` (`bsd/kern/kern_descrip.c`) raises the fileproc's `fp_iocount` for the call and
  `fp_drop` lowers it. `close` runs `fileproc_drain`, which wakes blocked users and waits for the
  count to drain before it frees the fileproc.
- gVisor `FDTable.Get` (`pkg/sentry/kernel/fd_table.go`) returns the description with a reference
  the caller drops with `DecRef`.

Waffle follows Linux: a replacement never waits for calls in flight. Waiting as XNU does would
let a thread blocked in a pipe read stall its sibling's `dup2`.

## Design

1. **Holds in the lane protocol.** A call's first request names up to `GRANT_REQUIREMENT_SLOTS`
   descriptors to hold. The kernel resolves each once, takes a reference on its description, and
   records the holds on the lane. They last until the call ends: the guest clears them with its
   last request or a release word, and lane revocation and image death drop them.
2. **Grant requirements name the held description.** `requireWasiRight` checks the right against
   the held description's grant, not against `(fd, incarnation)`. The incarnation check goes away.
3. **Requests resolve through the hold.** A handler that takes a descriptor number (`READ`,
   `WRITE`, `SEEK`, `STAT_AT` and `OPENAT` directories, `ENDPOINT_IO` and the rest) uses the held
   description when the number is held by the call, and the slot otherwise.
4. **Replacement keeps held descriptions alive.** `close`, `DUP2` and `CLOSE_MANY` drop the
   slot's reference only. The description's last-reference work (pipe writer counts, OFD lock
   release, endpoint revocation) runs when the last hold drops. POSIX record locks still go at
   close, as Linux's `filp_close` removes them.

## Deletions

`CallScope`'s rerun, `REPLACED_CALL_ATTEMPTS` and `requestChangedState` go, with the incarnation
in `GrantRequirement`. `CallScope` keeps only the grant scope. One mechanism remains.

## Threat model and non-goals

A hold is per lane and kernel-owned: a guest names only its own process's descriptors, and holds
end with the call. A guest that blocks in a call keeps its holds, as a Linux thread blocked in
`read` keeps its file. Holding more than `GRANT_REQUIREMENT_SLOTS` descriptors per call is out of
scope.

## Verification

- `tests/thread-descriptor-races.test.ts` passes with main renumbering back to back (no wait for
  the thread's progress), and the exclusive-create test sees no `EBADF`.
- New two-thread tests for each row of the table: a renumber after the state change never fails
  the call.
- Close and `dup2` of a descriptor another thread is reading: the read finishes on the old
  description, and the pipe's writer count drops when the read returns.
- Benchmark the uncontended path: one more lane word per call, measured on `fd_write` and
  `path_open`.
