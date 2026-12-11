# `/proc` entries that still differ from Linux

Status: **Approved**. Owner: the `/proc` (procfs) track. One small fix PR each, each with a test
against the Linux behaviour below. The code is `packages/waffle/vfs/procfs.ts`; the Linux
references are to `fs/proc/` in the kernel source.

## `readlink` on a reaped `exe` or `fd/N` fails `ENOENT`

Linux's `proc_pid_readlink` and `proc_pid_get_link` (`base.c`) return `EACCES` once the task is
gone, because `proc_fd_access_allowed` fails when `get_proc_task` finds no task. Waffle's
`readlink` calls `requireProcess(binding, Errno.ENOENT)`, so it fails `ENOENT`. Only an open that
holds the link's inode itself reaches this, such as an `O_PATH | O_NOFOLLOW` open. Fix: fail
`EACCES` for a reaped pid, and keep `ENOENT` for a zombie, whose links Linux also refuses.

## `fd/N` mode and size do not follow the descriptor

Linux's `proc_fd_instantiate` (`fd.c`) sets the link's mode from the descriptor's open mode:
`S_IRUSR | S_IXUSR` (0o500) when it can read, `S_IWUSR | S_IXUSR` (0o300) when it can write, and
0o700 for both. It sets `i_size = 64`. Waffle reports 0o500 for every descriptor, and the size is
the label's length. Fix: carry the descriptor's access in `ProcfsProcessSnapshot.fds` and derive
the mode from it in `ENTRY_SHAPES`. Report size 64 while the descriptor is open.

## A live `exe` reports its target's length as its size

Linux's `exe` is a `LNK` entry with `i_size` 0 (`base.c`, `tgid_base_stuff`), and `readlink`
answers without a size. Waffle's `entrySize` returns the executable path's length. Fix: size 0,
as for every other `/proc/<pid>` entry. Check that no caller sizes a `readlink` buffer from it.

## `readdir` of a zombie's `fd` directory fails `ENOENT`

Linux's `proc_readfd_common` (`fd.c`) lists only `.` and `..` for a zombie: its task still exists,
but `exit_files` has released its descriptor table. Waffle's `readDirectory` calls
`requireProcess`, which refuses every zombie entry except the pid directory and `status`. Fix:
list a zombie's open `fd` directory as empty, and keep `ENOENT` after the reap, as Linux does.

## Memory counters are zeros

`stat`'s `vsize` and `rss` and all seven `statm` fields are 0, so `ps` and `top` show no memory
for any process. A guest's linear memory lives in its process Worker and the page's reservation
ledger, which the filesystem kernel never sees. gVisor reports 0 for counters its sentry cannot
know, in the same way (`pkg/sentry/fsimpl/proc/task_files.go`). Fix: the owner writes a process's
memory size, in pages, into a word of its directory row whenever the memory grows, and `stat` and
`statm` read it as `size` and `resident`. A growth is rare and already crosses the owner, so the
write adds no hot-path work.

## Writing `comm` fails `EROFS`

Linux's `comm_write` (`base.c`) renames a task only when the writer is in its thread group
(`same_thread_group(current, p)`): a process may rename itself through its own `comm`, and a
write to any other process's `comm` fails `EINVAL`, even from the same user. The name is cut to
`TASK_COMM_LEN - 1`, 15 bytes. `comm` has mode 0644 for that self-rename. Waffle reports the same
mode, but `/proc` is mounted read-only, so the open for writing fails `EROFS`, as it would on a
read-only Linux mount. That holds until a program needs the write: no traced `ps`, `top` or
`pgrep` writes `comm`, and programs rename themselves with `prctl(PR_SET_NAME)`. Fix: let a
process open its own `comm` for writing, route the write to the owner, which cuts it to 15 bytes
and sets the image record's `comm` as `PR_SET_NAME` would, and fail `EINVAL` for any other
process's.

## `stat` reports no controlling terminal

`stat`'s `tty_nr` is 0 and `tpgid` is -1 for every process, so `ps` shows `?` in its `TTY`
column, and `ps -t pts/0` and `pgrep -t pts/0` find nothing. Linux's `do_task_stat` (`array.c`)
prints the terminal's device number and its foreground group. Waffle has both: the TTY controller
(`proc/tty/controller.ts`) keeps each process's controlling terminal and each terminal's foreground
group, and devfs names a terminal's device number (`ptsDeviceNumber`). The controller lives with
the process owner, and the filesystem kernel cannot read it. Fix: the owner writes the controlling
terminal's slot into a word of the process's directory row when it changes, and the controller
writes each terminal's foreground group into its slot of the TTY table, which the kernel already
maps for devfs. `stat` reads both.

## CPU times are zeros

`stat`'s `utime`, `stime`, `cutime` and `cstime` are 0, and so are the page-fault counters, so
`ps` and `top` show 0% CPU and `TIME` 0:00 for every process. Linux reads them from the task's
scheduler accounting (`task_cputime_adjusted` in `array.c`). Waffle's processes run on their own
Workers, and nothing measures their CPU use. Fix: the owner records each process's run time when
it reports a wait or an exit, in a row word that `stat` reads. Run time across a Worker is wall
time minus the time parked in a wait, which is an estimate; record which one it is in `docs/vfs.md`.
The machine-wide files share the gap: `/proc/stat`'s CPU lines and `uptime`'s idle time count
every CPU as idle since boot, and `loadavg` reports load averages of 0. Once processes have run
times, `stat` sums them per CPU slot, and `loadavg` samples the running count on the kernel clock
with Linux's exponential decay (`kernel/sched/loadavg.c`).

## Every process counts one thread

`stat`'s `num_threads` is 1, and `status` prints no `Threads:` line. Linux counts the thread
group (`get_nr_threads`). The process directory already has a row per thread, published under the
process's id with the thread kind, but `/proc` reads only each process's leader row. Fix: count a
process's thread rows in the same capture that finds its leader, and add `/proc/<pid>/task/` once
`/proc` lists threads.

## A fork child that exits without exec shows its parent's start time

A child that forks and exits without `exec`, such as a shell's `( exit 3 ) &`, is published as a
zombie naming its parent image's context (`serveForkExit` in `proc/owner/fork.ts`). Its own
context, stamped when it forked, has already left. `/proc` therefore shows the parent's start time,
name and ids for the zombie's whole life, where Linux shows the time it forked. Fix: keep the fork
child's context's identity when it leaves (`ProcfsSource.keepLeaving`), and name that context in
the zombie's row. The test that pins today's value is in `tests/procfs-rows.test.ts`.

## `meminfo` reports the budget, not what is charged

`MemTotal` is the page's declared shared-memory budget, passed once when the kernel starts, and
`MemFree` and `MemAvailable` equal it. Linux's `si_meminfo` (`meminfo.c`) reports what is in use,
so `free` here always shows nothing used. The page's reservation ledger knows the charged total.
Fix: the page posts that total to the kernel whenever a charge changes, on the request path it
already uses for the kernel, and `meminfo` reports `MemFree` as the budget minus the charged total.
A page that declares no budget keeps reporting 4 GiB.

## `osrelease` and `uname` are fixed in libc

`/proc/sys/kernel/osrelease` reports `0.0.0`, because Waffle's libc `uname` hard-codes that
release and `/proc` must agree with it. Linux's `uname` comes from the kernel (`UTS_RELEASE`).
Fix: make `uname` a kernel request that reads the release `/proc` names, so the two stay one
value, and choose a release that procps treats as current.

Risk to check: procps-ng reads the release to decide which kernel features it can expect, so
`0.0.0` may make `ps` or `top` skip fields or fall back to older parsing. Running procps-ng
against Waffle's `/proc` should show whether any output differs because of the release; if it
does, that settles the release to report.

## The CPU count is fixed at one

`/proc/cpuinfo` and `/proc/stat` list one CPU, because Waffle's libc `sysconf(_SC_NPROCESSORS_ONLN)`
returns 1 and `nproc` must agree with `/proc`. The browser reports
`navigator.hardwareConcurrency`, and Linux counts the CPUs it brought online. Fix: the kernel owns
one CPU count, taken from the browser when it starts, and serves it both to `sysconf` (as a kernel
request) and to `/proc`, so the two cannot drift. Programs that size thread pools from the count
need this too; see "Thread count" in [guest graphics](guest-graphics.md#measure-before-promising).

## `cpuinfo` lists only processor numbers

Linux's x86 `show_cpuinfo` prints the vendor, model, flags and cache of each CPU. The browser
reports nothing about a CPU but the count, so each block holds only its `processor` line. Tools that parse `model name` or `flags` print nothing for them. No fix is planned
until a program needs a field. The values would be invented, so a program that needs one names it
when it does.
