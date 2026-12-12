# `/proc` entries that still differ from Linux

Status: **Approved**. Owner: the `/proc` (procfs) track. One small fix PR each, each with a test
against the Linux behaviour below. The code is `packages/waffle/vfs/procfs.ts`; the Linux
references are to `fs/proc/` in the kernel source.

## Looking up a thread by its public task id

Linux exposes the calling thread's id through `gettid()` and resolves `/proc/<tid>`.
Waffle currently exposes task ids under `/proc/<pid>/task/`. The number returned by
`wasi.thread-spawn` is local to a Wasm image and can coincide with a different public task id.
A future `gettid()` must return the same public id as the task directory.

## Per-thread names

The procfs work includes separating thread names when public `gettid()` and thread naming
support land. Today a direct nonempty write through any live member’s
`/proc/<pid>/task/<tid>/comm` renames the process and all member views. The Preview 1
threads sysroot in Waffle libc 0.4.14 does not export `pthread_setname_np`. Before adding
that API, make it use the public task id and change only the intended thread’s name.

Run the same regression on Linux and Waffle with a leader and a live sibling. Rename the
sibling through its task path and check that the leader’s name stays unchanged. Then rename
the leader and check that the sibling keeps its name. Compare `comm`, `stat` and `status`
for both tasks and the process. Repeat through `pthread_setname_np` when available.

## `meminfo` reports the budget, not what is charged

`MemTotal` is the page's declared shared-memory budget, passed once when the kernel starts, and
`MemFree` and `MemAvailable` equal it. Linux's `si_meminfo` (`meminfo.c`) reports what is in use,
so `free` here always shows nothing used. The page's reservation ledger knows the charged total.
Fix: the page posts that total to the kernel whenever a charge changes, on the request path it
already uses for the kernel, and `meminfo` reports `MemFree` as the budget minus the charged total.
A page that declares no budget keeps reporting 4 GiB.

## `cpuinfo` lists only processor numbers

Linux's x86 `show_cpuinfo` prints the vendor, model, flags and cache of each CPU. The browser
reports nothing about a CPU but the count, so each block holds only its `processor` line. Tools that parse `model name` or `flags` print nothing for them. No fix is planned
until a program needs a field. The values would be invented, so a program that needs one names it
when it does.

## Replace `@waffle-os/procps` with upstream procps-ng built for Waffle, reading `/proc`

Unassigned follow-up. The current `packages/procps` host commands read a copied process snapshot.
They do not read `/proc` and reject `ps -t` and `ps -o tty`. Replace that package with upstream
procps-ng running as a guest. Check its output against the Linux commands, including
`ps -t pts/0` after acquiring and detaching a controlling terminal.

## State letters for a blocked process

The procfs state-reporting work still needs to distinguish an ordinary interruptible wait from
a running task in per-process `stat` and `status`. The job-control state does not track those
waits. The kernel can already observe a guest's park lane for load accounting. A state change
needs tests for shared thread groups, wake, exit and rerender during a read.
