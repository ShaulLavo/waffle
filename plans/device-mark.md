# Device mark on open descriptors

Status: **Approved**.

## Problem

`stat` and `fstat` report every devfs device as a character device (Preview 1 filetype 2), but
`fd_fdstat_get` does not. A kernel devfs open (`/dev/null`, `/dev/zero`, `/dev/full`,
`/dev/random`, `/dev/urandom`) becomes a `FILE` resource holding a kernel handle, and
`fd_fdstat_get` derives the filetype from the resource kind alone (`core/wasi.ts`), so it reports
filetype 4, a regular file. A thread answers `fd_fdstat_get` without a kernel request
(`thread/service.ts`, `ThreadOp.FdStat`), so it cannot ask the inode either. On Linux `fcntl` and
`fstat` agree: an open of `/dev/null` is `S_IFCHR` whatever call asks.

Two `/dev/full` and seekable-device gaps sit in the same descriptor path:

- An empty `write` to `/dev/full` returns 0. Linux's `write_full` fails every write, empty ones
  included, with `ENOSPC`. The empty write ends before it reaches the kernel device.
- `lseek` on `/dev/null`, `/dev/zero` and `/dev/full` returns the requested offset. Linux's
  `null_lseek` returns 0 for every seek on these devices.

## Fix

1. Mark the descriptor at open. When a kernel open reports a `DEVICE` inode, the `FILE` resource
   records that it names a character device. The mark is set once at open and never looked up
   again, so `fd_fdstat_get` stays synchronous on the main thread and on threads.
2. Carry the mark wherever a `FILE` resource is copied: `core/descriptor-binding.ts`, the spawn
   descriptor codec (`proc/filesystem-codec.ts`), `fd_dup`/`dup2`, and descriptors inherited by
   spawned processes. A child and a thread answer as the opener does.
3. `fd_fdstat_get` reports filetype 2 for a marked descriptor, on the main thread and on threads.
4. Route an empty write on a marked descriptor to the device, so `/dev/full` answers `ENOSPC`,
   and answer `lseek` on null, zero and full with offset 0, as `null_lseek` does. Other devices
   keep their current seek behavior.

No path keeps the old regular-file answer for devices.

## Test

Every expectation is checked against native Linux first.

- `fd_fdstat_get` on an open of each devfs device reports filetype 2 from the main thread, from a
  thread, after `fd_dup`, and in a spawned child that inherited the descriptor.
- A regular file opened the same way still reports filetype 4.
- An empty `write` to `/dev/full` fails `ENOSPC`, and an empty write to `/dev/null` returns 0.
- `lseek(fd, 100, SEEK_SET)` and `lseek(fd, 0, SEEK_END)` on null, zero and full return 0.
- A C probe linked against Waffle's libc prints the same `fcntl`/`fstat` file types and the same
  write and seek results as the native build.
