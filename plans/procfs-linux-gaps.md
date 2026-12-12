# `/proc` entries that still differ from Linux

Status: **Approved**. Owner: the `/proc` (procfs) track. One small fix PR each, each with a test
against the Linux behaviour below. The code is `packages/waffle/vfs/procfs.ts`; the Linux
references are to `fs/proc/` in the kernel source.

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

## A non-leader loses its controlling terminal on exit

Linux keeps an unreaped child's terminal and foreground group until session detach, hangup
or reap. Waffle clears the association at exit, so `ps` shows `?` for the zombie. Keep the
numeric association through zombie state without holding a descriptor or filesystem lane.
Check that reattaching or reusing the same terminal leaves a detached zombie detached.

## Replace `@waffle-os/procps` with upstream procps-ng built for Waffle, reading `/proc`

Unassigned follow-up. The current `packages/procps` host commands read a copied process snapshot.
They do not read `/proc` and reject `ps -t` and `ps -o tty`. Replace that package with upstream
procps-ng running as a guest. Check its output against the Linux commands, including
`ps -t pts/0` after acquiring and detaching a controlling terminal.

## Empty writes to `comm`

Status: **Approved**. Owner: procfs.

Three native Linux 7.2 runs of `write(fd, "", 0)` on `comm` cleared the caller's own name
and returned 0. The same call on another live process's descriptor failed with `EINVAL`
and, after reap, with `ESRCH`. A read after clearing returns just the newline. By contrast,
`truncate` and `ftruncate` at zero or a positive size leave the name and reported size
unchanged. These are separate operations.

The guest currently returns 0 without changing the name or checking the writer. Follow a
single empty iovec through `Wasi.writeOut` in `core/wasi.ts`, `VfsGuestClient.writevSync`
and `writev` in `vfs/transport/guest-client.ts`, the zero-count paths in `handleWrite` and
`writeVfsOfd` in `vfs/transport/kernel-dispatcher.ts`, and the count guard in
`ProcfsDriver.writeControl`. Preserve the difference between an empty write and an interrupted
transfer that delivered no frames. Keep the existing behavior of ordinary files, pipes,
sockets and append writes. Add the three cases to `tests/fixtures/procfs-comm.c` and its
expected output so Linux and the fork guest run the same checks.
