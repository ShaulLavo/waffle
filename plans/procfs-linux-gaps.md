# `/proc` entries that still differ from Linux

Status: **Approved**. Owner: the `/proc` (procfs) track. One small fix PR each, each with a test
against the Linux behaviour below. The code is `packages/waffle/vfs/procfs.ts`; the Linux
references are to `fs/proc/` in the kernel source.

## Thread names through libc

The kernel resolves the public id returned by `runtime_proc.thread_id()` at both
`/proc/<tid>` and `/proc/<pid>/task/<tid>`. The remaining work belongs in Waffle libc.
Before exposing `pthread_setname_np` and `pthread_getname_np`, bind the public id to the
live pthread, including immediately after creation. The id from `wasi.thread-spawn` can
name a different task in procfs. Test the wrappers against Linux for nested creation,
peer renames, leader isolation and exit.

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
