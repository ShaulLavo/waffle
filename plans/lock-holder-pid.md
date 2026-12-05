# F_GETLK reports the VFS session id as the holder's pid

Status: Approved, needs its own fix PR.

`runtime_fs.fd_lock` with `F_GETLK` returns the conflicting lock's `pid` from the VFS kernel's
reply (`packages/waffle/vfs/wasi/adapter.ts`, `getRangeLock`). The VFS kernel records POSIX lock
holders by its session id (`packages/waffle/vfs/locks.ts`, `holder.pid`), which is not the logical
process id that `runtime_proc.process_id` (`getpid`) returns. In the browser run of
`tests/fixtures/libc-process.c`, a child probing its parent's write lock saw `l_pid` 4 while
`getppid()` was 2. On Linux `l_pid` is the holder's `getpid()`.

## Fix

- Report the logical process id for POSIX record locks: either key VFS lock holders by the logical
  pid the WASI layer already passes (`state.opts.pid`, ignored today as `_pid` in
  `setRangeLock`), or map the session id back to the logical pid before the reply.
- Keep `-1` for open-file-description locks, as Linux does.
- Wait-for-graph deadlock detection (`EDEADLK`) also keys on holder ids; keep it consistent with
  the change.

## Verify

- Add the holder check back to `tests/fixtures/libc-process.c`'s `say_lock` (print whether
  `l_pid` equals the holder's pid, natively `getppid()`), regenerate the expected file from the
  native run, and run `bun run test:libc` in Chromium, Firefox and WebKit.
- A unit test in `tests/advisory-locks.test.ts` that two sessions of different logical processes
  see each other's logical pid through `fdLock` `F_GETLK`.
